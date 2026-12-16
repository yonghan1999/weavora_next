package desktop

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestDesktopLayout(t *testing.T) {
	if runtime.GOARCH != "amd64" {
		t.Skip("Windows x64 only")
	}
	if unsafe.Sizeof(windowClass{}) != 80 || unsafe.Sizeof(message{}) != 48 || unsafe.Sizeof(notifyIconData{}) != 976 {
		t.Fatal("layout does not match x64 WNDCLASSEXW, MSG and NOTIFYICONDATAW")
	}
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
	var escaped, received, acknowledged atomic.Bool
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
                    setTimeout(() => fetch("/desktop/close?events=" + closeEvents, {method:"POST"}), 100)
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
		// A second Alt+F4 during handoff should not start a second exit.
		hwnd := app.handle.Load()
		postMessage.Call(hwnd, wmClose, 0, 0)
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
	watchdog := time.AfterFunc(20*time.Second, func() { _ = app.execute(command{action: "close"}) })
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
}
