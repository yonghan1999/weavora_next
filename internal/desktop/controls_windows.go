package desktop

import (
	"errors"
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	notifyAdd    = 0
	notifyModify = 1
	notifyRemove = 2
)

type notifyIconData struct {
	Size                uint32
	HWND                uintptr
	ID, Flags, Callback uint32
	Icon                uintptr
	Tip                 [128]uint16
	State, StateMask    uint32
	Info                [256]uint16
	Version             uint32
	InfoTitle           [64]uint16
	InfoFlags           uint32
	GUID                windows.GUID
	Balloon             uintptr
}

var (
	shellNotifyIcon = windows.NewLazySystemDLL("shell32.dll").NewProc("Shell_NotifyIconW")
	notifyIcon      = func(op uintptr, data *notifyIconData) bool {
		result, _, _ := shellNotifyIcon.Call(op, uintptr(unsafe.Pointer(data)))
		return result != 0
	}
)

func (w *window) trayText(zh, en string) string {
	switch w.language {
	case "zh-CN":
		return zh
	case "en":
		return en
	}
	return Text(zh, en)
}

func (w *window) iconData(hwnd uintptr) notifyIconData {
	data := notifyIconData{
		Size: uint32(unsafe.Sizeof(notifyIconData{})),
		HWND: hwnd, ID: 1, Flags: 7, Callback: wmTray, Icon: w.icon,
	}
	tip, _ := windows.UTF16FromString(w.trayText("织界 Lite", "Weavora Lite"))
	copy(data.Tip[:], tip)
	return data
}

func (w *window) notify(hwnd, op uintptr) bool {
	data := w.iconData(hwnd)
	return notifyIcon(op, &data)
}

// Shell_NotifyIcon can lose the icon when Explorer restarts. Verify that
// it still exists before removing the only taskbar entry for the main HWND.
func (w *window) ensureIcon(hwnd uintptr) bool {
	w.hasIcon = w.notify(hwnd, notifyModify) || w.notify(hwnd, notifyAdd)
	return w.hasIcon
}

func (w *window) hideToTray(hwnd uintptr) {
	if !w.ensureIcon(hwnd) {
		showWindow.Call(hwnd, 6) // SW_MINIMIZE keeps a way back via the taskbar.
		return
	}
	// Hide only the main HWND. Never unload or suspend the WebView, its
	// separate screen viewer, or the voice and game connections it owns.
	showWindow.Call(hwnd, 0)
	if !w.trayHintShown {
		w.trayHintShown = true
		data := w.iconData(hwnd)
		data.Flags = 0x10     // NIF_INFO
		data.InfoFlags = 0x10 // NIIF_NOSOUND
		head, _ := windows.UTF16FromString(w.trayText("织界仍在后台运行", "Weavora Lite is still running"))
		body, _ := windows.UTF16FromString(w.trayText(
			"语音和屏幕共享会继续。单击托盘图标打开织界，右键可退出。",
			"Voice and screen sharing stay active. Click the tray icon to open Weavora Lite or right-click to quit."))
		copy(data.InfoTitle[:], head)
		copy(data.Info[:], body)
		notifyIcon(notifyModify, &data)
	}
}

// Alt+Space must still offer a deliberate exit on the welcome screen,
// even when Explorer's notification area isn't available.
func (w *window) updateSystemMenu(hwnd uintptr) {
	menu, _, _ := user.NewProc("GetSystemMenu").Call(hwnd, 0)
	if menu == 0 {
		return
	}
	label := utf(w.trayText("退出织界", "Quit Weavora Lite"))
	user.NewProc("DeleteMenu").Call(menu, systemQuit, 0)
	user.NewProc("AppendMenuW").Call(menu, 0, systemQuit, uintptr(unsafe.Pointer(label)))
}

func (w *window) trayMenu(hwnd, event uintptr) {
	switch event {
	case 0x205: // WM_RBUTTONUP
		menu, _, _ := user.NewProc("CreatePopupMenu").Call()
		if menu == 0 {
			return
		}
		defer user.NewProc("DestroyMenu").Call(menu)
		add := user.NewProc("AppendMenuW")
		add.Call(menu, 0, 1, uintptr(unsafe.Pointer(utf(w.trayText("打开织界", "Open Weavora Lite")))))
		add.Call(menu, 0, 2, uintptr(unsafe.Pointer(utf(w.trayText("退出织界", "Quit Weavora Lite")))))
		var p point
		user.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&p)))
		foreground.Call(hwnd)
		choice, _, _ := user.NewProc("TrackPopupMenu").Call(menu, 0x102, uintptr(p.X), uintptr(p.Y), 0, hwnd, 0)
		postMessage.Call(hwnd, 0, 0, 0)
		if choice == 2 {
			postMessage.Call(hwnd, wmRequestQuit, 0, 0)
		}
		if choice != 1 {
			return
		}
		fallthrough
	case 0x202, 0x405: // WM_LBUTTONUP, NIN_BALLOONUSERCLICK
		w.show(hwnd)
	}
}

func (w *window) show(hwnd uintptr) {
	if iconic, _, _ := user.NewProc("IsIconic").Call(hwnd); iconic != 0 {
		showWindow.Call(hwnd, 9)
	} else {
		showWindow.Call(hwnd, 5)
	}
	foreground.Call(hwnd)
}

func setStartup(enable bool) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	const path = `Software\Microsoft\Windows\CurrentVersion\Run`
	const key = "WeavoraLite"
	run, _, err := registry.CreateKey(registry.CURRENT_USER, path, registry.SET_VALUE|registry.QUERY_VALUE)
	if err != nil {
		return err
	}
	defer run.Close()
	value := `"` + exe + `"`
	current, _, err := run.GetStringValue(key)
	if err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	if enable && !strings.EqualFold(current, value) {
		return run.SetStringValue(key, value)
	}
	if !enable && strings.EqualFold(current, value) {
		return run.DeleteValue(key)
	}
	return nil
}

// Configure only the explicit push-to-talk key. Polling GetAsyncKeyState
// avoids installing a keyboard hook or consuming normal game input.
func (w *window) configure(hwnd uintptr, opts options) error {
	var failed []error
	w.tray = opts.Tray
	w.closeToTray = opts.CloseToTray
	if w.language != opts.Language {
		w.language = opts.Language
		w.updateSystemMenu(hwnd)
		w.ensureIcon(hwnd)
	}
	if (w.tray || w.closeToTray) && !w.hasIcon {
		failed = append(failed, errors.New(Text("系统托盘不可用", "The system tray is unavailable.")))
	}
	if opts.Startup != nil && setStartup(*opts.Startup) != nil {
		failed = append(failed, errors.New(Text("无法更新开机启动设置", "Could not change the launch at startup setting.")))
	}
	if opts.Hotkeys != w.shortcuts {
		if !opts.Hotkeys {
			w.unregister(hwnd)
		} else {
			const ctrlShiftNoRepeat = 0x4006
			register := user.NewProc("RegisterHotKey")
			first, _, _ := register.Call(hwnd, 1, ctrlShiftNoRepeat, 'M')
			second, _, _ := register.Call(hwnd, 2, ctrlShiftNoRepeat, 'D')
			if first == 0 || second == 0 {
				w.unregister(hwnd)
				failed = append(failed, errors.New(Text("全局静音快捷键已被占用", "A global mute shortcut is already in use.")))
			} else {
				w.shortcuts = true
			}
		}
	}
	if key := virtualKey(opts.PTT); key != w.ptt {
		if w.speaking {
			w.emit("up")
			w.speaking = false
		}
		if w.ptt != 0 {
			user.NewProc("KillTimer").Call(hwnd, 1)
		}
		w.ptt = key
		if key != 0 {
			if ok, _, _ := user.NewProc("SetTimer").Call(hwnd, 1, 20, 0); ok == 0 {
				w.ptt = 0
				failed = append(failed, errors.New(Text("无法启动按键说话", "Could not enable push to talk.")))
			}
		}
	}
	return errors.Join(failed...)
}

func (w *window) unregister(hwnd uintptr) {
	remove := user.NewProc("UnregisterHotKey")
	remove.Call(hwnd, 1)
	remove.Call(hwnd, 2)
	w.shortcuts = false
}

func (w *window) pollPTT() {
	pressed, _, _ := getKey.Call(w.ptt)
	held := pressed&0x8000 != 0
	if held == w.speaking {
		return
	}
	w.speaking = held
	if held {
		w.emit("down")
	} else {
		w.emit("up")
	}
}

// All call sites pass fixed event names, never strings from the bridge.
func (w *window) emit(key string) {
	w.browser.Eval(`window.dispatchEvent(new CustomEvent('weavora-hotkey',{detail:'` + key + `'}))`)
}
