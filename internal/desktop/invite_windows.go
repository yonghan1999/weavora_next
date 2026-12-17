package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// A normal second launch must never consume or re-send a pending invitation.
// Use an explicit command distinct from every valid URI and from JSON null.
const restoreWindowRequest = "restore-window"

func (w *window) notifyInvite() {
	if hwnd := w.handle.Load(); hwnd != 0 {
		postMessage.Call(hwnd, wmInvite, 0, 0)
	}
}

type invitePipe struct {
	name    string
	user    *windows.SID
	session uint32
}

func currentInvitePipe() (invitePipe, error) {
	owner, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return invitePipe{}, err
	}
	var session uint32
	if err := windows.ProcessIdToSessionId(windows.GetCurrentProcessId(), &session); err != nil {
		return invitePipe{}, err
	}
	name := `\\.\pipe\WeavoraLite-Invite-` + owner.User.Sid.String() + "-" + strconv.FormatUint(uint64(session), 10)
	return invitePipe{name: name, user: owner.User.Sid, session: session}, nil
}

// The pipe name and the local HTTP port are predictable. Before disclosing a
// link, verify the actual pipe server, including its user and executable.
// Check the sender too, even though the pipe ACL already excludes other users.
func (p invitePipe) peer(c net.Conn, lookup func(windows.Handle, *uint32) error) (uint32, bool) {
	handle, ok := c.(interface{ Fd() uintptr })
	var pid, session uint32
	if !ok || lookup(windows.Handle(handle.Fd()), &pid) != nil ||
		windows.ProcessIdToSessionId(pid, &session) != nil || session != p.session {
		return 0, false
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return 0, false
	}
	defer windows.CloseHandle(proc)
	var token windows.Token
	if windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token) != nil {
		return 0, false
	}
	defer token.Close()
	owner, err := token.GetTokenUser()
	if err != nil || !p.user.Equals(owner.User.Sid) {
		return 0, false
	}
	path := processImage(proc)
	return pid, path != "" && strings.EqualFold(path, processImage(windows.CurrentProcess()))
}

// Use the same Windows API for both paths. The original command line can use
// short DOS names, especially in a temporary directory on a Windows runner.
func processImage(proc windows.Handle) string {
	path := make([]uint16, 32768)
	size := uint32(len(path))
	if windows.QueryFullProcessImageName(proc, 0, &path[0], &size) != nil {
		return ""
	}
	return windows.UTF16ToString(path[:size])
}

func (s *Shell) listenInvites() func() {
	// Losing this optional channel must not prevent manual paste or cold start.
	p, err := currentInvitePipe()
	if err == nil {
		if listener, err := p.listen(s); err == nil {
			return func() { listener.Close() }
		}
	}
	return func() {}
}

func (p invitePipe) listen(s *Shell) (net.Listener, error) {
	listener, err := winio.ListenPipe(p.name, &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + p.user.String() + ")",
		InputBufferSize:    maxInviteSize + 3,
		OutputBufferSize:   1,
	})
	if err != nil {
		return nil, err
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			p.receive(conn, s)
		}
	}()
	return listener, nil
}

func (p invitePipe) receive(conn net.Conn, s *Shell) {
	defer conn.Close()
	if _, ok := p.peer(conn, windows.GetNamedPipeClientProcessId); !ok {
		return
	}
	if conn.SetDeadline(time.Now().Add(2*time.Second)) != nil {
		return
	}
	var request string
	if json.NewDecoder(io.LimitReader(conn, maxInviteSize+3)).Decode(&request) != nil {
		return
	}
	if request == restoreWindowRequest {
		// A simultaneous cold start shows the window as soon as it is ready.
		if hwnd := s.handle.Load(); hwnd != 0 {
			if ok, _, _ := postMessage.Call(hwnd, wmRestoreWindow, 0, 0); ok == 0 {
				return
			}
		}
	} else if !s.queueInvite(request) {
		return
	}
	if _, err := conn.Write([]byte{1}); err == nil {
		// Keep the server handle alive until the client has read its
		// acknowledgement and closed, bounded by the deadline.
		var end [1]byte
		conn.Read(end[:])
	}
}

// ForwardLaunch sends an invitation or asks the existing instance to show
// its window. Both operations require the same verified local pipe.
func ForwardLaunch(invite string) bool {
	if invite == "" {
		invite = restoreWindowRequest
	} else if inviteLink(invite) == "" {
		return false
	}
	p, err := currentInvitePipe()
	return err == nil && p.send(invite)
}

func (p invitePipe) send(request string) bool {
	deadline := time.Now().Add(3 * time.Second)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	for {
		conn, err := winio.DialPipeContext(ctx, p.name)
		// A simultaneous first launch may have just claimed the port.
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) && ctx.Err() == nil {
			time.Sleep(30 * time.Millisecond)
			continue
		}
		if err != nil {
			return false
		}
		defer conn.Close()
		pid, ok := p.peer(conn, windows.GetNamedPipeServerProcessId)
		if !ok || conn.SetDeadline(deadline) != nil {
			return false
		}
		user.NewProc("AllowSetForegroundWindow").Call(uintptr(pid))
		if json.NewEncoder(conn).Encode(request) != nil {
			return false
		}
		var ack [1]byte
		_, err = io.ReadFull(conn, ack[:])
		return err == nil && ack[0] == 1
	}
}
