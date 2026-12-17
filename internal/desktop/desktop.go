// Package desktop hosts the Weavora UI in the user's WebView2 runtime.
package desktop

import (
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
)

// Shell is mounted at /desktop/ behind the app's loopback, origin and token checks.
type Shell struct {
	window
	inviteMu sync.Mutex
	invite   string
}

func New() *Shell { return &Shell{} }

type options struct {
	Startup     *bool  `json:"startup"`
	Tray        bool   `json:"tray"`
	CloseToTray bool   `json:"closeToTray"`
	Language    string `json:"language"`
	PTT         string `json:"ptt"`
	Hotkeys     bool   `json:"hotkeys"`
}

type command struct {
	action  string
	hitTest uintptr
	options
}

var edges = map[string]uintptr{
	"w": 10, "e": 11, "n": 12, "nw": 13, "ne": 14,
	"s": 15, "sw": 16, "se": 17,
}

func (s *Shell) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, Text("仅接受 POST", "Only POST is allowed."), http.StatusMethodNotAllowed)
		return
	}
	cmd := command{action: strings.TrimPrefix(r.URL.Path, "/desktop/")}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	read := func(v any) bool {
		return decoder.Decode(v) == nil && decoder.Decode(new(any)) == io.EOF
	}
	switch cmd.action {
	case "invite":
		link := s.takeInvite()
		if link == "" {
			w.WriteHeader(http.StatusNoContent)
		} else {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(link)
		}
		return
	case "minimize", "maximize", "hide", "quit", "close":
	case "drag":
		cmd.hitTest = 2 // HTCAPTION
	case "resize":
		var resize struct {
			Edge string `json:"edge"`
		}
		if !read(&resize) || edges[resize.Edge] == 0 {
			http.Error(w, Text("无效的窗口边缘", "Invalid window edge."), http.StatusBadRequest)
			return
		}
		cmd.hitTest = edges[resize.Edge]
	case "settings":
		opts := &options{Hotkeys: true, CloseToTray: true}
		if !read(&opts) || opts == nil || opts.PTT != "" && virtualKey(opts.PTT) == 0 ||
			(opts.Language != "" && opts.Language != "zh-CN" && opts.Language != "en") {
			http.Error(w, Text("无效的快捷键或系统设置", "Invalid keyboard shortcut or system setting."), http.StatusBadRequest)
			return
		}
		cmd.options = *opts
	default:
		http.NotFound(w, r)
		return
	}
	if err := s.execute(cmd); err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Only a local HTTP document can use the desktop WebView. The port is part
// of the origin, so a different local process cannot receive a navigation.
func trustedOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err == nil && u.Scheme == "http" && u.Port() != "" && u.User == nil &&
		net.ParseIP(u.Hostname()).IsLoopback() {
		return "http://" + u.Host, nil
	}
	return "", errors.New(Text("桌面端仅接受本机地址", "The desktop client only accepts local addresses."))
}

func virtualKey(code string) uintptr {
	switch {
	case len(code) == 4 && strings.HasPrefix(code, "Key") && code[3] >= 'A' && code[3] <= 'Z':
		return uintptr(code[3])
	case len(code) == 6 && strings.HasPrefix(code, "Digit") && code[5] >= '0' && code[5] <= '9':
		return uintptr(code[5])
	case strings.HasPrefix(code, "F"):
		if n, err := strconv.Atoi(code[1:]); err == nil && n >= 1 && n <= 12 && strconv.Itoa(n) == code[1:] {
			return 0x70 + uintptr(n-1)
		}
	}
	return map[string]uintptr{
		"Space": 0x20, "CapsLock": 0x14, "Mouse4": 5, "Mouse5": 6,
		"ShiftLeft": 0xa0, "ShiftRight": 0xa1, "ControlLeft": 0xa2,
		"ControlRight": 0xa3, "AltLeft": 0xa4, "AltRight": 0xa5,
	}[code]
}
