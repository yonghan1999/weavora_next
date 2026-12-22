import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { Activity, LoaderCircle } from 'lucide-react'
import { post } from '../platform'
import type { Member } from '../contract'
import { err } from '../shared'
import './GameProbe.css'

type Result = { sent: number; received: number; averageMs: number }

// Ordinary stats refreshes don't invalidate the result. A change of the
// game address, route or helping peer does.
export function gameProbeKey(local: string, peer: Member) {
  const route =
    peer.path === 'relay'
      ? [peer.path, peer.via, peer.viaSecond].join('/')
      : peer.path === 'turn'
        ? 'turn'
        : 'direct'
  return [peer.id, peer.ip, local, route].join(':')
}

export function GameProbe({
  local,
  peer,
  technical = false,
}: {
  local: string
  peer: string
  technical?: boolean
}) {
  const request = useRef<AbortController | null>(null)
  const [result, setResult] = useState<Result>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => () => request.current?.abort(), [])

  async function run() {
    if (request.current) return
    const controller = (request.current = new AbortController())
    setBusy(true)
    setResult(undefined)
    setError('')
    try {
      const data = await post<Result>('game/test', { local, peer }, controller.signal)
      if (!controller.signal.aborted) setResult(data)
    } catch (e) {
      if (!controller.signal.aborted) setError(err(e))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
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
                {complete ? t('测试通过') : partial ? t('连接不太稳定') : t('没收到队友的回复')}
                {technical &&
                  ' · ' + t('{received}/{sent} 次回复', { received: result.received, sent: result.sent })}
              </span>
            ) : error ? (
              t('未完成测试')
            ) : technical ? (
              t('自动测试 10 次，约需 4 秒')
            ) : (
              t('大约需要 4 秒')
            )}
          </div>
        </div>
        <button className="btn" onClick={run} disabled={busy}>
          {busy ? <LoaderCircle className="spin" /> : <Activity />}
          {busy ? t('测试中') : result || error ? t('重新测试') : t('测试联机')}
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
      {error && <small role="alert">{error}</small>}
      {partial && <small>{t('游戏可能会卡顿。建议双方先暂停下载，再测一次。')}</small>}
      {result?.received === 0 && <small>{t('请确认双方使用同一版本，并检查防火墙是否允许织界联网。')}</small>}
    </section>
  )
}
