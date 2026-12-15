package main

import (
	"context"
	"fmt"
	"time"

	"github.com/gorilla/websocket"
)

// One host creates a fresh room, handles three complete join/exchange/leave
// cycles, then disconnects. This exercises the two-minute reservation sweep.
func cycle(ctx context.Context, addr endpoint, n int, data []string) error {
	host, err := addr.connect(ctx, (1+perRoom)*n)
	if err != nil {
		return err
	}
	defer host.Close()
	room, err := create(host, "")
	if err != nil {
		return err
	}
	for i := 0; i < perRoom; i++ {
		conn, err := addr.connect(ctx, (1+perRoom)*n+i+1)
		if err != nil {
			return err
		}
		defer conn.Close()
		g := guest{conn: conn}
		if err = g.join(host, room); err != nil {
			return err
		}
		if err = exchange([]*websocket.Conn{host}, []guest{g}, data[2*i:]); err != nil {
			return err
		}
		if err = g.leave(host); err != nil {
			return err
		}
	}
	return nil
}

func soakSample(pid int, start time.Time, n int) error {
	m, err := measure(pid)
	if err != nil {
		return err
	}
	_, err = fmt.Printf("%.3f,%d,%d,%d,%d,%d,%d\n", time.Since(start).Seconds(), n, n*(1+perRoom), n*perRoom, m.rss, m.fds, m.cpu)
	return err
}

func soak(ctx context.Context, addr endpoint, pid int, duration time.Duration) error {
	data := payloads()
	start := time.Now()
	fmt.Println("elapsed_s,rooms_total,connections_total,roundtrips_total,rss_kib,open_fds,cpu_ticks")
	if err := soakSample(pid, start, 0); err != nil {
		return err
	}
	// 48 new rooms/minute stays below the 128-slot cap, including the
	// reservation and cleanup interval. Never lower admission limits.
	ticker := time.NewTicker(1250 * time.Millisecond)
	defer ticker.Stop()
	end := time.NewTimer(duration)
	defer end.Stop()
	n := 0
	for {
		if err := cycle(ctx, addr, n, data[:]); err != nil {
			return fmt.Errorf("cycle %d: %w", n+1, err)
		}
		n++
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-end.C:
			return soakSample(pid, start, n)
		case <-ticker.C:
			if time.Since(start) >= duration {
				return soakSample(pid, start, n)
			}
			if n%48 == 0 {
				if err := soakSample(pid, start, n); err != nil {
					return err
				}
			}
		}
	}
}
