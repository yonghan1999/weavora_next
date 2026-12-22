// Warcraft III: The Frozen Throne 1.27 LAN discovery (W3GS_SEARCHGAME).
// Send the usual lobby query directly to a connected player's virtual
// adapter. This avoids depending on which adapter Windows used for broadcast.
const port = 6112
const tft = 0x50583357 // PX3W on the wire
const version = 27

function roomAddress(ip: string) {
  const parts = ip.split('.').map(Number)
  if (
    parts.length === 4 &&
    parts.join('.') === ip &&
    parts[0] === 10 &&
    parts[3] >= 1 &&
    parts[3] <= 12 &&
    parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  )
    return parts
}

function checksum(view: DataView, start: number, end: number, sum = 0) {
  for (let i = start; i < end; i += 2) sum += view.getUint16(i)
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16)
  return sum ^ 0xffff
}

export function war3Query(local: string, peer: string) {
  const src = roomAddress(local),
    dst = roomAddress(peer)
  if (!src || !dst || src[1] !== dst[1] || src[2] !== dst[2] || local === peer) return
  const bytes = new Uint8Array(44)
  const v = new DataView(bytes.buffer)
  bytes[0] = 0x45
  v.setUint16(2, bytes.length)
  bytes[8] = 64
  bytes[9] = 17
  bytes.set(src, 12)
  bytes.set(dst, 16)
  v.setUint16(10, checksum(v, 0, 20))
  v.setUint16(20, port)
  v.setUint16(22, port)
  v.setUint16(24, bytes.length - 20)
  v.setUint16(28, 0xf72f)
  v.setUint16(30, bytes.length - 28, true)
  v.setUint32(32, tft)
  v.setUint32(36, version, true)
  // The UDP checksum includes both addresses, protocol and payload length.
  v.setUint16(26, checksum(v, 12, bytes.length, 17 + bytes.length - 20) || 0xffff)
  return bytes
}

// Only a search from the local adapter counts as local activity. A remote
// player sending a similar packet must never start a search on this PC.
export function localSearch(data: Uint8Array) {
  if (data.length !== 44 || data[0] !== 0x45 || data[9] !== 17) return
  const v = new DataView(data.buffer, data.byteOffset, data.length)
  if (
    v.getUint16(2) !== data.length ||
    (v.getUint16(6) & ~0x4000) !== 0 ||
    v.getUint16(20) !== port ||
    v.getUint16(22) !== port ||
    v.getUint16(24) !== 24 ||
    v.getUint16(28) !== 0xf72f ||
    v.getUint16(30, true) !== 16 ||
    v.getUint32(32) !== tft
  )
    return
  return v.getUint32(36, true) === version ? 'active' : 'incompatible'
}

// Observe GAMEINFO and DECREATEGAME on the expected LAN path. The host
// counter links a close to its own lobby. Never decode names/maps, retain
// the payload, or change the packet sent to Wintun.
export function lobbyUpdate(data: Uint8Array, query: Uint8Array) {
  if (
    (data.length !== 36 && data.length < 74) ||
    data.length > 1500 ||
    data[0] !== 0x45 ||
    !data[8] ||
    data[9] !== 17
  )
    return
  const v = new DataView(data.buffer, data.byteOffset, data.length)
  const sent = new DataView(query.buffer, query.byteOffset, query.length)
  const dst = v.getUint32(16)
  const local = sent.getUint32(12)
  if (
    v.getUint16(2) !== data.length ||
    (v.getUint16(6) & ~0x4000) !== 0 ||
    v.getUint32(12) !== sent.getUint32(16) ||
    (dst !== local && dst !== 0xffffffff && dst !== (local | 255)) ||
    v.getUint16(20) !== port ||
    v.getUint16(22) !== port ||
    v.getUint16(24) !== data.length - 20 ||
    v.getUint16(30, true) !== data.length - 28
  )
    return
  if (data.length === 36) {
    if (v.getUint16(28) === 0xf733) return { kind: 'close', counter: v.getUint32(32, true) } as const
  } else if (v.getUint16(28) === 0xf730 && v.getUint32(32) === tft && v.getUint32(36, true) === version) {
    return { kind: 'announcement', counter: v.getUint32(40, true) } as const
  }
}
