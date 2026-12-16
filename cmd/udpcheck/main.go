// Standalone two-player UDP test. No external dependencies.
package main

import (
	"bufio"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"strings"
	"syscall"
	"time"
)

const port = 45319
const magic = "WVTEST1"
const size = len(magic) + 1 + 16

type language uint8

const (
	english language = iota
	chinese
)

// Windows uses the same primary language for all Chinese display locales.
func displayLanguage(id uint16) language {
	if id&0x3ff == 4 {
		return chinese
	}
	return english
}

func (l language) text(zh, en string) string {
	if l == chinese {
		return zh
	}
	return en
}

func options(args []string, fallback language) (language, bool) {
	flags := flag.NewFlagSet("Weavora-UDP-Check", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	name := flags.String("lang", "auto", "")
	err := flags.Parse(args)
	switch strings.ToLower(*name) {
	case "zh-cn", "zh":
		fallback = chinese
	case "en":
		fallback = english
	case "auto":
	default:
		return fallback, false
	}
	return fallback, err == nil && flags.NArg() == 0
}

type console struct {
	language
	out io.Writer
}

func member(ip netip.Addr) bool {
	if !ip.Is4() {
		return false
	}
	a := ip.As4()
	return a[0] == 10 && a[3] >= 1 && a[3] <= 12
}

func (l language) localIP() (netip.Addr, error) {
	var zero netip.Addr
	nic, err := net.InterfaceByName("Weavora Lite")
	if err != nil || nic.Flags&net.FlagUp == 0 {
		return zero, errors.New(l.text(
			"找不到已启用的 Weavora Lite 网卡。在房间中开启「游戏联机」，允许 Windows 授权，等「游戏地址」出现后再试。",
			"Can't find an active Weavora Lite adapter. Turn on Game link in your room, approve the Windows prompt and wait for a Game address. Then try again."))
	}
	addrs, err := nic.Addrs()
	if err != nil {
		return zero, fmt.Errorf("%s (%w)", l.text("无法读取游戏地址，请重新开启「游戏联机」。",
			"Can't read your Game address. Turn Game link off and back on."), err)
	}
	for _, address := range addrs {
		if p, err := netip.ParsePrefix(address.String()); err == nil && p.Bits() == 24 && member(p.Addr()) {
			return p.Addr(), nil
		}
	}
	return zero, errors.New(l.text("尚未分配游戏地址。请重新开启「游戏联机」。",
		"No Game address yet. Turn Game link off and back on."))
}

func peerIP(local netip.Addr, input string) (netip.Addr, error) {
	input = strings.TrimSpace(input)
	if !strings.Contains(input, ".") && member(local) {
		ip := local.String()
		input = ip[:strings.LastIndexByte(ip, '.')+1] + input
	}
	peer, err := netip.ParseAddr(input)
	if err != nil || !member(local) || !member(peer) || !netip.PrefixFrom(local, 24).Contains(peer) || peer == local {
		return netip.Addr{}, errors.New("invalid teammate address")
	}
	return peer, nil
}

type result struct {
	requests, replies int
	total             time.Duration
}

func probe(c *net.UDPConn, reply func(int, time.Duration), limit, interval, grace time.Duration) (result, error) {
	var r result
	pending := map[[16]byte]time.Time{}
	start := time.Now()
	stop, next := start.Add(limit), start
	var buf [size + 1]byte
	for time.Now().Before(stop) {
		now := time.Now()
		if !now.Before(next) {
			next = now.Add(interval)
			var id [16]byte
			rand.Read(id[:])
			msg := append([]byte(magic+"?"), id[:]...)
			if _, err := c.Write(msg); err != nil {
				return r, err
			}
			pending[id] = now
		}
		deadline := next
		if stop.Before(deadline) {
			deadline = stop
		}
		if err := c.SetReadDeadline(deadline); err != nil {
			return r, err
		}
		n, err := c.Read(buf[:])
		if err != nil {
			// The other user may not have started their copy yet.
			if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, syscall.Errno(10054)) || errors.Is(err, syscall.ECONNREFUSED) {
				continue
			}
			return r, err
		}
		if n != size || string(buf[:len(magic)]) != magic {
			continue
		}
		switch buf[len(magic)] {
		case '?':
			r.requests++
			buf[len(magic)] = '!'
			if _, err := c.Write(buf[:size]); err != nil {
				return r, err
			}
		case '!':
			id := [16]byte(buf[len(magic)+1 : size])
			sent, ok := pending[id]
			if !ok {
				continue
			}
			delete(pending, id)
			delta := time.Since(sent)
			if r.replies == 0 {
				// Keep responding while the peer completes their own measurement.
				stop = time.Now().Add(grace)
			}
			r.replies++
			r.total += delta
			reply(r.replies, delta)
		}
	}
	return r, nil
}

func (ui console) reply(n int, delta time.Duration) {
	fmt.Fprintf(ui.out, ui.text("  收到回复 %d，往返 %.1f ms\n", "  Reply %d, round trip %.1f ms\n"),
		n, float64(delta)/float64(time.Millisecond))
}

func (ui console) measure(me, peer netip.Addr) error {
	addr := func(ip netip.Addr) *net.UDPAddr { return net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, port)) }
	c, err := net.DialUDP("udp4", addr(me), addr(peer))
	if err != nil {
		return fmt.Errorf("%s (%w)", ui.text(
			"无法使用游戏地址的 UDP 45319 端口。请确认「游戏联机」已开启，关闭重复运行的检测工具后重试。",
			"Can't use UDP port 45319 on your Game address. Check that Game link is on and close any other copy of this tool."), err)
	}
	defer c.Close()
	fmt.Fprintf(ui.out, "\n  %s  <->  %s   UDP %d\n", me, peer, port)
	fmt.Fprintln(ui.out, ui.text(
		"  等待队友启动测试，最多 60 秒。收到首次回复后再测 4 秒。",
		"  Waiting up to 60 seconds for your teammate. The test runs for 4 more seconds after the first reply."))
	r, err := probe(c, ui.reply, 60*time.Second, 500*time.Millisecond, 4*time.Second)
	if err != nil {
		return fmt.Errorf("%s (%w)", ui.text("测试中断，请确认双方仍在同一房间，且「游戏联机」已开启。",
			"Test interrupted. Check that both players are still in the same room with Game link on."), err)
	}
	return ui.report(r)
}

func (ui console) report(r result) error {
	fmt.Fprintf(ui.out, ui.text("\n  收到队友请求 %d 次，本机请求收到有效回复 %d 次。\n",
		"\n  Received %d requests from your teammate and %d valid replies to your requests.\n"), r.requests, r.replies)
	if r.replies > 0 {
		fmt.Fprintf(ui.out, ui.text("  双向 UDP 测试通过，平均往返 %.1f ms。\n",
			"  Two-way UDP test passed. Round trips averaged %.1f ms.\n"),
			float64(r.total)/float64(time.Millisecond)/float64(r.replies))
		fmt.Fprintln(ui.out, ui.text(
			"  在游戏里填写开服队友的「游戏地址」。若需要端口，请用游戏里显示的端口。",
			"  In the game, enter the Game address of the teammate running the game server. If asked, use the port shown in the game."))
		return nil
	}
	if r.requests > 0 {
		return errors.New(ui.text(
			"收到了队友的请求，但本机请求没有收到有效回复。请对照双方结果，检查防火墙中的应用权限，保留防火墙保护。",
			"Your teammate's requests arrived, but yours got no valid replies. Compare results and check app permissions on both PCs. Keep the firewall on."))
	}
	return errors.New(ui.text(
		"未收到队友数据。请确认双方在同一房间，均开启「游戏联机」，同时运行本工具并互填对方的游戏地址。检查防火墙中的应用权限，保留防火墙保护。",
		"No data from your teammate. Join the same room, turn on Game link on both PCs and run this tool together. Check each other's Game address and app permissions. Keep the firewall on."))
}

func (ui console) readPeer(me netip.Addr, in *bufio.Scanner) (netip.Addr, error) {
	fmt.Fprintf(ui.out, ui.text("  我的游戏地址　%s\n", "  My game address: %s\n"), me)
	fmt.Fprintln(ui.out, ui.text(
		"  双方都运行本工具。点队友头像，找到对方的「游戏地址」。",
		"  Run this tool on both PCs. Click your teammate's avatar to find their Game address."))
	for {
		fmt.Fprint(ui.out, ui.text("\n  对方的游戏地址（也可只填最后一段数字） > ",
			"\n  Teammate's Game address (or just the last number) > "))
		if !in.Scan() {
			if err := in.Err(); err != nil {
				return netip.Addr{}, fmt.Errorf("%s (%w)", ui.text("无法读取输入，请重新启动工具。", "Can't read your input. Restart this tool."), err)
			}
			return netip.Addr{}, nil
		}
		peer, err := peerIP(me, in.Text())
		if err != nil {
			fmt.Fprintln(ui.out, ui.text(
				"  请填同一房间里另一位队友的游戏地址。前三段与本机相同，最后一段为 1 到 12。",
				"  Enter another player's Game address in this room. The first three numbers must match yours and the last must be 1 to 12."))
			continue
		}
		return peer, nil
	}
}

func (ui console) run(in *bufio.Scanner) error {
	me, err := ui.localIP()
	if err != nil {
		return err
	}
	peer, err := ui.readPeer(me, in)
	if err != nil || !peer.IsValid() {
		return err
	}
	return ui.measure(me, peer)
}

func (ui console) intro() {
	fmt.Fprintln(ui.out, ui.text("\n  织界 Lite  |  游戏联机 UDP 测试", "\n  Weavora Lite  |  Game link UDP test"))
	fmt.Fprintln(ui.out, ui.text(
		"  双方进入同一房间并开启「游戏联机」。直连和中转均可测试。工具不修改网络设置。",
		"  Join the same room and turn on Game link on both PCs. You can test direct and relayed connections. This tool leaves network settings unchanged."))
}

func main() {
	lang, valid := options(os.Args[1:], systemLanguage())
	ui := console{lang, os.Stdout}
	ui.intro()
	if !valid {
		fmt.Fprintln(ui.out, "  Weavora-UDP-Check.exe [--lang auto|zh-CN|en]")
		return
	}
	in := bufio.NewScanner(os.Stdin)
	if err := ui.run(in); err != nil {
		fmt.Fprintln(ui.out, ui.text("\n  未通过。", "\n  Test failed."), err)
	}
	fmt.Fprint(ui.out, ui.text("\n  按回车键退出。", "\n  Press Enter to exit."))
	in.Scan()
}
