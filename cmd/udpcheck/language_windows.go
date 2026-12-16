package main

import "syscall"

func systemLanguage() language {
	id, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetUserDefaultUILanguage").Call()
	return displayLanguage(uint16(id))
}
