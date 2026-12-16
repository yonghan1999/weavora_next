package desktop

import (
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/combridge"
	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

// A viewer is a regular top-level window with its own resize frame. It must
// use the opener's exact WebView2 environment so the page can display the
// already received track without a second room, local video server or token.
const viewerPath = "/screen.html"
const viewerClass = "WeavoraLiteScreen"

type viewer struct {
	instance   windows.Handle
	hwnd       uintptr
	url        string
	full       fullscreen
	controller *edge.ICoreWebView2Controller
	request    *viewerRequest
}

// ICoreWebView2Environment::CreateCoreWebView2Controller is asynchronous.
// Keep the popup request alive with its SDK deferral, never a nested message
// loop in a COM callback. An old completion cannot claim a newer viewer.
type viewerRequest struct {
	window   *viewer
	args     *popupArgs
	deferral *edge.ICoreWebView2Deferral
}

type controllerSink interface {
	created(uintptr, *edge.ICoreWebView2Controller) uintptr
}
type fullscreenSink interface {
	fullscreenChanged(*edge.ICoreWebView2) uintptr
}
type viewerCloseSink interface{ closeRequested() uintptr }

func init() {
	combridge.RegisterVTable[combridge.IUnknown, controllerSink](
		"{6c4819f3-c9b7-4260-8127-c9f5bde7f68c}",
		func(this, hr uintptr, c *edge.ICoreWebView2Controller) uintptr {
			return combridge.Resolve[controllerSink](this).created(hr, c)
		})
	combridge.RegisterVTable[combridge.IUnknown, fullscreenSink](
		"{e45d98b1-afef-45be-8baf-6c7728867f73}",
		func(this uintptr, core *edge.ICoreWebView2, _ uintptr) uintptr {
			return combridge.Resolve[fullscreenSink](this).fullscreenChanged(core)
		})
	combridge.RegisterVTable[combridge.IUnknown, viewerCloseSink](
		"{5c19e9e0-092f-486b-affa-ca8231913039}",
		func(this, _, _ uintptr) uintptr {
			return combridge.Resolve[viewerCloseSink](this).closeRequested()
		})
}

func (v *viewer) register() bool {
	if v.instance != 0 {
		return true
	}
	var instance windows.Handle
	if windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance) != nil {
		return false
	}
	cursor, _, _ := user.NewProc("LoadCursorW").Call(0, 32512)
	icon, _, _ := user.NewProc("LoadIconW").Call(uintptr(instance), 1)
	wc := windowClass{
		Size: uint32(unsafe.Sizeof(windowClass{})), Proc: windows.NewCallback(v.wndProc),
		Instance: instance, Cursor: cursor, Icon: icon, SmallIcon: icon, Name: utf(viewerClass),
	}
	if ok, _, _ := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&wc))); ok == 0 {
		return false
	}
	v.instance = instance
	return true
}

func (v *viewer) open(b *browser, args *popupArgs) bool {
	if v.hwnd != 0 || v.request != nil || !v.register() {
		return false
	}
	m, ok := displayFor(b.hwnd)
	if !ok {
		return false
	}
	dpi := uintptr(96)
	if getDPI.Find() == nil {
		dpi, _, _ = getDPI.Call(b.hwnd)
	}
	work := m.Work
	width := min(int32(1120*dpi/96), work.Right-work.Left)
	height := min(int32(720*dpi/96), work.Bottom-work.Top)
	x, y := (work.Left+work.Right-width)/2, (work.Top+work.Bottom-height)/2
	hwnd, _, _ := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(utf(viewerClass))),
		uintptr(unsafe.Pointer(utf(Text("织界 Lite · 共享画面", "Weavora Lite · Screen viewer")))), overlappedWindow, uintptr(x), uintptr(y),
		uintptr(width), uintptr(height), 0, 0, uintptr(v.instance), 0)
	if hwnd == 0 {
		return false
	}
	v.hwnd, v.url = hwnd, b.origin+viewerPath
	const addRef, getDeferral, createController = 1, 9, 3
	req := &viewerRequest{window: v, args: args}
	hr, _, _ := args.vtbl[getDeferral].Call(uintptr(unsafe.Pointer(args)), uintptr(unsafe.Pointer(&req.deferral)))
	if hr != 0 || req.deferral == nil {
		v.close()
		return false
	}
	args.vtbl[addRef].Call(uintptr(unsafe.Pointer(args)))
	v.request = req
	completed := combridge.New[controllerSink](req)
	defer completed.Close()
	env := b.Environment()
	table := *(**[8]edge.ComProc)(unsafe.Pointer(env))
	hr, _, _ = table[createController].Call(uintptr(unsafe.Pointer(env)), hwnd, completed.Ref())
	if hr != 0 {
		v.close()
	}
	return true
}

func (r *viewerRequest) finish(accepted bool) {
	if r.window.request != r {
		return
	}
	r.window.request = nil
	if !accepted {
		blockPopup(r.args)
	}
	_ = r.deferral.Complete()
	// go-webview2 v1.0.23's deferral.Release calls AddRef. Use the native
	// IUnknown::Release slot for both references held across the callback.
	r.deferral.Vtbl.Release.Call(uintptr(unsafe.Pointer(r.deferral)))
	r.args.vtbl[2].Call(uintptr(unsafe.Pointer(r.args)))
}

func (r *viewerRequest) created(hr uintptr, controller *edge.ICoreWebView2Controller) uintptr {
	v := r.window
	if v.request != r || v.hwnd == 0 {
		if controller != nil {
			closeView(controller)
		}
		return 0
	}
	if hr != 0 || controller == nil {
		v.close()
		return 0
	}
	controller.AddRef()
	v.controller = controller
	core, err := controller.GetCoreWebView2()
	if err != nil {
		v.close()
		return 0
	}
	defer core.Release()
	if configureView(core, controller, false) != nil || restrictNavigation(core, v) != nil || !v.bind(core) {
		v.close()
		return 0
	}
	const putNewWindow = 4
	hr, _, _ = r.args.vtbl[putNewWindow].Call(uintptr(unsafe.Pointer(r.args)), uintptr(unsafe.Pointer(core)))
	if hr != 0 {
		v.close()
		return 0
	}
	r.finish(true)
	v.resize()
	_ = controller.PutIsVisible(true)
	showWindow.Call(v.hwnd, 5)
	foreground.Call(v.hwnd)
	return 0
}

func (v *viewer) bind(core *edge.ICoreWebView2) bool {
	f := combridge.New[fullscreenSink](v)
	defer f.Close()
	c := combridge.New[viewerCloseSink](v)
	defer c.Close()
	const addFullscreenChanged, addCloseRequested = 52, 59
	table := *(**[61]edge.ComProc)(unsafe.Pointer(core))
	var token int64
	hr, _, _ := table[addFullscreenChanged].Call(uintptr(unsafe.Pointer(core)), f.Ref(), uintptr(unsafe.Pointer(&token)))
	if hr != 0 {
		return false
	}
	hr, _, _ = table[addCloseRequested].Call(uintptr(unsafe.Pointer(core)), c.Ref(), uintptr(unsafe.Pointer(&token)))
	return hr == 0
}

func (v *viewer) navigationStarting(a *navigationArgs) uintptr {
	return filterNavigation(a, func(url string) bool { return url == v.url })
}

func (*viewer) newWindowRequested(a *popupArgs) uintptr { return blockPopup(a) }

func (v *viewer) fullscreenChanged(core *edge.ICoreWebView2) uintptr {
	postFullscreen(v.hwnd, core)
	return 0
}

func (v *viewer) closeRequested() uintptr {
	if v.hwnd != 0 {
		postMessage.Call(v.hwnd, wmClose, 0, 0)
	}
	return 0
}

func (v *viewer) resize() {
	if v.controller == nil {
		return
	}
	// GetBounds supplies the wrapper's internal RECT type.
	r, err := v.controller.GetBounds()
	if err != nil {
		return
	}
	if ok, _, _ := user.NewProc("GetClientRect").Call(v.hwnd, uintptr(unsafe.Pointer(r))); ok != 0 {
		_ = v.controller.PutBounds(*r)
	}
}

func (v *viewer) close() {
	if v.hwnd != 0 {
		destroyWindow.Call(v.hwnd)
	}
}

func (v *viewer) wndProc(hwnd, msg, wp, lp uintptr) uintptr {
	if hwnd == v.hwnd {
		switch msg {
		case wmDestroy:
			v.hwnd = 0
			v.full = fullscreen{}
			if v.request != nil {
				v.request.finish(false)
			}
			if c := v.controller; c != nil {
				v.controller = nil
				closeView(c)
				c.Release()
			}
			// Only the primary window owns the application's message loop.
			return 0
		case wmSize:
			if wp != 1 {
				v.resize()
			}
			return 0
		case wmMove:
			if v.controller != nil {
				_ = v.controller.NotifyParentWindowPositionChanged()
			}
		case wmSetFocus:
			if v.controller != nil {
				_ = v.controller.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
			}
			return 0
		case wmDPIChanged:
			var r rect
			moveMemory.Call(uintptr(unsafe.Pointer(&r)), lp, unsafe.Sizeof(r))
			user.NewProc("SetWindowPos").Call(hwnd, 0, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 0x14)
			v.full.displayChanged(hwnd)
			return 0
		case wmDisplayChange:
			v.full.displayChanged(hwnd)
		case wmFullscreen:
			v.full.set(hwnd, wp != 0)
			return 0
		}
	}
	r, _, _ := defWindowProc.Call(hwnd, msg, wp, lp)
	return r
}
