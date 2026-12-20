// Command bench compares the resident memory of two Linux signald binaries.
// Each fresh process receives only local WebSocket traffic on 127.0.0.1.
package main

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
)

const (
	rooms      = 128
	perRoom    = 3
	frameBytes = 6144
	deadline   = 3 * time.Second
)

type message struct {
	Type  string `json:"type"`
	Room  string `json:"room,omitempty"`
	Owner string `json:"owner,omitempty"`
	ID    string `json:"id,omitempty"`
	Data  string `json:"data,omitempty"`
}

// Use the same payloads in all runs. Test bytes are synthetic and contain
// no user data. The server handles only the base64url-encoded envelope.
func payloads() [2 * rooms * perRoom]string {
	var result [2 * rooms * perRoom]string
	rng := rand.New(rand.NewSource(108))
	b := make([]byte, 3*frameBytes/4)
	for i := range result {
		_, _ = rng.Read(b)
		result[i] = base64.RawURLEncoding.EncodeToString(b)
	}
	return result
}

type endpoint struct {
	addr     string
	tls      *tls.Config
	sessions []string
}

func (e endpoint) url(prefix, path string) string {
	if e.tls != nil {
		prefix += "s"
	}
	return prefix + "://" + e.addr + path
}

func (e endpoint) ready(ctx context.Context) error {
	client := &http.Client{
		Transport:     &http.Transport{DisableKeepAlives: true, TLSClientConfig: e.tls},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       500 * time.Millisecond,
	}
	ctx, cancel := context.WithTimeout(ctx, deadline)
	defer cancel()
	for {
		req, err := http.NewRequestWithContext(ctx, "GET", e.url("http", "/healthz"), nil)
		if err != nil {
			return err
		}
		if resp, err := client.Do(req); err == nil {
			resp.Body.Close()
			if resp.StatusCode != 204 {
				return fmt.Errorf("health check: %s", resp.Status)
			}
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(15 * time.Millisecond):
		}
	}
}

func send(c *websocket.Conn, m message) error {
	if err := c.SetWriteDeadline(time.Now().Add(deadline)); err != nil {
		return err
	}
	return c.WriteJSON(m)
}

func read(c *websocket.Conn, kind string) (message, error) {
	var m message
	if err := c.SetReadDeadline(time.Now().Add(deadline)); err != nil {
		return m, err
	}
	if err := c.ReadJSON(&m); err != nil {
		return m, err
	}
	if m.Type != kind {
		return m, fmt.Errorf("expected %s, got %q", kind, m.Type)
	}
	return m, nil
}

func (e endpoint) connect(ctx context.Context, i int) (*websocket.Conn, error) {
	// Simulate 16 sources, 32 local clients per source. Both servers retain
	// their usual per-source admission limits. No external target.
	source := &net.TCPAddr{IP: net.IPv4(127, 0, 0, byte(2+i%16))}
	d := websocket.Dialer{
		NetDialContext:   (&net.Dialer{LocalAddr: source}).DialContext,
		HandshakeTimeout: deadline,
		TLSClientConfig:  e.tls,
	}
	var ticket string
	if e.sessions != nil {
		transport := &http.Transport{TLSClientConfig: e.tls, DialContext: d.NetDialContext, DisableKeepAlives: true}
		client := &http.Client{Transport: transport, Timeout: deadline, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		req, err := http.NewRequestWithContext(ctx, "POST", e.url("http", "/v1/account/ticket"), strings.NewReader(`{"service":"room"}`))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+e.sessions[i])
		response, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		var reply struct{ Ticket string }
		if response.StatusCode != 200 || json.NewDecoder(response.Body).Decode(&reply) != nil || len(reply.Ticket) != 64 {
			return nil, fmt.Errorf("ticket %d: %s", i, response.Status)
		}
		ticket = reply.Ticket
	}
	c, resp, err := d.DialContext(ctx, e.url("ws", "/ws"), nil)
	if err != nil {
		if resp != nil {
			resp.Body.Close()
			return nil, fmt.Errorf("connection %d: %w (%s)", i+1, err, resp.Status)
		}
		return nil, err
	}
	if ticket != "" {
		if err = c.SetWriteDeadline(time.Now().Add(deadline)); err == nil {
			err = c.WriteMessage(websocket.TextMessage, []byte(ticket))
		}
		if err != nil {
			c.Close()
			return nil, err
		}
	}
	c.SetReadLimit(128 << 10)
	return c, nil
}

func create(h *websocket.Conn, name string) (string, error) {
	if err := send(h, message{Type: "create", Room: name}); err != nil {
		return "", err
	}
	m, err := read(h, "created")
	if err != nil {
		return "", err
	}
	if m.Room == "" || (name != "" && m.Room != name) || m.Owner == "" {
		return "", errors.New("invalid create response")
	}
	return m.Room, nil
}

type guest struct {
	conn *websocket.Conn
	id   string
}

func (g *guest) join(host *websocket.Conn, room string) error {
	if err := send(g.conn, message{Type: "join", Room: room}); err != nil {
		return err
	}
	m, err := read(g.conn, "joined")
	if err != nil {
		return err
	}
	peer, err := read(host, "peer")
	if err != nil {
		return err
	}
	if m.ID == "" || peer.ID != m.ID || m.Room != room || m.Owner != "" {
		return errors.New("incorrect guest assignment")
	}
	g.id = m.ID
	return nil
}

func (g guest) leave(host *websocket.Conn) error {
	g.conn.Close()
	m, err := read(host, "left")
	if err != nil {
		return err
	}
	if m.ID != g.id {
		return errors.New("incorrect guest departure")
	}
	return nil
}

// Each batch has one guest in every room. Send 128 offers before reading
// replies. Verify both directions so a dropped connection invalidates a run.
func exchange(hosts []*websocket.Conn, batch []guest, data []string) error {
	for i, h := range hosts {
		if err := send(h, message{Type: "signal", ID: batch[i].id, Data: data[2*i]}); err != nil {
			return err
		}
	}
	for i, g := range batch {
		m, err := read(g.conn, "signal")
		if err != nil {
			return err
		}
		if m.ID != g.id || m.Data != data[2*i] || m.Owner != "" {
			return errors.New("incorrect offer delivery")
		}
		if err := send(g.conn, message{Type: "signal", ID: g.id, Data: data[2*i+1]}); err != nil {
			return err
		}
	}
	for i, h := range hosts {
		m, err := read(h, "signal")
		if err != nil {
			return err
		}
		if m.ID != batch[i].id || m.Data != data[2*i+1] || m.Owner != "" {
			return errors.New("incorrect answer delivery")
		}
	}
	return nil
}

type trial struct {
	round, order int
	target       string
	settle       time.Duration
	proxyPID     int
	start        time.Time
}

func (t trial) sample(ctx context.Context, pid int, stage string, owners, guests, exchanges int) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(t.settle):
	}
	if err := t.report(pid, t.target, stage, owners, guests, exchanges); err != nil {
		return err
	}
	if t.proxyPID != 0 {
		return t.report(t.proxyPID, "caddy", stage, owners, guests, exchanges)
	}
	return nil
}

func (t trial) report(pid int, target, stage string, owners, guests, exchanges int) error {
	metrics, err := measure(pid)
	if err != nil {
		return err
	}
	_, err = fmt.Printf("%d,%d,%s,%s,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%d,%.3f\n", t.round, t.order, target, stage,
		owners, guests, owners+guests, exchanges, exchanges*2*frameBytes, metrics.rss, metrics.pss,
		metrics.private, metrics.peak, metrics.fds, metrics.cpu, time.Since(t.start).Seconds())
	return err
}

func localAddress() (string, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	return l.Addr().String(), l.Close()
}

const seed = `
import hashlib, secrets, sqlite3, sys, time
from pathlib import Path
now = int(time.time()*1000)
with sqlite3.connect((Path(sys.argv[1])/"accounts.sqlite3").as_uri()+"?mode=rw",uri=True) as db:
    for i in range(512):
        uid, token = secrets.token_hex(16),secrets.token_hex(32)
        db.execute("INSERT INTO users VALUES (?,?,?,?)",(uid,"Bench",f"bench{i}@example.test",now))
        db.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,NULL)",(secrets.token_hex(16),hashlib.sha256(token.encode()).digest(),uid,"bench",now,now+3600000))
        print(token)
`

// Start the server on a private loopback port. Every test gets a clean hub.
func withServer(ctx context.Context, path string, args []string, test func(endpoint, int) error) error {
	addr, err := localAddress()
	if err != nil {
		return err
	}
	server := endpoint{addr: addr}
	var dir string
	if len(args) > 0 {
		dir, err = os.MkdirTemp("", "weavora-bench-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(dir)
		args = append(args, "-registry", dir, "-public", "wss://bench.example.test/ws")
	}
	cmd := exec.CommandContext(ctx, path, append([]string{"-listen", addr}, args...)...)
	if len(args) == 0 {
		cmd.Env = append(os.Environ(), "WEAVORA_PROTOCOL_TEST=1")
	}
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err = cmd.Start(); err != nil {
		return err
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	if err = server.ready(ctx); err != nil {
		return err
	}
	if dir != "" {
		// A disposable local database, using a separate identity for each connection.
		out, err := exec.CommandContext(ctx, "python3", "-I", "-c", seed, dir).Output()
		if err != nil {
			return fmt.Errorf("preparing local test accounts: %w", err)
		}
		server.sessions = strings.Fields(string(out))
		if len(server.sessions) != rooms*(perRoom+1) {
			return errors.New("missing test accounts")
		}
	}
	return test(server, cmd.Process.Pid)
}

func (t trial) run(ctx context.Context, data []string, server endpoint, pid int) error {
	t.start = time.Now()
	var err error
	if err = t.sample(ctx, pid, "idle", 0, 0, 0); err != nil {
		return err
	}

	var hosts []*websocket.Conn
	var guests []guest
	defer func() {
		for _, g := range guests {
			g.conn.Close()
		}
		for _, h := range hosts {
			h.Close()
		}
	}()
	room := func(i int) string { return fmt.Sprintf("TEST%08d", i) }
	for i := 0; i < rooms; i++ {
		h, err := server.connect(ctx, i)
		if err != nil {
			return err
		}
		hosts = append(hosts, h)
		if _, err = create(h, room(i)); err != nil {
			return err
		}
	}
	if err = t.sample(ctx, pid, "hosts", rooms, 0, 0); err != nil {
		return err
	}

	for i := 0; i < rooms*perRoom; i++ {
		g, err := server.connect(ctx, rooms+i)
		if err != nil {
			return err
		}
		guests = append(guests, guest{conn: g})
		if err = guests[i].join(hosts[i%rooms], room(i%rooms)); err != nil {
			return err
		}
	}
	if err = t.sample(ctx, pid, "connected", rooms, len(guests), 0); err != nil {
		return err
	}
	for i := 0; i < len(guests); i += rooms {
		if err = exchange(hosts, guests[i:i+rooms], data[2*i:]); err != nil {
			return err
		}
	}
	if err = t.sample(ctx, pid, "exchanged", rooms, len(guests), len(guests)); err != nil {
		return err
	}
	for i, g := range guests {
		if err = g.leave(hosts[i%rooms]); err != nil {
			return err
		}
	}
	if err = t.sample(ctx, pid, "after_guests", rooms, 0, len(guests)); err != nil {
		return err
	}
	for _, h := range hosts {
		h.Close()
	}
	return t.sample(ctx, pid, "disconnected", 0, 0, len(guests))
}

func main() {
	rounds := flag.Int("rounds", 3, "number of alternating paired runs")
	settle := flag.Duration("settle", 700*time.Millisecond, "delay before each memory snapshot (max 5s)")
	soakDuration := flag.Duration("soak", 0, "cycle rooms and guests on a single server for a duration (e.g. 1h)")
	caddy := flag.String("caddy", "", "Caddy executable for TLS benchmark of a single Rust service")
	flag.Parse()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if *soakDuration > 0 && flag.NArg() == 1 && *caddy == "" {
		if err := withServer(ctx, flag.Arg(0), nil, func(addr endpoint, pid int) error {
			return soak(ctx, addr, pid, *soakDuration)
		}); err != nil {
			log.Fatal(err)
		}
		return
	}
	names := []string{"go", "rust"}
	var args []string
	if *caddy != "" {
		names = []string{"rust_tls"}
		args = []string{"-trusted-proxy", "127.0.0.1"}
	}
	if *soakDuration != 0 || flag.NArg() != len(names) || *rounds < 1 || *settle <= 0 || *settle > 5*time.Second {
		log.Fatal("usage: bench [-rounds 3] [-settle 700ms] (GO RUST | -caddy CADDY RUST | -soak 1h RUST)")
	}
	data := payloads()
	fmt.Println("round,order,target,phase,rooms,guests,connections,roundtrips,signal_bytes,rss_kib,pss_kib,private_kib,vmhwm_kib,open_fds,cpu_ticks,elapsed_s")
	for r := 1; r <= *rounds; r++ {
		for j := range names {
			k := (r - 1 + j) % len(names)
			t := trial{round: r, order: j + 1, target: names[k], settle: *settle}
			if err := withServer(ctx, flag.Arg(k), args, func(server endpoint, pid int) error {
				if *caddy == "" {
					return t.run(ctx, data[:], server, pid)
				}
				return withProxy(ctx, *caddy, server.addr, func(proxy endpoint, proxyPID int) error {
					proxy.sessions = server.sessions
					t.proxyPID = proxyPID
					return t.run(ctx, data[:], proxy, pid)
				})
			}); err != nil {
				log.Fatalf("round %d %s: %v", r, t.target, err)
			}
		}
	}
}
