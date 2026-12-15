// Package signal exchanges WebRTC connection parameters between the room owner
// and prospective guests. Each room belongs to one owner socket. There is no
// persistence, guest-to-guest messaging, or buffering for disconnected peers.
package signal

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxSockets = 512
	maxRooms   = 128
	maxGuests  = 16 // room for up to 11 guests plus handshakes in progress
	maxFrame   = 128 << 10
	ownerGrace = 2 * time.Minute
	roomTTL    = 24 * time.Hour
)

var (
	roomPattern     = regexp.MustCompile(`^[A-Z0-9]{6,12}$`)
	envelopePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

type message struct {
	Type    string `json:"type"`
	Room    string `json:"room,omitempty"`
	Owner   string `json:"owner,omitempty"`
	ID      string `json:"id,omitempty"`
	Data    string `json:"data,omitempty"`
	Message string `json:"message,omitempty"`
}

type session struct {
	owner   string
	host    *socket
	guests  map[string]*socket
	expires time.Time
	grace   *time.Timer
}

type socket struct {
	conn  *websocket.Conn
	out   chan message
	local bool
	room  string
	id    string // empty for a host
	until time.Time
}

type attempts struct {
	start time.Time
	count int
}

// Server can be mounted on an HTTP server. LAN mode reserves room creation
// for the desktop application on the host's loopback interface.
type Server struct {
	mu       sync.Mutex
	rooms    map[string]*session
	clients  map[*socket]bool
	attempts map[netip.Addr]attempts
	sweep    *time.Timer
	lan      bool
	closed   bool
}

func New() *Server {
	return &Server{
		rooms:    make(map[string]*session),
		clients:  make(map[*socket]bool),
		attempts: make(map[netip.Addr]attempts),
	}
}

func (s *Server) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	if s.sweep != nil {
		s.sweep.Stop()
		s.sweep = nil
	}
	clear(s.attempts)
	for c := range s.clients {
		c.conn.Close()
	}
	for _, r := range s.rooms {
		if r.grace != nil {
			r.grace.Stop()
		}
	}
	clear(s.rooms)
}

// Drop expired IP counters even on a quiet server. One timer is shared by
// all sources and stops as soon as there is nothing left to expire.
func (s *Server) expireAttempts() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for ip, a := range s.attempts {
		if now.Sub(a.start) >= time.Minute {
			delete(s.attempts, ip)
		}
	}
	if len(s.attempts) == 0 {
		s.sweep = nil
	} else {
		s.sweep.Reset(time.Minute)
	}
}

func (s *Server) admit(ip netip.Addr, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || len(s.clients) >= maxSockets {
		return false
	}
	// Rotate IPv6 addresses within a /64 as one source. Never trust
	// X-Forwarded-For from a client.
	if ip.Is6() {
		ip = netip.PrefixFrom(ip, 64).Masked().Addr()
	}
	a, exists := s.attempts[ip]
	if !exists && len(s.attempts) >= 4096 {
		return false
	}
	if !exists || now.Sub(a.start) >= time.Minute {
		a = attempts{start: now}
	}
	a.count++
	s.attempts[ip] = a
	if s.sweep == nil {
		s.sweep = time.AfterFunc(time.Minute, s.expireAttempts)
	}
	return a.count <= 60
}

func desktopOrigin(r *http.Request) bool {
	if r.Header.Get("Origin") == "" {
		return true // native clients without a browser Origin
	}
	u, err := url.Parse(r.Header.Get("Origin"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	return u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" && r.Method == http.MethodGet {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.URL.Path != "/ws" || r.Method != http.MethodGet {
		http.NotFound(w, r)
		return
	}
	remote, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || !s.admit(remote.Addr().Unmap(), time.Now()) {
		http.Error(w, "请求过于频繁，请稍后重试", http.StatusTooManyRequests)
		return
	}
	up := websocket.Upgrader{
		HandshakeTimeout: 5 * time.Second,
		CheckOrigin: func(r *http.Request) bool {
			// The public server uses no ambient credentials. The local
			// server must not let a remote website create or join rooms.
			return !s.lan || desktopOrigin(r)
		},
	}
	conn, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	c := &socket{
		conn:  conn,
		out:   make(chan message, 24),
		local: remote.Addr().Unmap().IsLoopback() && net.ParseIP(stripPort(r.Host)).IsLoopback(),
	}
	defer conn.Close()
	s.mu.Lock()
	if s.closed || len(s.clients) >= maxSockets {
		s.mu.Unlock()
		return
	}
	s.clients[c] = true
	s.mu.Unlock()
	defer s.detach(c)

	conn.SetReadLimit(maxFrame)
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	first, ok := c.read()
	if !ok {
		return
	}
	if problem := s.attach(c, first); problem != "" {
		conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
		conn.WriteJSON(message{Type: "error", Message: problem})
		return
	}

	// One reader and one writer per socket. A slow recipient can neither
	// block the room nor cause unbounded memory growth.
	done := make(chan struct{})
	defer close(done)
	go c.writeLoop(done)
	renew := func(string) error {
		return conn.SetReadDeadline(earlier(c.until, time.Now().Add(45*time.Second)))
	}
	conn.SetPongHandler(renew)
	renew("")
	start := time.Now()
	count, bytes := 0, 0
	for {
		m, ok := c.read()
		if !ok || m.Type != "signal" || len(m.Data) > 100000 || len(m.ID) > 64 || !envelopePattern.MatchString(m.Data) {
			return
		}
		if time.Since(start) >= 10*time.Second {
			start, count, bytes = time.Now(), 0, 0
		}
		count++
		bytes += len(m.Data)
		if count > 100 || bytes > 512<<10 {
			return
		}
		s.relay(c, m)
	}
}

func stripPort(host string) string {
	h, _, err := net.SplitHostPort(host)
	if err == nil {
		return h
	}
	return host
}

func earlier(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func (c *socket) read() (message, bool) {
	var m message
	frame, raw, err := c.conn.ReadMessage()
	if err != nil || frame != websocket.TextMessage || json.Unmarshal(raw, &m) != nil {
		return m, false
	}
	return m, true
}

func (c *socket) writeLoop(done <-chan struct{}) {
	tick := time.NewTicker(15 * time.Second)
	defer tick.Stop()
	defer c.conn.Close()
	for {
		select {
		case <-done:
			return
		case <-tick.C:
			if c.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
				return
			}
		case m := <-c.out:
			c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if c.conn.WriteJSON(m) != nil {
				return
			}
		}
	}
}

func (c *socket) send(m message) {
	select {
	case c.out <- m:
	default:
		c.conn.Close()
	}
}

func (s *Server) attach(c *socket, m message) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "信令服务正在关闭"
	}
	if m.Type == "create" && m.Room == "" {
		m.Room = rand.Text()[:12]
	}
	if !roomPattern.MatchString(m.Room) {
		return "无效的房间编号"
	}
	r := s.rooms[m.Room]
	switch m.Type {
	case "create":
		if s.lan && !c.local {
			return "请通过本机创建房间"
		}
		if r != nil {
			if subtle.ConstantTimeCompare([]byte(m.Owner), []byte(r.owner)) != 1 {
				return "房间已存在，凭据不匹配"
			}
			if r.grace != nil {
				r.grace.Stop()
				r.grace = nil
			}
			if r.host != nil {
				r.host.conn.Close()
				r.closeGuests()
			}
		} else {
			if len(s.rooms) >= maxRooms {
				return "房间已满，请稍后再试"
			}
			r = &session{owner: rand.Text(), guests: make(map[string]*socket), expires: time.Now().Add(roomTTL)}
			s.rooms[m.Room] = r
		}
		c.room, c.until = m.Room, r.expires
		r.host = c
		c.send(message{Type: "created", Room: m.Room, Owner: r.owner})
	case "join":
		if r == nil || r.host == nil || time.Now().After(r.expires) {
			return "房间不存在或邀请已过期"
		}
		if len(r.guests) >= maxGuests {
			return "房间已满，请稍后再试"
		}
		// Guest sockets only exchange parameters during the initial
		// handshake. Established WebRTC links don't use this socket.
		c.room, c.id = m.Room, rand.Text()
		c.until = earlier(r.expires, time.Now().Add(90*time.Second))
		r.guests[c.id] = c
		c.send(message{Type: "joined", Room: m.Room, ID: c.id})
		r.host.send(message{Type: "peer", ID: c.id})
	default:
		return "不支持的信令请求"
	}
	return ""
}

func (s *Server) relay(c *socket, m message) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.rooms[c.room]
	if r == nil || r.host == nil {
		return
	}
	if c == r.host {
		if guest := r.guests[m.ID]; guest != nil {
			guest.send(message{Type: "signal", ID: guest.id, Data: m.Data})
		}
	} else if r.guests[c.id] == c && (m.ID == "" || m.ID == c.id) {
		r.host.send(message{Type: "signal", ID: c.id, Data: m.Data})
	}
}

func (r *session) closeGuests() {
	for _, g := range r.guests {
		g.conn.Close()
	}
	clear(r.guests)
}

func (s *Server) detach(c *socket) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.clients, c)
	r := s.rooms[c.room]
	if r == nil {
		return
	}
	if r.host == c {
		r.host = nil
		r.closeGuests()
		if time.Now().After(r.expires) {
			delete(s.rooms, c.room)
			return
		}
		// Keep the name reserved briefly for a host changing networks.
		code := c.room
		r.grace = time.AfterFunc(ownerGrace, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.rooms[code] == r && r.host == nil {
				delete(s.rooms, code)
			}
		})
	} else if r.guests[c.id] == c {
		delete(r.guests, c.id)
		r.host.send(message{Type: "left", ID: c.id})
	}
}
