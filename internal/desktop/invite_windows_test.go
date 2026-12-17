package desktop

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"testing"
	"time"
	"unsafe"
)

// Two instances of the test executable exercise the real local pipe without
// launching a window, requesting admin rights, or touching a live desktop.
func TestInviteHandoff(t *testing.T) {
	p, err := currentInvitePipe()
	if err != nil {
		t.Fatal(err)
	}
	const key = "WEAVORA_HANDOFF_TEST_PID"
	if pid := os.Getenv(key); pid != "" {
		p.name += "-test-" + pid
		if !p.send(sampleURI) || !p.send(restoreWindowRequest) {
			t.Fatal("secondary launch failed")
		}
		return
	}
	pid := strconv.Itoa(os.Getpid())
	p.name += "-test-" + pid
	shell := New()
	// Capture both notifications without launching WebView2 or taking focus.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const messageOnly = ^uintptr(2) // HWND_MESSAGE
	hwnd, _, err := user.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(utf("STATIC"))),
		0, 0, 0, 0, 0, 0, messageOnly, 0, 0, 0)
	if hwnd == 0 {
		t.Fatal(err)
	}
	defer destroyWindow.Call(hwnd)
	shell.handle.Store(hwnd)
	listener, err := p.listen(shell)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	other := p
	other.session++
	if other.send(sampleURI) || other.send(restoreWindowRequest) || shell.takeInvite() != "" {
		t.Fatal("different session was trusted")
	}
	if p.send("malformed") || p.send("") || shell.takeInvite() != "" {
		t.Fatal("accepted malformed invite")
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, exe, "-test.run=^TestInviteHandoff$")
	child.Env = append(os.Environ(), key+"="+pid)
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("child: %v %s", err, out)
	}
	// Check the original invite before retrying so a mistaken restore that
	// consumes it cannot be masked by a newly queued duplicate.
	if shell.queueInvite(invitePrefix+"https://different.example#"+sampleCode) ||
		!p.send(sampleURI) || shell.takeInvite() != sampleLink || shell.takeInvite() != "" {
		t.Fatal("expected a single invitation after repeated launches")
	}
	for _, id := range []uintptr{wmInvite, wmRestoreWindow} {
		var msg message
		peek := func() bool {
			ok, _, _ := user.NewProc("PeekMessageW").Call(uintptr(unsafe.Pointer(&msg)), hwnd, id, id, 1)
			return ok != 0
		}
		if !peek() || msg.HWND != hwnd || msg.WParam != 0 || msg.LParam != 0 || peek() {
			t.Fatalf("expected exactly one notification %#x", id)
		}
	}
}
