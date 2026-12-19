package game

import (
	"context"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

func TestActivityLifetime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 131*time.Second)
		defer cancel()
		var signals []string
		samples := 0
		start := time.Now()
		watchActivity(ctx, func() activity {
			if time.Since(start) != time.Duration(samples)*2*time.Second || samples >= 66 {
				t.Fatal("expected an immediate check, then every two seconds until cancellation")
			}
			samples++
			// Launch long after connecting, stay active for two samples,
			// lose detection, then restart.
			switch time.Since(start) {
			case 120 * time.Second, 122 * time.Second, 128 * time.Second:
				return activity{"war3": true}
			case 130 * time.Second:
				return activity{}
			}
			return nil
		}, func(msg string) error {
			signals = append(signals, msg)
			return nil
		})
		want := []string{"activity:war3:on", "activity:war3:on", "activity:war3:off", "activity:war3:on", "activity:war3:off"}
		if samples != 66 || !slices.Equal(signals, want) {
			t.Fatalf("unexpected activity signals %q", signals)
		}
	})
}
