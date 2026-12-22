//go:build windows && amd64

package game

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	helperFlag = "--weavora-game-helper"
	pipeBase   = `\\.\pipe\WeavoraGame-`
)

// Open is the only UAC entrypoint. A single-use local named pipe is also
// the lifetime lease: losing the parent closes it and destroys the adapter.
func Open(ctx context.Context, ip string) (*Tunnel, error) {
	return openWithProgress(ctx, ip, func(string) error { return nil })
}

func openWithProgress(ctx context.Context, ip string, progress startupProgress) (*Tunnel, error) {
	addr, err := parseIP(ip)
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	if err = checkRoutes(addr, 0); err != nil {
		return nil, err
	}
	if err = progress("authorizing"); err != nil {
		return nil, err
	}
	pipe, err := launch()
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		pipe.Close()
		return nil, err
	}
	release := sync.OnceValue(pipe.Close)
	stop := context.AfterFunc(ctx, func() { release() })
	closePipe := sync.OnceValue(func() error {
		stop()
		return release()
	})
	failure := func(err error) (*Tunnel, error) {
		closePipe()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	if err = progress("connecting"); err != nil {
		return failure(err)
	}
	if err = pipe.SetDeadline(time.Now().Add(60 * time.Second)); err != nil {
		return failure(err)
	}
	if err = writeFrame(pipe, addr[:]); err != nil {
		return failure(err)
	}
	result, err := readFrame(pipe)
	if err != nil {
		return failure(fmt.Errorf("游戏适配器启动失败，请检查驱动与系统权限：%w", err))
	}
	if len(result) > 0 {
		return failure(errors.New(string(result)))
	}
	if err = pipe.SetDeadline(time.Time{}); err != nil {
		return failure(err)
	}
	return &Tunnel{ip: addr, pipe: pipe, shutdown: closePipe}, nil
}

// RunHelper must run before starting a webview or listening on any socket.
// A helper accepts a fixed binary protocol only. No command is constructed
// from the room name or any address supplied by a remote member.
func RunHelper() bool {
	if len(os.Args) < 2 || os.Args[1] != helperFlag {
		return false
	}
	if len(os.Args) != 3 || !windows.GetCurrentProcessToken().IsElevated() {
		return true
	}
	if windows.SetDefaultDllDirectories(windows.LOAD_LIBRARY_SEARCH_SYSTEM32) != nil {
		return true
	}
	key, err := hex.DecodeString(os.Args[2])
	if err != nil || len(key) != 16 {
		return true
	}
	name := pipeBase + os.Args[2]
	name16, _ := windows.UTF16PtrFromString(name)
	// Explicit anonymous SQOS prevents the pipe server impersonating an
	// elevated client, even if another process manages to supply a pipe.
	h, err := windows.CreateFile(name16, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_ANONYMOUS, 0)
	if err != nil {
		return true
	}
	if !sameExecutable(h) {
		windows.CloseHandle(h)
		return true
	}
	pipe := os.NewFile(uintptr(h), name)
	defer pipe.Close()
	if pipe.SetDeadline(time.Now().Add(15*time.Second)) != nil {
		return true
	}
	initial, err := readFrame(pipe)
	if err != nil || len(initial) != 4 || !address(initial).member() {
		return true
	}
	if pipe.SetDeadline(time.Time{}) != nil {
		return true
	}
	serve(pipe, address(initial))
	return true
}

func sameExecutable(h windows.Handle) bool {
	var pid uint32
	if windows.GetNamedPipeServerProcessId(h, &pid) != nil {
		return false
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(proc)
	path := make([]uint16, 32768)
	n := uint32(len(path))
	if windows.QueryFullProcessImageName(proc, 0, &path[0], &n) != nil {
		return false
	}
	exe, err := os.Executable()
	return err == nil && strings.EqualFold(windows.UTF16ToString(path[:n]), exe)
}

func launch() (*os.File, error) {
	var token [16]byte
	rand.Read(token[:])
	id := hex.EncodeToString(token[:])
	name := pipeBase + id
	name16, _ := windows.UTF16PtrFromString(name)
	owner, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;BA)(A;;GA;;;" + owner.User.Sid.String() + ")")
	if err != nil {
		return nil, err
	}
	attrs := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	h, err := windows.CreateNamedPipe(name16, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE|windows.FILE_FLAG_OVERLAPPED,
		windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, &attrs)
	if err != nil {
		return nil, err
	}
	child, err := elevate(id)
	if err != nil {
		windows.CloseHandle(h)
		if errors.Is(err, windows.ERROR_CANCELLED) {
			return nil, errors.New("已取消授权，游戏联机未开启")
		}
		return nil, fmt.Errorf("无法申请游戏适配器权限：%w", err)
	}
	defer windows.CloseHandle(child)
	if err = acceptChild(h, child); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	return os.NewFile(uintptr(h), name), nil
}

func acceptChild(pipe, child windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	op := windows.Overlapped{HEvent: event}
	switch err = windows.ConnectNamedPipe(pipe, &op); err {
	case windows.ERROR_IO_PENDING:
		var done uint32
		index, waitErr := windows.WaitForMultipleObjects([]windows.Handle{event, child}, false, 15000)
		if waitErr != nil || index != windows.WAIT_OBJECT_0 {
			windows.CancelIoEx(pipe, &op)
			windows.GetOverlappedResult(pipe, &op, &done, true)
			return errors.New("游戏网络助手未能启动")
		}
		if err = windows.GetOverlappedResult(pipe, &op, &done, true); err != nil {
			return err
		}
	case nil, windows.ERROR_PIPE_CONNECTED:
	default:
		return err
	}
	var peer uint32
	want, err := windows.GetProcessId(child)
	if err != nil || windows.GetNamedPipeClientProcessId(pipe, &peer) != nil || peer != want {
		return errors.New("无法验证游戏网络助手身份")
	}
	return nil
}

// ShellExecuteEx keeps a handle to the exact process approved by UAC.
func elevate(id string) (windows.Handle, error) {
	exe, err := os.Executable()
	if err != nil {
		return 0, err
	}
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return 0, err
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err == nil || err == windows.Errno(windows.S_FALSE) {
		defer windows.CoUninitialize()
	}
	type shellExecuteInfo struct {
		Size, Mask                        uint32
		Window                            windows.HWND
		Verb, File, Parameters, Directory *uint16
		Show                              int32
		Instance                          windows.Handle
		IDList                            uintptr
		Class                             *uint16
		ClassKey                          windows.Handle
		HotKey                            uint32
		Icon, Process                     windows.Handle
	}
	const noCloseProcess, noAsync, noUI = 0x40, 0x100, 0x400
	info := shellExecuteInfo{Size: uint32(unsafe.Sizeof(shellExecuteInfo{})), Mask: noCloseProcess | noAsync | noUI, Show: windows.SW_HIDE}
	info.Verb, _ = windows.UTF16PtrFromString("runas")
	info.File, _ = windows.UTF16PtrFromString(exe)
	info.Parameters, _ = windows.UTF16PtrFromString(helperFlag + " " + id)
	info.Directory, _ = windows.UTF16PtrFromString(dir)
	ok, _, err := windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW").Call(uintptr(unsafe.Pointer(&info)))
	if ok == 0 || info.Process == 0 {
		return 0, err
	}
	return info.Process, nil
}
