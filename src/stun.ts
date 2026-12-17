import { t } from './i18n'
import ipaddr from 'ipaddr.js'
import type { IPFamily } from './contract'

export const MAX_STUN = 6
export const gatheringMs = 9000
export const domestic = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.hitv.com:3478',
  'stun:stun.chat.bilibili.com:3478',
]
export const defaultStun = domestic.join('\n')
export const international = ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']

export function servers(value: string): string[] {
  return [...new Set(value.trim().toLowerCase().split(/\s+/).filter(Boolean))]
}

export function parseServers(value: string) {
  const urls = servers(value)
  if (urls.length > MAX_STUN) throw Error(t('最多可配置 {max} 个不同的 STUN 节点', { max: MAX_STUN }))
  for (const url of urls) {
    const parts = /^stun:(\[[\da-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(url)
    if (!parts || (parts[2] && (+parts[2] < 1 || +parts[2] > 65535)))
      throw Error(t('请检查 STUN 地址和端口，例如 stun:stun.miwifi.com:3478'))
  }
  return urls
}

export function validateServers(value: string) {
  const urls = parseServers(value)
  if (typeof RTCPeerConnection !== 'undefined') {
    for (const url of urls) {
      try {
        new RTCPeerConnection({ iceServers: [{ urls: url }] }).close()
      } catch {
        throw Error(t('无法使用此 STUN 地址，请检查节点和 WebRTC 权限'))
      }
    }
  }
  return urls
}

// Never turn a LAN address, CGNAT address, mDNS name or documentation prefix
// into a reported public IP. This says nothing about inbound reachability.
export function publicIP(raw: string) {
  if (!raw || raw.length > 45 || raw.includes('%')) return
  if (!raw.includes(':') && !ipaddr.IPv4.isValidFourPartDecimal(raw)) return
  try {
    const address = ipaddr.process(raw)
    if (address.range() !== 'unicast') return
    if (address.kind() === 'ipv6' && address.toByteArray()[0] >> 5 !== 1) return
    return address.toString()
  } catch {
    return
  }
}

const measured = new Map<string, number>()
export function rankedServers(stun: string[]) {
  return servers(stun.join(' '))
    .slice(0, MAX_STUN)
    .sort((a, b) => (measured.get(a) ?? 1e5) - (measured.get(b) ?? 1e5))
}

export interface Probe {
  url: string
  ms: number | null
  addresses: string[]
  hosts: string[]
  status: 'ok' | 'private' | 'unreachable' | 'timeout' | 'no-mapping' | 'unavailable' | 'aborted'
}

export function connectionSummaryKey(results: Probe[]) {
  if (results.some((r) => r.addresses.length || r.hosts.length))
    return '已找到可用的连接方式，能否加入还取决于队友的网络。'
  if (results.length && results.every(({ status }) => status === 'unavailable'))
    return '这台电脑暂时无法检测连接，请重启织界再试。'
  return '这次没找到直连方式。请确认能上网，或换个网络再试。'
}
export function connectionSummary(results: Probe[]) {
  return t(connectionSummaryKey(results))
}

function probe(url: string, signal?: AbortSignal): Promise<Probe> {
  return new Promise((resolve) => {
    const start = performance.now()
    const mapped = new Set<string>(),
      hosts = new Set<string>()
    let pc: RTCPeerConnection | undefined,
      ms: number | null = null,
      failed = false,
      done = false
    function observe(type: string, address: string) {
      if (type !== 'srflx' && type !== 'host') return
      const ip = publicIP(address)
      if (type === 'srflx') ms ??= Math.round(performance.now() - start)
      if (ip) (type === 'host' ? hosts : mapped).add(ip)
    }
    function parse(line: string) {
      const fields = line.trim().split(/\s+/)
      if (fields[2]?.toLowerCase() === 'udp' && fields[6] === 'typ') observe(fields[7], fields[4])
    }
    function finish(status: Probe['status']) {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      // Older WebViews may only expose the candidate string in the SDP.
      for (const line of pc?.localDescription?.sdp?.split(/\r?\n/) ?? []) {
        if (line.startsWith('a=candidate:')) parse(line)
      }
      pc?.close()
      if (status !== 'aborted') {
        if (mapped.size) status = 'ok'
        else if (ms !== null) status = 'private'
        else if (failed) status = 'unreachable'
        measured.set(url, status === 'ok' && ms !== null ? ms : Infinity)
      }
      resolve({ url, ms, addresses: [...mapped], hosts: [...hosts], status })
    }
    const abort = () => finish('aborted')
    const timer = window.setTimeout(() => finish('timeout'), gatheringMs)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      pc = new RTCPeerConnection({ iceServers: [{ urls: url }] })
      pc.onicecandidateerror = () => {
        failed = true
      }
      pc.onicecandidate = ({ candidate }) => {
        if (!candidate) return finish('no-mapping')
        if (candidate.protocol === 'tcp') return
        if (candidate.address && candidate.type) observe(candidate.type, candidate.address)
        else if (candidate.candidate) parse(candidate.candidate)
      }
      pc.onicegatheringstatechange = () => {
        if (pc?.iceGatheringState === 'complete') finish('no-mapping')
      }
      pc.createDataChannel('probe')
      pc.setLocalDescription().catch(() => finish('unavailable'))
    } catch {
      finish('unavailable')
    }
  })
}
export function diagnose(stun: string[], signal?: AbortSignal) {
  return Promise.all(
    servers(stun.join(' '))
      .slice(0, MAX_STUN)
      .map((url) => probe(url, signal)),
  )
}

// Explicit, optional HTTPS check. Never use a proxy's exit address as an ICE
// candidate or substitute a STUN socket's UDP port for a TCP signaling port.
export async function webAddresses(signal: AbortSignal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted) return []
  signal.addEventListener('abort', abort, { once: true })
  const timer = window.setTimeout(abort, 5500)
  try {
    const results = await Promise.all(
      ['https://api.ipify.org/', 'https://api6.ipify.org/'].map(async (origin) => {
        try {
          const res = await fetch(origin, {
            signal: controller.signal,
            cache: 'no-store',
            redirect: 'error',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
          })
          if (res.ok) return publicIP((await res.text()).trim())
        } catch {
          /* A single-stack network usually reaches just one endpoint. */
        }
      }),
    )
    return [...new Set(results.filter((ip): ip is string => !!ip))]
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

// The WebSocket endpoint is the signaling address, independent of the
// UDP candidates in the signed WebRTC offer. Do not resolve names here.
export function endpointScope(input: string) {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return
    const host = url.hostname.replace(/^\[|\]$|\.$/g, '')
    if (host === 'localhost' || host.endsWith('.localhost')) return 'local'
    if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) return 'private'
    if (!ipaddr.isValid(host)) return host.includes('.') ? 'domain' : 'private'
    if (ipaddr.process(host).range() === 'loopback') return 'local'
    return publicIP(host) ? 'public' : 'private'
  } catch {
    return
  }
}

export function internetEndpoint(input: string) {
  const scope = endpointScope(input)
  return scope === 'public' || scope === 'domain'
}

// Peer-facing candidate transport remains UDP even if the local connection
// to a TURN server uses TCP or TLS. Do not mix relay and ordinary candidates.
function publicCandidate(line: string, mappedOnly = false, family?: IPFamily, turn = false) {
  if (!line.startsWith('a=candidate:')) return false
  const fields = line.trim().split(/\s+/)
  const ip = publicIP(fields[4])
  return (
    fields[2]?.toLowerCase() === 'udp' &&
    Number(fields[5]) > 0 &&
    Number(fields[5]) <= 65535 &&
    fields[6] === 'typ' &&
    (turn ? fields[7] === 'relay' : fields[7] === 'srflx' || (!mappedOnly && fields[7] === 'host')) &&
    !!ip &&
    (!family || family === (ip.includes(':') ? 'IPv6' : 'IPv4'))
  )
}

export function hasPublicCandidate(sdp: string, mappedOnly = false, family?: IPFamily) {
  return sdp.split(/\r?\n/).some((line) => publicCandidate(line, mappedOnly, family))
}

// The browser may redact either side of a selected pair. Do not infer
// the transport family from a probe, a hostname, or the game's virtual IP.
export function addressFamily(address?: string): IPFamily | undefined {
  if (!address || !ipaddr.isValid(address)) return
  return ipaddr.process(address).kind() === 'ipv6' ? 'IPv6' : 'IPv4'
}

// Only compare mappings from this description. Multiple ports may also be
// caused by multiple network interfaces, so they cannot prove a NAT type.
export function candidateSummary(sdp: string, turn = false) {
  const families = new Set<IPFamily>()
  const ports = new Map<string, number>()
  let multiplePorts = false
  for (const line of sdp.split(/\r?\n/)) {
    if (!publicCandidate(line, false, undefined, turn)) continue
    const fields = line.trim().split(/\s+/)
    const ip = publicIP(fields[4])!
    const ipv6 = ip.includes(':')
    families.add(ipv6 ? 'IPv6' : 'IPv4')
    if (ipv6 || fields[7] !== 'srflx') continue
    const port = Number(fields[5])
    if (ports.has(ip) && ports.get(ip) !== port) multiplePorts = true
    ports.set(ip, port)
  }
  return { families: [...families].sort(), multiplePorts }
}

// Only filter the exchanged description. The live ICE agent must retain
// its own local sockets and credentials to send checks through the NAT.
export function internetSDP(sdp: string, selected?: IPFamily, turn = false) {
  const lines: string[] = []
  for (let line of sdp.split(/\r?\n/)) {
    if (line.startsWith('a=candidate:')) {
      if (!publicCandidate(line, false, selected, turn)) continue
      // Related addresses are optional and may disclose the private base.
      line = line.replace(/\s+(?:raddr|rport)\s+\S+/g, '')
    } else if (line.startsWith('c=IN ') || line.startsWith('a=rtcp:') || line.startsWith('o=')) {
      line = line.replace(/IN IP([46]) (\S+)$/, (match, family, ip) =>
        publicIP(ip) && (!selected || selected === 'IPv' + family)
          ? match
          : family === '6'
            ? 'IN IP6 ::'
            : 'IN IP4 0.0.0.0',
      )
    }
    lines.push(line)
  }
  return lines.join('\r\n')
}
