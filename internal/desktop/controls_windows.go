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

var notifyIcon = windows.NewLazySystemDLL("shell32.dll").NewProc("Shell_NotifyIconW")

func (w *window) notify(hwnd, op uintptr) bool {
	data := notifyIconData{
		Size: uint32(unsafe.Sizeof(notifyIconData{})),
		HWND: hwnd, ID: 1, Flags: 7, Callback: wmTray, Icon: w.icon,
	}
	tip, _ := windows.UTF16FromString(title)
	copy(data.Tip[:], tip)
	result, _, _ := notifyIcon.Call(op, uintptr(unsafe.Pointer(&data)))
	return result != 0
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
		add.Call(menu, 0, 1, uintptr(unsafe.Pointer(utf(Text("显示织界", "Show Weavora Lite")))))
		add.Call(menu, 0, 2, uintptr(unsafe.Pointer(utf(Text("退出织界", "Quit Weavora Lite")))))
		var p point
		user.NewProc("GetCursorPos").Call(uintptr(unsafe.Pointer(&p)))
		foreground.Call(hwnd)
		choice, _, _ := user.NewProc("TrackPopupMenu").Call(menu, 0x102, uintptr(p.X), uintptr(p.Y), 0, hwnd, 0)
		postMessage.Call(hwnd, 0, 0, 0)
		if choice == 2 {
			postMessage.Call(hwnd, wmClose, 0, 0)
		}
		if choice != 1 {
			return
		}
		fallthrough
	case 0x202: // WM_LBUTTONUP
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
	if w.tray && !w.hasIcon {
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
