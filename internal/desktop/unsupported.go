//go:build !windows

package desktop

import (
	"errors"
	"log"
)

type window struct{}

var errUnsupported = errors.New("桌面功能仅适用于 Windows")

func (*window) execute(command) error { return errUnsupported }
func (*window) Run(string) error      { return errUnsupported }

func Alert(msg string) { log.Print(msg) }
