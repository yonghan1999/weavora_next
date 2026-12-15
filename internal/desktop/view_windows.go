package desktop

import (
	"errors"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

type browser struct {
	*edge.Chromium
	origin, profile string
	lastCrash       time.Time
}

// The Edge wrapper lacks navigation filters and a Close method. Use the
// WebView2 SDK's stable COM interfaces for these methods. The slot numbers
// include IUnknown's three methods (see WebView2.h 1.0.2903.40).
type navigationSink interface{ navigationStarting(*navigationArgs) uintptr }
type popupSink interface{ newWindowRequested(*popupArgs) uintptr }
type navigationArgs struct{ vtbl *[10]edge.ComProc }
type popupArgs struct{ vtbl *[11]edge.ComProc }

func init() {
	combridge.RegisterVTable[combridge.IUnknown, navigationSink](
		"{9adbe429-f36d-432b-9ddc-f8881fbd76e3}",
		func(this, _ uintptr, a *navigationArgs) uintptr {
			return combridge.Resolve[navigationSink](this).navigationStarting(a)
		})
	combridge.RegisterVTable[combridge.IUnknown, popupSink](
		"{d4c185fe-c81c-4989-97af-2d3fa7ab5651}",
		func(this, _ uintptr, a *popupArgs) uintptr {
			return combridge.Resolve[popupSink](this).newWindowRequested(a)
		})
}

func (b *browser) navigationStarting(a *navigationArgs) uintptr {
	const getURI, putCancel = 3, 8
	var uri *uint16
	hr, _, _ := a.vtbl[getURI].Call(uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(&uri)))
	defer windows.CoTaskMemFree(unsafe.Pointer(uri))
	if origin, err := trustedOrigin(windows.UTF16PtrToString(uri)); hr != 0 || err != nil || origin != b.origin {
		hr, _, _ = a.vtbl[putCancel].Call(uintptr(unsafe.Pointer(a)), 1)
		return hr
	}
	return 0
}

func (*browser) newWindowRequested(a *popupArgs) uintptr {
	const putHandled = 6
	hr, _, _ := a.vtbl[putHandled].Call(uintptr(unsafe.Pointer(a)), 1)
	return hr
}

func (b *browser) restrictNavigation() error {
	core, err := b.GetController().GetCoreWebView2()
	if err != nil {
		return err
	}
	defer core.Release()
	navigation := combridge.New[navigationSink](b)
	defer navigation.Close()
	popup := combridge.New[popupSink](b)
	defer popup.Close()
	const addNavigationStarting, addFrameNavigationStarting, addNewWindowRequested = 7, 17, 44
	vtbl := *(**[61]edge.ComProc)(unsafe.Pointer(core))
	for _, hook := range []struct {
		slot     int
		listener uintptr
	}{
		{addNavigationStarting, navigation.Ref()},
		{addFrameNavigationStarting, navigation.Ref()},
		{addNewWindowRequested, popup.Ref()},
	} {
		var token int64
		hr, _, _ := vtbl[hook.slot].Call(uintptr(unsafe.Pointer(core)), hook.listener, uintptr(unsafe.Pointer(&token)))
		if hr != 0 {
			return windows.Errno(hr)
		}
	}
	return nil
}

func (b *browser) init(hwnd uintptr, address, origin string) error {
	if b.profile == "" {
		dir, err := os.UserCacheDir()
		if err != nil {
			return err
		}
		b.profile = filepath.Join(dir, "WeavoraLite", "WebView2")
	}
	b.origin = origin
	b.Chromium = edge.NewChromium()
	b.DataPath = b.profile
	// Keep the default mic and camera prompts. Never grant these automatically.
	b.SetPermission(edge.CoreWebView2PermissionKindGeolocation, edge.CoreWebView2PermissionStateDeny)
	b.SetPermission(edge.CoreWebView2PermissionKindNotifications, edge.CoreWebView2PermissionStateDeny)
	b.SetErrorCallback(func(error) {
		Alert("WebView2 无法运行。请更新 Microsoft Edge WebView2 运行时并重新启动织界。")
		// If environment creation failed asynchronously the wrapper's Embed
		// loop cannot return. Terminate instead of leaving an invisible app.
		os.Exit(1)
	})
	b.ProcessFailedCallback = func(_ *edge.ICoreWebView2, a *edge.ICoreWebView2ProcessFailedEventArgs) {
		kind, err := a.GetProcessFailedKind()
		if err != nil {
			return
		}
		switch kind {
		case edge.COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED:
			if time.Since(b.lastCrash) > 30*time.Second {
				b.lastCrash = time.Now()
				b.Navigate(address)
				return
			}
			fallthrough
		case edge.COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED:
			postMessage.Call(hwnd, wmFailed, 0, 0)
		}
	}
	if !b.Embed(hwnd) {
		return errors.New("无法创建 WebView2 窗口")
	}

	if err := b.restrictNavigation(); err != nil {
		return err
	}

	prefs, err := b.GetSettings()
	if err != nil {
		return err
	}
	defer prefs.Release()
	// No host objects or JavaScript RPC. Only the token-authenticated HTTP
	// bridge may send commands to the outer window.
	if err = errors.Join(
		prefs.PutAreDevToolsEnabled(false),
		prefs.PutAreDefaultContextMenusEnabled(false),
		prefs.PutIsStatusBarEnabled(false),
		prefs.PutAreHostObjectsAllowed(false),
		prefs.PutIsWebMessageEnabled(false),
		prefs.PutIsZoomControlEnabled(false),
	); err != nil {
		return err
	}
	// Reload would drop the one-use URL fragment containing the bridge
	// credential, so disable F5 and other browser shortcuts.
	if p := prefs.GetICoreWebView2Settings3(); p != nil {
		p.Vtbl.PutAreBrowserAcceleratorKeysEnabled.Call(uintptr(unsafe.Pointer(p)), 0)
		p.Vtbl.Release.Call(uintptr(unsafe.Pointer(p)))
	}
	if p := prefs.GetICoreWebView2Settings4(); p != nil {
		_ = p.PutIsPasswordAutosaveEnabled(false)
		_ = p.PutIsGeneralAutofillEnabled(false)
		p.Vtbl.Release.Call(uintptr(unsafe.Pointer(p)))
	}
	if p := prefs.GetICoreWebView2Settings6(); p != nil {
		_ = p.PutIsSwipeNavigationEnabled(false)
		p.Vtbl.Release.Call(uintptr(unsafe.Pointer(p)))
	}
	if c := b.GetController().GetICoreWebView2Controller4(); c != nil {
		_ = c.PutAllowExternalDrop(false)
		c.Vtbl.Release.Call(uintptr(unsafe.Pointer(c)))
	}
	if c := b.GetController().GetICoreWebView2Controller3(); c != nil {
		// The wrapper defaults to fixed monitor scale. Restore native
		// WebView2 DPI changes while keeping client bounds in raw pixels.
		_ = c.PutShouldDetectMonitorScaleChanges(true)
		c.Vtbl.Release.Call(uintptr(unsafe.Pointer(c)))
	}
	b.SetBackgroundColour(19, 21, 28, 255)
	b.Resize()
	return b.Show()
}

func (b *browser) close() {
	b.ShuttingDown()
	const closeController = 24
	controller := b.GetController()
	vtbl := *(**[26]edge.ComProc)(unsafe.Pointer(controller))
	vtbl[closeController].Call(uintptr(unsafe.Pointer(controller)))
}

func (b *browser) focus() {
	// Activation can race a focus change to another window. A declined
	// MoveFocus in this case must not shut down an active voice session.
	_ = b.GetController().MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
}
