package selfstun

import (
	"context"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The browser must exchange its own endpoints, never the discovery port.
// A loopback-only URL keeps this test independent of the machine's uplink.
func TestBrowserGathering(t *testing.T) {
	if os.Getenv("WEAVORA_BROWSER_TEST") != "1" {
		t.Skip("run after npm ci and playwright install chromium")
	}
	var s Server
	defer s.Close()
	url := s.listen(t.Context(), netip.IPv6Loopback())
	if url == "" {
		t.Skip("IPv6 loopback unavailable")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", filepath.Join("scripts", "test-selfstun.mjs"))
	cmd.Dir = filepath.Join("..", "..")
	cmd.Stdin = strings.NewReader(url)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
}
