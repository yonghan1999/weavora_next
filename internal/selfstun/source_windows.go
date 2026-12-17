package selfstun

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"time"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

// UDP connect selects a source through the OS routing table. Use numeric
// documentation addresses, never send packets or take the probe's port.
func routeSource(ctx context.Context, family, target string) (netip.Addr, error) {
	d := net.Dialer{Timeout: 250 * time.Millisecond}
	c, err := d.DialContext(ctx, family, target)
	if err != nil {
		return netip.Addr{}, err
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap(), nil
}

// Only a missing IPv4 stack or route can be treated as IPv6-only.
// Permission errors and timeouts leave the selected adapter unknown.
func missingIPv4(err error) bool {
	return errors.Is(err, windows.WSAEAFNOSUPPORT) || errors.Is(err, windows.WSAENETUNREACH) ||
		errors.Is(err, windows.WSAEADDRNOTAVAIL)
}

func preferred(ctx context.Context) netip.Addr {
	v6, err := routeSource(ctx, "udp6", "[2001:db8::1]:3478")
	if err != nil || !publicIPv6(v6) {
		return netip.Addr{}
	}
	v4, err := routeSource(ctx, "udp4", "192.0.2.1:3478")
	if err != nil && !missingIPv4(err) {
		return netip.Addr{}
	}
	adapters, err := winipcfg.GetAdaptersAddresses(windows.AF_UNSPEC, winipcfg.GAAFlagSkipAll&^winipcfg.GAAFlagSkipUnicast)
	if err != nil {
		return netip.Addr{}
	}
	for _, a := range adapters {
		if eligible(a, v6, v4) {
			return v6
		}
	}
	return netip.Addr{}
}

// Validate only the selected source. Never fall back to another NIC or
// a stable address. Skip split routes such as an IPv4-only VPN.
func eligible(a *winipcfg.IPAdapterAddresses, v6, v4 netip.Addr) bool {
	if a.OperStatus != winipcfg.IfOperStatusUp || a.TunnelType != winipcfg.TunnelTypeNone ||
		(a.IfType != winipcfg.IfTypeEthernetCSMACD && a.IfType != winipcfg.IfTypeIEEE80211) {
		return false
	}
	const transient = 0x02 // IP_ADAPTER_ADDRESS_TRANSIENT in iptypes.h
	has4, has6 := !v4.IsValid(), false
	for u := a.FirstUnicastAddress; u != nil; u = u.Next {
		ip, ok := netip.AddrFromSlice(u.Address.IP())
		if !ok {
			continue
		}
		if ip.Unmap() == v4 {
			has4 = true
		}
		if ip == v6 && u.DadState == windows.IpDadStatePreferred && u.Flags&transient != 0 &&
			u.SuffixOrigin == windows.IpSuffixOriginRandom && u.PreferredLifetime > 0 &&
			u.PreferredLifetime < ^uint32(0) && u.ValidLifetime > 0 {
			has6 = true
		}
	}
	return has4 && has6
}
