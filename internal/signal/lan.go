package signal

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	discoveryPort = 45773
	beaconVersion = "weavora/1"
	interval      = 3 * time.Second
)

var codePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)

// Room is a LAN advertisement. Use Address + "#" + Invite to join.
// The address is derived from the datagram source, never a supplied URL.
type Room struct {
	Name    string `json:"name"`
	Invite  string `json:"invite"`
	Address string `json:"address"`
}

type beacon struct {
	Version string `json:"v"`
	Name    string `json:"name"`
	Invite  string `json:"invite"`
	Port    int    `json:"port"`
}

type seenRoom struct {
	Room
	last time.Time
}

type LAN struct {
	signal  *Server
	http    *http.Server
	port    int
	udp     *net.UDPConn
	udpErr  error
	done    chan struct{}
	changed chan struct{}
	once    sync.Once
	wg      sync.WaitGroup

	mu     sync.Mutex
	ad     beacon
	routes []netip.Prefix
	rooms  map[string]seenRoom
}

// StartLAN starts the local WebSocket rendezvous service. Discovery is
// best-effort so private direct invitations still work if UDP is unavailable.
func StartLAN() (*LAN, error) {
	listener, err := net.Listen("tcp", ":0")
	if err != nil {
		return nil, err
	}
	l := &LAN{
		signal: New(), port: listener.Addr().(*net.TCPAddr).Port,
		done: make(chan struct{}), changed: make(chan struct{}, 1),
		rooms: make(map[string]seenRoom),
	}
	l.signal.lan = true
	l.http = &http.Server{
		Handler: l.signal, ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout: 20 * time.Second, MaxHeaderBytes: 8 << 10,
	}
	l.wg.Go(func() { l.http.Serve(listener) })
	l.udp, l.udpErr = net.ListenUDP("udp4", &net.UDPAddr{Port: discoveryPort})
	if l.udpErr == nil {
		l.routes = broadcastRoutes()
		l.wg.Go(l.listen)
		l.wg.Go(l.announce)
	}
	return l, nil
}

func (l *LAN) DiscoveryError() error { return l.udpErr }

func (l *LAN) Close() error {
	l.once.Do(func() {
		close(l.done)
		if l.udp != nil {
			l.udp.Close()
		}
		l.http.Close()
		l.signal.Close()
		l.wg.Wait()
	})
	return nil
}

func address(ip netip.Addr, port int) string {
	return fmt.Sprintf("ws://%s/ws", netip.AddrPortFrom(ip, uint16(port)))
}

// Local returns the endpoint for creating the host's room.
func (l *LAN) Local() string {
	return address(netip.MustParseAddr("127.0.0.1"), l.port)
}

// Addresses returns direct invitation endpoints. IPv6 link-local addresses
// require the recipient's interface index and cannot be shared as-is.
func (l *LAN) Addresses() []string {
	addrs := make([]string, 0)
	for _, iface := range lanInterfaces() {
		list, _ := iface.Addrs()
		for _, a := range list {
			if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().IsGlobalUnicast() {
				addrs = append(addrs, address(p.Addr().Unmap(), l.port))
			}
		}
	}
	sort.Strings(addrs)
	return addrs
}

// Publish is opt-in. All devices on the broadcast domain can see the room
// name and invitation code. An empty name or code stops advertising.
func (l *LAN) Publish(name, invite string) {
	b := beacon{beaconVersion, strings.TrimSpace(name), invite, l.port}
	if !b.valid() {
		b = beacon{}
	}
	l.mu.Lock()
	changed := l.ad != b
	l.ad = b
	l.mu.Unlock()
	if changed {
		select {
		case l.changed <- struct{}{}:
		default:
		}
	}
}

func (b beacon) valid() bool {
	return b.Version == beaconVersion && b.Port >= 1024 && b.Port <= 65535 &&
		codePattern.MatchString(b.Invite) && strings.TrimSpace(b.Name) != "" &&
		utf8.RuneCountInString(b.Name) <= 64 &&
		strings.IndexFunc(b.Name, unicode.IsControl) < 0
}

func (l *LAN) Rooms() []Room {
	l.mu.Lock()
	defer l.mu.Unlock()
	list := make([]Room, 0, len(l.rooms))
	for _, r := range l.rooms {
		if time.Since(r.last) < 3*interval && r.Invite != l.ad.Invite {
			list = append(list, r.Room)
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Address < list[j].Address })
	return list
}

// Windows exposes the Wintun friendly name as Interface.Name. Keep game
// addresses out of direct invitations and never send discovery into our
// own tunnel. Windows may append a number to a duplicate adapter name.
func lanInterface(iface net.Interface) bool {
	return iface.Flags&net.FlagUp != 0 && iface.Flags&net.FlagLoopback == 0 &&
		!strings.HasPrefix(strings.ToLower(iface.Name), "weavora lite")
}

func lanInterfaces() []net.Interface {
	ifaces, _ := net.Interfaces()
	eligible := ifaces[:0]
	for _, iface := range ifaces {
		if lanInterface(iface) {
			eligible = append(eligible, iface)
		}
	}
	return eligible
}

func broadcastRoutes() []netip.Prefix {
	var routes []netip.Prefix
	for _, iface := range lanInterfaces() {
		if iface.Flags&net.FlagBroadcast == 0 || iface.Flags&net.FlagPointToPoint != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, a := range addrs {
			p, err := netip.ParsePrefix(a.String())
			if err == nil && p.Addr().Is4() && p.Addr().IsPrivate() && p.Bits() >= 8 && p.Bits() <= 30 && broadcast(p).IsPrivate() {
				routes = append(routes, p)
			}
		}
	}
	return routes
}

func broadcast(route netip.Prefix) netip.Addr {
	v := route.Addr().As4()
	for i := route.Bits(); i < 32; i++ {
		v[i/8] |= 1 << (7 - i%8)
	}
	return netip.AddrFrom4(v)
}

func (l *LAN) announce() {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	refresh := time.NewTicker(15 * time.Second)
	defer refresh.Stop()
	for {
		select {
		case <-l.done:
			return
		case <-refresh.C:
			routes := broadcastRoutes()
			l.mu.Lock()
			l.routes = routes
			l.mu.Unlock()
		case <-tick.C:
		case <-l.changed:
		}
		l.mu.Lock()
		for key, room := range l.rooms {
			if time.Since(room.last) >= 3*interval {
				delete(l.rooms, key)
			}
		}
		ad, routes := l.ad, l.routes
		l.mu.Unlock()
		if ad.Invite == "" {
			continue
		}
		data, _ := json.Marshal(ad)
		for _, route := range routes {
			to := netip.AddrPortFrom(broadcast(route), discoveryPort)
			l.udp.WriteToUDPAddrPort(data, to)
		}
	}
}

func (l *LAN) listen() {
	var buf [1024]byte
	for {
		n, from, err := l.udp.ReadFromUDPAddrPort(buf[:])
		if err != nil {
			return
		}
		if n < 60 || n == len(buf) || from.Port() != discoveryPort || !from.Addr().IsPrivate() {
			continue
		}
		l.observe(from.Addr(), buf[:n])
	}
}

func (l *LAN) observe(source netip.Addr, data []byte) {
	var b beacon
	if json.Unmarshal(data, &b) != nil || !b.valid() {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if b.Invite == l.ad.Invite {
		return
	}
	if _, known := l.rooms[b.Invite]; !known && len(l.rooms) >= 64 {
		return
	}
	for _, p := range l.routes {
		if p.Contains(source) && p.Addr() != source && source != broadcast(p) && source != p.Masked().Addr() {
			l.rooms[b.Invite] = seenRoom{
				Room: Room{b.Name, b.Invite, address(source, b.Port)}, last: time.Now(),
			}
			return
		}
	}
}
