package game

import (
	"encoding/binary"
	"strings"
)

// UDP activity is an optional wake-up hint for games whose discovery traffic
// can bypass Wintun. The game adapter still validates the protocol and version.
type udpRule struct {
	id       string
	port     uint16
	programs []string
}

var udpRules = []udpRule{
	{"war3", 6112, []string{"war3.exe", "Warcraft III.exe", "Frozen Throne.exe"}},
}

func matchUDPActivity(table []byte, rules []udpRule, name func(uint32) string) activity {
	// MIB_UDPTABLE_OWNER_PID on Windows x64: a DWORD count, then rows of
	// three DWORDs (address, network-order port, owner PID).
	const rowSize = 12
	if len(table) < 4 {
		return nil
	}
	count := binary.LittleEndian.Uint32(table)
	if uint64(count) > uint64((len(table)-4)/rowSize) {
		return nil
	}
	active := activity{}
	for i := range int(count) {
		row := table[4+i*rowSize:]
		port := binary.BigEndian.Uint16(row[4:])
		pid := binary.LittleEndian.Uint32(row[8:])
		for _, rule := range rules {
			if port != rule.port || pid == 0 || active[rule.id] {
				continue
			}
			program := name(pid)
			for _, supported := range rule.programs {
				if strings.EqualFold(program, supported) {
					active[rule.id] = true
					break
				}
			}
		}
	}
	return active
}
