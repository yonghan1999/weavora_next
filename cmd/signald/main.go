// Command signald provides optional WebRTC rendezvous for Weavora Lite.
// Unencrypted HTTP is intentionally confined to loopback (or a local proxy).
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	ossignal "os/signal"
	"syscall"
	"time"

	"weavora/internal/signal"
)

func main() {
	bind := flag.String("listen", "127.0.0.1:8765", "监听地址")
	cert := flag.String("cert", "", "TLS 证书链 PEM 文件")
	key := flag.String("key", "", "TLS 私钥 PEM 文件")
	flag.Parse()

	if (*cert == "") != (*key == "") {
		log.Fatal("请同时指定 -cert 和 -key")
	}
	host, _, err := net.SplitHostPort(*bind)
	if err != nil {
		log.Fatal("请提供有效的主机和端口")
	}
	if *cert == "" && !net.ParseIP(host).IsLoopback() {
		log.Fatal("非回环地址需要使用 -cert 和 -key 启用 TLS")
	}

	hub := signal.New()
	server := &http.Server{
		Addr: *bind, Handler: hub,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8 << 10,
		TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
	}
	ctx, stop := ossignal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		server.Close()
	}()

	listener, err := net.Listen("tcp", *bind)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("织界信令服务 %s  /ws  /healthz  TLS=%t", listener.Addr(), *cert != "")
	if *cert == "" {
		err = server.Serve(listener)
	} else {
		err = server.ServeTLS(listener, *cert, *key)
	}
	hub.Close()
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
