package game

import (
	"bytes"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"
)

var (
	me    = address{10, 100, 22, 2}
	host  = address{10, 100, 22, 1}
	guest = address{10, 100, 22, 12}
)

func datagram(src, dst address, proto byte) []byte {
	p := make([]byte, 44)
	p[0], p[8], p[9] = 0x45, 64, proto
	binary.BigEndian.PutUint16(p[2:], uint16(len(p)))
	copy(p[12:], src[:])
	copy(p[16:], dst[:])
	binary.BigEndian.PutUint16(p[20:], 43210)
	binary.BigEndian.PutUint16(p[22:], 25565)
	if proto == 6 {
		p[32] = 0x50
	} else {
		binary.BigEndian.PutUint16(p[24:], uint16(len(p)-20))
	}
	return p
}

func TestRoomAddresses(t *testing.T) {
	for _, s := range []string{"::1", "::ffff:10.0.0.1", "10.0.0.0", "10.192.33.13", "10.255.0.255", "127.0.0.1", "192.168.1.5", "10.1.2.1/24", "10.1.2.1\n"} {
		if _, err := parseIP(s); err == nil {
			t.Errorf("accepted %q", s)
		}
	}
	for _, ip := range []address{me, host, guest, {10, 0, 0, 1}, {10, 255, 255, 12}} {
		got, err := parseIP(netip.AddrFrom4(ip).String())
		if err != nil || got != ip {
			t.Errorf("rejected %v", ip)
		}
	}
	for prefix, overlap := range map[string]bool{
		"10.0.0.0/8": true, "10.100.22.4/32": true, "10.100.22.0/24": true,
		"10.100.23.0/24": false, "0.0.0.0/0": false, "::/0": false,
	} {
		if me.conflict(netip.MustParsePrefix(prefix)) != overlap {
			t.Errorf("conflict: %s", prefix)
		}
	}
}

func TestPacketPolicy(t *testing.T) {
	for _, proto := range []byte{6, 17} {
		for _, peer := range []address{host, guest} {
			p := datagram(peer, me, proto)
			if !me.valid(p, true) || !peer.valid(p, false) || me.valid(p, false) || peer.valid(p, true) {
				t.Errorf("direction or protocol %d", proto)
			}
		}
	}
	for _, dst := range []address{{255, 255, 255, 255}, {10, 100, 22, 255}, {224, 0, 2, 60}, {239, 1, 2, 3}} {
		p := datagram(host, dst, 17)
		if !host.valid(p, false) || !me.valid(p, true) {
			t.Errorf("lost game discovery %v", dst)
		}
		if me.valid(datagram(host, dst, 6), true) {
			t.Errorf("TCP group accepted %v", dst)
		}
	}
	for _, foreign := range []address{{10, 100, 22, 0}, {10, 100, 22, 13}, {10, 100, 21, 255}, {10, 0, 0, 1}, {1, 1, 1, 1}, {224, 0, 0, 1}, {127, 0, 0, 1}} {
		if me.valid(datagram(foreign, me, 17), true) || me.valid(datagram(me, foreign, 17), false) ||
			me.valid(datagram(host, foreign, 17), true) {
			t.Errorf("allowed foreign address %v", foreign)
		}
	}
	if me.valid(datagram(host, guest, 17), true) || me.valid(datagram(me, me, 17), true) {
		t.Fatal("relayed a packet between third parties or to self")
	}
	for name, edit := range map[string]func([]byte){
		"ipv6":           func(p []byte) { p[0] = 0x60 },
		"ip options":     func(p []byte) { p[0] = 0x46 },
		"ip length":      func(p []byte) { p[3]-- },
		"fragment":       func(p []byte) { p[7] = 1 },
		"more fragments": func(p []byte) { p[6] = 32 },
		"expired":        func(p []byte) { p[8] = 0 },
		"encapsulation":  func(p []byte) { p[9] = 4 },
		"udp length":     func(p []byte) { p[25]++ },
		"tcp length":     func(p []byte) { p[9] = 6; p[32] = 0xa0 },
		"SMB":            func(p []byte) { binary.BigEndian.PutUint16(p[22:], 445) },
		"remote desktop": func(p []byte) { binary.BigEndian.PutUint16(p[22:], 3389) },
		"mDNS source":    func(p []byte) { binary.BigEndian.PutUint16(p[20:], 5353) },
	} {
		p := datagram(host, me, 17)
		edit(p)
		if me.valid(p, true) || host.valid(p, false) {
			t.Errorf("accepted %s", name)
		}
	}
}

func TestTunnelIdentityAndLifetime(t *testing.T) {
	a, b := net.Pipe()
	defer b.Close()
	tunnel := &Tunnel{ip: me, pipe: a, shutdown: sync.OnceValue(a.Close)}
	defer tunnel.Close()
	a.SetDeadline(time.Now().Add(2 * time.Second))
	b.SetDeadline(time.Now().Add(2 * time.Second))
	packet := datagram(host, me, 17)
	for _, spoofed := range []string{"10.100.22.12", "10.100.21.1", ""} {
		if !errors.Is(tunnel.Write(spoofed, packet), ErrPacket) {
			t.Errorf("allowed spoofed identity %s", spoofed)
		}
	}
	done := make(chan error, 1)
	go func() { done <- tunnel.Write("10.100.22.1", packet) }()
	received, err := readFrame(b)
	if err != nil || !bytes.Equal(received, packet) || <-done != nil {
		t.Fatal("failed to inject valid packet", err)
	}
	outgoing := datagram(me, host, 6)
	go func() { done <- writeFrame(b, outgoing) }()
	received, err = tunnel.Read()
	if err != nil || !bytes.Equal(received, outgoing) || <-done != nil {
		t.Fatal("failed to capture packet", err)
	}
	go func() { _, err := tunnel.Read(); done <- err }()
	if tunnel.Close() != nil || tunnel.Close() != nil {
		t.Fatal("close not idempotent")
	}
	if err := <-done; err == nil {
		t.Fatal("stale read after shutdown")
	}
}

func TestFrames(t *testing.T) {
	var stream bytes.Buffer
	for _, n := range []int{0, 1, 4, mtu} {
		payload := bytes.Repeat([]byte{42}, n)
		if err := writeFrame(&stream, payload); err != nil {
			t.Fatal(err)
		}
		got, err := readFrame(&stream)
		if err != nil || !bytes.Equal(got, payload) {
			t.Fatal("bad framing", n)
		}
	}
	if !errors.Is(writeFrame(&stream, make([]byte, mtu+1)), ErrPacket) {
		t.Fatal("accepted oversized frame")
	}
	for _, bad := range [][]byte{{}, {0}, {0, 2, 1}, {255, 255}} {
		if _, err := readFrame(bytes.NewReader(bad)); err == nil {
			t.Fatal("accepted malformed frame")
		}
	}
}

func FuzzPacket(f *testing.F) {
	f.Add(datagram(host, me, 6))
	f.Add(datagram(host, me, 17))
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, p []byte) {
		if me.valid(p, true) && me.valid(p, false) {
			t.Fatal("accepted both directions")
		}
	})
}
