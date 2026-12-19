//go:build windows && amd64

package game

import (
	"encoding/binary"
	"net"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestUDPActivityMatchesOnlyKnownEndpoints(t *testing.T) {
	table := make([]byte, 4)
	add := func(port uint16, pid uint32) {
		var row [12]byte
		binary.BigEndian.PutUint16(row[4:], port)
		binary.LittleEndian.PutUint32(row[8:], pid)
		table = append(table, row[:]...)
		binary.LittleEndian.PutUint32(table, uint32(len(table)/12))
	}
	var checked []uint32
	name := func(pid uint32) string {
		checked = append(checked, pid)
		return map[uint32]string{1: "War3.exe", 2: "Notwar3.exe", 4: "wArCrAfT III.EXE"}[pid]
	}
	add(6113, 1) // game on a different port
	add(6112, 0) // no owner
	add(6112, 2) // unrelated program on the game port
	add(6112, 3) // owner vanished
	if active := matchUDPActivity(table, udpRules, name); len(active) != 0 || !slices.Equal(checked, []uint32{2, 3}) {
		t.Fatal("resolved an unrelated process or signaled on port alone")
	}
	add(6112, 4)
	if active := matchUDPActivity(table, udpRules, name); len(active) != 1 || !active["war3"] {
		t.Fatal("did not identify War3")
	}
	for _, malformed := range [][]byte{nil, table[:3], table[:len(table)-1], {255, 255, 255, 255}} {
		if len(matchUDPActivity(malformed, udpRules, name)) != 0 {
			t.Fatal("incomplete table caused a false detection")
		}
	}
}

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
