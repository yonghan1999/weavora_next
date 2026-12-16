package desktop

// Windows LANGIDs share a primary language across regional variants.
// Keep the installer and native shell usable before WebView2 has loaded.
func chineseLanguage(id uint16) bool { return id&0x3ff == 0x04 }

// Text uses the Windows display language for native controls and startup errors.
func Text(zh, en string) string {
	if chineseLanguage(displayLanguage) {
		return zh
	}
	return en
}
