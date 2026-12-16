package desktop

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
)

const (
	sampleCode = "abcdefghijklmnopqr_-12"
	sampleURI  = invitePrefix + "https%3A%2F%2Fjoin.example%3A8443#" + sampleCode
	sampleLink = "https://join.example:8443/#" + sampleCode
)

func TestLaunchInvite(t *testing.T) {
	if got, err := LaunchInvite(nil); got != "" || err != nil {
		t.Fatal("regular launch rejected")
	}
	for encoded, expected := range map[string]string{
		"https%3A%2F%2Fjoin.example%3A8443":                      "https://join.example:8443",
		"https://join.example":                                   "https://join.example",
		"https%3A%2F%2F8.8.8.8":                                  "https://8.8.8.8",
		"https%3A%2F%2F%5B2606%3A4700%3A4700%3A%3A1111%5D%3A443": "https://[2606:4700:4700::1111]:443",
	} {
		uri := invitePrefix + encoded + "#" + sampleCode
		arg, err := LaunchInvite([]string{"--invite", uri})
		if err != nil || arg != uri || inviteLink(arg) != expected+"/#"+sampleCode {
			t.Errorf("could not open %s", encoded)
		}
	}
	bad := [][]string{
		{"--invite"}, {"--invite", sampleURI, "extra"}, {"--invite", "--weavora-game-helper"},
		{"--invite", sampleLink}, {"--invite", "weavora://join#" + sampleCode},
		{"--invite", sampleURI + "a"}, {"--invite", sampleURI[:len(sampleURI)-1]},
		{"--invite", sampleURI + "\n"}, {"--invite", sampleURI + "%22"},
		{"--invite", sampleURI + "&password=secret"},
		{"--invite", sampleURI + "#other"}, {"--invite", string(make([]byte, maxInviteSize+1))},
	}
	for _, origin := range []string{
		"http://join.example", "javascript:join.example", "https://",
		"https://bad@join.example", "https://join.example:0", "https://join.example:",
		"https://join.example:65536", "https://join.example:abc", "https://[abc]",
		"https://bad%5Cjoin.example", "https://join.example/redirect", "https://join.example?foo",
		"https://join.example%26origin%3Dhttps://bad", "https://join.example%23secret",
		"https://join.example%0D%0A", "https://-bad.example", "https://join..example",
		"https://join.example%zz", "https://join.example%22%20--invite",
	} {
		bad = append(bad, []string{"--invite", invitePrefix + origin + "#" + sampleCode})
	}
	for i, args := range bad {
		if got, err := LaunchInvite(args); got != "" || err == nil || strings.Contains(err.Error(), sampleCode) {
			t.Fatalf("case %d accepted invalid launch or leaked a credential", i)
		}
	}
}

func TestInviteDelivery(t *testing.T) {
	s := New()
	if !s.queueInvite(sampleURI) || !s.queueInvite(sampleURI) {
		t.Fatal("unexpected failure queuing duplicate")
	}
	if s.queueInvite(strings.Replace(sampleURI, "join.example", "different.example", 1)) {
		t.Fatal("new link replaced pending request")
	}
	if s.queueInvite("untrusted") {
		t.Fatal("invalid URI accepted")
	}
	get := httptest.NewRecorder()
	s.ServeHTTP(get, httptest.NewRequest(http.MethodGet, "/desktop/invite", nil))
	if get.Code != http.StatusMethodNotAllowed || strings.Contains(get.Body.String(), sampleCode) {
		t.Fatal("GET exposed the invitation")
	}
	var wg sync.WaitGroup
	delivered := make(chan string, 8)
	for i := 0; i < cap(delivered); i++ {
		wg.Go(func() {
			resp := httptest.NewRecorder()
			s.ServeHTTP(resp, httptest.NewRequest(http.MethodPost, "/desktop/invite", nil))
			switch resp.Code {
			case http.StatusOK:
				var link string
				if json.Unmarshal(resp.Body.Bytes(), &link) != nil || resp.Header().Get("Content-Type") != "application/json" {
					t.Error("invalid JSON response")
				}
				delivered <- link
			case http.StatusNoContent:
				if resp.Body.Len() > 0 {
					t.Error("unexpected payload")
				}
			default:
				t.Errorf("unexpected status %d", resp.Code)
			}
		})
	}
	wg.Wait()
	if len(delivered) != 1 || <-delivered != sampleLink {
		t.Fatal("expected a single HTTPS invitation")
	}
	if !s.queueInvite(sampleURI) || s.takeInvite() != sampleLink {
		t.Fatal("invitation cannot be opened again")
	}
}

func TestPermanentInviteActivation(t *testing.T) {
	const fragment = "#room=0123456789abcdef0123456789abcdef"
	for _, host := range []string{"join.example.org", "join.example.org:8443", "8.8.8.8", "[2606:4700:4700::1111]:9443"} {
		origin := "https://" + host
		uri := invitePrefix + url.QueryEscape(origin) + fragment
		got, err := LaunchInvite([]string{"--invite", uri})
		if err != nil || got != uri || inviteLink(uri) != origin+"/"+fragment {
			t.Fatal("valid permanent invitation rejected or changed")
		}
		s := New()
		if !s.queueInvite(uri) || s.takeInvite() != origin+"/"+fragment || s.takeInvite() != "" {
			t.Fatal("cold-start invitation was not delivered exactly once")
		}
	}
	for _, bad := range []string{
		strings.ToUpper(fragment), fragment[:len(fragment)-1], fragment + "f", fragment + "#more", fragment + "?x",
		strings.Replace(fragment, "=", "%3D", 1), strings.Replace(fragment, "f", "F", 1), fragment + "&token=bad",
	} {
		uri := invitePrefix + "https://join.example.org" + bad
		if got, err := LaunchInvite([]string{"--invite", uri}); got != "" || err == nil || strings.Contains(err.Error(), "012345") {
			t.Fatal("invalid permanent fragment accepted or exposed")
		}
	}
}

func TestProtocolRequiresPublicAuthority(t *testing.T) {
	for _, host := range []string{
		"localhost", "localhost:8443", "x.localhost", "a.local", "x.lan", "x.home.arpa", "single",
		"0", "127.0.0.1", "127.1", "0x7f000001", "10.0.0.1", "172.16.0.1", "192.168.1.1",
		"169.254.0.1", "100.64.0.1", "198.51.100.1", "203.0.113.42", "224.0.0.1",
		"[::1]", "[::ffff:8.8.8.8]", "[fe80::1]", "[fc00::1]", "[2001:db8::1]", "[2002::1]", "[3fff::1]",
		"example.org.", "example.org/redirect", "user@example.org", "example.org?origin=https://example.org",
	} {
		for _, fragment := range []string{"#" + sampleCode, "#room=0123456789abcdef0123456789abcdef"} {
			if inviteLink(invitePrefix+url.QueryEscape("https://"+host)+fragment) != "" {
				t.Errorf("invalid authority accepted for %q", host)
			}
		}
	}
}
