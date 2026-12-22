// Package selfstun lets the desktop's ICE agent discover its own temporary
// IPv6 endpoint. Only peer connectivity checks can establish reachability.
package selfstun

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	lifetime = 12 * time.Second
	cookie   = 0x2112a442
)

// Server shares one short-lived socket across concurrent ICE gatherings.
// The zero value is ready to use. Close prevents any future listeners.
type Server struct {
	mu      sync.Mutex
	conn    *net.UDPConn
	expires time.Time
	closed  bool
	wg      sync.WaitGroup
}

// URL returns an empty string when local reflection is unavailable. Only
// setup uses the HTTP context. The ICE agent contacts the shared socket
// after the response, so it has its own fixed, non-extendable deadline.
func (s *Server) URL(ctx context.Context) string {
	if ctx.Err() != nil {
		return ""
	}
	ip := preferred(ctx)
	if !publicIPv6(ip) {
		return ""
	}
	return s.listen(ctx, ip)
}

// Match the public IPv6 filter in src/network/stun.ts. IsGlobalUnicast alone also
// accepts unique-local, documentation and transition prefixes.
func publicIPv6(ip netip.Addr) bool {
	if !netip.MustParsePrefix("2000::/3").Contains(ip) {
		return false
	}
	for _, block := range [...]string{"2001::/23", "2001:db8::/32", "2002::/16", "2620:4f:8000::/48", "3fff::/20"} {
		if netip.MustParsePrefix(block).Contains(ip) {
			return false
		}
	}
	return true
}

func (s *Server) listen(ctx context.Context, ip netip.Addr) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || ctx.Err() != nil || !ip.Is6() || ip.Is4In6() || ip.IsUnspecified() {
		return ""
	}
	if s.conn != nil {
		bound := s.conn.LocalAddr().(*net.UDPAddr).AddrPort()
		if bound.Addr() == ip && time.Until(s.expires) > time.Second {
			return "stun:" + bound.String()
		}
		s.conn.Close()
		s.conn = nil
	} else if time.Now().Before(s.expires) {
		// A consumed request budget must not immediately reopen the socket.
		return ""
	}
	c, err := net.ListenUDP("udp6", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
	if err != nil {
		return ""
	}
	end := time.Now().Add(lifetime)
	if c.SetDeadline(end) != nil || ctx.Err() != nil {
		c.Close()
		return ""
	}
	s.conn, s.expires = c, end
	s.wg.Go(func() {
		serve(c, ip)
		c.Close()
		s.mu.Lock()
		if s.conn == c {
			s.conn = nil
		}
		s.mu.Unlock()
	})
	return "stun:" + c.LocalAddr().String()
}

func (s *Server) Close() {
	s.mu.Lock()
	s.closed = true
	if s.conn != nil {
		s.conn.Close()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

type datagrams interface {
	ReadFromUDPAddrPort([]byte) (int, netip.AddrPort, error)
	WriteToUDPAddrPort([]byte, netip.AddrPort) (int, error)
}

func serve(c datagrams, ip netip.Addr) {
	// Windows reports an error on truncated UDP reads. Read the entire
	// datagram so an oversized packet can simply be discarded.
	var buf [65536]byte
	var burst, replies int
	start := time.Now()
	for reads := 0; reads < 256 && replies < 64; reads++ {
		n, from, err := c.ReadFromUDPAddrPort(buf[:])
		if err != nil {
			return
		}
		if time.Since(start) >= time.Second {
			start, burst = time.Now(), 0
		}
		if burst >= 32 {
			continue
		}
		if reply := binding(buf[:n], from, ip); reply != nil {
			burst++
			replies++
			c.WriteToUDPAddrPort(reply, from)
		}
	}
}

// Accept only the bare RFC 8489 Binding Request used by Chromium. No
// attributes, alternate destinations, ICE checks, or remote sources.
func binding(request []byte, from netip.AddrPort, ip netip.Addr) []byte {
	if from.Addr() != ip || from.Port() == 0 || len(request) != 20 ||
		binary.BigEndian.Uint32(request) != 0x00010000 || binary.BigEndian.Uint32(request[4:]) != cookie {
		return nil
	}
	reply := make([]byte, 44)
	binary.BigEndian.PutUint16(reply, 0x0101)
	binary.BigEndian.PutUint16(reply[2:], 24)
	copy(reply[4:], request[4:20])
	binary.BigEndian.PutUint16(reply[20:], 0x0020) // XOR-MAPPED-ADDRESS
	binary.BigEndian.PutUint16(reply[22:], 20)
	reply[25] = 2 // IPv6
	binary.BigEndian.PutUint16(reply[26:], from.Port()^(cookie>>16))
	for i, b := range ip.As16() {
		reply[28+i] = b ^ request[4+i]
	}
	return reply
}
