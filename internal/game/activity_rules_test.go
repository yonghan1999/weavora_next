package game

import (
	"encoding/binary"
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

func TestAdditionalUDPActivityRule(t *testing.T) {
	rules := append(slices.Clone(udpRules), udpRule{"demo", 32001, []string{"demo.exe"}})
	table := make([]byte, 4)
	for _, endpoint := range []struct {
		port uint16
		pid  uint32
	}{
		{32002, 50}, // same program, different port
		{32001, 51}, // same port, different program
		{32001, 52},
		{32001, 53}, // already matched
		{6112, 54},
	} {
		var row [12]byte
		binary.BigEndian.PutUint16(row[4:], endpoint.port)
		binary.LittleEndian.PutUint32(row[8:], endpoint.pid)
		table = append(table, row[:]...)
	}
	binary.LittleEndian.PutUint32(table, uint32((len(table)-4)/12))
	var checked []uint32
	name := func(pid uint32) string {
		checked = append(checked, pid)
		if pid == 51 || pid == 54 {
			return "war3.exe"
		}
		return "Demo.EXE"
	}
	active := matchUDPActivity(table, rules, name)
	if len(active) != 2 || !active["demo"] || !active["war3"] || !slices.Equal(checked, []uint32{51, 52, 54}) {
		t.Fatalf("unexpected activity %v or owner lookups %v", active, checked)
	}
	checked = nil
	active = matchUDPActivity(table, udpRules, name)
	if len(active) != 1 || !active["war3"] || !slices.Equal(checked, []uint32{54}) {
		t.Fatalf("additional rule affected built-in selection: %v %v", active, checked)
	}
}
