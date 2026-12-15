package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"weavora/internal/desktop"
)

func TestBridge(t *testing.T) {
	h := bridge("test", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }), &localNetwork{})
	for _, tc := range []struct {
		method, url, host, origin, auth string
		code                            int
	}{
		{"GET", "/", address, "", "", 200},
		{"GET", "/voice-processor.js", address, "", "", 200},
		{"GET", "/", "other", "", "", 403},
		{"POST", "/desktop/close", address, "http://" + address, "", 403},
		{"POST", "/desktop/invite", address, "http://" + address, "", 403},
		{"POST", "/desktop/invite", address, "http://other", "Bearer test", 403},
		{"POST", "/desktop/invite", address, "http://" + address, "Bearer test", 204},
		{"POST", "/desktop/close", address, "http://other", "Bearer test", 403},
		{"GET", "/game?ip=10.0.1.1", address, "http://" + address, "Bearer test", 403},
		{"POST", "/game/test", address, "http://" + address, "", 403},
		{"POST", "/game/test", address, "http://other", "Bearer test", 403},
		{"POST", "/game/test", address, "http://" + address, "Bearer test", 409},
		{"POST", "/desktop/close", address, "http://" + address, "Bearer test", 204},
	} {
		r := httptest.NewRequest(tc.method, tc.url, nil)
		r.Host = tc.host
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("Authorization", tc.auth)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s: %d", tc.url, w.Code)
		}
		if tc.url == "/voice-processor.js" && !strings.Contains(w.Header().Get("Content-Type"), "javascript") {
			t.Fatal("audio worklet MIME")
		}
	}
}

// TestEmbeddedClient exercises the production distribution, its CSP and
// local API. It deliberately makes no OS window, driver or hotkey calls.
func TestEmbeddedClient(t *testing.T) {
	if os.Getenv("WEAVORA_BROWSER_TEST") != "1" {
		t.Skip("run after npm ci, npm run build and playwright install chromium")
	}
	l, err := net.Listen("tcp4", address)
	if err != nil {
		t.Fatal(err)
	}
	var token [32]byte
	rand.Read(token[:])
	key := hex.EncodeToString(token[:])
	lan := &localNetwork{}
	defer func() { lan.mu.Lock(); defer lan.mu.Unlock(); lan.stop() }()
	shell := desktop.New()
	stopInvites := shell.ListenInvites("weavora://join?origin=https%3A%2F%2Fjoin.example%3A8443#abcdefghijklmnopqr_-12")
	defer stopInvites()
	desktopSettings := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/desktop/invite" {
			shell.ServeHTTP(w, r)
			return
		}
		if r.URL.Path != "/desktop/settings" {
			t.Errorf("unexpected command %s", r.URL.Path)
		}
		w.WriteHeader(204)
	})
	var worklet atomic.Bool
	handler := bridge(key, desktopSettings, lan)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/voice-processor.js" {
			worklet.Store(true)
		}
		handler.ServeHTTP(w, r)
	})}
	defer server.Close()
	go server.Serve(l)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "scripts/test-embedded.mjs")
	cmd.Stdin = strings.NewReader("http://" + address + "/#native=" + key)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, strings.ReplaceAll(string(out), key, "[redacted]"))
	}

	if !worklet.Load() {
		t.Fatal("no audio processor request")
	}
}
