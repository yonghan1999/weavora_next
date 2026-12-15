package signal

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"
)

func openWS(t *testing.T, endpoint string, dial websocket.Dialer) *websocket.Conn {
	t.Helper()
	dial.HandshakeTimeout = 3 * time.Second
	ws, _, err := dial.Dial(endpoint, http.Header{"Origin": {"http://127.0.0.1:5678"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	return ws
}

func write(t *testing.T, c *websocket.Conn, m message) {
	t.Helper()
	c.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if err := c.WriteJSON(m); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, c *websocket.Conn, kind string) message {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	var m message
	if err := c.ReadJSON(&m); err != nil {
		t.Fatal(err)
	}
	if m.Type != kind || (kind == "error" && m.Message == "") {
		t.Fatalf("expected %q, got %q", kind, m.Type)
	}
	return m
}

func expectClose(t *testing.T, c *websocket.Conn) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, err := c.ReadMessage()
	if err == nil || strings.Contains(err.Error(), "timeout") {
		t.Fatalf("expected server to close websocket, got %v", err)
	}
}

func TestTLSHandshakeAndIsolation(t *testing.T) {
	hub := New()
	srv := httptest.NewTLSServer(hub)
	defer srv.Close()
	defer hub.Close()
	connect := func() *websocket.Conn {
		return openWS(t, "wss"+strings.TrimPrefix(srv.URL, "https")+"/ws", websocket.Dialer{
			TLSClientConfig: srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone(),
		})
	}
	host := connect()
	write(t, host, message{Type: "create", Room: "F3PA9D3LL2EF"})
	room := read(t, host, "created")
	if room.Room != "F3PA9D3LL2EF" || len(room.Owner) < 22 {
		t.Fatal("host missing room or owner credential")
	}
	impostor := connect()
	write(t, impostor, message{Type: "create", Room: room.Room, Owner: "not-the-owner"})
	read(t, impostor, "error")
	expectClose(t, impostor)

	guest := func() (*websocket.Conn, string) {
		c := connect()
		write(t, c, message{Type: "join", Room: room.Room})
		m := read(t, c, "joined")
		if m.Owner != "" || m.ID == "" || m.ID != read(t, host, "peer").ID {
			t.Fatal("incorrect peer assignment")
		}
		return c, m.ID
	}
	first, a := guest()
	second, b := guest()
	if a == b {
		t.Fatal("reused guest ID")
	}
	other := connect()
	write(t, other, message{Type: "create"})
	otherRoom := read(t, other, "created")
	if otherRoom.Room == room.Room || !roomPattern.MatchString(otherRoom.Room) {
		t.Fatal("invalid new room")
	}

	// A guest cannot impersonate a different guest. A host cannot target
	// clients of another room, even when it knows their IDs.
	write(t, first, message{Type: "signal", ID: b, Data: "spoofed"})
	write(t, first, message{Type: "signal", ID: a, Data: "encrypted1", Owner: "ignored"})
	if got := read(t, host, "signal"); got.Data != "encrypted1" || got.ID != a || got.Owner != "" {
		t.Fatal("misrouted guest signal")
	}
	write(t, other, message{Type: "signal", ID: a, Data: "cross-room"})
	// Round-trip on other to establish ordering between sockets.
	write(t, other, message{Type: "invalid"})
	expectClose(t, other)
	write(t, host, message{Type: "signal", ID: a, Data: "encrypted2"})
	if got := read(t, first, "signal"); got.Data != "encrypted2" || got.ID != a {
		t.Fatal("misrouted host signal")
	}

	second.Close()
	if read(t, host, "left").ID != b {
		t.Fatal("wrong departure event")
	}
	resume := connect()
	write(t, resume, message{Type: "create", Room: room.Room, Owner: room.Owner})
	if read(t, resume, "created").Owner != room.Owner {
		t.Fatal("resume failed")
	}
	expectClose(t, host)
	expectClose(t, first)

	// A normal disconnect reserves the room against another owner, too.
	resume.Close()
	until := time.Now().Add(3 * time.Second)
	for {
		hub.mu.Lock()
		offline := hub.rooms[room.Room] != nil && hub.rooms[room.Room].host == nil
		hub.mu.Unlock()
		if offline {
			break
		}
		if time.Now().After(until) {
			t.Fatal("host did not disconnect")
		}
		time.Sleep(time.Millisecond)
	}
	takeover := connect()
	write(t, takeover, message{Type: "create", Room: room.Room})
	read(t, takeover, "error")
	reconnect := connect()
	write(t, reconnect, message{Type: "create", Room: room.Room, Owner: room.Owner})
	read(t, reconnect, "created")
	hub.Close()
	expectClose(t, reconnect)
}

func TestInvalidRequests(t *testing.T) {
	hub := New()
	srv := httptest.NewServer(hub)
	defer srv.Close()
	defer hub.Close()
	endpoint := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	for _, m := range []message{
		{Type: "create", Room: "../foo"},
		{Type: "join", Room: "NONEXISTENT"},
		{Type: "chat", Data: "not signaling", Room: "123456"},
	} {
		c := openWS(t, endpoint, websocket.Dialer{})
		write(t, c, m)
		read(t, c, "error")
		expectClose(t, c)
	}
	oversize := openWS(t, endpoint, websocket.Dialer{})
	write(t, oversize, message{Type: "create", Data: strings.Repeat("X", maxFrame)})
	expectClose(t, oversize)
	binary := openWS(t, endpoint, websocket.Dialer{})
	if err := binary.WriteMessage(websocket.BinaryMessage, []byte("invalid")); err != nil {
		t.Fatal(err)
	}
	expectClose(t, binary)
}

func TestRateLimit(t *testing.T) {
	hub := New()
	defer hub.Close()
	now := time.Now()
	ip := netip.MustParseAddr("2001:db8::1")
	for i := 0; i < 60; i++ {
		if !hub.admit(ip, now) {
			t.Fatal("unexpected rate limit")
		}
	}
	if hub.admit(ip.Next(), now) || !hub.admit(ip, now.Add(time.Minute)) {
		t.Fatal("incorrect rate limit or reset")
	}
}

func TestRateCounterExpiryWithoutTraffic(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		hub := New()
		defer hub.Close()
		ip := netip.MustParseAddr("192.0.2.10")
		check := func(wantIP netip.Addr) {
			t.Helper()
			hub.mu.Lock()
			defer hub.mu.Unlock()
			if wantIP.IsValid() {
				if len(hub.attempts) != 1 || hub.attempts[wantIP].count != 1 || hub.sweep == nil {
					t.Fatal("expected exactly one active counter and cleanup timer")
				}
			} else if len(hub.attempts) != 0 || hub.sweep != nil {
				t.Fatal("retained idle source IPs or cleanup timer")
			}
		}
		hub.admit(ip, time.Now())
		time.Sleep(30 * time.Second)
		hub.admit(ip.Next(), time.Now())
		time.Sleep(31 * time.Second)
		synctest.Wait()
		check(ip.Next())
		time.Sleep(time.Minute)
		synctest.Wait()
		check(netip.Addr{})
		hub.admit(ip, time.Now())
		check(ip)
		hub.Close()
		check(netip.Addr{})
	})
}
