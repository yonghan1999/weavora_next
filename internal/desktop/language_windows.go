package desktop

import "golang.org/x/sys/windows"

var displayLanguage = func() uint16 {
	id, _, _ := windows.NewLazySystemDLL("kernel32.dll").NewProc("GetUserDefaultUILanguage").Call()
	return uint16(id)
}()
