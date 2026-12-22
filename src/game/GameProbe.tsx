import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { t } from '../i18n'
import { Activity, LoaderCircle } from 'lucide-react'
import { post, type DiscoveryState } from '../platform'
import { gameRouteKey } from './gameRoute'
import type { Member } from '../contract'
import { err } from '../shared'
import './GameProbe.css'

type Result = { sent: number; received: number; averageMs: number }

// Ordinary stats refreshes don't invalidate the result. A change of the
// game address, route or helping peer does.
export function gameProbeKey(local: string, peer: Member) {
  return [peer.id, peer.ip, local, gameRouteKey(peer)].join(':')
}

// Sample already observed evidence only while a player is viewing the
// panel. All member cards share one clock. No polling goes onto the wire.
const listeners = new Set<() => void>()
let clock: number | undefined
function refresh() {
  for (const read of listeners) read()
}
function visibility() {
  clearInterval(clock)
  if (!document.hidden && listeners.size) {
    refresh()
    clock = window.setInterval(refresh, 1000)
  }
}
function watchDiscovery(read: () => void) {
  listeners.add(read)
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', visibility)
    visibility()
  }
  return () => {
    listeners.delete(read)
    if (!listeners.size) {
      clearInterval(clock)
      document.removeEventListener('visibilitychange', visibility)
    }
  }
}
const noWatch = () => () => {}

function discoveryAdvice(state: DiscoveryState) {
  switch (state) {
    case 'incompatible':
      return t('请核对本机游戏补丁。刚才的《冰封王座》搜索版本与 1.27 不符。')
    case 'searching':
      return t('正在查找《冰封王座》房间，暂未收到这位队友的公告。请确认对方已建房并在等待加入。')
    case 'announcement':
      return t('织界收到了这位队友的游戏公告。请刷新《冰封王座》局域网列表，仍为空时检查游戏的联网权限。')
  }
}

// Only the native test port can supply this result. Never render an empty,
// malformed or incomplete response as a successful test.
function validResult(result: Result) {
  return (
    result?.sent === 10 &&
    Number.isInteger(result.received) &&
    result.received >= 0 &&
    result.received <= result.sent &&
    Number.isFinite(result.averageMs) &&
    result.averageMs >= 0
  )
}

// One native probe socket serves the whole application. Keep other cards
// disabled during a measurement; a busy socket says nothing about the peer.
const changes = new EventTarget()
let measuring: AbortController | null = null
function subscribe(read: () => void) {
  changes.addEventListener('change', read)
  return () => changes.removeEventListener('change', read)
}
function finish(controller: AbortController) {
  if (measuring === controller) {
    measuring = null
    changes.dispatchEvent(new Event('change'))
  }
}

export function GameProbe({
  local,
  peer,
  technical = false,
  discovery,
  peerId,
}: {
  local: string
  peer: string
  technical?: boolean
  discovery?: (id: string) => DiscoveryState
  peerId?: string
}) {
  const request = useRef<AbortController | null>(null)
  const [result, setResult] = useState<Result>()
  const [error, setError] = useState<string>()
  const [timedOut, setTimedOut] = useState(false)
  const evidence = discoveryAdvice(
    useSyncExternalStore(peerId && discovery ? watchDiscovery : noWatch, () =>
      peerId && discovery ? discovery(peerId) : 'idle',
    ),
  )
  const active = useSyncExternalStore(subscribe, () => measuring)
  const busy = active && active === request.current
  useEffect(
    () => () => {
      const current = request.current
      if (current) {
        current.abort()
        finish(current)
      }
    },
    [],
  )

  useEffect(() => {
    if (!result) return
    const expiry = window.setTimeout(() => setResult(undefined), 60_000)
    return () => clearTimeout(expiry)
  }, [result])

  async function run() {
    if (measuring) return
    const controller = new AbortController()
    request.current = measuring = controller
    changes.dispatchEvent(new Event('change'))
    setResult(undefined)
    setError(undefined)
    setTimedOut(false)
    const timeout = window.setTimeout(() => {
      if (controller.signal.aborted) return
      controller.abort()
      setTimedOut(true)
      finish(controller)
    }, 8_000)
    controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    try {
      const data = await post<Result>('game/test', { local, peer }, controller.signal)
      if (!validResult(data)) throw Error(t('本机操作失败'))
      if (!controller.signal.aborted) setResult(data)
    } catch (e) {
      if (!controller.signal.aborted) setError(err(e))
    } finally {
      clearTimeout(timeout)
      if (request.current === controller) request.current = null
      finish(controller)
    }
  }

  const complete = result && result.received === result.sent
  const partial = result && result.received > 0 && !complete

  return (
    <section className="game-tool game-probe">
      <div className="row">
        <div className="grow">
          <b>{t('游戏连接测试')}</b>
          <div role="status">
            {busy ? (
              t('等待队友回复…')
            ) : result ? (
              <span className={complete ? 'green' : partial ? 'gold' : ''}>
                {complete ? t('联机测试通过') : partial ? t('连接不太稳定') : t('没收到队友的回复')}
                {technical &&
                  ' · ' + t('{received}/{sent} 次回复', { received: result.received, sent: result.sent })}
              </span>
            ) : error || timedOut ? (
              t('未完成测试')
            ) : technical ? (
              t('自动测试 10 次，约需 4 秒')
            ) : (
              t('大约需要 4 秒')
            )}
          </div>
        </div>
        <button
          className="btn"
          onClick={run}
          disabled={!!active}
          title={active && !busy ? t('正在测试其他连接，请稍后重试') : undefined}
        >
          {busy ? <LoaderCircle className="spin" /> : <Activity />}
          {busy ? t('测试中') : result || error || timedOut ? t('重新测试') : t('测试联机')}
        </button>
      </div>
      {technical && result && (
        <div className="row">
          <span>
            {t('平均延迟　{time}', { time: result.received ? result.averageMs.toFixed(1) + ' ms' : '—' })}
          </span>
          <span>
            {t('未收到回复　{loss}%', { loss: Math.round((1 - result.received / result.sent) * 100) })}
          </span>
        </div>
      )}
      {busy && <small>{t('自动等待回复，队友无需操作。')}</small>}
      {timedOut && <small role="alert">{t('本次测试超时。请确认双方仍已开启联机，再试一次。')}</small>}
      {error && (
        <small role="alert">
          {technical || error === t('正在测试其他连接，请稍后重试')
            ? error
            : t('测试未能完成。请先重测，仍失败时关闭并重新开启联机。')}
        </small>
      )}
      {complete && <small>{t('10 次测试全部收到回复。能否找到房间和加入对局，还要在游戏里确认。')}</small>}
      {partial && (
        <small>
          {t('只收到 {n} 次回复。请双方暂停下载或共享，等网络稳定后再测。', { n: result.received })}
        </small>
      )}
      {result?.received === 0 && (
        <small>
          {t(
            '双方确认联机仍开启，互相测一次。仍无回复时，检查防火墙是否允许织界联网，再关闭并重新开启联机。',
          )}
        </small>
      )}
      {evidence && <small className="discovery-hint">{evidence}</small>}
    </section>
  )
}
