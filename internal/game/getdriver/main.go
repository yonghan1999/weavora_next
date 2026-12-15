// Command getdriver stages the official amd64 Wintun driver and its license.
// Only explicitly named, independently pinned entries are read from the zip.
// For offline builds, the optional second argument accepts a local archive.
package main

import (
	"archive/zip"
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"weavora/internal/game/driver"
)

const release = "https://www.wintun.net/builds/wintun-0.14.1.zip"

func readZip() (io.ReadCloser, error) {
	if len(os.Args) == 3 {
		return os.Open(os.Args[2])
	}
	client := &http.Client{Timeout: 45 * time.Second}
	res, err := client.Get(release)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		return nil, errors.New(res.Status)
	}
	return res.Body, nil
}

func stage(dir string) error {
	r, err := readZip()
	if err != nil {
		return err
	}
	defer r.Close()
	b, err := io.ReadAll(io.LimitReader(r, 4<<20))
	if err != nil {
		return err
	}
	z, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	for _, item := range []struct{ name, target, digest string }{
		{"LICENSE.txt", "Wintun-LICENSE.txt", driver.License},
		{"bin/amd64/wintun.dll", "wintun.dll", driver.DLL},
	} {
		f, err := z.Open("wintun/" + item.name)
		if err != nil {
			return err
		}
		data, err := io.ReadAll(io.LimitReader(f, 1<<20))
		f.Close()
		if err != nil {
			return err
		}
		if !driver.Matches(data, item.digest) {
			return fmt.Errorf("%s failed SHA-256 verification", item.name)
		}
		if err := os.WriteFile(filepath.Join(dir, item.target), data, 0644); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	if len(os.Args) < 2 || len(os.Args) > 3 {
		log.Fatal("usage: go run ./internal/game/getdriver OUTPUT_DIR [WINTUN_ZIP]")
	}
	if err := stage(os.Args[1]); err != nil {
		log.Fatal(err)
	}
}
