import { useEffect, useRef, useState } from 'react'
import { t } from './i18n'
import {
  Activity,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Globe,
  LoaderCircle,
  Router,
  SlidersHorizontal,
} from 'lucide-react'
import { CopyButton, err, Toggle, validateCenter, type Settings, type Patch, type Notice } from './shared'
import { native } from './platform'
import { loadNodes, OFFICIAL } from './directory'
import {
  connectionSummary,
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
import './NetworkSettings.css'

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
  account?: boolean
  ip?: string
}

function SignalSettings({
  draft,
  pref,
  inRoom,
  account,
}: Pick<Props, 'draft' | 'pref' | 'inRoom' | 'account'>) {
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
    if (inRoom || account) return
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
        {t('中心服务器')}
        <input
          disabled={inRoom || account}
          value={center}
          placeholder={OFFICIAL}
          onChange={(e) => editCenter(e.target.value)}
        />
      </label>
      <div className="row">
        <small>{t('使用房间号时，双方要选同一个中心。')}</small>
        {!inRoom && !account && center !== OFFICIAL && (
          <button className="link" onClick={() => editCenter(OFFICIAL)}>
            {t('恢复默认中心')}
          </button>
        )}
      </div>
      {active.startsWith('ws:') && (
        <p className="diagnostic-error">
          {t('中心连接未加密，房间号等信息可能被截获或篡改。请核对六位校验码。')}
        </p>
      )}
      <label className="field">
        {t('建房邀请服务')}
        <select
          disabled={inRoom}
          value={signalMode === 'node' ? server : signalMode}
          onChange={(e) => select(e.target.value)}
        >
          <option value="auto">{t('自动选择（推荐）')}</option>
          <optgroup label={t('指定公共节点')}>
            {saved && (
              <option value={server} disabled>
                {nodes ? t('已不在目录') : t('上次选择')} · {server}
              </option>
            )}
            {available.map((url) => (
              <option key={url} value={url}>
                {url === active ? t('中心') : t('公共')} · {url.startsWith('wss:') ? 'WSS' : 'WS'} ·{' '}
                {new URL(url).host}
              </option>
            ))}
          </optgroup>
          <option value="custom">{t('自定义邀请地址')}</option>
          <option value="off">{t('只用手动交换')}</option>
        </select>
      </label>
      {!inRoom && (
        <div className="row">
          <button className="link" onClick={refresh} disabled={busy}>
            {busy ? t('获取中…') : t('刷新公共节点')}
          </button>
          <small aria-live="polite">
            {error ||
              (nodes ? t('目录内共 {count} 个节点', { count: nodes.length }) : t('刷新后可指定其他公共节点'))}
          </small>
        </div>
      )}
      {signalMode === 'custom' && (
        <label className="field">
          {t('自定义邀请地址')}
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
          ? t('自动选择可用的邀请服务，获取列表失败时尝试连接中心。')
          : signalMode === 'node'
            ? t('建房时只用所选服务。连不上时，可切回自动选择。')
            : signalMode === 'custom'
              ? t('用自己的服务发送邀请，不会分配房间号。支持 WS 和 WSS。')
              : t('建房时不用邀请服务，需要和队友互发邀请和应答。')}
      </p>
      {server.trim().toLowerCase().startsWith('ws:') && server !== active && (
        <p className="diagnostic-error">{t('该服务未加密，连接信息可能被截获或篡改。')}</p>
      )}
    </>
  )
}

export function NetworkSettings({ draft, pref, notice, inRoom, account, ip }: Props) {
  const [results, report] = useState<Probe[]>([])
  const [web, reportWeb] = useState<string[]>()
  const [busy, check] = useState<'ice' | 'web'>()
  const request = useRef<AbortController | null>(null)
  const configured = servers(draft.stun)
  const temporary = !configured.length
  const mapped = [...new Set(results.flatMap((r) => r.addresses))]
  const hosts = [...new Set(results.flatMap((r) => r.hosts))].filter((ip) => !mapped.includes(ip))
  const usingDefaults = draft.stun === defaultStun
  const { lanMode, signalMode, center, server } = draft
  const unencrypted = !lanMode && (/^(?:ws|http):/i.test(center.trim()) || /^ws:/i.test(server.trim()))
  const found = mapped.length + hosts.length > 0
  const service = lanMode
    ? t('已停用在线邀请')
    : signalMode === 'off'
      ? t('仅手动邀请')
      : signalMode === 'custom'
        ? t('自定义邀请服务')
        : center !== OFFICIAL
          ? t('自定义中心')
          : signalMode === 'node'
            ? t('指定邀请服务')
            : t('自动选择邀请服务')

  function clearResults() {
    request.current?.abort()
    check(undefined)
    report([])
    reportWeb(undefined)
  }
  useEffect(() => {
    window.addEventListener('online', clearResults)
    window.addEventListener('offline', clearResults)
    return () => {
      request.current?.abort()
      window.removeEventListener('online', clearResults)
      window.removeEventListener('offline', clearResults)
    }
  }, [])
  function edit(stun: string) {
    clearResults()
    pref({ stun, ...(stun.trim() && { lanMode: false }) })
  }
  function add(preset: string[]) {
    const combined = [...new Set([...configured, ...preset])]
    if (combined.length > MAX_STUN) {
      notice(t('最多保留 {count} 个节点，请先移除不需要的地址', { count: MAX_STUN }))
      return
    }
    edit(combined.join('\n'))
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
  function switchMode(local: boolean) {
    if (local === lanMode || inRoom || (local && account)) return
    if (local) {
      edit('')
      pref({ server: '', signalMode: signalMode === 'off' ? 'off' : 'auto', lanMode: true })
    } else edit(defaultStun)
  }

  const testing = busy === 'ice'
  const result = testing
    ? t('正在检查这台电脑的联机条件…')
    : !results.length
      ? t('进不了房间？先检查自己的网络。')
      : connectionSummary(results)
  const Status = testing ? LoaderCircle : !results.length ? Activity : found ? CircleCheck : CircleAlert

  return (
    <div className="network-options">
      <div className="connection-check">
        <div className="row">
          <div className="grow">
            <h3 className="row">
              <Status
                size={19}
                className={testing ? 'spin' : !results.length ? '' : found ? 'green' : 'gold'}
              />
              {t('连接检测')}
            </h3>
            <p aria-live="polite">{result}</p>
          </div>
          <button className="btn primary" disabled={!!busy} onClick={() => run('ice')}>
            {testing ? t('检测中…') : results.length ? t('重新检测') : t('检测连接')}
          </button>
        </div>
        <small>
          {temporary && t('仅本次使用默认联机辅助。')} {t('检测服务会看到你的网络地址。')}
        </small>
        <details>
          <summary>
            {t('检测详情')} <ChevronDown size={15} />
          </summary>
          <p>
            {navigator.onLine ? t('网络在线') : t('网络离线')} ·{' '}
            {typeof RTCPeerConnection === 'undefined' ? t('WebRTC 不可用') : t('支持 WebRTC')}
            <br />
            {temporary
              ? t('STUN 未启用。检测时临时使用小米、芒果 TV 和哔哩哔哩节点。')
              : usingDefaults
                ? t('已启用默认 STUN 节点（小米、芒果 TV、哔哩哔哩）。')
                : t('检测时使用高级网络设置中的 STUN 节点。')}
          </p>
          <Addresses ips={mapped} source="STUN" notice={notice} />
          <Addresses ips={hosts} source={t('本机')} notice={notice} />
          {!!results.length && (
            <>
              {!mapped.length && (
                <p className="diagnostic-error">
                  {t('未获取公网映射。请尝试其他节点，或检查 UDP、VPN 和 WebRTC 权限。')}
                </p>
              )}
              {mapped.length > 1 && <small>{t('不同节点或网络接口可能返回不同的地址。')}</small>}
              <div className="node-results">
                {results.map((r) => (
                  <div className="row" key={r.url}>
                    <span className="grow">{r.url.slice(5)}</span>
                    <small className={r.status === 'ok' ? 'green' : ''}>
                      {r.status === 'ok' ? r.ms + ' ms' : t(statuses[r.status])}
                    </small>
                  </div>
                ))}
              </div>
              {!!mapped.length && (
                <small>{t('耗时指获取映射的时间。检测到公网 IP 不代表允许入站连接。')}</small>
              )}
            </>
          )}
          {ip && <Addresses ips={[ip]} source={t('游戏联机')} notice={notice} />}
          <button className="link web-check" disabled={!!busy} onClick={() => run('web')}>
            {busy === 'web' ? t('查询中…') : t('通过 ipify 查询网页出口 IP')}
          </button>
          {web && (
            <div aria-live="polite">
              <Addresses ips={web} source={t('网页出口')} notice={notice} />
              <p>
                {web.length
                  ? t('代理或 VPN 可能改变网页出口。这个地址不会加入邀请。')
                  : t('未能查询网页出口，请检查网络或稍后重试。')}
              </p>
            </div>
          )}
        </details>
      </div>
      <h4>{t('联机方式')}</h4>
      <div className="mode-options" role="group" aria-label={t('联机方式')}>
        <button
          aria-label={t('在线联机')}
          aria-pressed={!lanMode}
          disabled={inRoom}
          onClick={() => switchMode(false)}
        >
          <span className="row">
            <Globe size={16} /> {t('在线联机')} {!lanMode && <Check size={16} />}
          </span>
          <small>{t('和不同地方的队友一起玩')}</small>
        </button>
        <button
          aria-label={t('同一网络')}
          aria-pressed={lanMode}
          disabled={inRoom || account}
          onClick={() => switchMode(true)}
        >
          <span className="row">
            <Router size={16} /> {t('同一网络')} {lanMode && <Check size={16} />}
          </span>
          <small>{t('仅限连到同一路由器的队友')}</small>
        </button>
      </div>
      {account && <small>{t('更换主站或只玩局域网，请先退出账号。')}</small>}
      {inRoom && (
        <small>
          {t('离开房间后可更换联机方式和邀请服务。')} {ip ? t('游戏联机已开启。') : t('游戏联机未开启。')}
        </small>
      )}
      {!inRoom && lanMode && <small>{t('此模式会关闭在线邀请，清空联机辅助和自选的建房服务。')}</small>}
      {!lanMode && temporary && (
        <p className="diagnostic-error">
          {t('联机辅助已关闭，和异地队友连接时可能遇到困难。')}
          <button className="link" onClick={() => edit(defaultStun)}>
            {t('开启辅助')}
          </button>
        </p>
      )}
      {unencrypted && (
        <p className="diagnostic-error">
          {t('邀请服务未加密，请只接受可信邀请。使用房间号时，请核对六位校验码。')}
        </p>
      )}
      <details
        className="network-advanced"
        onToggle={({ currentTarget }) => {
          if (currentTarget.open) currentTarget.scrollIntoView({ block: 'start' })
        }}
      >
        <summary>
          <SlidersHorizontal size={16} />
          <span>{t('高级网络设置')}</span>
          <small>{service}</small>
          <ChevronDown size={16} />
        </summary>
        {!lanMode && <SignalSettings draft={draft} pref={pref} inRoom={inRoom} account={account} />}
        <fieldset disabled={inRoom && lanMode} className="network-helpers">
          <h4>
            {t('联机辅助')}{' '}
            <small>
              {configured.length} / {MAX_STUN}
            </small>
          </h4>
          <small>
            {lanMode
              ? inRoom
                ? t('请先离开房间，再切回在线联机。')
                : t('添加辅助节点会切回在线联机。')
              : inRoom
                ? t('修改后点「完成」，旧的手动邀请会失效，已加入的队友不受影响。')
                : t('辅助节点帮助不同网络的队友找到彼此，会看到你的网络地址。')}
          </small>
          <label className="field">
            {t('STUN 节点 · 每行一个')}
            <textarea
              rows={3}
              placeholder={domestic[0]}
              value={draft.stun}
              onChange={(e) => edit(e.target.value)}
            />
          </label>
          <div className="row">
            <button className="link" onClick={() => add(domestic)}>
              {t('添加国内节点')}
            </button>
            <button className="link" onClick={() => add(international)}>
              {t('添加国际节点')}
            </button>
            {!lanMode && (
              <button className="link" onClick={() => edit('')}>
                {t('关闭 STUN')}
              </button>
            )}
          </div>
          {native && !lanMode && !temporary && (
            <>
              <Toggle
                label={t('辅助查找 IPv6 直连线路')}
                value={draft.discoverIPv6}
                disabled={inRoom}
                onChange={(discoverIPv6) => pref({ discoverIPv6 })}
              />
              <small>
                {t(
                  '自动联机时，允许织界在本机查找临时 IPv6 地址并与队友交换。关闭后仍可使用常规 IPv6 直连。',
                )}
              </small>
            </>
          )}
        </fieldset>
      </details>
    </div>
  )
}
