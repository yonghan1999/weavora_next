import { useEffect, useRef, useState } from 'react'
import { Globe, LoaderCircle, SlidersHorizontal } from 'lucide-react'
import { diagnose, servers } from './stun'

// A lobby check is informational only. Each invitation gathers fresh ICE
// addresses on its own UDP sockets, which can have different NAT mappings.
export function InternetPanel({
  stun,
  server,
  publicSignals,
  settings,
}: {
  stun: string
  server: string
  publicSignals: boolean
  settings: () => void
}) {
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const nodes = servers(stun)
  useEffect(() => {
    function clear() {
      request.current?.abort()
      setBusy(false)
      setResult('')
    }
    clear()
    window.addEventListener('offline', clear)
    window.addEventListener('online', clear)
    return () => {
      request.current?.abort()
      window.removeEventListener('offline', clear)
      window.removeEventListener('online', clear)
    }
  }, [stun])
  async function check() {
    const probe = (request.current = new AbortController())
    setBusy(true)
    try {
      const list = await diagnose(nodes, probe.signal)
      if (probe.signal.aborted) return
      const families = new Set(
        list.flatMap((r) => [...r.addresses, ...r.hosts]).map((ip) => (ip.includes(':') ? 'IPv6' : 'IPv4')),
      )
      setResult(
        families.size
          ? '检测到公网 ' + [...families].join(' / ') + ' 候选，实际连通性取决于双方网络。'
          : '未检测到公网候选，请在网络设置中更换节点或检查 UDP。',
      )
    } catch {
      if (!probe.signal.aborted) setResult('无法检测公网候选，请在网络设置中检查 STUN 节点。')
    } finally {
      if (!probe.signal.aborted) setBusy(false)
    }
  }
  return (
    <section className="internet">
      <div className="row">
        <Globe />
        <h3>跨网联机</h3>
        <div className="grow" />
        <button className="link" onClick={settings}>
          <SlidersHorizontal size={15} />
          网络设置
        </button>
      </div>
      <div className="internet-guide row">
        <div className="grow">
          <strong>
            {publicSignals ? '九位房间号 · 公共信令' : server ? '已配置信令服务' : '通过邀请和应答连接'}
          </strong>
          <p>
            {publicSignals
              ? '在上方输入房间号，和房主核对校验码后加入。也可粘贴邀请链接。'
              : server
                ? '房主可分享邀请链接或完整邀请，队友确认后自动直连。'
                : '房主发邀请，队友发回应答。房主配置织界信令服务后也能直接分享链接。'}
          </p>
        </div>
        {nodes.length > 0 && (
          <button className="btn" onClick={check} disabled={busy}>
            {busy && <LoaderCircle className="spin" />}
            {busy ? '检测中…' : '检测跨网条件'}
          </button>
        )}
      </div>
      <small aria-live="polite">
        {result ||
          (nodes.length
            ? '已配置 ' + nodes.length + ' 个 STUN 节点，检测时节点可见出口 IP。'
            : 'STUN 已关闭。如需网络穿透，请在网络设置中添加节点。')}
      </small>
    </section>
  )
}
