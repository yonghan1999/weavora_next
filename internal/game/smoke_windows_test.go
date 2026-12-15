//go:build windows && amd64

package game

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"os"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if !RunHelper() {
		os.Exit(m.Run())
	}
}

// This opt-in test exercises the real UAC subprocess and signed driver.
// Windows only. See README.md before running on a development computer.
func TestWindowsAdapter(t *testing.T) {
	if os.Getenv("WEAVORA_TEST_WINTUN") != "1" {
		t.Skip("Wintun integration requires explicit opt-in")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	tunnel, err := Open(ctx, "10.100.22.2")
	if err != nil {
		t.Fatal(err)
	}
	defer tunnel.Close()

	if err = checkRoutes(me, 0); !errors.Is(err, errConflict) {
		t.Fatalf("expected route conflict for duplicate subnet, got %v", err)
	}
	client, err := net.DialUDP("udp4", &net.UDPAddr{IP: me[:]}, &net.UDPAddr{IP: host[:], Port: 25565})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.SetDeadline(time.Now().Add(8 * time.Second))
	payload := "Weavora!"
	if _, err = client.Write([]byte(payload)); err != nil {
		t.Fatal(err)
	}

	// Respond to the actual UDP datagram emitted by Windows. An IPv4 UDP
	// checksum of zero is valid; the symmetric IP checksum is unchanged.
	timeout := time.AfterFunc(8*time.Second, func() { tunnel.Close() })
	defer timeout.Stop()
	for {
		p, err := tunnel.Read()
		if err != nil {
			t.Fatal(err)
		}
		if p[9] != 17 || address(p[16:20]) != host || string(p[28:]) != payload {
			continue
		}
		copy(p[12:16], host[:])
		copy(p[16:20], me[:])
		p[20], p[21], p[22], p[23] = p[22], p[23], p[20], p[21]
		binary.BigEndian.PutUint16(p[26:28], 0)
		if err = tunnel.Write("10.100.22.1", p); err != nil {
			t.Fatal(err)
		}
		break
	}
	var response [64]byte
	n, err := client.Read(response[:])
	if err != nil || string(response[:n]) != payload {
		t.Fatalf("UDP response: %d bytes, %v", n, err)
	}
	client.Close()
	checkProbeOverAdapter(t, ctx, tunnel)
	if err = tunnel.Close(); err != nil {
		t.Fatal(err)
	}
	limit := time.Now().Add(10 * time.Second)
	for {
		if err = checkRoutes(me, 0); err == nil {
			break
		}
		if time.Now().After(limit) {
			t.Fatal("route not cleaned up", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// Use the same socket and measurement code as the member panel. The other
// computer is simulated by replying to packets read from the real adapter.
func checkProbeOverAdapter(t *testing.T, ctx context.Context, tunnel *Tunnel) {
	t.Helper()
	stop := serveProbe(me)
	defer stop()
	p := activeProbe.Load()
	if p == nil {
		t.Fatal("could not bind virtual UDP probe")
	}
	done := make(chan probeResult, 1)
	go func() {
		got, _ := p.measure(ctx, host, 200*time.Millisecond, 1500*time.Millisecond)
		done <- got
	}()
	for requests := 0; requests < probeSamples; {
		data, err := tunnel.Read()
		if err != nil {
			t.Fatal(err)
		}
		if data[9] != 17 || address(data[16:20]) != host || len(data) != 28+probeSize ||
			binary.BigEndian.Uint16(data[20:22]) != probePort || binary.BigEndian.Uint16(data[22:24]) != probePort ||
			string(data[28:28+len(probeMagic)+1]) != probeMagic+"?" {
			continue
		}
		requests++
		copy(data[12:16], host[:])
		copy(data[16:20], me[:])
		binary.BigEndian.PutUint16(data[26:28], 0)
		data[28+len(probeMagic)] = '!'
		if err = tunnel.Write("10.100.22.1", data); err != nil {
			t.Fatal(err)
		}
	}
	if got := <-done; got.Received != probeSamples {
		t.Fatalf("virtual UDP probe replies: %d/%d", got.Received, got.Sent)
	}
}
