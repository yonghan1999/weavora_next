//go:build !windows

package desktop

import (
	"errors"
	"log"
)

type window struct{}

const displayLanguage uint16 = 0

var errUnsupported = errors.New(Text("桌面功能仅适用于 Windows", "Desktop features require Windows."))

func (*window) execute(command) error { return errUnsupported }
func (*window) Run(string) error      { return errUnsupported }

func (*window) notifyInvite()        {}
func (*Shell) listenInvites() func() { return func() {} }
func ForwardInvite(string) bool      { return false }

func Alert(msg string) { log.Print(msg) }
