package main

import (
	"io"
	"net"
	"net/netip"
	"testing"
	"time"
)

func TestOnlySameRoom(t *testing.T) {
	me := netip.MustParseAddr("10.20.30.2")
	for _, s := range []string{"1", "10.20.30.1", " 1 "} {
		if ip, err := peerIP(me, s); err != nil || ip.String() != "10.20.30.1" {
			t.Fatal(ip, err)
		}
	}
	for _, s := range []string{"2", "10.20.30.2", "0", "256", "13", "10.20.31.1", "192.168.1.2", "1.1.1.1", "::1", "invalid", "10.20.30.1:45319", ""} {
		if _, err := peerIP(me, s); err == nil {
			t.Fatal("unexpected address", s)
		}
	}
}

func pair(t *testing.T) (*net.UDPConn, *net.UDPConn) {
	t.Helper()
	// Both sockets stay on loopback. Use ephemeral ports so Windows
	// does not require a second loopback address or a fixed test port.
	local := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)}
	reserve, err := net.ListenUDP("udp4", local)
	if err != nil {
		t.Fatal(err)
	}
	defer reserve.Close()
	a := reserve.LocalAddr().(*net.UDPAddr)
	dial := func(x, y *net.UDPAddr) *net.UDPConn {
		c, err := net.DialUDP("udp4", x, y)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	b := dial(local, a)
	if err := reserve.Close(); err != nil {
		t.Fatal(err)
	}
	return dial(a, b.LocalAddr().(*net.UDPAddr)), b
}

func TestRoundTrip(t *testing.T) {
	a, b := pair(t)
	done := make(chan bool, 2)
	run := func(c *net.UDPConn) {
		r, err := probe(c, io.Discard, 2*time.Second, 50*time.Millisecond, 400*time.Millisecond)
		t.Log(c.LocalAddr(), r.requests, r.replies, err)
		done <- err == nil && r.requests >= 3 && r.replies >= 3
	}
	go run(a)
	time.Sleep(140 * time.Millisecond)
	go run(b)
	for range 2 {
		if !<-done {
			t.Error("no round trip")
		}
	}
}

func TestNoFalsePositive(t *testing.T) {
	a, b := pair(t)
	msg := append([]byte(magic+"!"), make([]byte, 16)...)
	if _, err := b.Write(msg); err != nil {
		t.Fatal(err)
	}
	msg[len(magic)] = '?'
	if _, err := b.Write(msg); err != nil {
		t.Fatal(err)
	}
	r, err := probe(a, io.Discard, 150*time.Millisecond, 25*time.Millisecond, 40*time.Millisecond)
	if err != nil || r.replies != 0 || r.requests != 1 {
		t.Fatal(r, err)
	}
}
