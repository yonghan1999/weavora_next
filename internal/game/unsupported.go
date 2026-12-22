//go:build !windows || !amd64

package game

import (
	"context"
	"errors"
)

func RunHelper() bool { return false }

func localActivity() activity { return nil }

func Open(context.Context, string) (*Tunnel, error) {
	return nil, errors.New("游戏联机需要 Windows 10 或 11 x64 桌面客户端")
}

func openWithProgress(ctx context.Context, ip string, _ startupProgress) (*Tunnel, error) {
	return Open(ctx, ip)
}
