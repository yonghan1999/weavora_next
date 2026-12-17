//go:build !windows

package selfstun

import (
	"context"
	"net/netip"
)

func preferred(context.Context) netip.Addr { return netip.Addr{} }
