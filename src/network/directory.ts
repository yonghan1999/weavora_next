import { t } from '../i18n'
import { endpointScope } from './stun'

// Official default. The configured center determines the transport for both the
// directory and room numbers. Never infer a fallback scheme from a failed dial.
export const OFFICIAL = 'wss://api.weavora.nullptr.work/ws'

export type SignalMode = 'auto' | 'node' | 'custom' | 'off'

// A directory entry is an exact endpoint, including its scheme and port.
// Custom paths are handled separately and never enter the public pool.
export function publicNode(value: unknown, path: '/ws' | '/numbers' = '/ws'): value is string {
  if (typeof value !== 'string' || value.length > 265 + path.length) return false
  const scope = endpointScope(value)
  if (scope !== 'public' && scope !== 'domain') return false
  const url = new URL(value)
  if (value !== url.origin + path || url.port === '0') return false
  const host = url.hostname
  if (scope === 'public') return !host.startsWith('[::ffff:')
  return (
    host.length <= 253 &&
    /\.[a-z]+$/.test(host) &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
}

export function permittedNode(center: string, value: unknown): value is string {
  return publicNode(value) && (!center.startsWith('wss:') || value.startsWith('wss:'))
}

// Unlike guest discovery, a test login is bound to a single numeric host and port.
export function isIpTestCenter(value: string): boolean {
  return publicNode(value) && value.startsWith('ws:') && endpointScope(value) === 'public'
}

// No DNS names, paths or implicit downgrade of a TLS invitation.
export function shortIpCenter(host: string) {
  const center = 'ws://' + host + '/ws'
  return isIpTestCenter(center) ? center : undefined
}

export function permittedRoomNode(center: string | undefined, url: unknown, ipTest = false): url is string {
  if (ipTest) return !!center && isIpTestCenter(center) && url === center
  return publicNode(url) && url.startsWith('wss:')
}

export function numberCenter(center = OFFICIAL) {
  if (!publicNode(center)) throw Error(t('请在网络设置中检查中心服务器地址'))
  return new URL('/numbers', center).href
}

// An HTTP directory is unauthenticated. Never follow redirects, use saved
// credentials, persist entries, use display names, or switch center aliases.
export async function loadNodes(signal?: AbortSignal, center = OFFICIAL): Promise<string[]> {
  if (!publicNode(center)) throw Error(t('请在网络设置中检查中心服务器地址'))
  const directory = new URL('/v1/nodes', center.replace(/^ws/, 'http'))
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = window.setTimeout(abort, 2000)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch(directory.href, {
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (!res.ok) throw Error()
    const { nodes } = await res.json()
    if (!Array.isArray(nodes) || nodes.length > 65 || nodes[0]?.official !== true) throw Error()
    const centers = nodes.slice(0, nodes[1]?.official === true ? 2 : 1).map((node) => node.url)
    if (!centers.includes(center) || !centers.every((url) => publicNode(url))) throw Error()
    const urls = new Set([center])
    for (const node of nodes.slice(centers.length)) {
      if (node?.official === false && !centers.includes(node.url) && permittedNode(center, node.url))
        urls.add(node.url)
    }
    return [...urls]
  } catch {
    throw Error(t('无法获取公共节点目录，请检查网络或稍后重试'))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

// Resolve exactly once per new room. A saved node is a preference, not proof
// that the operator still approves it. Never move a room to another node.
export async function chooseNode(preferred?: string, center = OFFICIAL): Promise<string> {
  if (!publicNode(center)) throw Error(t('请在网络设置中检查中心服务器地址'))
  if (preferred === center) return center
  let nodes: string[]
  try {
    nodes = await loadNodes(undefined, center)
  } catch (error) {
    if (preferred !== undefined) throw error
    return center
  }
  if (preferred === undefined) return nodes[Math.floor(Math.random() * nodes.length)]
  if (!nodes.includes(preferred)) throw Error(t('所选邀请服务已离线或移出目录，请在网络设置中重新选择'))
  return preferred
}
