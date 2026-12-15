package main

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRejectNonRelease(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "driver.zip")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	archive := zip.NewWriter(file)
	for _, name := range []string{"wintun/LICENSE.txt", "wintun/bin/amd64/wintun.dll", "outside.txt"} {
		w, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = w.Write([]byte("tampered")); err != nil {
			t.Fatal(err)
		}
	}
	if err = archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err = file.Close(); err != nil {
		t.Fatal(err)
	}

	out := filepath.Join(dir, "app")
	saved := os.Args
	defer func() { os.Args = saved }()
	os.Args = []string{"getdriver", out, path}
	if err = stage(out); err == nil || !strings.Contains(err.Error(), "SHA-256") {
		t.Fatal("bad release was not rejected", err)
	}
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 0 {
		t.Fatalf("wrote untrusted contents %v, %v", entries, err)
	}
}
