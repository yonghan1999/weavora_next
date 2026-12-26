//go:build windows && amd64

package game

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestUDPOwnerLocalBinding(t *testing.T) {
	// Exercise Windows' actual table layout without sending a packet or
	// binding the game's port. Resolve only this test's own process.
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(conn.LocalAddr().(*net.UDPAddr).Port)
	rules := []udpRule{{"test", port, []string{filepath.Base(exe)}}}
	active := matchUDPActivity(udpOwnerTable(), rules, func(pid uint32) string {
		if pid != uint32(os.Getpid()) {
			return ""
		}
		return ownerName(pid)
	})
	if !active["test"] {
		t.Fatal("failed to identify the local UDP socket's owner")
	}
}
