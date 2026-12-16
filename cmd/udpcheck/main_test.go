package main

import (
	"bufio"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"
	"unicode"
)

func TestDisplayLanguageAndOverrides(t *testing.T) {
	for _, id := range []uint16{0x0804, 0x0404, 0x0c04, 0x1004} {
		if displayLanguage(id) != chinese {
			t.Errorf("expected Chinese for %#x", id)
		}
	}
	for _, id := range []uint16{0x0409, 0x0411, 0x0407, 0} {
		if displayLanguage(id) != english {
			t.Errorf("expected English for %#x", id)
		}
	}
	for _, tc := range []struct {
		args           string
		fallback, want language
		valid          bool
	}{
		{"", chinese, chinese, true},
		{"--lang auto", english, english, true},
		{"--lang en", chinese, english, true},
		{"--lang=zh-CN", english, chinese, true},
		{"--lang en --help", chinese, english, false},
		{"--lang invalid", english, english, false},
		{"--lang zh-CN 10.0.0.1", english, chinese, false},
	} {
		got, valid := options(strings.Fields(tc.args), tc.fallback)
		if got != tc.want || valid != tc.valid {
			t.Errorf("arguments %q: got %v, %t", tc.args, got, valid)
		}
	}
}

func TestBilingualWalkthrough(t *testing.T) {
	me := netip.MustParseAddr("10.20.30.2")
	for _, tc := range []struct {
		lang  language
		terms []string
	}{
		{chinese, []string{"游戏联机", "中转", "另一位队友", "游戏地址", "收到回复 1", "测试通过", "开服队友", "没有收到有效回复", "未收到队友数据", "保留防火墙保护"}},
		{english, []string{"Game link", "relayed", "another player", "Game address", "Reply 1", "test passed", "running the game server", "no valid replies", "No data from your teammate", "Keep the firewall on"}},
	} {
		var out strings.Builder
		ui := console{tc.lang, &out}
		ui.intro()
		input := bufio.NewScanner(strings.NewReader("2\n10.20.31.1\n1\n"))
		peer, err := ui.readPeer(me, input)
		if err != nil || peer.String() != "10.20.30.1" {
			t.Fatal(peer, err)
		}
		ui.reply(1, 20*time.Millisecond)
		if err := ui.report(result{requests: 3, replies: 2, total: 41 * time.Millisecond}); err != nil {
			t.Fatal(err)
		}
		for _, r := range []result{{requests: 1}, {}} {
			err := ui.report(r)
			if err == nil {
				t.Fatal("expected failed test without any valid reply")
			}
			out.WriteString(err.Error())
		}
		text := out.String()
		for _, term := range append(tc.terms, "20.5 ms", "10.20.30.2") {
			if !strings.Contains(text, term) {
				t.Errorf("missing %q in %s", term, text)
			}
		}
		if strings.Contains(text, "%!") || (tc.lang == english && strings.ContainsFunc(text, func(r rune) bool { return unicode.Is(unicode.Han, r) })) {
			t.Errorf("unexpected output: %s", text)
		}
	}
}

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
	run := func(c *net.UDPConn, lang language) {
		ui := console{lang, io.Discard}
		r, err := probe(c, ui.reply, 2*time.Second, 50*time.Millisecond, 400*time.Millisecond)
		t.Log(c.LocalAddr(), r.requests, r.replies, err)
		done <- err == nil && r.requests >= 3 && r.replies >= 3
	}
	go run(a, chinese)
	time.Sleep(140 * time.Millisecond)
	go run(b, english)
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
	ui := console{english, io.Discard}
	r, err := probe(a, ui.reply, 150*time.Millisecond, 25*time.Millisecond, 40*time.Millisecond)
	if err != nil || r.replies != 0 || r.requests != 1 {
		t.Fatal(r, err)
	}
}
