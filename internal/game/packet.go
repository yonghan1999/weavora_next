// Package game connects authenticated room peers to one temporary Wintun
// adapter. Only the adapter process runs with elevated privileges.
package game

import (
	"encoding/binary"
	"errors"
	"net/netip"
)

const mtu = 1500

var (
	ErrPacket   = errors.New("已丢弃非房间游戏数据")
	errIP       = errors.New("房间未分配有效的游戏地址")
	errConflict = errors.New("游戏网段与现有网络冲突，请重建房间以重新分配网段")
)

type address [4]byte

func (ip address) member() bool {
	return ip[0] == 10 && ip[3] > 0 && ip[3] <= 12
}

func parseIP(s string) (address, error) {
	ip, err := netip.ParseAddr(s)
	if err != nil || !ip.Is4() || !address(ip.As4()).member() {
		return address{}, errIP
	}
	return ip.As4(), nil
}

func (ip address) room() netip.Prefix {
	return netip.PrefixFrom(netip.AddrFrom4(ip), 24)
}

func (ip address) conflict(other netip.Prefix) bool {
	// The default route is not a subnet conflict. Every specific route,
	// including wide corporate/VPN prefixes, takes priority over this feature.
	return other.Bits() > 0 && ip.room().Overlaps(other)
}

func (ip address) contains(peer address) bool {
	return ip[0] == peer[0] && ip[1] == peer[1] && ip[2] == peer[2]
}

func (ip address) group(dst address) bool {
	return dst == (address{255, 255, 255, 255}) ||
		ip.contains(dst) && dst[3] == 255 ||
		// Game discovery, including Minecraft Java 224.0.2.60.
		// Do not transport link-local control groups 224.0.0.0/24.
		dst[0] >= 224 && dst[0] <= 239 && !(dst[0] == 224 && dst[1] == 0 && dst[2] == 0)
}

func gamePort(p uint16) bool {
	// Skip privileged ports and common remote administration and name
	// discovery protocols. The Windows firewall remains in control.
	return p >= 1024 && p != 1900 && p != 3389 && p != 5353 && p != 5355 && p != 5985 && p != 5986
}

func (ip address) valid(packet []byte, incoming bool) bool {
	// Only ordinary, unfragmented IPv4 packets. Reject options (including
	// source routing), malformed lengths, IP-in-IP and non-TCP/UDP protocols.
	if len(packet) < 28 || len(packet) > mtu || packet[0] != 0x45 ||
		int(binary.BigEndian.Uint16(packet[2:])) != len(packet) ||
		binary.BigEndian.Uint16(packet[6:])&^0x4000 != 0 || packet[8] == 0 {
		return false
	}
	src, dst := address(packet[12:16]), address(packet[16:20])
	if !src.member() || !ip.contains(src) || src == dst {
		return false
	}
	group := ip.group(dst)
	if incoming {
		if src == ip || (!group && dst != ip) {
			return false
		}
	} else if src != ip || !group && (!dst.member() || !ip.contains(dst)) {
		return false
	}

	payload := packet[20:]
	if !gamePort(binary.BigEndian.Uint16(payload)) || !gamePort(binary.BigEndian.Uint16(payload[2:])) {
		return false
	}
	// The TCP/IP stack handles checksums. Validate framing even before
	// handing the packet to Wintun, including variable-sized TCP headers.
	switch packet[9] {
	case 6:
		if group || len(payload) < 20 {
			return false
		}
		n := int(payload[12]>>4) * 4
		return n >= 20 && n <= len(payload)
	case 17:
		return int(binary.BigEndian.Uint16(payload[4:])) == len(payload)
	}
	return false
}
