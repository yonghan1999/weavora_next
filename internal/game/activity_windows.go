//go:build windows && amd64

package game

import (
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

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
