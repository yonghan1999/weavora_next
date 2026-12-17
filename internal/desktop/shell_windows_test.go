package desktop

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

func TestDesktopLayout(t *testing.T) {
	if runtime.GOARCH != "amd64" {
		t.Skip("Windows x64 only")
	}
	if unsafe.Sizeof(placement{}) != 44 || unsafe.Sizeof(monitorInfo{}) != 40 {
		t.Fatal("layout does not match WINDOWPLACEMENT or MONITORINFO")
	}
	if unsafe.Sizeof(windowClass{}) != 80 || unsafe.Sizeof(message{}) != 48 || unsafe.Sizeof(notifyIconData{}) != 976 {
		t.Fatal("layout does not match x64 WNDCLASSEXW, MSG and NOTIFYICONDATAW")
	}
}

// Exercise the Win32 close paths with a message-only window. Shell_NotifyIcon
// is stubbed so a headless runner does not need Explorer or show a balloon.
func TestTrayWindowLifecycle(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const messageOnly = ^uintptr(2)
	hwnd, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(utf("STATIC"))),
		0, 0, 0, 0, 0, 0, messageOnly, 0, 0, 0)
	if hwnd == 0 {
		t.Fatal(err)
	}
	defer destroyWindow.Call(hwnd)
	original := notifyIcon
	defer func() { notifyIcon = original }()
	icon, available, hints := false, true, 0
	notifyIcon = func(op uintptr, data *notifyIconData) bool {
		if data.HWND != hwnd || data.Callback != wmTray || data.ID != 1 {
			t.Fatal("wrong tray callback")
		}
		if op == notifyAdd {
			icon = available
		}
		if data.Flags&0x10 != 0 {
			hints++
			if !icon || data.InfoFlags != 0x10 || windows.UTF16ToString(data.Info[:]) == "" {
				t.Fatal("invalid tray hint")
			}
		}
		return icon
	}
	w := &window{ready: true, closeToTray: true, trayRestart: 0xc001}
	w.browser.Chromium = &edge.Chromium{}
	check := func(action string) {
		t.Helper()
		if err := w.act(hwnd, command{action: action}); err != nil {
			t.Fatal(err)
		}
	}
	finishPending := func() bool {
		var m message
		ok, _, _ := user.NewProc("PeekMessageW").Call(uintptr(unsafe.Pointer(&m)), hwnd, wmFinishClose, wmFinishClose, 1)
		return ok != 0
	}
	w.wndProc(hwnd, wmClose, 0, 0)
	if w.closing || !icon || !w.hasIcon || hints != 1 {
		t.Fatal("Alt+F4 did not minimize to tray")
	}
	w.wndProc(hwnd, wmRestoreWindow, 0, 0)
	check("hide")
	check("close")
	if w.closing || finishPending() || hints != 1 {
		t.Fatal("hiding requested shutdown or repeated the hint")
	}
	icon = false
	w.wndProc(hwnd, w.trayRestart, 0, 0)
	if !icon || !w.hasIcon {
		t.Fatal("lost the icon when Explorer restarted")
	}
	icon, available = false, false
	check("hide")
	if w.closing || w.hasIcon || hints != 1 {
		t.Fatal("no taskbar fallback when Explorer is down")
	}
	icon, available = false, true
	w.wndProc(hwnd, wmSize, 1, 0)
	if icon {
		t.Fatal("minimizing to the taskbar used close-to-tray preference")
	}
	w.tray = true
	w.wndProc(hwnd, wmSize, 1, 0)
	if !icon || w.closing {
		t.Fatal("separate minimize-to-tray preference ignored")
	}
	w.wndProc(hwnd, wmRequestQuit, 0, 0)
	w.wndProc(hwnd, wmClose, 0, 0)
	check("hide")
	if !w.closing || finishPending() {
		t.Fatal("quit did not wait for handoff")
	}
	check("close")
	if !finishPending() {
		t.Fatal("explicit quit was redirected to the tray")
	}
	for _, path := range []string{"opt-out", "settings", "system menu"} {
		w.closing = false
		switch path {
		case "opt-out":
			w.closeToTray = false
			w.wndProc(hwnd, wmClose, 0, 0)
		case "settings":
			w.closeToTray = true
			check("quit")
		case "system menu":
			w.wndProc(hwnd, wmSysCommand, systemQuit, 0)
		}
		if !w.closing || finishPending() {
			t.Fatalf("%s bypassed handoff", path)
		}
	}
	w.language = "zh-CN"
	zh := w.iconData(hwnd)
	w.language = "en"
	en := w.iconData(hwnd)
	if windows.UTF16ToString(zh.Tip[:]) != "织界 Lite" || windows.UTF16ToString(en.Tip[:]) != "Weavora Lite" {
		t.Fatal("tray labels did not follow the app language")
	}
}

// Exercise the actual COM slots on Windows without loading WebView2 or
// creating a visible window. A cancelled request may complete during teardown.
func TestViewerCancelsPendingPopupOnce(t *testing.T) {
	var events []string
	record := func(event string) edge.ComProc {
		return edge.NewComProc(func(_ uintptr) uintptr {
			events = append(events, event)
			return 0
		})
	}
	args := &popupArgs{vtbl: new([11]edge.ComProc)}
	args.vtbl[6] = edge.NewComProc(func(_, handled uintptr) uintptr {
		if handled == 1 {
			events = append(events, "blocked")
		}
		return 0
	})
	args.vtbl[2] = record("args released")
	deferral := &edge.ICoreWebView2Deferral{Vtbl: &edge.ICoreWebView2DeferralVtbl{}}
	deferral.Vtbl.Complete = record("completed")
	deferral.Vtbl.AddRef = record("unexpected AddRef")
	deferral.Vtbl.Release = record("deferral released")
	v := &viewer{hwnd: 1, full: fullscreen{active: true}}
	old := &viewerRequest{window: v, args: args, deferral: deferral}
	v.request = old
	v.wndProc(v.hwnd, wmDestroy, 0, 0)
	if v.hwnd != 0 || v.request != nil || v.full.active {
		t.Fatal("viewer state survived destruction")
	}
	next := &viewerRequest{window: v}
	v.request = next
	old.finish(false)
	// A controller supplied to a stale completion is borrowed. Close only
	// that controller, without releasing or replacing the new request.
	table := new([26]edge.ComProc)
	table[24] = record("stale controller closed")
	table[2] = record("unexpected controller release")
	old.created(0, (*edge.ICoreWebView2Controller)(unsafe.Pointer(&table)))
	want := []string{"blocked", "completed", "deferral released", "args released", "stale controller closed"}
	if v.request != next || !slices.Equal(events, want) {
		t.Fatalf("unexpected popup cleanup: %v", events)
	}
}

// An HWND_MESSAGE receives posted callbacks on this thread without opening
// a window on an interactive desktop or changing the foreground application.
func TestViewerDefersFullscreenAndClose(t *testing.T) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const messageOnly = ^uintptr(2) // HWND_MESSAGE
	hwnd, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(utf("STATIC"))),
		0, 0, 0, 0, 0, 0, messageOnly, 0, 0, 0)
	if hwnd == 0 {
		t.Fatal(err)
	}
	defer destroyWindow.Call(hwnd)
	v := &viewer{hwnd: hwnd}
	var enabled int32
	table := new([61]edge.ComProc)
	table[54] = edge.NewComProc(func(_ uintptr, out *int32) uintptr {
		*out = enabled
		return 0
	})
	core := (*edge.ICoreWebView2)(unsafe.Pointer(&table))
	check := func(msg, wp uintptr) {
		t.Helper()
		var received message
		ok, _, _ := user.NewProc("PeekMessageW").Call(uintptr(unsafe.Pointer(&received)), hwnd, msg, msg, 1)
		if ok == 0 || received.HWND != hwnd || received.WParam != wp || v.hwnd != hwnd || v.full.active {
			t.Fatalf("expected deferred message %#x, got %+v", msg, received)
		}
	}
	enabled = 1
	v.fullscreenChanged(core)
	check(wmFullscreen, 1)
	enabled = 0
	v.fullscreenChanged(core)
	check(wmFullscreen, 0)
	v.closeRequested()
	check(wmClose, 0)
}

// Run locally in a Windows desktop session with WEAVORA_DESKTOP_TEST=1.
func TestDesktopWebView2(t *testing.T) {
	if os.Getenv("WEAVORA_DESKTOP_TEST") != "1" {
		t.Skip("requires interactive Windows")
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err != nil && err != windows.Errno(1) {
		t.Fatal(err)
	}
	defer windows.CoUninitialize()
	app := New()
	app.browser.profile = filepath.Join(os.TempDir(), "WeavoraLite-WebView2-test")
	var escaped, received, acknowledged, backgrounded atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		escaped.Store(true)
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<!doctype html><script>
            addEventListener('weavora-hotkey', e => {
                if (e.detail === "mute") {
                    location.assign(%q)
                    setTimeout(() => fetch("/done", { method: "POST" }), 600)
                }
            })
            let closeEvents = 0
            addEventListener('weavora-close', () => {
                if (++closeEvents === 1) {
                    // Simulate a room handoff that uses the full three-second
                    // wait, followed by a short temporary sign-out.
                    setTimeout(() => fetch("/desktop/close?events=" + closeEvents, {method:"POST"}), 3500)
                }
            })
            fetch("/start", {method: "POST"})
        </script>`, other.URL)
	})
	mux.HandleFunc("POST /start", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "http://"+r.Host {
			w.WriteHeader(403)
			return
		}
		// Test only the native-to-page event here, no global shortcut or
		// change to the current user's keyboard settings is needed.
		hwnd := app.handle.Load()
		if hwnd != 0 {
			// Hiding must not destroy the WebView, even before the page has
			// sent settings. If the tray is missing, expect a taskbar button.
			if err := app.execute(command{action: "hide"}); err == nil {
				visible, _, _ := user.NewProc("IsWindowVisible").Call(hwnd)
				iconic, _, _ := user.NewProc("IsIconic").Call(hwnd)
				backgrounded.Store(visible == 0 || iconic != 0)
			}
			postMessage.Call(hwnd, wmRestoreWindow, 0, 0)
			postMessage.Call(hwnd, wmHotkey, 1, 0)
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /done", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "http://"+r.Host {
			w.WriteHeader(403)
			return
		}
		received.Store(true)
		// A second exit or an Alt+F4 during handoff must not interrupt it.
		hwnd := app.handle.Load()
		postMessage.Call(hwnd, wmRequestQuit, 0, 0)
		postMessage.Call(hwnd, wmRequestQuit, 0, 0)
		postMessage.Call(hwnd, wmClose, 0, 0)
		w.WriteHeader(204)
	})
	mux.HandleFunc("POST /desktop/close", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "http://"+r.Host {
			w.WriteHeader(403)
			return
		}
		acknowledged.Store(r.URL.Query().Get("events") == "1")
		app.ServeHTTP(w, r)
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	app.shortcuts = true
	watchdog := time.AfterFunc(20*time.Second, func() { _ = app.execute(command{action: "quit"}) })
	defer watchdog.Stop()
	if err := app.Run(server.URL); err != nil {
		t.Fatal(err)
	}
	if escaped.Load() || !received.Load() {
		t.Fatal("unexpected navigation or WebView failed to acknowledge the hotkey")
	}
	if !acknowledged.Load() {
		t.Fatal("WebView did not acknowledge exactly one native close request")
	}
	if !backgrounded.Load() {
		t.Fatal("could not hide the main window or minimize to the taskbar")
	}
}
