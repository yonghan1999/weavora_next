package signal

import (
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestLANExcludesGameAdapter(t *testing.T) {
	up := net.FlagUp | net.FlagBroadcast
	for _, iface := range []net.Interface{
		{Name: "Weavora Lite", Flags: up},
		{Name: "WEAVORA Lite 2", Flags: up},
		{Name: "offline", Flags: net.FlagBroadcast},
		{Name: "loopback", Flags: net.FlagUp | net.FlagLoopback},
	} {
		if lanInterface(iface) {
			t.Fatalf("unexpected discovery interface %q", iface.Name)
		}
	}
	if !lanInterface(net.Interface{Name: "Wi-Fi", Flags: up}) {
		t.Fatal("did not include active wireless interface")
	}
}

func TestLANHandshake(t *testing.T) {
	l, err := StartLAN()
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if l.DiscoveryError() != nil {
		t.Log("discovery unavailable on this test host", l.DiscoveryError())
	}
	hdr := http.Header{"Origin": {"https://untrusted.example"}}
	if ws, resp, err := websocket.DefaultDialer.Dial(l.Local(), hdr); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		if ws != nil {
			ws.Close()
		}
		t.Fatal("LAN websocket should refuse an external website")
	}
	host := openWS(t, l.Local(), websocket.Dialer{})
	write(t, host, message{Type: "create"})
	room := read(t, host, "created")
	guest := openWS(t, l.Local(), websocket.Dialer{})
	write(t, guest, message{Type: "join", Room: room.Room})
	member := read(t, guest, "joined")
	if member.ID != read(t, host, "peer").ID {
		t.Fatal("LAN join failed")
	}
	write(t, guest, message{Type: "signal", Data: "encoded"})
	if read(t, host, "signal").ID != member.ID {
		t.Fatal("guest ID not assigned by server")
	}
	l.Close()
	expectClose(t, host)
	expectClose(t, guest)
}

func TestLANAdvertisements(t *testing.T) {
	const invitation = "80Sr82FQl-72KO1Zq_TwAA"
	route := netip.MustParsePrefix("192.168.6.1/23")
	if broadcast(route).String() != "192.168.7.255" {
		t.Fatal("incorrect broadcast address")
	}
	l := &LAN{
		port: 54212, rooms: make(map[string]seenRoom),
		routes: []netip.Prefix{route}, changed: make(chan struct{}, 1),
	}
	l.Publish("地牢联机", invitation)
	if !l.ad.valid() {
		t.Fatal("not published")
	}
	packet, _ := json.Marshal(l.ad)
	l.Publish("", "")
	if l.ad.valid() {
		t.Fatal("invalid invitation was published")
	}
	neighbor := netip.MustParseAddr("192.168.7.2")
	l.observe(netip.MustParseAddr("10.0.0.5"), packet) // outside subnet
	l.observe(route.Addr(), packet)                    // our own address
	l.observe(neighbor, []byte(`{"port":-3}`))
	if len(l.Rooms()) != 0 {
		t.Fatal("accepted a packet from another network or a malformed beacon")
	}
	l.observe(neighbor, packet)
	l.observe(neighbor, packet)
	rooms := l.Rooms()
	if len(rooms) != 1 || rooms[0] != (Room{"地牢联机", invitation, "ws://192.168.7.2:54212/ws"}) {
		t.Fatal("invalid discovery record")
	}
	room := l.rooms[invitation]
	room.last = time.Now().Add(-time.Minute)
	l.rooms[invitation] = room
	if len(l.Rooms()) != 0 {
		t.Fatal("stale LAN advertisement returned")
	}
	if address(netip.MustParseAddr("2001:db8::1"), 55001) != "ws://[2001:db8::1]:55001/ws" {
		t.Fatal("invalid IPv6 endpoint")
	}
}
