// Weavora Lite serves embedded UI assets only on loopback. LAN rendezvous
// runs on a separate listener with no access to desktop or game commands.
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"weavora/internal/desktop"
	"weavora/internal/game"
	"weavora/internal/selfstun"
	"weavora/internal/signal"
)

//go:embed dist
var files embed.FS

// Keep the origin stable across launches for local device keys and preferences.
const address = "127.0.0.1:38261"

type localNetwork struct {
	mu   sync.Mutex
	lan  *signal.LAN
	ipv6 func(context.Context) string
}

func (n *localNetwork) reflectIPv6(w http.ResponseWriter, r *http.Request) {
	// The bridge sends {}. No caller-specified address, port or lifetime.
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 32))
	if value := strings.TrimSpace(string(body)); err != nil || r.URL.RawQuery != "" || (value != "" && value != "{}") {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	if n.ipv6 != nil {
		if url := n.ipv6(r.Context()); url != "" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]string{"url": url})
			return
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

func (n *localNetwork) stop() {
	if n.lan != nil {
		n.lan.Close()
		n.lan = nil
	}
}
func (n *localNetwork) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	n.mu.Lock()
	defer n.mu.Unlock()
	switch r.URL.Path {
	case "/lan/state":
		if n.lan == nil {
			l, err := signal.StartLAN()
			if err != nil {
				http.Error(w, "无法搜索附近的房间", 503)
				return
			}
			n.lan = l
		}
		warning := ""
		if n.lan.DiscoveryError() != nil {
			warning = "找不到附近的房间，请粘贴邀请加入"
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"local": n.lan.Local(), "addresses": n.lan.Addresses(), "rooms": n.lan.Rooms(), "warning": warning})
		return
	case "/lan/publish":
		var a struct{ Name, Invite string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&a) != nil {
			http.Error(w, "无效的房间信息", 400)
			return
		}
		if n.lan != nil {
			n.lan.Publish(a.Name, a.Invite)
		}
	case "/lan/stop":
		n.stop()
	default:
		http.NotFound(w, r)
		return
	}
	w.WriteHeader(204)
}

func bridge(key string, shell http.Handler, lan *localNetwork) http.Handler {
	// Some Windows installations associate .js with text/plain in the registry.
	mime.AddExtensionType(".js", "text/javascript")
	mime.AddExtensionType(".css", "text/css")
	mime.AddExtensionType(".wasm", "application/wasm")
	assets, _ := fs.Sub(files, "dist")
	public := http.FileServerFS(assets)
	mux := http.NewServeMux()
	mux.Handle("/desktop/", shell)
	mux.Handle("/lan/", lan)
	mux.HandleFunc("/network/ipv6", lan.reflectIPv6)
	mux.HandleFunc("/game", game.Bridge)
	mux.HandleFunc("/game/test", game.ProbeConnection)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss: http://*:*/v1/nodes https://*:*/v1/nodes https://*:*/v1/account/ https://*:*/v1/rooms/ https://*:*/v1/social/ http://*:*/v1/ip-test/ https://api.ipify.org https://api6.ipify.org; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Host != address {
			http.Error(w, "主机无效", 403)
			return
		}
		if r.Method == "GET" && r.URL.Path != "/game" && r.URL.Path != "/network/ipv6" {
			public.ServeHTTP(w, r)
			return
		}
		provided, expected := r.Header.Get("Authorization"), "Bearer "+key
		if r.URL.Path == "/game" && r.Method == "GET" {
			provided, expected = r.Header.Get("Sec-WebSocket-Protocol"), "wv-"+key
		} else if r.Method != "POST" || r.URL.Path == "/game" {
			http.Error(w, "请求无效", 405)
			return
		}
		if r.Header.Get("Origin") != "http://"+address || subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) != 1 {
			http.Error(w, "本机请求未通过验证", 403)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func run() error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	invite, err := desktop.LaunchInvite(os.Args[1:])
	if err != nil {
		return err
	}
	l, err := net.Listen("tcp4", address)
	if err != nil {
		// An unrelated process may own this port. Only forward via the
		// private, verified Windows channel, never to the HTTP listener.
		if invite != "" {
			if desktop.ForwardInvite(invite) {
				return nil
			}
			return errors.New(desktop.Text("无法将邀请交给已打开的织界。请在客户端中粘贴邀请链接。", "Could not pass the invitation to Weavora Lite. Paste the invitation link into the open client."))
		}
		return errors.New(desktop.Text("无法启动织界，请检查是否已在运行，或本机端口 38261 是否被占用。", "Weavora Lite could not start. Check whether it is already running or another app is using local port 38261."))
	}
	defer l.Close()
	var nonce [32]byte
	rand.Read(nonce[:])
	key := hex.EncodeToString(nonce[:])
	shell := desktop.New()
	stopInvites := shell.ListenInvites(invite)
	defer stopInvites()
	var ipv6 selfstun.Server
	defer ipv6.Close()
	lan := &localNetwork{ipv6: ipv6.URL}
	defer func() { lan.mu.Lock(); defer lan.mu.Unlock(); lan.stop() }()
	server := &http.Server{Handler: bridge(key, shell, lan), ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 8 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	defer server.Close()
	go server.Serve(l)
	return shell.Run("http://" + address + "/#native=" + key)
}
func main() {
	if game.RunHelper() {
		return
	}
	if err := run(); err != nil {
		desktop.Alert(err.Error())
	}
}
