package desktop

import "testing"

func TestNativeLanguage(t *testing.T) {
	for _, tc := range []struct {
		id uint16
		zh bool
	}{
		{0x0804, true}, {0x0404, true}, {0x0c04, true}, {0x1004, true},
		{0x0409, false}, {0x0407, false}, {0x0411, false}, {0, false},
	} {
		if chineseLanguage(tc.id) != tc.zh {
			t.Errorf("language %#x", tc.id)
		}
	}
}

func TestLaunchInviteErrorLanguage(t *testing.T) {
	_, err := LaunchInvite([]string{"--invite", "not-an-invitation"})
	want := Text("邀请链接格式无效，请向房主索取新的链接。", "This invite link is invalid. Ask the host for a new one.")
	if err == nil || err.Error() != want {
		t.Fatalf("invalid launch diagnostic %v, expected %q", err, want)
	}
}
