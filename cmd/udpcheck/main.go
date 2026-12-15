// Standalone two-player UDP test. No external dependencies.
package main

import (
	"bufio"
	"crypto/rand"
	"errors"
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

func member(ip netip.Addr) bool {
	if !ip.Is4() {
		return false
	}
	a := ip.As4()
	return a[0] == 10 && a[3] >= 1 && a[3] <= 12
}

func localIP() (netip.Addr, error) {
	var zero netip.Addr
	nic, err := net.InterfaceByName("Weavora Lite")
	if err != nil || nic.Flags&net.FlagUp == 0 {
		return zero, errors.New("找不到已启用的 Weavora Lite 虚拟网卡。请在房间中开启游戏联机，等待显示游戏虚拟 IP 后再试。")
	}
	addrs, err := nic.Addrs()
	if err != nil {
		return zero, err
	}
	for _, address := range addrs {
		if p, err := netip.ParsePrefix(address.String()); err == nil && p.Bits() == 24 && member(p.Addr()) {
			return p.Addr(), nil
		}
	}
	return zero, errors.New("虚拟网卡还未获得房间 IPv4 地址。请重新开启游戏联机。")
}

func peerIP(local netip.Addr, input string) (netip.Addr, error) {
	input = strings.TrimSpace(input)
	if !strings.Contains(input, ".") && member(local) {
		ip := local.String()
		input = ip[:strings.LastIndexByte(ip, '.')+1] + input
	}
	peer, err := netip.ParseAddr(input)
	if err != nil || !member(local) || !member(peer) || !netip.PrefixFrom(local, 24).Contains(peer) || peer == local {
		return netip.Addr{}, errors.New("请输入同一房间内另一位玩家的游戏虚拟 IP，前三段与本机相同，末段为 1 到 12。")
	}
	return peer, nil
}

type result struct {
	requests, replies int
	total             time.Duration
}

func probe(c *net.UDPConn, out io.Writer, limit, interval, grace time.Duration) (result, error) {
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
			fmt.Fprintf(out, "  收到回包 %d　往返 %.1f ms\n", r.replies, float64(delta)/float64(time.Millisecond))
		}
	}
	return r, nil
}

func measure(me, peer netip.Addr) error {
	addr := func(ip netip.Addr) *net.UDPAddr { return net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, port)) }
	c, err := net.DialUDP("udp4", addr(me), addr(peer))
	if err != nil {
		return fmt.Errorf("无法绑定游戏虚拟地址，请检查网卡是否仍在线，或是否重复运行检测工具。%w", err)
	}
	defer c.Close()
	fmt.Printf("\n  %s  ⇄  %s   UDP %d\n  等待对方也启动测试，最多 60 秒。收到回包后再测 4 秒。\n\n", me, peer, port)
	r, err := probe(c, os.Stdout, 60*time.Second, 500*time.Millisecond, 4*time.Second)
	if err != nil {
		return err
	}
	fmt.Printf("\n  收到对方请求 %d 次，本机请求收到有效回包 %d 次。\n", r.requests, r.replies)
	if r.replies > 0 {
		fmt.Printf("  双向 UDP 已验证　平均往返 %.1f ms\n", float64(r.total)/float64(time.Millisecond)/float64(r.replies))
		fmt.Println("  可以在游戏内使用房主虚拟 IP 和游戏自己的端口直接加入。")
		return nil
	}
	if r.requests > 0 {
		return errors.New("收到了对方的请求，但本机没有收到有效回包。请让对方也检查测试结果和防火墙应用权限。")
	}
	return errors.New("未收到对方数据。请确认两边同时运行，互填对方虚拟 IP，房间中显示已直连，游戏联机均已开启。检查防火墙应用权限，不要关闭防火墙。")
}

func run(in *bufio.Scanner) error {
	me, err := localIP()
	if err != nil {
		return err
	}
	fmt.Printf("  本机游戏虚拟 IP　%s\n  双方都运行本工具，各自输入对方的游戏虚拟 IP。\n", me)
	for {
		fmt.Print("\n  对方虚拟 IP（也可只填最后一段数字） > ")
		if !in.Scan() {
			return in.Err()
		}
		peer, err := peerIP(me, in.Text())
		if err != nil {
			fmt.Println(" ", err)
			continue
		}
		return measure(me, peer)
	}
}

func main() {
	fmt.Println("\n  织界 Lite  |  游戏联机 UDP 测试\n  只测试同一房间的虚拟网卡，不修改网络设置。")
	in := bufio.NewScanner(os.Stdin)
	if err := run(in); err != nil {
		fmt.Println("\n  未通过　", err)
	}
	fmt.Print("\n  按回车键退出。")
	in.Scan()
}
