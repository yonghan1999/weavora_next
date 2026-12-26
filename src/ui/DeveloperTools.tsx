import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Activity, CheckCircle2, LoaderCircle, CircleAlert } from 'lucide-react'
import { version } from '../../package.json'
import { accountServer } from '../account/account'
import { deviceId } from '../rtc/rtc'
import { ipTestServer, testHostPreset } from '../account/accountSite'
import { OFFICIAL, isIpTestCenter, loadNodes, publicNode } from '../network/directory'
import { GameProbe, gameProbeKey } from '../game/GameProbe'
import { ConnectionReport } from '../network/ConnectionReport'
import type { DiagnosticRoom } from '../contract'
import { t } from '../i18n'
import { native } from '../platform'
import { CopyButton, type Notice } from '../shared'
import './developer.css'

type Props = {
  center: string
  signedIn: boolean
  notice: Notice
  diagnostics?: (DiagnosticRoom | string)[]
  switchSite?: (center: string) => void
}

const build = version + ' Alpha6'
const checks = ['nodes', 'account/me', 'account/status', 'rooms/list', 'social/list'] as const
type Check = (typeof checks)[number]
type Result = {
  check: Check
  ok: boolean
  ms: number
  status?: number
  issue?: 'outdated' | 'mail' | 'invalid'
}

async function probe(center: string, check: Check, signal: AbortSignal): Promise<Result> {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  let status: number | undefined
  const fail = (issue?: Result['issue']): Result => ({ check, ok: false, issue, status, ms: elapsed() })
  try {
    const test = isIpTestCenter(center)
    if (!publicNode(center) || (!test && !center.startsWith('wss:'))) throw Error()
    if (check === 'nodes') {
      const nodes = await loadNodes(signal, center)
      return { check, ms: elapsed(), ok: nodes.includes(center) }
    }
    // The status endpoint reports compatibility and mail configuration.
    // The other read-only routes must reject requests without a session.
    const origin = new URL(center).origin.replace(/^ws/, 'http')
    const res = await fetch(origin + (test ? '/v1/ip-test/' : '/v1/') + check, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    })
    status = res.status
    if (check === 'account/status') {
      if (status === 401 || status === 404) return fail('outdated')
      if (!res.ok) return fail()
      const info = await res.json()
      if (status !== 200 || typeof info?.login !== 'string') return fail('invalid')
      if (info.login !== 'password' || info.rememberDays !== 30) return fail('outdated')
      if (typeof info.mailConfigured !== 'boolean') return fail('invalid')
      if (!info.mailConfigured) return fail('mail')
    } else {
      if (status !== 401) return fail(res.ok ? 'invalid' : undefined)
      if ((await res.json())?.error !== 'unauthorized') return fail('invalid')
    }
    return { check, ok: true, status, ms: elapsed() }
  } catch {
    if (signal.aborted) return { check, ok: false, ms: elapsed() }
    return fail(status !== undefined ? 'invalid' : undefined)
  }
}

function SiteChecks({ center, signedIn, notice }: Props) {
  const [results, show] = useState<Result[]>()
  const [checking, busy] = useState(false)
  const request = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => request.current?.abort(), [])
  async function run() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
    show(undefined)
    busy(true)
    try {
      const rows = await Promise.all(checks.map((check) => probe(center, check, signal)))
      if (!controller.signal.aborted) show(rows)
    } finally {
      request.current = undefined
      if (!controller.signal.aborted) busy(false)
    }
  }
  const labels = {
    nodes: t('主站目录'),
    'account/me': t('账号接口'),
    'account/status': t('注册与发信配置'),
    'rooms/list': t('房间接口'),
    'social/list': t('好友接口'),
  }
  const issues = { outdated: t('请更新主站'), mail: t('未配置发信'), invalid: t('响应格式无效') }
  const test = isIpTestCenter(center)
  // Allowlisted fields only. No URLs, returned payloads or thrown messages.
  const report =
    results &&
    JSON.stringify(
      {
        version: build,
        platform: native ? 'windows' : 'web',
        transport: test ? 'http' : 'https',
        signedIn,
        results,
      },
      null,
      2,
    )
  return (
    <div className="site-checks">
      <div className="row">
        <div className="grow">
          <small>{t('当前服务器')}</small>
          <b className="dev-host" dir="ltr">
            {new URL(center).host}
          </b>
          <small>
            {test ? t('未加密') : t('已加密')} · {signedIn ? t('已登录') : t('未登录')}
          </small>
        </div>
        <button type="button" className="btn" onClick={run} disabled={checking}>
          {checking ? <LoaderCircle className="spin" /> : <Activity />}
          {checking ? t('检测中…') : t('检测主站')}
        </button>
      </div>
      {test && <p className="gold">{t('仅使用测试邮箱和独立密码。明文连接可能泄露验证码、会话和消息。')}</p>}
      <div role="status">
        {results?.map(({ check, ok, ms, status, issue }) => (
          <div key={check} className="row site-result">
            {ok ? <CheckCircle2 className="green" size={15} /> : <CircleAlert className="gold" size={15} />}
            <span className="grow">{labels[check]}</span>
            <span>{ok ? t('正常') : issue ? issues[issue] : status ? 'HTTP ' + status : t('未连接')}</span>
            <small>{ms} ms</small>
          </div>
        ))}
      </div>
      {report && (
        <>
          <small>{t('仅检查发信配置，不发送邮件。复制的结果不含地址、邮箱或消息。')}</small>
          <CopyButton label={t('复制检测结果')} text={report} notice={notice} />
        </>
      )}
    </div>
  )
}

function RoomDetails({ room }: { room: DiagnosticRoom }) {
  const { state } = room
  const me = state.members.find((peer) => peer.id === state.me)
  const label = (id?: string) => state.members.find((m) => m.id === id)?.name
  return (
    <div className="dev-room">
      <h4>{state.name}</h4>
      <small>{t('正在帮 {n} 对队友连接', { n: state.relayPairs ?? 0 })}</small>
      {state.members
        .filter((m) => m.id !== state.me)
        .map((m) => {
          const ping = m.path === 'relay' ? m.relayPing : m.ping
          const path = [
            m.path ?? '…',
            m.family,
            m.path === 'relay' && [label(m.via), label(m.viaSecond)].filter(Boolean).join(' → '),
            ping != null && ping + ' ms',
            m.loss != null && t('未送达 {n}%', { n: m.loss }),
          ]
          return (
            <div key={m.id}>
              <p>
                <bdi>{m.name}</bdi> · {path.filter(Boolean).join(' · ')}
              </p>
              {me?.game && m.game && m.status === 'connected' && state.phase === 'connected' && (
                <GameProbe technical key={gameProbeKey(me.ip, m)} local={me.ip} peer={m.ip} />
              )}
            </div>
          )
        })}
    </div>
  )
}

function DeviceInfo() {
  const [id, show] = useState('')
  useEffect(() => {
    let active = true
    void deviceId().then(
      (value) => {
        if (active) show(value)
      },
      () => {
        if (active) show(t('暂时无法读取设备编号'))
      },
    )
    return () => {
      active = false
    }
  }, [])
  return (
    <details className="device-info">
      <summary>{t('查看设备编号')}</summary>
      <code>{id || t('正在准备设备编号…')}</code>
      <p>{t('此编号用于识别这台设备。用于验证身份的密钥只保存在本机。')}</p>
    </details>
  )
}

function secureSite(input: string) {
  if (!input.trim()) return
  try {
    return accountServer(input)
  } catch {
    return
  }
}

function Tools({ close, ...props }: Props & { close: () => void }) {
  const { center, signedIn, switchSite, diagnostics, notice } = props
  const initial = isIpTestCenter(center) ? new URL(center).host : testHostPreset
  const [secure, setSecure] = useState(false)
  const [server, site] = useState(initial)
  const [target, confirm] = useState('')
  const area = useRef<HTMLDivElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)
  const invalidAddress = useId()
  useLayoutEffect(() => {
    if (target) {
      confirmation.current?.scrollIntoView({ block: 'nearest' })
      confirmation.current?.querySelector('button')?.focus({ preventScroll: true })
    }
  }, [target])
  useEffect(() => {
    area.current?.scrollIntoView({ block: 'start' })
  }, [])
  const next = secure ? secureSite(server) : ipTestServer(server)
  const invalid = !!server.trim() && !next
  return (
    <div className="sqDev" ref={area}>
      <div className="row">
        <h4 className="grow">{t('开发模式')}</h4>
        <button type="button" className="link" onClick={close}>
          {t('关闭开发模式')}
        </button>
      </div>
      <SiteChecks key={center} {...props} />
      {signedIn && <DeviceInfo />}
      {diagnostics?.map((room, i) => (
        <div key={i}>
          {typeof room !== 'string' && <RoomDetails room={room} />}
          <ConnectionReport source={room} notice={notice} />
        </div>
      ))}
      {!switchSite ? (
        <p>{t('请先离开语音和游戏，再切换服务器。')}</p>
      ) : target ? (
        <div className="dev-confirm" ref={confirmation}>
          <b dir="ltr">{new URL(target).host}</b>
          <p>{signedIn ? t('切换主站会退出当前账号。') : t('切换主站会清空当前已填写的登录信息。')}</p>
          {isIpTestCenter(target) ? (
            <p className="gold">{t('仅使用测试邮箱和独立密码。明文连接可能泄露验证码、会话和消息。')}</p>
          ) : (
            target !== OFFICIAL && (
              <p className="gold">{t('登录信息将发送到这个主站。请勿在不同主站使用相同的密码。')}</p>
            )
          )}
          <div className="row">
            <button type="button" className="btn" onClick={() => confirm('')}>
              {t('取消')}
            </button>
            <button type="button" className="btn danger" onClick={() => switchSite(target)}>
              {signedIn ? t('退出并切换') : t('确认切换')}
            </button>
          </div>
        </div>
      ) : (
        <>
          <label className="field">
            {t('连接方式')}
            <select
              aria-label={t('连接方式')}
              value={secure ? 'secure' : 'test'}
              onChange={(event) => {
                const tls = event.target.value === 'secure'
                setSecure(tls)
                site(tls ? (center.startsWith('wss:') ? new URL(center).host : '') : initial)
              }}
            >
              <option value="test">{t('测试服务器 · HTTP')}</option>
              <option value="secure">{t('私人服务器 · HTTPS')}</option>
            </select>
          </label>
          <label className="field">
            {secure ? t('主站域名或 IP') : t('测试服务器 IP 和端口')}
            <input
              maxLength={290}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={invalid || undefined}
              aria-describedby={invalid ? invalidAddress : undefined}
              value={server}
              onChange={(e) => site(e.target.value)}
            />
          </label>
          {invalid && (
            <p id={invalidAddress} className="gold" role="alert">
              {secure ? t('请填写有效的主站域名或 IP，可带端口。') : t('请输入公网 IP，可在末尾加端口。')}
            </p>
          )}
          <div className="row">
            <button
              type="button"
              className="btn"
              disabled={!next || next === center}
              onClick={() => next && confirm(next)}
            >
              {secure ? t('切换到私人服务器') : t('切换到测试服务器')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={center === OFFICIAL}
              onClick={() => confirm(OFFICIAL)}
            >
              {t('返回官方服务器')}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

export function VersionTools(props: Props) {
  const [stage, setStage] = useState<'hidden' | 'confirm' | 'open'>('hidden')
  const taps = useRef<number[]>([])
  const cancel = useRef<HTMLButtonElement>(null)
  const versionButton = useRef<HTMLButtonElement>(null)
  function hide() {
    taps.current = []
    setStage('hidden')
    versionButton.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    if (stage !== 'confirm') return
    cancel.current?.focus({ preventScroll: true })
    cancel.current?.closest('.dev-unlock')?.scrollIntoView({ block: 'nearest' })
    const timer = window.setTimeout(() => setStage('hidden'), 12000)
    return () => clearTimeout(timer)
  }, [stage])
  function tap() {
    if (stage !== 'hidden') return
    const now = performance.now()
    taps.current = [...taps.current.filter((at) => now - at <= 3000), now]
    if (taps.current.length === 5) {
      taps.current = []
      setStage('confirm')
    }
  }
  return (
    <>
      <button
        ref={versionButton}
        type="button"
        className="app-version"
        onClick={tap}
        onBlur={() => {
          taps.current = []
        }}
        onKeyDown={(e) => {
          if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
        }}
      >
        {t('织界 Lite')}　v{build}
      </button>
      {stage === 'confirm' && (
        <div className="dev-unlock" role="group" aria-label={t('开启开发模式？')}>
          <h4>{t('开启开发模式？')}</h4>
          <p>{t('这里用于排查问题。关闭设置后会自动隐藏。')}</p>
          <div className="row">
            <button type="button" ref={cancel} className="btn" onClick={hide}>
              {t('取消')}
            </button>
            <button type="button" className="btn" onClick={() => setStage('open')}>
              {t('进入开发模式')}
            </button>
          </div>
        </div>
      )}
      {stage === 'open' && <Tools {...props} close={hide} />}
    </>
  )
}
