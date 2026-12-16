package desktop

import (
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
)

const (
	wmFullscreen     = 0x8006
	wmDisplayChange  = 0x007e
	overlappedWindow = 0x00cf0000
	styleIndex       = ^uintptr(15) // GWL_STYLE
)

type monitorInfo struct {
	Size          uint32
	Monitor, Work rect
	Flags         uint32
}

func displayFor(hwnd uintptr) (monitorInfo, bool) {
	monitor, _, _ := user.NewProc("MonitorFromWindow").Call(hwnd, 2)
	var m monitorInfo
	m.Size = uint32(unsafe.Sizeof(m))
	ok, _, _ := user.NewProc("GetMonitorInfoW").Call(monitor, uintptr(unsafe.Pointer(&m)))
	return m, ok != 0
}

type placement struct {
	Size, Flags, Show uint32
	Min, Max          point
	Normal            rect
}

type fullscreen struct {
	active bool
	before placement
	style  uintptr
}

// WebView2's DOM fullscreen changes the document, not its containing HWND.
// Defer native resizing until outside the COM callback. Always read a Win32
// BOOL into four bytes (the wrapper uses a one-byte Go bool).
func postFullscreen(hwnd uintptr, core *edge.ICoreWebView2) {
	const getContainsFullScreenElement = 54
	var enabled int32
	table := *(**[61]edge.ComProc)(unsafe.Pointer(core))
	hr, _, _ := table[getContainsFullScreenElement].Call(uintptr(unsafe.Pointer(core)), uintptr(unsafe.Pointer(&enabled)))
	if hr == 0 && hwnd != 0 {
		postMessage.Call(hwnd, wmFullscreen, uintptr(enabled), 0)
	}
}

func (f *fullscreen) set(hwnd uintptr, enabled bool) {
	if enabled == f.active {
		return
	}
	setStyle := user.NewProc("SetWindowLongPtrW")
	if !enabled {
		f.active = false
		setStyle.Call(hwnd, styleIndex, f.style)
		user.NewProc("SetWindowPlacement").Call(hwnd, uintptr(unsafe.Pointer(&f.before)))
		// Apply the restored non-client frame without overriding placement.
		user.NewProc("SetWindowPos").Call(hwnd, 0, 0, 0, 0, 0, 0x37)
		return
	}
	m, ok := displayFor(hwnd)
	if !ok {
		return
	}
	f.before.Size = uint32(unsafe.Sizeof(f.before))
	if ok, _, _ := user.NewProc("GetWindowPlacement").Call(hwnd, uintptr(unsafe.Pointer(&f.before))); ok == 0 {
		return
	}
	if f.before.Show == 3 { // SW_SHOWMAXIMIZED
		showWindow.Call(hwnd, 9)
	}
	f.style, _, _ = user.NewProc("GetWindowLongPtrW").Call(hwnd, styleIndex)
	f.active = true
	setStyle.Call(hwnd, styleIndex, (f.style&^overlappedWindow)|0x80000000) // WS_POPUP
	f.cover(hwnd, m.Monitor)
}

func (f *fullscreen) cover(hwnd uintptr, r rect) {
	// Use the entire monitor, including the taskbar area. No topmost flag:
	// players can switch back to the game without exiting fullscreen.
	if ok, _, _ := user.NewProc("SetWindowPos").Call(hwnd, 0, uintptr(r.Left), uintptr(r.Top),
		uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), 0x20); ok == 0 {
		f.set(hwnd, false)
	}
}

func (f *fullscreen) displayChanged(hwnd uintptr) {
	if f.active {
		if m, ok := displayFor(hwnd); ok {
			f.cover(hwnd, m.Monitor)
		}
	}
}
