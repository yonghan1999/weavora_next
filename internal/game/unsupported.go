//go:build !windows || !amd64

package game

import (
	"context"
	"errors"
)

func RunHelper() bool { return false }

func Open(context.Context, string) (*Tunnel, error) {
	return nil, errors.New("游戏联机需要 Windows 10 或 11 x64 桌面客户端")
}
