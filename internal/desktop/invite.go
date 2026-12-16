package desktop

import (
	"errors"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const (
	invitePrefix  = "weavora://join?origin="
	maxInviteSize = 1024
)

var (
	inviteCode  = regexp.MustCompile(`^([A-Za-z0-9_-]{22}|room=[a-f0-9]{32})$`)
	domainTLD   = regexp.MustCompile(`^[A-Za-z]+$`)
	domainLabel = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
)

// LaunchInvite accepts only a single URI after the installer's fixed flag.
// Never include user-supplied arguments or a URL parser error in a diagnostic.
func LaunchInvite(args []string) (string, error) {
	if len(args) == 0 || args[0] != "--invite" {
		return "", nil
	}
	if len(args) != 2 || inviteLink(args[1]) == "" {
		return "", errors.New(Text("邀请链接格式无效，请向房主索取新的链接。", "This invite link is invalid. Ask the host for a new one."))
	}
	return args[1], nil
}

// Convert the protocol activation to the same HTTPS link as a manual paste.
// Accept both escaped and already decoded origins from Windows. Never forward
// arbitrary paths, query parameters, credentials or command-line options.
func inviteLink(raw string) string {
	if len(raw) > maxInviteSize || !strings.HasPrefix(raw, invitePrefix) {
		return ""
	}
	encoded, code, ok := strings.Cut(raw[len(invitePrefix):], "#")
	if !ok || !inviteCode.MatchString(code) {
		return ""
	}
	origin, err := url.QueryUnescape(encoded)
	if err != nil {
		return ""
	}
	u, err := url.Parse(origin)
	if err != nil || origin != "https://"+u.Host || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") {
		return ""
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 || len(port) > 5 {
			return ""
		}
	}
	if !publicInviteHost(u.Hostname(), strings.HasPrefix(u.Host, "[")) {
		return ""
	}
	if strings.HasPrefix(code, "room=") {
		// Permanent links must round-trip through the web client's canonical
		// origin check before they reach the signed-in room interface.
		if u.Host != strings.ToLower(u.Host) || u.Port() == "443" || strings.HasPrefix(u.Port(), "0") {
			return ""
		}
	}
	return origin + "/#" + code
}

// Match the client's publicNode policy without DNS lookups. The browser
// already canonicalizes the origin when constructing a protocol activation.
var excludedInviteNets = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("192.175.48.0/24"),
	netip.MustParsePrefix("192.31.196.0/24"),
	netip.MustParsePrefix("192.52.193.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("2620:4f:8000::/48"),
	netip.MustParsePrefix("3fff::/20"),
}

func publicInviteHost(host string, bracketed bool) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Is6() != bracketed || ip.String() != host || ip.Zone() != "" || !ip.IsGlobalUnicast() || ip.IsPrivate() {
			return false
		}
		if ip.Is6() && ip.As16()[0]>>5 != 1 {
			return false
		}
		for _, block := range excludedInviteNets {
			if block.Contains(ip) {
				return false
			}
		}
		return true
	}
	if bracketed || len(host) > 253 {
		return false
	}
	host = strings.ToLower(host)
	for _, suffix := range []string{".localhost", ".local", ".lan", ".home.arpa"} {
		if strings.HasSuffix(host, suffix) {
			return false
		}
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 || !domainTLD.MatchString(labels[len(labels)-1]) {
		return false
	}
	for _, label := range labels {
		if !domainLabel.MatchString(label) {
			return false
		}
	}
	return true
}

// ListenInvites queues a cold start before the WebView is ready. After mounting
// the UI reads once unconditionally, then again on each native notification.
func (s *Shell) ListenInvites(initial string) func() {
	if initial != "" {
		s.queueInvite(initial)
	}
	return s.listenInvites()
}

func (s *Shell) queueInvite(uri string) bool {
	link := inviteLink(uri)
	if link == "" {
		return false
	}
	s.inviteMu.Lock()
	defer s.inviteMu.Unlock()
	if s.invite != "" {
		return s.invite == link
	}
	s.invite = link
	s.notifyInvite()
	return true
}

func (s *Shell) takeInvite() string {
	s.inviteMu.Lock()
	defer s.inviteMu.Unlock()
	link := s.invite
	s.invite = ""
	return link
}
