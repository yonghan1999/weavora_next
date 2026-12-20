package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

// Use a temporary private test certificate, only trusted by this client.
// Caddy and the signald upstream are bound to loopback ports.
func withProxy(ctx context.Context, caddy, upstream string, test func(endpoint, int) error) error {
	dir, err := os.MkdirTemp("", "weavora-tls-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	key, cert := filepath.Join(dir, "key.pem"), filepath.Join(dir, "cert.pem")
	gen := exec.CommandContext(ctx, "openssl", "req", "-new",
		"-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-x509", "-days", "7",
		"-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert)
	if out, err := gen.CombinedOutput(); err != nil {
		return fmt.Errorf("test certificate: %w: %s", err, out)
	}
	pem, err := os.ReadFile(cert)
	if err != nil {
		return err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(pem) {
		return fmt.Errorf("cannot parse %s", cert)
	}
	addr, err := localAddress()
	if err != nil {
		return err
	}
	frontend := endpoint{addr: addr, tls: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}
	config := fmt.Sprintf(`{
	admin off
	auto_https off
	skip_install_trust
	servers {
		protocols h1 h2
	}
}

https://%s {
	bind 127.0.0.1
	tls "%s" "%s"
	reverse_proxy %s
}
`, addr, cert, key, upstream)
	path := filepath.Join(dir, "Caddyfile")
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		return err
	}
	adapted, err := exec.CommandContext(ctx, caddy, "adapt", "--config", path, "--adapter", "caddyfile").Output()
	if err != nil {
		return err
	}
	var configJSON struct {
		Apps  map[string]json.RawMessage `json:"apps"`
		Admin json.RawMessage            `json:"admin"`
	}
	if err = json.Unmarshal(adapted, &configJSON); err != nil {
		return err
	}
	configJSON.Apps["pki"] = json.RawMessage(`{"certificate_authorities":{"local":{"install_trust":false}}}`)
	encoded, err := json.Marshal(configJSON)
	if err != nil {
		return err
	}
	path = filepath.Join(dir, "proxy.json")
	if err = os.WriteFile(path, encoded, 0600); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, caddy, "run", "--config", path)
	cmd.Env = append(os.Environ(), "XDG_DATA_HOME="+dir, "XDG_CONFIG_HOME="+dir)
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err := cmd.Start(); err != nil {
		return err
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	if err := frontend.ready(ctx); err != nil {
		return fmt.Errorf("Caddy HTTPS /healthz: %w", err)
	}
	return test(frontend, cmd.Process.Pid)
}
