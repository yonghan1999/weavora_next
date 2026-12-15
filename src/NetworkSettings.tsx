import { useEffect, useRef, useState } from 'react'
import { Globe, LoaderCircle } from 'lucide-react'
import { CopyButton, err, type Settings, type Patch, type Notice } from './shared'
import {
  diagnose,
  defaultStun,
  domestic,
  international,
  MAX_STUN,
  servers,
  validateServers,
  webAddresses,
  type Probe,
} from './stun'

const statuses: Record<Probe['status'], string> = {
  ok: '有公网映射',
  private: '仅返回非公网地址',
  unreachable: '节点不可达',
  timeout: '检测超时',
  'no-mapping': '未返回公网映射',
  unavailable: 'WebRTC 不可用',
  aborted: '已取消',
}

function Addresses({ ips, source, notice }: { ips: string[]; source: string; notice: Notice }) {
  return ips.map((ip) => (
    <div key={ip} className="ip-line row">
      <small>
        {source} · {ip.includes(':') ? 'IPv6' : 'IPv4'}
      </small>
      <code>{ip}</code>
      <CopyButton text={ip} notice={notice} />
    </div>
  ))
}

interface Props {
  draft: Settings
  pref: Patch
  notice: Notice
  inRoom: boolean
  ip?: string
}

export function NetworkSettings({ draft, pref, notice, inRoom, ip }: Props) {
  const [results, report] = useState<Probe[]>([])
  const [web, reportWeb] = useState<string[]>()
  const [busy, check] = useState<'ice' | 'web'>()
  const request = useRef<AbortController | null>(null)
  const configured = servers(draft.stun)
  const temporary = !configured.length
  const mapped = [...new Set(results.flatMap((r) => r.addresses))]
  const hosts = [...new Set(results.flatMap((r) => r.hosts))].filter((ip) => !mapped.includes(ip))
  const usingDefaults = draft.stun === defaultStun
  const [advanced, expand] = useState(
    (!!configured.length && !usingDefaults) || !!draft.server || draft.lanMode,
  )

  useEffect(() => () => request.current?.abort(), [])
  function edit(stun: string) {
    request.current?.abort()
    check(undefined)
    report([])
    pref({ stun, ...(stun.trim() && { lanMode: false }) })
  }
  function add(preset: string[]) {
    const combined = [...new Set([...configured, ...preset])]
    if (combined.length > MAX_STUN) {
      notice('最多保留 ' + MAX_STUN + ' 个节点，请先移除不需要的地址')
      return
    }
    edit(combined.join('\n'))
    expand(true)
  }
  async function run(mode: 'ice' | 'web') {
    request.current?.abort()
    const probe = (request.current = new AbortController())
    check(mode)
    try {
      if (mode === 'ice') {
        report([])
        const entries = await diagnose(temporary ? domestic : validateServers(draft.stun), probe.signal)
        if (!probe.signal.aborted) report(entries)
      } else {
        reportWeb(undefined)
        const ips = await webAddresses(probe.signal)
        if (!probe.signal.aborted) reportWeb(ips)
      }
    } catch (e) {
      if (!probe.signal.aborted) notice(err(e))
    } finally {
      if (!probe.signal.aborted) check(undefined)
    }
  }
  return (
    <>
      <div className="row diagnostic-head">
        <h3>公网 IP</h3>
        <small>
          {navigator.onLine ? '网络在线' : '网络离线'} ·{' '}
          {typeof RTCPeerConnection === 'undefined' ? 'WebRTC 不可用' : '支持 WebRTC'}
        </small>
        <div className="grow" />
        <button className="btn primary" disabled={!!busy} onClick={() => run('ice')}>
          {busy === 'ice' ? <LoaderCircle className="spin" /> : <Globe />}
          {busy === 'ice' ? '检测中…' : '检测公网 IP'}
        </button>
      </div>
      <p>
        {temporary
          ? 'STUN 未启用。本次检测会临时使用小米、芒果 TV 和哔哩哔哩节点。'
          : usingDefaults
            ? '已启用默认 STUN 节点（小米、芒果 TV、哔哩哔哩）。'
            : '使用下方配置的 STUN 节点检测。'}
        节点可见你的出口 IP。
      </p>
      <div aria-live="polite">
        <Addresses ips={mapped} source="STUN" notice={notice} />
        <Addresses ips={hosts} source="本机" notice={notice} />
        {!!results.length && (
          <>
            {!mapped.length && (
              <p className="diagnostic-error">
                未获取公网映射。请尝试其他节点，或检查 UDP、VPN 和 WebRTC 权限。
              </p>
            )}
            {mapped.length > 1 && <small>不同节点或网络接口可能返回不同的地址。</small>}
            <div className="node-results">
              {results.map((r) => (
                <div className="row" key={r.url}>
                  <span className="grow">{r.url.slice(5)}</span>
                  <small className={r.status === 'ok' ? 'green' : ''}>
                    {r.status === 'ok' ? r.ms + ' ms' : statuses[r.status]}
                  </small>
                </div>
              ))}
            </div>
            {!!mapped.length && <small>耗时指获取映射的时间。检测到公网 IP 不代表允许入站连接。</small>}
          </>
        )}
        {web && (
          <>
            <Addresses ips={web} source="网页出口" notice={notice} />
            <p>
              {web.length
                ? '代理或 VPN 可能改变网页出口。这个地址不会加入邀请。'
                : '未能查询网页出口，请检查网络或稍后重试。'}
            </p>
          </>
        )}
      </div>
      <button className="link web-check" disabled={!!busy} onClick={() => run('web')}>
        {busy === 'web' ? '查询中…' : '通过 ipify 查询网页出口 IP'}
      </button>
      <div className="stun-presets">
        <h4>
          联机节点{' '}
          <small>
            {configured.length} / {MAX_STUN}
          </small>
        </h4>
        <small>
          {inRoom && draft.lanMode
            ? '当前为仅本地直连。请先离开房间，再切回跨网联机。'
            : inRoom
              ? '更改 STUN 并点「完成」后，旧的手动邀请失效。已连接的队友不受影响。'
              : draft.lanMode
                ? '当前为仅本地直连。切回跨网联机后，点「完成」保存。'
                : '默认跨网联机。添加节点或配置公网信令服务后，点「完成」保存。'}
        </small>
        <fieldset disabled={inRoom && draft.lanMode}>
          <div className="row">
            <button className="link" onClick={() => add(domestic)}>
              添加国内节点
            </button>
            <button className="link" onClick={() => add(international)}>
              添加国际节点
            </button>
            {!draft.lanMode && (
              <button className="link" onClick={() => edit('')}>
                关闭 STUN
              </button>
            )}
          </div>
          <details open={advanced} onToggle={(e) => expand(e.currentTarget.open)}>
            <summary>高级网络设置</summary>
            <label className="field">
              STUN 节点 · 每行一个
              <textarea
                rows={3}
                placeholder={domestic[0]}
                value={draft.stun}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
            <label className="field">
              可选信令服务器
              <input
                disabled={inRoom || draft.lanMode}
                placeholder="wss://example.org/ws"
                value={draft.server}
                onChange={(e) => pref({ server: e.target.value })}
              />
            </label>
            <p>
              填入双方可访问的 WSS 地址。织界 Rust
              服务支持一键邀请链接，队友无需配置。语音、消息和游戏数据由成员直连传输。
            </p>
            {!inRoom &&
              (draft.lanMode ? (
                <button className="link" onClick={() => edit(defaultStun)}>
                  切回跨网联机
                </button>
              ) : (
                <button
                  className="link"
                  onClick={() => {
                    edit('')
                    pref({ server: '', lanMode: true })
                  }}
                >
                  仅本地直连
                </button>
              ))}
          </details>
        </fieldset>
      </div>
      <p>游戏联机　{ip || '未开启'}</p>
    </>
  )
}
