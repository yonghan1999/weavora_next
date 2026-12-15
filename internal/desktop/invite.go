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
	inviteCode  = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
	domainLabel = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
)

// LaunchInvite accepts only a single URI after the installer's fixed flag.
// Never include user-supplied arguments or a URL parser error in a diagnostic.
func LaunchInvite(args []string) (string, error) {
	if len(args) == 0 || args[0] != "--invite" {
		return "", nil
	}
	if len(args) != 2 || inviteLink(args[1]) == "" {
		return "", errors.New("邀请链接格式无效，请向房主索取新的链接。")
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
	host := u.Hostname()
	if strings.HasPrefix(u.Host, "[") {
		if ip, err := netip.ParseAddr(host); err != nil || !ip.Is6() || ip.Zone() != "" {
			return ""
		}
	} else {
		if len(host) > 253 {
			return ""
		}
		for _, label := range strings.Split(host, ".") {
			if !domainLabel.MatchString(label) {
				return ""
			}
		}
	}
	return origin + "/#" + code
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
