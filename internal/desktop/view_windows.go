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
	hwnd            uintptr
	full            fullscreen
	viewer          viewer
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
	return filterNavigation(a, func(raw string) bool {
		origin, err := trustedOrigin(raw)
		return err == nil && origin == b.origin
	})
}

func filterNavigation(a *navigationArgs, allowed func(string) bool) uintptr {
	const getURI, putCancel = 3, 8
	var uri *uint16
	hr, _, _ := a.vtbl[getURI].Call(uintptr(unsafe.Pointer(a)), uintptr(unsafe.Pointer(&uri)))
	defer windows.CoTaskMemFree(unsafe.Pointer(uri))
	if hr != 0 || !allowed(windows.UTF16PtrToString(uri)) {
		hr, _, _ = a.vtbl[putCancel].Call(uintptr(unsafe.Pointer(a)), 1)
		return hr
	}
	return 0
}

func (b *browser) newWindowRequested(a *popupArgs) uintptr {
	const getURI, getUserInitiated = 3, 8
	var uri *uint16
	var initiated int32
	ptr := uintptr(unsafe.Pointer(a))
	hr, _, _ := a.vtbl[getURI].Call(ptr, uintptr(unsafe.Pointer(&uri)))
	defer windows.CoTaskMemFree(unsafe.Pointer(uri))
	if hr == 0 && windows.UTF16PtrToString(uri) == b.origin+viewerPath {
		hr, _, _ = a.vtbl[getUserInitiated].Call(ptr, uintptr(unsafe.Pointer(&initiated)))
		if hr == 0 && initiated != 0 && b.viewer.open(b, a) {
			return 0
		}
	}
	return blockPopup(a)
}

func blockPopup(a *popupArgs) uintptr {
	const putHandled = 6
	hr, _, _ := a.vtbl[putHandled].Call(uintptr(unsafe.Pointer(a)), 1)
	return hr
}

func restrictNavigation(core *edge.ICoreWebView2, b interface {
	navigationSink
	popupSink
}) error {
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
	b.origin, b.hwnd = origin, hwnd
	b.Chromium = edge.NewChromium()
	b.DataPath = b.profile
	// Keep the default mic and camera prompts. Never grant these automatically.
	b.SetPermission(edge.CoreWebView2PermissionKindGeolocation, edge.CoreWebView2PermissionStateDeny)
	b.SetPermission(edge.CoreWebView2PermissionKindNotifications, edge.CoreWebView2PermissionStateDeny)
	b.SetErrorCallback(func(error) {
		Alert(Text("WebView2 无法运行。请更新 Microsoft Edge WebView2 运行时并重新启动织界。", "WebView2 could not start. Update the Microsoft Edge WebView2 Runtime and restart Weavora Lite."))
		// If environment creation failed asynchronously the wrapper's Embed
		// loop cannot return. Terminate instead of leaving an invisible app.
		os.Exit(1)
	})
	b.ContainsFullScreenElementChangedCallback = func(core *edge.ICoreWebView2, _ *edge.ICoreWebView2ContainsFullScreenElementChangedEventArgs) {
		postFullscreen(hwnd, core)
	}
	b.ProcessFailedCallback = func(_ *edge.ICoreWebView2, a *edge.ICoreWebView2ProcessFailedEventArgs) {
		kind, err := a.GetProcessFailedKind()
		if err != nil {
			return
		}
		switch kind {
		case edge.COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED:
			b.viewer.close()
			b.full.set(hwnd, false)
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
		return errors.New(Text("无法创建 WebView2 窗口", "Could not create the WebView2 window."))
	}

	core, err := b.GetController().GetCoreWebView2()
	if err != nil {
		return err
	}
	defer core.Release()
	if err := restrictNavigation(core, b); err != nil {
		return err
	}

	if err := configureView(core, b.GetController(), true); err != nil {
		return err
	}
	b.SetBackgroundColour(19, 21, 28, 255)
	b.Resize()
	return b.Show()
}

func configureView(core *edge.ICoreWebView2, controller *edge.ICoreWebView2Controller, allowDrop bool) error {
	prefs, err := core.GetSettings()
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
	if c := controller.GetICoreWebView2Controller4(); c != nil {
		// Only the room receives OS file drops. Navigation is still filtered,
		// and the app always asks for both sender and recipient approval.
		_ = c.PutAllowExternalDrop(allowDrop)
		c.Vtbl.Release.Call(uintptr(unsafe.Pointer(c)))
	}
	if c := controller.GetICoreWebView2Controller3(); c != nil {
		// The wrapper defaults to fixed monitor scale. Restore native
		// WebView2 DPI changes while keeping client bounds in raw pixels.
		_ = c.PutShouldDetectMonitorScaleChanges(true)
		c.Vtbl.Release.Call(uintptr(unsafe.Pointer(c)))
	}
	return nil
}

func (b *browser) close() {
	b.viewer.close()
	b.ShuttingDown()
	closeView(b.GetController())
}

func closeView(controller *edge.ICoreWebView2Controller) {
	const closeController = 24
	vtbl := *(**[26]edge.ComProc)(unsafe.Pointer(controller))
	vtbl[closeController].Call(uintptr(unsafe.Pointer(controller)))
}

func (b *browser) focus() {
	// Activation can race a focus change to another window. A declined
	// MoveFocus in this case must not shut down an active voice session.
	_ = b.GetController().MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
}
