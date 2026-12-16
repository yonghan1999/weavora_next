package game

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"sync/atomic"
	"time"
)

// Use the OS UDP stack at both ends. A successful response must traverse
// Wintun and both game channels, just like a unicast game datagram.
const (
	probePort    = 45320
	probeMagic   = "WVUDP1"
	probeSize    = len(probeMagic) + 1 + 16
	probeSamples = 10
)

type probeSocket interface {
	ReadFromUDPAddrPort([]byte) (int, netip.AddrPort, error)
	WriteToUDPAddrPort([]byte, netip.AddrPort) (int, error)
	SetWriteDeadline(time.Time) error
}

type probeReply struct {
	from  address
	nonce [16]byte
	at    time.Time
}

type probe struct {
	local   address
	socket  probeSocket
	replies chan probeReply
	done    chan struct{}
	busy    atomic.Bool
}

var activeProbe atomic.Pointer[probe]

func serveProbe(ip address) func() {
	// Never listen on the wildcard or physical address. A busy port must
	// not stop the adapter or affect any other game traffic.
	if !ip.member() {
		return func() {}
	}
	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: ip[:], Port: probePort})
	if err != nil {
		return func() {}
	}
	p := newProbe(ip, socket)
	activeProbe.Store(p)
	return func() {
		activeProbe.Store(nil)
		socket.Close()
		<-p.done
	}
}

func newProbe(ip address, socket probeSocket) *probe {
	p := &probe{local: ip, socket: socket, replies: make(chan probeReply, probeSamples), done: make(chan struct{})}
	go p.listen()
	return p
}

func (p *probe) validPeer(peer address) bool {
	return peer.member() && peer != p.local && p.local.contains(peer)
}

func (p *probe) send(data []byte, dst netip.AddrPort) error {
	if err := p.socket.SetWriteDeadline(time.Now().Add(250 * time.Millisecond)); err != nil {
		return err
	}
	_, err := p.socket.WriteToUDPAddrPort(data, dst)
	return err
}

func (p *probe) listen() {
	defer close(p.done)
	var last [13]time.Time // virtual addresses 1..12
	var buf [mtu]byte
	for {
		n, src, err := p.socket.ReadFromUDPAddrPort(buf[:])
		if err != nil {
			return
		}
		if n != probeSize || string(buf[:len(probeMagic)]) != probeMagic || !src.Addr().Is4() || src.Port() != probePort {
			continue
		}
		from := address(src.Addr().As4())
		if !p.validPeer(from) {
			continue
		}
		now := time.Now()
		switch buf[len(probeMagic)] {
		case '?':
			// Only answer a fixed-size request on the same port. Never
			// reflect arbitrary payloads or reply to replies.
			if now.Sub(last[from[3]]) >= 80*time.Millisecond {
				last[from[3]] = now
				buf[len(probeMagic)] = '!'
				_ = p.send(buf[:n], src)
			}
		case '!':
			select {
			case p.replies <- probeReply{from, [16]byte(buf[len(probeMagic)+1 : n]), now}:
			default:
			}
		}
	}
}

type probeResult struct {
	Sent      int     `json:"sent"`
	Received  int     `json:"received"`
	AverageMS float64 `json:"averageMs"`
}

var errProbe = errors.New("无法收发测试数据，请检查游戏联机是否仍在运行")

func (p *probe) measure(ctx context.Context, peer address, interval, grace time.Duration) (probeResult, error) {
	var result probeResult
	if !p.validPeer(peer) {
		return result, errIP
	}
	if !p.busy.CompareAndSwap(false, true) {
		return result, errors.New("正在测试其他连接，请稍后重试")
	}
	defer p.busy.Store(false)
	dst := netip.AddrPortFrom(netip.AddrFrom4(peer), probePort)
	pending := make(map[[16]byte]time.Time, probeSamples)
	var elapsed time.Duration
	next := time.NewTimer(0)
	defer next.Stop()
	for {
		select {
		case <-ctx.Done():
			return result, ctx.Err()
		case <-p.done:
			return result, errProbe
		case <-next.C:
			if result.Sent == probeSamples {
				return result, nil
			}
			var nonce [16]byte
			rand.Read(nonce[:])
			pending[nonce] = time.Now()
			if err := p.send(append([]byte(probeMagic+"?"), nonce[:]...), dst); err != nil {
				return result, errProbe
			}
			result.Sent++
			if result.Sent == probeSamples {
				next.Reset(grace)
			} else {
				next.Reset(interval)
			}
		case r := <-p.replies:
			sent, ok := pending[r.nonce]
			if !ok || r.from != peer {
				continue
			}
			delete(pending, r.nonce)
			result.Received++
			elapsed += r.at.Sub(sent)
			result.AverageMS = float64(elapsed) / float64(time.Millisecond) / float64(result.Received)
			if result.Received == probeSamples {
				return result, nil
			}
		}
	}
}

// ProbeConnection is protected by the desktop bridge origin and bearer check.
// GameLink routes the resulting packets only to connected, enabled peers.
func ProbeConnection(w http.ResponseWriter, r *http.Request) {
	p := activeProbe.Load()
	if p == nil {
		http.Error(w, "请先开启游戏联机。若已开启，请关闭后再试。仍无法测试时，请检查 UDP 45320 端口是否被占用", http.StatusConflict)
		return
	}
	var req struct{ Local, Peer string }
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 128)).Decode(&req) != nil {
		http.Error(w, errIP.Error(), http.StatusBadRequest)
		return
	}
	local, err := parseIP(req.Local)
	peer, peerErr := parseIP(req.Peer)
	if err != nil || local != p.local || peerErr != nil || !p.validPeer(peer) {
		http.Error(w, errIP.Error(), http.StatusBadRequest)
		return
	}
	result, err := p.measure(r.Context(), peer, 200*time.Millisecond, 1500*time.Millisecond)
	if err != nil {
		http.Error(w, err.Error(), http.StatusConflict)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(result)
}
