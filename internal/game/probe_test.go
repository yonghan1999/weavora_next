package game

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

// Exercise real UDP on loopback without configuring Wintun or changing routes.
// Only the transport addresses are translated, never the wire payload.
type loopSocket struct {
	*net.UDPConn
	peer, loop netip.AddrPort
}

func (s loopSocket) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	n, a, err := s.UDPConn.ReadFromUDPAddrPort(b)
	if a == s.loop {
		a = s.peer
	}
	return n, a, err
}

func (s loopSocket) WriteToUDPAddrPort(b []byte, a netip.AddrPort) (int, error) {
	if a != s.peer {
		return 0, errIP
	}
	return s.UDPConn.WriteToUDPAddrPort(b, s.loop)
}

func loopPair(t *testing.T) (loopSocket, loopSocket) {
	t.Helper()
	listen := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(8 * time.Second))
		return c
	}
	a, b := listen(), listen()
	return loopSocket{a, netip.AddrPortFrom(netip.AddrFrom4(host), probePort), b.LocalAddr().(*net.UDPAddr).AddrPort()},
		loopSocket{b, netip.AddrPortFrom(netip.AddrFrom4(me), probePort), a.LocalAddr().(*net.UDPAddr).AddrPort()}
}

func TestProbeAPI(t *testing.T) {
	request := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		ProbeConnection(w, httptest.NewRequest(http.MethodPost, "/game/test", strings.NewReader(body)))
		return w
	}
	const valid = `{"local":"10.100.22.2","peer":"10.100.22.1"}`
	if request(valid).Code != http.StatusConflict {
		t.Fatal("probe accepted before adapter startup")
	}
	a, b := loopPair(t)
	client := newProbe(me, a)
	responder := newProbe(host, b)
	activeProbe.Store(client)
	defer activeProbe.Store(nil)
	for _, body := range []string{
		`{"local":"10.100.22.1","peer":"10.100.22.2"}`,
		`{"local":"10.100.22.2","peer":"10.100.22.2"}`,
		`{"local":"10.100.22.2","peer":"10.100.22.255"}`,
		`{"local":"10.100.22.2","peer":"10.100.21.1"}`,
		`{"local":"10.100.22.2","peer":"127.0.0.1"}`,
		`{"local":"10.100.22.2","peer":"203.0.113.3"}`,
		`{"local":"10.100.22.2","peer":"10.100.22.1:9999"}`,
		`{"local":"10.100.22.2","peer":"` + strings.Repeat("x", 150) + `"}`,
	} {
		if request(body).Code != http.StatusBadRequest {
			t.Fatalf("accepted invalid probe %s", body)
		}
	}
	w := request(valid)
	var got probeResult
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Sent != probeSamples ||
		got.Received != probeSamples || got.AverageMS < 0 {
		t.Fatal("failed UDP round trip", w.Code, w.Body)
	}
	a.Close()
	b.Close()
	for _, p := range []*probe{client, responder} {
		select {
		case <-p.done:
		case <-time.After(time.Second):
			t.Fatal("listener did not stop")
		}
	}
}

func TestProbePacketLoss(t *testing.T) {
	a, b := loopPair(t)
	p := newProbe(me, a)
	done := make(chan probeResult, 1)
	go func() {
		got, _ := p.measure(t.Context(), host, 15*time.Millisecond, 250*time.Millisecond)
		done <- got
	}()
	var buf [probeSize + 1]byte
	for i := range probeSamples {
		n, src, err := b.ReadFromUDPAddrPort(buf[:])
		if err != nil || n != probeSize || string(buf[:len(probeMagic)+1]) != probeMagic+"?" {
			t.Fatal("invalid request", err)
		}
		if i == 0 {
			if _, err := p.measure(t.Context(), host, 0, 0); err == nil {
				t.Fatal("concurrent measurement allowed")
			}
		}
		buf[len(probeMagic)] = '!'
		if i%2 == 0 {
			p.replies <- probeReply{guest, [16]byte(buf[len(probeMagic)+1 : n]), time.Now()}
			buf[n-1] ^= 1 // counted only if the nonce check fails
		}
		for range 2 { // duplicate replies must be counted once
			if _, err := b.WriteToUDPAddrPort(buf[:n], src); err != nil {
				t.Fatal(err)
			}
		}
	}
	if got := <-done; got.Received != probeSamples/2 || got.Sent != probeSamples {
		t.Fatal("incorrect loss calculation", got)
	}
}

func TestProbeNoReply(t *testing.T) {
	a, _ := loopPair(t)
	p := newProbe(me, a)
	got, err := p.measure(t.Context(), host, 5*time.Millisecond, 100*time.Millisecond)
	if err != nil || got.Sent != probeSamples || got.Received != 0 || got.AverageMS != 0 {
		t.Fatal("no replies should be a completed measurement", got, err)
	}
}

func TestProbeCancellation(t *testing.T) {
	a, b := loopPair(t)
	p := newProbe(me, a)
	for _, stop := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() {
			_, err := p.measure(ctx, host, time.Minute, time.Minute)
			done <- err
		}()
		buf := make([]byte, probeSize)
		if _, _, err := b.ReadFromUDPAddrPort(buf); err != nil {
			cancel()
			t.Fatal(err)
		}
		want := context.Canceled
		if stop {
			a.Close()
			want = errProbe
		} else {
			cancel()
		}
		select {
		case err := <-done:
			cancel()
			if !errors.Is(err, want) {
				t.Fatal("unexpected error", err)
			}
		case <-time.After(time.Second):
			cancel()
			t.Fatal("probe did not release on cancellation")
		}
	}
}
