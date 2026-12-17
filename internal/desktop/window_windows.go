package desktop

import (
	"errors"
	"fmt"
	"runtime"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

const (
	wmDestroy       = 0x0002
	wmMove          = 0x0003
	wmSize          = 0x0005
	wmSetFocus      = 0x0007
	wmClose         = 0x0010
	wmGetMinMaxInfo = 0x0024
	wmNCCalcSize    = 0x0083
	wmNCLButtonDown = 0x00a1
	wmSysCommand    = 0x0112
	systemQuit      = 0x7010 // below 0xf000, with low 4 bits reserved by Windows
	wmTimer         = 0x0113
	wmHotkey        = 0x0312
	wmDPIChanged    = 0x02e0
	wmExecute       = 0x8001
	wmTray          = 0x8002
	wmFailed        = 0x8003
	wmInvite        = 0x8004
	wmFinishClose   = 0x8005
	wmRestoreWindow = 0x8007
	wmRequestQuit   = 0x8008
	closeTimer      = 2 // timer 1 polls the push-to-talk key
	// Room handoff may wait 3s, followed by up to 1.2s for temporary sign-out.
	// Allow the renderer time to deliver its acknowledgement even on a slow link.
	closeDeadline = 6 * time.Second
)

var (
	title         = Text("织界 Lite", "Weavora Lite")
	user          = windows.NewLazySystemDLL("user32.dll")
	postMessage   = user.NewProc("PostMessageW")
	showWindow    = user.NewProc("ShowWindow")
	defWindowProc = user.NewProc("DefWindowProcW")
	getDPI        = user.NewProc("GetDpiForWindow")
	isZoomed      = user.NewProc("IsZoomed")
	destroyWindow = user.NewProc("DestroyWindow")
	foreground    = user.NewProc("SetForegroundWindow")
	getKey        = user.NewProc("GetAsyncKeyState")
	// LPARAM may also be a packed integer. Keep it a uintptr on the Go
	// stack, and only copy structs for messages with a documented pointer.
	moveMemory = windows.NewLazySystemDLL("kernel32.dll").NewProc("RtlMoveMemory")
)

type point struct{ X, Y int32 }
type rect struct{ Left, Top, Right, Bottom int32 }
type message struct {
	HWND           uintptr
	Message        uint32
	WParam, LParam uintptr
	Time           uint32
	Point          point
	Private        uint32
}
type windowClass struct {
	Size, Style              uint32
	Proc                     uintptr
	ClassExtra, WindowExtra  int32
	Instance                 windows.Handle
	Icon, Cursor, Background uintptr
	Menu, Name               *uint16
	SmallIcon                uintptr
}

type task struct {
	cmd    command
	result chan error
}

type window struct {
	// The HTTP server may run on other threads. Only expose the handle
	// after the WebView and the command queue are both ready.
	handle                     atomic.Uintptr
	pending                    chan task
	browser                    browser
	icon, trayRestart          uintptr
	ready, tray, hasIcon       bool
	closeToTray, trayHintShown bool
	language                   string
	closing                    bool
	ptt                        uintptr
	speaking, shortcuts        bool
}

func utf(s string) *uint16 { p, _ := windows.UTF16PtrFromString(s); return p }

// Alert reports a startup error when the desktop has no console.
func Alert(text string) {
	_, _ = windows.MessageBox(0, utf(text), utf(title), windows.MB_OK|windows.MB_ICONERROR)
}

// Run must be called on the main goroutine. The Edge binding initializes
// the single-threaded COM apartment during package initialization.
func (w *window) Run(address string) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	origin, err := trustedOrigin(address)
	if err != nil {
		return err
	}
	if version, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString(""); err != nil || version == "" {
		return errors.New(Text("无法找到 Microsoft Edge WebView2。请从微软官网安装 Evergreen WebView2 运行时后重试。", "Microsoft Edge WebView2 is missing. Install the Evergreen WebView2 Runtime from Microsoft and try again."))
	}
	if dpi := user.NewProc("SetThreadDpiAwarenessContext"); dpi.Find() == nil {
		dpi.Call(^uintptr(3)) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
	}

	w.pending = make(chan task, 16)
	hwnd, err := w.create()
	if err != nil {
		return fmt.Errorf(Text("无法创建桌面窗口。%w", "Could not create the desktop window. %w"), err)
	}
	if err := w.browser.init(hwnd, address, origin); err != nil {
		destroyWindow.Call(hwnd)
		return fmt.Errorf(Text("初始化桌面窗口失败，请更新 WebView2 运行时。%w", "Could not initialize the desktop window. Update the WebView2 Runtime. %w"), err)
	}
	// Alt+F4 can arrive before the page has loaded its saved preferences.
	w.closeToTray = true
	w.ready = true
	w.handle.Store(hwnd)
	w.trayRestart, _, _ = user.NewProc("RegisterWindowMessageW").Call(uintptr(unsafe.Pointer(utf("TaskbarCreated"))))
	w.hasIcon = w.notify(hwnd, notifyAdd)
	w.updateSystemMenu(hwnd)
	w.browser.Navigate(address)
	showWindow.Call(hwnd, 5)
	foreground.Call(hwnd)

	get := user.NewProc("GetMessageW")
	translate := user.NewProc("TranslateMessage")
	dispatch := user.NewProc("DispatchMessageW")
	var msg message
	for {
		r, _, err := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) == -1 {
			destroyWindow.Call(hwnd)
			return err
		}
		if r == 0 {
			return nil
		}
		translate.Call(uintptr(unsafe.Pointer(&msg)))
		dispatch.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

func (w *window) create() (uintptr, error) {
	var instance windows.Handle
	if err := windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, nil, &instance); err != nil {
		return 0, err
	}
	loadIcon := user.NewProc("LoadIconW")
	w.icon, _, _ = loadIcon.Call(uintptr(instance), 1)
	if w.icon == 0 {
		w.icon, _, _ = loadIcon.Call(0, 32512)
	}
	cursor, _, _ := user.NewProc("LoadCursorW").Call(0, 32512)
	class := windowClass{
		Size:     uint32(unsafe.Sizeof(windowClass{})),
		Proc:     windows.NewCallback(w.wndProc),
		Instance: instance,
		Icon:     w.icon, SmallIcon: w.icon, Cursor: cursor,
		Name: utf("WeavoraLiteWindow"),
	}
	if ok, _, err := user.NewProc("RegisterClassExW").Call(uintptr(unsafe.Pointer(&class))); ok == 0 {
		return 0, err
	}
	var work rect
	if ok, _, err := user.NewProc("SystemParametersInfoW").Call(0x30, 0, uintptr(unsafe.Pointer(&work)), 0); ok == 0 {
		return 0, err
	}
	dpi := uintptr(96)
	if get := user.NewProc("GetDpiForSystem"); get.Find() == nil {
		dpi, _, _ = get.Call()
	}
	width := min(int32(960*dpi/96), work.Right-work.Left)
	height := min(int32(640*dpi/96), work.Bottom-work.Top)
	x, y := (work.Left+work.Right-width)/2, (work.Top+work.Bottom-height)/2
	// Keep native snapping, system menu and resizing. WM_NCCALCSIZE gives
	// the client area the title bar too, so the UI can draw it itself.
	hwnd, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class.Name)),
		uintptr(unsafe.Pointer(utf(title))), overlappedWindow, uintptr(x), uintptr(y),
		uintptr(width), uintptr(height), 0, 0, uintptr(instance), 0)
	if hwnd == 0 {
		return 0, err
	}
	// Recalculate the frame once after creation, before embedding WebView2.
	const frameChanged = 0x20 | 0x10 | 0x04 | 0x02 | 0x01
	user.NewProc("SetWindowPos").Call(hwnd, 0, 0, 0, 0, 0, frameChanged)
	return hwnd, nil
}

func (w *window) wndProc(hwnd, msg, wp, lp uintptr) uintptr {
	switch msg {
	case wmFullscreen:
		w.browser.full.set(hwnd, wp != 0)
		return 0
	case wmDisplayChange:
		w.browser.full.displayChanged(hwnd)
	case wmNCCalcSize:
		if wp != 0 && !w.browser.full.active {
			if maximized, _, _ := isZoomed.Call(hwnd); maximized != 0 {
				// WM_NCCALCSIZE's first RECT is the proposed window bounds.
				// Keep content out of the invisible frame and taskbar.
				if m, ok := displayFor(hwnd); ok {
					moveMemory.Call(lp, uintptr(unsafe.Pointer(&m.Work)), unsafe.Sizeof(m.Work))
				}
			}
		}
		return 0
	case wmGetMinMaxInfo:
		if w.browser.full.active {
			return 0
		}
		dpi := uintptr(96)
		if getDPI.Find() == nil {
			dpi, _, _ = getDPI.Call(hwnd)
		}
		// MINMAXINFO.ptMinTrackSize
		minSize := point{int32(760 * dpi / 96), int32(520 * dpi / 96)}
		moveMemory.Call(lp+3*unsafe.Sizeof(point{}), uintptr(unsafe.Pointer(&minSize)), unsafe.Sizeof(minSize))
		return 0
	case wmDPIChanged:
		var r rect
		moveMemory.Call(uintptr(unsafe.Pointer(&r)), lp, unsafe.Sizeof(r))
		user.NewProc("SetWindowPos").Call(hwnd, 0, uintptr(r.Left), uintptr(r.Top),
			uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 0x14)
		w.browser.full.displayChanged(hwnd)
		return 0
	case wmSysCommand:
		if wp&0xfff0 == systemQuit {
			w.requestQuit(hwnd)
			return 0
		}
	case wmClose:
		if !w.ready || w.closing {
			return 0
		}
		if w.closeToTray {
			w.hideToTray(hwnd)
		} else {
			w.requestQuit(hwnd)
		}
		return 0
	case wmRequestQuit:
		w.requestQuit(hwnd)
		return 0
	case wmFinishClose:
		if w.ready && w.closing {
			destroyWindow.Call(hwnd)
		}
		return 0
	case wmDestroy:
		w.handle.Store(0)
		if w.ready {
			w.ready = false
			if w.hasIcon {
				w.notify(hwnd, notifyRemove)
			}
			w.unregister(hwnd)
			w.browser.close()
		}
		user.NewProc("PostQuitMessage").Call(0)
		return 0
	}
	if w.ready {
		switch msg {
		case wmExecute:
			select {
			case next := <-w.pending:
				next.result <- w.act(hwnd, next.cmd)
			default:
			}
			return 0
		case wmSize:
			if wp == 1 { // SIZE_MINIMIZED
				if !w.closing && w.tray && w.ensureIcon(hwnd) {
					showWindow.Call(hwnd, 0)
				}
			} else {
				w.browser.Resize()
			}
			return 0
		case wmMove:
			_ = w.browser.NotifyParentWindowPositionChanged()
		case wmSetFocus:
			w.browser.focus()
			return 0
		case wmTray:
			if !w.closing {
				w.trayMenu(hwnd, lp)
			}
			return 0
		case wmRestoreWindow, wmInvite:
			if w.closing {
				return 0
			}
			w.show(hwnd)
			if msg == wmRestoreWindow {
				return 0
			}
			// No untrusted data is ever inserted in a script. The page reads
			// the pending invitation via the authenticated desktop bridge.
			w.browser.Eval("window.dispatchEvent(new Event('weavora-invite'))")
			return 0
		case wmHotkey:
			if w.shortcuts && wp == 1 {
				w.emit("mute")
			}
			if w.shortcuts && wp == 2 {
				w.emit("deafen")
			}
			return 0
		case wmTimer:
			if wp == closeTimer && w.closing {
				// The page may still be loading or its renderer may have hung.
				destroyWindow.Call(hwnd)
			} else if wp == 1 && w.ptt != 0 {
				w.pollPTT()
			}
			return 0
		case wmFailed:
			Alert(Text("窗口异常退出，请重新启动织界。", "The window closed unexpectedly. Restart Weavora Lite."))
			destroyWindow.Call(hwnd)
			return 0
		case w.trayRestart:
			if msg != 0 && !w.closing {
				// Explorer may have been restarted or only changed its DPI.
				if !w.ensureIcon(hwnd) {
					if visible, _, _ := user.NewProc("IsWindowVisible").Call(hwnd); visible == 0 {
						showWindow.Call(hwnd, 9)
					}
				}
			}
		}
	}
	r, _, _ := defWindowProc.Call(hwnd, msg, wp, lp)
	return r
}

// Only an explicit exit (or an opted-out WM_CLOSE) can start the handoff.
// Keep the message pump alive until the page acknowledges via /desktop/close.
func (w *window) requestQuit(hwnd uintptr) {
	if !w.ready || w.closing {
		return
	}
	w.closing = true
	if ok, _, _ := user.NewProc("SetTimer").Call(hwnd, closeTimer, uintptr(closeDeadline.Milliseconds()), 0); ok == 0 {
		destroyWindow.Call(hwnd)
		return
	}
	w.browser.Eval("window.dispatchEvent(new Event('weavora-close'))")
}

func (w *window) execute(cmd command) error {
	hwnd := w.handle.Load()
	if hwnd == 0 {
		return errors.New(Text("窗口尚未就绪", "The window is not ready."))
	}
	job := task{cmd: cmd, result: make(chan error, 1)}
	select {
	case w.pending <- job:
		postMessage.Call(hwnd, wmExecute, 0, 0)
	default:
		return errors.New(Text("窗口繁忙", "The window is busy."))
	}
	select {
	case err := <-job.result:
		return err
	case <-time.After(3 * time.Second):
		return errors.New(Text("窗口未响应", "The window is not responding."))
	}
}

func (w *window) act(hwnd uintptr, cmd command) error {
	switch cmd.action {
	case "minimize":
		showWindow.Call(hwnd, 6)
	case "maximize":
		if maximized, _, _ := isZoomed.Call(hwnd); maximized == 0 {
			showWindow.Call(hwnd, 3)
		} else {
			showWindow.Call(hwnd, 9)
		}
	case "hide":
		if !w.closing {
			w.hideToTray(hwnd)
		}
	case "quit":
		w.requestQuit(hwnd)
	case "close":
		if w.closing {
			postMessage.Call(hwnd, wmFinishClose, 0, 0)
		}
	case "drag", "resize":
		// A click may already have been released while the HTTP request
		// was in flight. Only enter the modal drag loop while held.
		if state, _, _ := getKey.Call(1); state&0x8000 != 0 {
			var p point
			user.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&p)))
			user.NewProc("ReleaseCapture").Call()
			xy := uintptr(uint16(p.X)) | uintptr(uint16(p.Y))<<16
			postMessage.Call(hwnd, wmNCLButtonDown, cmd.hitTest, xy)
		}
	case "settings":
		return w.configure(hwnd, cmd.options)
	}
	return nil
}
