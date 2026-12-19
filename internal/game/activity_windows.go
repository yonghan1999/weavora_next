//go:build windows && amd64

package game

import (
	"encoding/binary"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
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

func localActivity() activity {
	return matchUDPActivity(udpOwnerTable(), udpRules, ownerName)
}

var getExtendedUDPTable = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedUdpTable")

func udpOwnerTable() []byte {
	const udpTableOwnerPID = 1
	if getExtendedUDPTable.Find() != nil {
		return nil
	}
	// A newly bound endpoint can grow the table between calls. Bound retries
	// and allocations, then leave it to the next sample.
	size := uint32(4096)
	for attempt := 0; attempt < 3 && size >= 4 && size <= 4<<20; attempt++ {
		buf := make([]byte, size)
		rc, _, _ := getExtendedUDPTable.Call(uintptr(unsafe.Pointer(&buf[0])),
			uintptr(unsafe.Pointer(&size)), 0, windows.AF_INET, udpTableOwnerPID, 0)
		if rc == 0 && size <= uint32(len(buf)) {
			return buf[:size]
		}
		if rc != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) {
			return nil
		}
	}
	return nil
}

func matchUDPActivity(table []byte, rules []udpRule, name func(uint32) string) activity {
	// MIB_UDPTABLE_OWNER_PID on Windows x64: a DWORD count, then rows of
	// three DWORDs (address, network-order port, owner PID).
	const rowSize = 12
	if len(table) < 4 || int(binary.LittleEndian.Uint32(table)) > (len(table)-4)/rowSize {
		return nil
	}
	active := activity{}
	for i := range int(binary.LittleEndian.Uint32(table)) {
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

// Resolve only the owner of a matching port in our Windows session. Never
// enumerate running programs or send a process ID or path to the WebView.
func ownerName(pid uint32) string {
	var current, owner uint32
	if windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &current) != nil ||
		windows.ProcessIdToSessionId(pid, &owner) != nil || owner != current {
		return ""
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(proc)
	path := make([]uint16, 32768)
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(proc, 0, &path[0], &n) != nil {
		return ""
	}
	return filepath.Base(windows.UTF16ToString(path[:n]))
}
