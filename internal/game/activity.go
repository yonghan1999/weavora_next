package game

import (
	"context"
	"time"
)

// Only built-in adapter IDs cross the local desktop WebSocket. A missing
// signal (including an unavailable detector) clears any prior activity.
type activity map[string]bool

func watchActivity(ctx context.Context, detect func() activity, send func(string) error) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	var previous activity
	for ctx.Err() == nil {
		current := detect()
		if ctx.Err() != nil {
			return
		}
		for id, active := range previous {
			if active && !current[id] && send("activity:"+id+":off") != nil {
				return
			}
		}
		// Repeat while active so the WebView can schedule work in the tray
		// even if JavaScript timers are throttled.
		for id, active := range current {
			if active && send("activity:"+id+":on") != nil {
				return
			}
		}
		previous = current
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
