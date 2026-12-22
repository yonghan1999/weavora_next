package game

import (
	"encoding/binary"
	"io"
	"sync"
)

// Tunnel has one reader and supports concurrent writes. The peer address
// must come from the authenticated room roster, never from packet contents.
type Tunnel struct {
	ip       address
	pipe     io.ReadWriteCloser
	writeMu  sync.Mutex
	shutdown func() error
}

// Close interrupts pending I/O and releases the helper's lifetime lease.
func (t *Tunnel) Close() error { return t.shutdown() }

// Adapter counters are local telemetry, never packets or WebRTC payloads.
// The helper reports only a roster slot and the two deltas after SendPacket.
const counterSize = 10

// Only the local elevated helper can emit this terminal one-byte frame.
// It is never accepted in the network-to-adapter direction.
const routeConflict byte = 0x43

func counterFrame(slot byte, ok, dropped uint32) []byte {
	b := make([]byte, counterSize)
	b[0], b[1] = 0x57, slot
	binary.BigEndian.PutUint32(b[2:], ok)
	binary.BigEndian.PutUint32(b[6:], dropped)
	return b
}
func (t *Tunnel) Read() ([]byte, error) {
	for {
		b, err := t.readBridge()
		if err != nil || len(b) != counterSize {
			return b, err
		}
	}
}
func (t *Tunnel) readBridge() ([]byte, error) {
	packet, err := readFrame(t.pipe)
	if err != nil {
		return nil, err
	}
	if len(packet) == 1 && packet[0] == routeConflict {
		return nil, errConflict
	}
	if len(packet) == counterSize && packet[0] == 0x57 && packet[1] > 0 && packet[1] <= 12 && packet[1] != t.ip[3] {
		return packet, nil
	}
	if !t.ip.valid(packet, false) {
		return nil, ErrPacket
	}
	return packet, nil
}

func (t *Tunnel) Write(peerIP string, packet []byte) error {
	peer, err := parseIP(peerIP)
	if err != nil {
		return ErrPacket
	}
	return t.writeFrom(peer, packet)
}

func (t *Tunnel) writeFrom(peer address, packet []byte) error {
	if !t.ip.valid(packet, true) || address(packet[12:16]) != peer {
		return ErrPacket
	}
	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	return writeFrame(t.pipe, packet)
}

// The pipe is byte-oriented. Startup uses the same bounded frame format
// as the packet stream, with zero length denoting a successful startup.
func readFrame(r io.Reader) ([]byte, error) {
	var n [2]byte
	if _, err := io.ReadFull(r, n[:]); err != nil {
		return nil, err
	}
	size := int(binary.BigEndian.Uint16(n[:]))
	if size > mtu {
		return nil, ErrPacket
	}
	data := make([]byte, size)
	_, err := io.ReadFull(r, data)
	return data, err
}

func writeFrame(w io.Writer, data []byte) error {
	if len(data) > mtu {
		return ErrPacket
	}
	b := make([]byte, 2+len(data))
	binary.BigEndian.PutUint16(b, uint16(len(data)))
	copy(b[2:], data)
	n, err := w.Write(b)
	if err == nil && n != len(b) {
		return io.ErrShortWrite
	}
	return err
}
