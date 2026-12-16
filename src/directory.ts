import { endpointScope } from './stun'

const center = '101.42.1.164'
export const OFFICIAL = 'wss://' + center + '/ws'
export const NUMBER_CENTER = 'wss://' + center + '/numbers'
const directory = 'https://' + center + '/v1/nodes'

export type SignalMode = 'auto' | 'node' | 'custom' | 'off'

// Public nodes use one canonical WSS path. Legacy custom paths are handled
// separately and never become part of the automatic selection pool.
export function publicNode(value: unknown, path: '/ws' | '/numbers' = '/ws'): value is string {
  if (typeof value !== 'string' || value.length > 265 + path.length || !value.startsWith('wss://'))
    return false
  const scope = endpointScope(value)
  if (scope !== 'public' && scope !== 'domain') return false
  const url = new URL(value)
  if (value !== 'wss://' + url.host + path || url.port === '0') return false
  const host = url.hostname
  if (scope === 'public') return !host.startsWith('[::ffff:')
  return (
    host.length <= 253 &&
    /\.[a-z]+$/.test(host) &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
}

// Only the built-in HTTPS origin is trusted to authorize nodes. Don't follow
// redirects, use saved credentials, persist the directory, or trust display names.
export async function loadNodes(signal?: AbortSignal): Promise<string[]> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = window.setTimeout(abort, 2000)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch(directory, {
      signal: controller.signal,
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    if (!res.ok) throw Error()
    const { nodes } = await res.json()
    if (
      !Array.isArray(nodes) ||
      nodes.length > 65 ||
      nodes[0]?.official !== true ||
      nodes[0]?.url !== OFFICIAL
    )
      throw Error()
    const urls = new Set([OFFICIAL])
    for (const node of nodes.slice(1)) {
      if (node?.official === false && publicNode(node.url)) urls.add(node.url)
    }
    return [...urls]
  } catch {
    throw Error('无法获取公共节点目录，请检查网络或稍后重试')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

// Resolve exactly once per new room. A saved node is a preference, not proof
// that the operator still approves it. Never move a room to another node.
export async function chooseNode(preferred?: string): Promise<string> {
  if (preferred === OFFICIAL) return OFFICIAL
  let nodes: string[]
  try {
    nodes = await loadNodes()
  } catch (error) {
    if (preferred !== undefined) throw error
    return OFFICIAL
  }
  if (preferred === undefined) return nodes[Math.floor(Math.random() * nodes.length)]
  if (!nodes.includes(preferred)) throw Error('所选信令节点已离线或移出目录，请在网络设置中重新选择')
  return preferred
}
