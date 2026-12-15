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

func (*window) notifyInvite()        {}
func (*Shell) listenInvites() func() { return func() {} }
func ForwardInvite(string) bool      { return false }

func Alert(msg string) { log.Print(msg) }
