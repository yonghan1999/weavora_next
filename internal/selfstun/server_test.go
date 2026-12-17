package selfstun

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"net"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func TestPublicIPv6(t *testing.T) {
	for _, raw := range []string{"", "::", "127.0.0.1", "::1", "::ffff:8.8.8.8", "fe80::1", "fc00::1", "ff02::1",
		"64:ff9b::1", "2001::1", "2001:10::1", "2001:db8::1", "2002::1", "2620:4f:8000::1", "3fff::1", "2400::1%2"} {
		ip, _ := netip.ParseAddr(raw)
		if publicIPv6(ip) {
			t.Errorf("accepted non-public address %q", raw)
		}
	}
	if !publicIPv6(netip.MustParseAddr("2400:3200::1")) {
		t.Error("rejected regular global unicast")
	}
}

var request, _ = hex.DecodeString("000100002112a4420102030405060708090a0b0c")

func TestBinding(t *testing.T) {
	ip := netip.MustParseAddr("2400:3200:1234:5678:9abc:def0:1234:5678")
	from := netip.AddrPortFrom(ip, 0x1234)
	want, _ := hex.DecodeString("010100182112a4420102030405060708090a0b0c0020001400023326051296421336557c9fbad9f81b3e5d74")
	if !bytes.Equal(binding(request, from, ip), want) {
		t.Fatal("incorrect IPv6 XOR-MAPPED-ADDRESS or transaction")
	}
	for _, sender := range []netip.AddrPort{netip.AddrPortFrom(ip.Next(), from.Port()), netip.AddrPortFrom(ip, 0)} {
		if binding(request, sender, ip) != nil {
			t.Error("answered another source or a zero port")
		}
	}
	for _, bad := range [][]byte{nil, request[:19], append(bytes.Clone(request), 0), want} {
		if binding(bad, from, ip) != nil {
			t.Error("accepted invalid size")
		}
	}
	for i := range 8 {
		bad := bytes.Clone(request)
		bad[i] ^= 1
		if binding(bad, from, ip) != nil {
			t.Error("accepted bad request type, length or magic cookie")
		}
	}
}

// synctest advances only the fake socket's clock. Even a flood of invalid
// sources must stop after a bounded number of datagrams.
type flood struct {
	from          netip.AddrPort
	delay         time.Duration
	reads, writes int
}

func (f *flood) ReadFromUDPAddrPort(buf []byte) (int, netip.AddrPort, error) {
	f.reads++
	time.Sleep(f.delay)
	return copy(buf, request), f.from, nil
}

func (f *flood) WriteToUDPAddrPort(p []byte, to netip.AddrPort) (int, error) {
	f.writes++
	return len(p), nil
}

func TestLimits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ip := netip.IPv6Loopback()
		for _, tc := range []struct {
			source        netip.Addr
			delay         time.Duration
			reads, writes int
		}{
			{ip.Next(), 0, 256, 0},
			{ip, 0, 256, 32},
			{ip, 50 * time.Millisecond, 64, 64},
		} {
			f := &flood{from: netip.AddrPortFrom(tc.source, 50000), delay: tc.delay}
			serve(f, ip)
			if f.reads != tc.reads || f.writes != tc.writes {
				t.Fatalf("unexpected budget: %d reads, %d replies", f.reads, f.writes)
			}
		}
	})
}

func TestLocalGatherings(t *testing.T) {
	var s Server
	t.Cleanup(s.Close)
	ip := netip.IPv6Loopback()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if s.listen(ctx, ip) != "" || s.URL(ctx) != "" || s.listen(t.Context(), netip.IPv6Unspecified()) != "" {
		t.Fatal("opened a canceled or wildcard listener")
	}
	url := s.listen(t.Context(), ip)
	if url == "" {
		check, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback})
		if err != nil {
			t.Skip("IPv6 loopback unavailable")
		}
		check.Close()
		t.Fatal("no URL on a working IPv6 loopback")
	}
	endpoint, err := netip.ParseAddrPort(strings.TrimPrefix(url, "stun:"))
	if err != nil || endpoint.Addr() != ip || endpoint.Port() == 0 {
		t.Fatal("listener bound the wrong address")
	}
	// Each concurrent peer gets its own port back from the shared socket.
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			if s.listen(t.Context(), ip) != url {
				t.Error("concurrent gathering changed the listener")
				return
			}
			c, err := net.DialUDP("udp6", nil, net.UDPAddrFromAddrPort(endpoint))
			if err != nil {
				t.Error(err)
				return
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := c.Write(request); err != nil {
				t.Error(err)
				return
			}
			var response [45]byte
			n, err := c.Read(response[:])
			port := c.LocalAddr().(*net.UDPAddr).AddrPort().Port()
			if err != nil || n != 44 || (binary.BigEndian.Uint16(response[26:])^(cookie>>16)) != port {
				t.Error("missing or mismatched browser socket port")
			}
		})
	}
	wg.Wait()
	s.mu.Lock()
	c := s.conn
	s.mu.Unlock()
	if c == nil || c.SetDeadline(time.Now()) != nil {
		t.Fatal("could not advance the socket deadline")
	}
	s.wg.Wait()
	if s.listen(t.Context(), ip) != "" {
		t.Fatal("immediately reopened a spent listener")
	}
	s.expires = time.Now()
	if s.listen(t.Context(), ip) == "" {
		t.Fatal("could not gather again after expiration")
	}
	s.Close()
	if s.listen(t.Context(), ip) != "" {
		t.Fatal("reopened a closed server")
	}
}
