package game

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

var adapterLease sync.Mutex

// Bridge is mounted only after the desktop server has authenticated its
// per-process WebSocket subprotocol and verified the exact application origin.
func Bridge(w http.ResponseWriter, r *http.Request) {
	bridge(w, r, openWithProgress, localActivity)
}

type startupProgress func(stage string) error

func bridge(w http.ResponseWriter, r *http.Request, open func(context.Context, string, startupProgress) (*Tunnel, error), detect func() activity) {
	protocol := r.Header.Get("Sec-WebSocket-Protocol")
	peer, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !peer.Addr().IsLoopback() || protocol == "" || r.Header.Get("Origin") == "" {
		http.Error(w, "仅限本机客户端", http.StatusForbidden)
		return
	}
	upgrader := websocket.Upgrader{Subprotocols: []string{protocol}, HandshakeTimeout: 5 * time.Second}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	// Serialize activity hints with the adapter stream, including deadlines.
	var writeMu sync.Mutex
	write := func(kind int, payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		ws.SetWriteDeadline(time.Now().Add(3 * time.Second))
		return ws.WriteMessage(kind, payload)
	}
	if !adapterLease.TryLock() {
		write(websocket.TextMessage, []byte("游戏联机正在使用，请先关闭上一条连接"))
		return
	}
	defer adapterLease.Unlock()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	// Start reading before asking for UAC. If the user closes the room
	// during the prompt, the helper must not go on to configure an adapter.
	var active atomic.Pointer[Tunnel]
	ws.SetReadLimit(mtu + 4)
	refresh := func(string) error { return ws.SetReadDeadline(time.Now().Add(60 * time.Second)) }
	refresh("")
	ws.SetPongHandler(refresh)
	go func() {
		defer cancel()
		readClientFrames(ws, &active)
	}()
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(3*time.Second)) != nil {
					cancel()
					return
				}
			}
		}
	}()

	t, err := open(ctx, r.URL.Query().Get("ip"), func(stage string) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return write(websocket.TextMessage, []byte(stage))
	})
	if err != nil {
		if ctx.Err() == nil {
			write(websocket.TextMessage, []byte(err.Error()))
		}
		return
	}
	defer t.Close()
	// Keep the optional diagnostic socket inside this adapter lease.
	stopProbe := serveProbe(t.ip)
	defer stopProbe()
	active.Store(t)
	if ctx.Err() != nil || write(websocket.TextMessage, []byte("ready")) != nil {
		return
	}
	var watcher sync.WaitGroup
	watcher.Go(func() {
		defer cancel() // a WebSocket write failure terminates the bridge
		watchActivity(ctx, detect, func(signal string) error {
			return write(websocket.TextMessage, []byte(signal))
		})
	})
	defer func() {
		cancel()
		watcher.Wait()
	}()
	forwardAdapterFrames(ctx, t, write)
}

func readClientFrames(ws *websocket.Conn, active *atomic.Pointer[Tunnel]) {
	for {
		kind, msg, err := ws.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || len(msg) < 4 {
			return
		}
		t := active.Load()
		if t == nil {
			return
		}
		// The first four bytes come from the authenticated roster. The
		// raw source address at IPv4 offset 12 must independently match.
		if err = t.writeFrom(address(msg[:4]), msg[4:]); err != nil && !errors.Is(err, ErrPacket) {
			return
		}
	}
}

func forwardAdapterFrames(ctx context.Context, t *Tunnel, write func(int, []byte) error) {
	for {
		packet, err := t.readBridge()
		if err != nil {
			if ctx.Err() == nil {
				message := "游戏联机已断开，请重新开启。若多次断开，请房主重建房间"
				if errors.Is(err, errConflict) {
					message = errConflict.Error()
				}
				write(websocket.TextMessage, []byte(message))
			}
			return
		}
		if write(websocket.BinaryMessage, packet) != nil {
			return
		}
	}
}
