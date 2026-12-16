import { useEffect, useRef, useState } from 'react'
import { Globe, LoaderCircle } from 'lucide-react'
import { CopyButton, err, validateCenter, type Settings, type Patch, type Notice } from './shared'
import { loadNodes, OFFICIAL } from './directory'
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

function SignalSettings({ draft, pref, inRoom }: Pick<Props, 'draft' | 'pref' | 'inRoom'>) {
  const [nodes, setNodes] = useState<string[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function refresh() {
    const controller = (request.current = new AbortController())
    setBusy(true)
    setError('')
    try {
      const entries = await loadNodes(controller.signal, validateCenter(draft.center))
      if (!controller.signal.aborted) setNodes(entries)
    } catch (e) {
      if (!controller.signal.aborted) {
        setNodes(undefined)
        setError(err(e))
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const { signalMode, server, center } = draft
  function editCenter(value: string) {
    request.current?.abort()
    setBusy(false)
    setNodes(undefined)
    setError('')
    pref({ center: value, ...(signalMode === 'node' && { signalMode: 'auto', server: '' }) })
  }
  function select(value: string) {
    if (value === 'auto' || value === 'custom' || value === 'off') pref({ signalMode: value, server: '' })
    else pref({ signalMode: 'node', server: value })
  }
  let active = ''
  try {
    active = validateCenter(center)
  } catch {
    // Allow partial addresses while typing. Refresh and save show validation errors.
  }
  const available = nodes ?? (active ? [active] : [])
  const saved = signalMode === 'node' && !available.includes(server)
  return (
    <>
      <label className="field">
        中心服务器
        <input
          disabled={inRoom}
          value={center}
          placeholder={OFFICIAL}
          onChange={(e) => editCenter(e.target.value)}
        />
      </label>
      <div className="row">
        <small>目录和九位号共用此地址。双方需使用同一中心。</small>
        {!inRoom && center !== OFFICIAL && (
          <button className="link" onClick={() => editCenter(OFFICIAL)}>
            恢复默认中心
          </button>
        )}
      </div>
      {active.startsWith('ws:') && (
        <p className="diagnostic-error">
          中心使用明文 HTTP / WS，目录和房间号可能被截获或篡改。请核对六位校验码。
        </p>
      )}
      <label className="field">
        建房信令节点
        <select
          disabled={inRoom}
          value={signalMode === 'node' ? server : signalMode}
          onChange={(e) => select(e.target.value)}
        >
          <option value="auto">自动选择 · 中心与公共节点</option>
          <optgroup label="指定公共节点">
            {saved && (
              <option value={server} disabled>
                {nodes ? '已不在目录' : '上次选择'} · {server}
              </option>
            )}
            {available.map((url) => (
              <option key={url} value={url}>
                {url === active ? '中心' : '公共'} · {url.startsWith('wss:') ? 'WSS' : 'WS'} ·{' '}
                {new URL(url).host}
              </option>
            ))}
          </optgroup>
          <option value="custom">自定义 WS / WSS 地址</option>
          <option value="off">关闭建房信令 · 手动交换</option>
        </select>
      </label>
      {!inRoom && (
        <div className="row">
          <button className="link" onClick={refresh} disabled={busy}>
            {busy ? '获取中…' : '刷新公共节点'}
          </button>
          <small aria-live="polite">
            {error || (nodes ? '目录内共 ' + nodes.length + ' 个节点' : '刷新后可指定其他公共节点')}
          </small>
        </div>
      )}
      {(signalMode === 'auto' || signalMode === 'custom') && (
        <label className="field">
          可选信令服务器
          <input
            disabled={inRoom}
            placeholder="wss://example.org/ws"
            value={server}
            onChange={(e) => pref({ signalMode: 'custom', server: e.target.value })}
          />
        </label>
      )}
      <p>
        {signalMode === 'auto'
          ? '从目录选取节点，目录不可用时尝试中心。可填写 WS 或 WSS 地址切换到自定义服务。'
          : signalMode === 'node'
            ? '建房时仅使用指定的公共节点。节点不可用时，请重新选择或切回自动。'
            : signalMode === 'custom'
              ? '支持公网 IP 和域名，例如 ws://join.example.org/ws。使用 WSS 时证书需匹配地址。'
              : '建房时不连接信令服务，手动交换邀请和应答。'}
      </p>
      {server.trim().toLowerCase().startsWith('ws:') && (
        <p className="diagnostic-error">该节点使用明文 WS，连接信息可能被截获或篡改。</p>
      )}
    </>
  )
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
    (!!configured.length && !usingDefaults) || !!draft.server || draft.center !== OFFICIAL || draft.lanMode,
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
            {!draft.lanMode && <SignalSettings draft={draft} pref={pref} inRoom={inRoom} />}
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
                    pref({
                      server: '',
                      signalMode: draft.signalMode === 'off' ? 'off' : 'auto',
                      lanMode: true,
                    })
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
