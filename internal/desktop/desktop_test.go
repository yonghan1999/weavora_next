package desktop

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTrustedOrigin(t *testing.T) {
	for _, origin := range []string{"http://127.0.0.1:9231", "http://[::1]:4567"} {
		got, err := trustedOrigin(origin + "/?v=1#secret")
		if err != nil || got != origin {
			t.Errorf("trustedOrigin(%q) = %q, %v", origin, got, err)
		}
	}
	for _, u := range []string{
		"http://user@127.0.0.1:1234/", "http://127.0.0.1.host:1234/",
		"http://127.0.0.1:1234@outside.example.org:80", "https://outside.example.org/",
		"data:text/html,test", "file:///C:/x", "http://127.0.0.1", "//127.0.0.1:3492",
		"http://192.168.1.1:1234/", "javascript:alert('hello')",
	} {
		if _, err := trustedOrigin(u); err == nil {
			t.Errorf("untrusted address accepted %q", u)
		}
	}
}

func TestDesktopRequestValidation(t *testing.T) {
	// A valid command on an unstarted host reaches the window and returns
	// 503. Invalid requests must fail before reaching any system APIs.
	s := New()
	for _, tc := range []struct {
		action, body string
		status       int
	}{
		{"settings", `{"startup":true,"tray":true,"ptt":"KeyV","hotkeys":true}`, 503},
		{"settings", `{"tray":false,"closeToTray":true,"language":"zh-CN"}`, 503},
		{"settings", `{"closeToTray":false,"language":"en"}`, 503},
		{"settings", `{"closeToTray":"no"}`, 400},
		{"settings", `{"language":"untrusted"}`, 400},
		{"hide", "{}", 503},
		{"quit", "{}", 503},
		{"close", "{}", 503},
		{"settings", `{"ptt":"Delete"}`, 400},
		{"settings", `{"ptt":"KeyM","exe":"anything"}`, 400},
		{"settings", `{"ptt":"F1"}{}`, 400},
		{"settings", `null`, 400},
		{"settings", `{"ptt":"` + strings.Repeat("x", 2048) + `"}`, 400},
		{"resize", `{"edge":"ne"}`, 503},
		{"resize", `{"edge":"other"}`, 400},
		{"unknown", "", 404},
	} {
		req := httptest.NewRequest(http.MethodPost, "/desktop/"+tc.action, strings.NewReader(tc.body))
		res := httptest.NewRecorder()
		s.ServeHTTP(res, req)
		if res.Code != tc.status {
			t.Errorf("%s %s returned %d", tc.action, tc.body, res.Code)
		}
	}
	res := httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/desktop/close", nil))
	if res.Code != http.StatusMethodNotAllowed {
		t.Error("accepted GET")
	}
}

func TestPTTKeys(t *testing.T) {
	for k, vk := range map[string]uintptr{
		"KeyV": 'V', "Digit0": '0', "F12": 0x7b, "Space": 0x20, "ControlRight": 0xa3,
		"F13": 0, "F02": 0, "Key;": 0, "": 0, "Digit9x": 0,
	} {
		if got := virtualKey(k); got != vk {
			t.Errorf("%s = %d, wanted %d", k, got, vk)
		}
	}
}
