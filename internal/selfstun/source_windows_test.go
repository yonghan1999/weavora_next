package selfstun

import (
	"context"
	"net"
	"net/netip"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/windows/tunnel/winipcfg"
)

func TestMissingIPv4(t *testing.T) {
	if !missingIPv4(&net.OpError{Err: windows.WSAENETUNREACH}) || missingIPv4(windows.WSAEACCES) ||
		missingIPv4(context.DeadlineExceeded) {
		t.Fatal("failed route check mistaken for IPv6-only")
	}
}

func testUnicast(ip netip.Addr) *windows.IpAdapterUnicastAddress {
	sa := windows.SocketAddress{Sockaddr: &syscall.RawSockaddrAny{}, SockaddrLength: 28}
	sa.Sockaddr.Addr.Family = windows.AF_INET6
	if ip.Is4() {
		sa.Sockaddr.Addr.Family = windows.AF_INET
		sa.SockaddrLength = 16
	}
	copy(sa.IP(), ip.AsSlice())
	return &windows.IpAdapterUnicastAddress{
		Address: sa, Flags: 2, SuffixOrigin: windows.IpSuffixOriginRandom,
		DadState: windows.IpDadStatePreferred, PreferredLifetime: 300, ValidLifetime: 600,
	}
}

func TestSelectedAdapter(t *testing.T) {
	v6, v4 := netip.MustParseAddr("2400:3200::1"), netip.MustParseAddr("192.0.2.10")
	u := testUnicast(v6)
	u.Next = testUnicast(v4)
	a := winipcfg.IPAdapterAddresses{
		OperStatus: winipcfg.IfOperStatusUp, IfType: winipcfg.IfTypeIEEE80211, FirstUnicastAddress: u,
	}
	if !eligible(&a, v6, v4) || !eligible(&a, v6, netip.Addr{}) {
		t.Fatal("selected dual-stack or IPv6-only route rejected")
	}
	if eligible(&a, v6.Next(), v4) || eligible(&a, v6, v4.Next()) {
		t.Fatal("used an unselected address or split route")
	}
	for _, change := range []func(*winipcfg.IPAdapterAddresses){
		func(a *winipcfg.IPAdapterAddresses) { a.OperStatus = winipcfg.IfOperStatusDown },
		func(a *winipcfg.IPAdapterAddresses) { a.IfType = winipcfg.IfTypePPP },
		func(a *winipcfg.IPAdapterAddresses) { a.TunnelType = winipcfg.TunnelTypeTeredo },
		func(a *winipcfg.IPAdapterAddresses) { a.FirstUnicastAddress.Flags = 0 },
		func(a *winipcfg.IPAdapterAddresses) {
			a.FirstUnicastAddress.SuffixOrigin = windows.IpSuffixOriginManual
		},
		func(a *winipcfg.IPAdapterAddresses) { a.FirstUnicastAddress.PreferredLifetime = ^uint32(0) },
		func(a *winipcfg.IPAdapterAddresses) { a.FirstUnicastAddress.DadState = windows.IpDadStateDeprecated },
		func(a *winipcfg.IPAdapterAddresses) { a.FirstUnicastAddress.PreferredLifetime = 0 },
		func(a *winipcfg.IPAdapterAddresses) { a.FirstUnicastAddress.ValidLifetime = 0 },
	} {
		b, v := a, *u
		b.FirstUnicastAddress = &v
		change(&b)
		if eligible(&b, v6, v4) {
			t.Error("accepted an unsuitable interface or address")
		}
	}
}
