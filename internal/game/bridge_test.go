package game

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func dial(t *testing.T, server *httptest.Server) *websocket.Conn {
	t.Helper()
	d := websocket.Dialer{Subprotocols: []string{"wv-test"}}
	ws, _, err := d.Dial(strings.Replace(server.URL, "http:", "ws:", 1)+"/game?ip=10.100.22.2", http.Header{"Origin": {server.URL}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	if ws.Subprotocol() != "wv-test" {
		t.Fatal("protocol not negotiated")
	}
	ws.SetReadDeadline(time.Now().Add(3 * time.Second))
	return ws
}

func TestBridge(t *testing.T) {
	local, adapter := net.Pipe()
	defer adapter.Close()
	adapter.SetDeadline(time.Now().Add(5 * time.Second))
	open := func(ctx context.Context, ip string, _ startupProgress) (*Tunnel, error) {
		if ip != "10.100.22.2" {
			return nil, errIP
		}
		release := sync.OnceValue(local.Close)
		context.AfterFunc(ctx, func() { release() })
		return &Tunnel{ip: me, pipe: local, shutdown: release}, nil
	}
	finished := make(chan struct{}, 2)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bridge(w, r, open, func() activity { return nil })
		finished <- struct{}{}
	}))
	defer s.Close()
	ws := dial(t, s)
	kind, data, err := ws.ReadMessage()
	if err != nil || kind != websocket.TextMessage || string(data) != "ready" {
		t.Fatalf("startup %d %s %v", kind, data, err)
	}

	second := dial(t, s)
	_, data, err = second.ReadMessage()
	if err != nil || !strings.Contains(string(data), "正在使用") {
		t.Fatalf("duplicate bridge response %s %v", data, err)
	}
	second.Close()

	inbound := datagram(host, me, 17)
	// A spoofed game packet is dropped without tearing down a valid session.
	for _, peer := range []address{guest, host} {
		if err = ws.WriteMessage(websocket.BinaryMessage, append(peer[:], inbound...)); err != nil {
			t.Fatal(err)
		}
	}
	got, err := readFrame(adapter)
	if err != nil || !bytes.Equal(inbound, got) {
		t.Fatalf("adapter receive %v", err)
	}
	feedback := counterFrame(host[3], 3, 1)
	if err = writeFrame(adapter, feedback); err != nil {
		t.Fatal(err)
	}
	kind, data, err = ws.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(data, feedback) {
		t.Fatal("missing adapter counters")
	}
	outgoing := datagram(me, host, 6)
	if err = writeFrame(adapter, outgoing); err != nil {
		t.Fatal(err)
	}
	kind, data, err = ws.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(outgoing, data) {
		t.Fatalf("WebSocket receive %v", err)
	}
	ws.Close()
	for range 2 {
		select {
		case <-finished:
		case <-time.After(3 * time.Second):
			t.Fatal("bridge did not release adapter")
		}
	}
}

func TestBridgeCancelledDuringAuthorization(t *testing.T) {
	finished := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(finished)
		bridge(w, r, func(ctx context.Context, _ string, progress startupProgress) (*Tunnel, error) {
			if err := progress("authorizing"); err != nil {
				return nil, err
			}
			select {
			case <-ctx.Done():
				return nil, progress("connecting")
			case <-time.After(2 * time.Second):
				t.Error("startup did not notice the room closing")
				return nil, context.DeadlineExceeded
			}
		}, func() activity {
			t.Error("activity checked before consent")
			return nil
		})
	}))
	defer s.Close()
	ws := dial(t, s)
	if _, msg, err := ws.ReadMessage(); err != nil || string(msg) != "authorizing" {
		t.Fatal("missing authorization step", string(msg), err)
	}
	ws.Close()
	select {
	case <-finished:
		if !adapterLease.TryLock() {
			t.Fatal("adapter still reserved")
		}
		adapterLease.Unlock()
	case <-time.After(3 * time.Second):
		t.Fatal("authorization lease leaked")
	}
}

func TestBridgeLateStartupAfterCancellation(t *testing.T) {
	local, adapter := net.Pipe()
	defer local.Close()
	defer adapter.Close()
	var starts, stops atomic.Int32
	finished := make(chan struct{}, 2)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { finished <- struct{}{} }()
		bridge(w, r, func(ctx context.Context, _ string, progress startupProgress) (*Tunnel, error) {
			if starts.Add(1) != 1 {
				return nil, errors.New("second lease")
			}
			if err := progress("authorizing"); err != nil {
				return nil, err
			}
			select {
			case <-ctx.Done():
			case <-time.After(2 * time.Second):
				return nil, context.DeadlineExceeded
			}
			if err := progress("connecting"); !errors.Is(err, context.Canceled) {
				t.Errorf("late progress was accepted: %v", err)
			}
			// The helper completed despite cancellation. Only the bridge can
			// close this pipe because it has no context-driven shutdown.
			return &Tunnel{ip: me, pipe: local, shutdown: func() error {
				stops.Add(1)
				return local.Close()
			}}, nil
		}, func() activity {
			t.Error("late success started activity detection")
			return nil
		})
	}))
	defer server.Close()

	ws := dial(t, server)
	if _, message, err := ws.ReadMessage(); err != nil || string(message) != "authorizing" {
		t.Fatalf("expected startup progress, got %q (%v)", message, err)
	}
	// A non-binary message stops the reader but leaves the client able to
	// observe any erroneous ready or progress frame from the late result.
	if err := ws.WriteMessage(websocket.TextMessage, []byte("stop")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("late tunnel kept the bridge alive")
	}
	if _, message, err := ws.ReadMessage(); err == nil {
		t.Fatalf("frame delivered after cancellation: %q", message)
	}
	adapter.SetReadDeadline(time.Now().Add(time.Second))
	if n, err := adapter.Read(make([]byte, 1)); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("adapter still open: n=%d err=%v", n, err)
	}
	if starts.Load() != 1 || stops.Load() != 1 {
		t.Fatalf("started %d times and closed %d times", starts.Load(), stops.Load())
	}
	next := dial(t, server)
	if _, message, err := next.ReadMessage(); err != nil || string(message) != "second lease" || starts.Load() != 2 {
		t.Fatalf("explicit next request did not acquire the lease: %q (%v)", message, err)
	}
}

func TestRuntimeRouteConflict(t *testing.T) {
	local, adapter := net.Pipe()
	defer adapter.Close()
	defer local.Close()
	adapter.SetDeadline(time.Now().Add(3 * time.Second))
	tunnel := &Tunnel{ip: me, pipe: local}
	code := []byte{routeConflict}
	if err := tunnel.writeFrom(host, code); !errors.Is(err, ErrPacket) {
		t.Fatal("accepted a control message from the network", err)
	}
	done := make(chan error, 1)
	go func() { done <- writeFrame(adapter, code) }()
	if data, err := tunnel.readBridge(); data != nil || !errors.Is(err, errConflict) {
		t.Fatal("missing local conflict reason", data, err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestBridgeStartupFailure(t *testing.T) {
	finished := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(finished)
		bridge(w, r, func(context.Context, string, startupProgress) (*Tunnel, error) {
			return nil, errors.New("授权失败")
		}, func() activity {
			t.Error("activity checked before consent")
			return nil
		})
	}))
	defer s.Close()
	ws := dial(t, s)
	kind, msg, err := ws.ReadMessage()
	if err != nil || kind != websocket.TextMessage || string(msg) != "授权失败" {
		t.Fatal("lost original error", string(msg), err)
	}
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("startup did not return")
	}
}

func TestBridgeActivityAfterReady(t *testing.T) {
	local, adapter := net.Pipe()
	defer adapter.Close()
	open := func(ctx context.Context, ip string, progress startupProgress) (*Tunnel, error) {
		for _, stage := range []string{"authorizing", "connecting"} {
			if err := progress(stage); err != nil {
				return nil, err
			}
		}
		context.AfterFunc(ctx, func() { local.Close() })
		return &Tunnel{ip: me, pipe: local, shutdown: local.Close}, nil
	}
	done := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		bridge(w, r, open, func() activity { return activity{"war3": true} })
	}))
	defer server.Close()
	ws := dial(t, server)
	for _, want := range []string{"authorizing", "connecting", "ready", "activity:war3:on"} {
		kind, msg, err := ws.ReadMessage()
		if err != nil || kind != websocket.TextMessage || string(msg) != want {
			t.Fatalf("expected %q, got %d %q %v", want, kind, msg, err)
		}
	}
	ws.Close()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("watcher outlived game link")
	}
}

func TestBridgeRejectsInvalidRequest(t *testing.T) {
	for _, peer := range []string{"192.0.2.1:6145", "127.0.0.1:6543", "invalid"} {
		r := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/game", nil)
		r.RemoteAddr = peer
		if !strings.HasPrefix(peer, "127.") {
			r.Header.Set("Origin", "http://127.0.0.1")
			r.Header.Set("Sec-WebSocket-Protocol", "wv-test")
		}
		recorder := httptest.NewRecorder()
		Bridge(recorder, r)
		if recorder.Code != http.StatusForbidden {
			t.Errorf("allowed %s", peer)
		}
	}
}
