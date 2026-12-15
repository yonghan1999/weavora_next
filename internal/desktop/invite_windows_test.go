package desktop

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"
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
		if !p.send(sampleURI) {
			t.Fatal("secondary launch failed")
		}
		return
	}
	pid := strconv.Itoa(os.Getpid())
	p.name += "-test-" + pid
	shell := New()
	listener, err := p.listen(shell)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	other := p
	other.session++
	if other.send(sampleURI) || shell.takeInvite() != "" {
		t.Fatal("different session was trusted")
	}
	if p.send("malformed") || shell.takeInvite() != "" {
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
	if !p.send(sampleURI) || shell.takeInvite() != sampleLink || shell.takeInvite() != "" {
		t.Fatal("expected a single invitation after repeated launches")
	}
}
