import { useEffect, useRef, useState } from 'react'
import { t } from './i18n'
import { Activity, LoaderCircle } from 'lucide-react'
import { post, type GameLink, type SearchResult } from './platform'
import { err } from './shared'
import './GameProbe.css'

type Result = { sent: number; received: number; averageMs: number }

export function War3Finder({ link, id }: { link: GameLink; id: string }) {
  const [status, setStatus] = useState<SearchResult | 'idle' | 'searching'>('idle')
  const active = status === 'searching' || status === 'found'
  useEffect(() => {
    if (active) return link.findWar3(id, setStatus)
  }, [active, link, id])
  return (
    <section className="game-tool war3-finder">
      <div className="row">
        <b>{t('冰封王座 1.27 · 实验功能')}</b>
        <button className="btn" onClick={() => setStatus(active ? 'idle' : 'searching')}>
          {active ? t('停止搜房') : t('辅助搜房')}
        </button>
      </div>
      <div role="status">
        {status === 'found' || status === 'finished'
          ? t('已收到游戏房间公告，请切回游戏查看局域网列表。')
          : status === 'searching'
            ? t('正在向这位队友搜房，最多 60 秒。保持此窗口打开，切回游戏查看局域网列表。')
            : status === 'timeout'
              ? t('未收到公告。请确认对方已建好游戏、双方版本一致，再重试。')
              : status === 'stopped'
                ? t('搜房已停止，请检查双方的游戏联机状态。')
                : t('如果局域网列表里看不到这位队友开的游戏，可以试试辅助搜房。')}
      </div>
    </section>
  )
}

export function GameProbe({ local, peer }: { local: string; peer: string }) {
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
                {complete ? t('测试通过') : partial ? t('部分收到') : t('没收到队友的回复')} ·{' '}
                {t('{received}/{sent} 次回复', { received: result.received, sent: result.sent })}
              </span>
            ) : error ? (
              t('未完成测试')
            ) : (
              t('自动测试 10 次，约需 4 秒')
            )}
          </div>
        </div>
        <button className="btn" onClick={run} disabled={busy}>
          {busy ? <LoaderCircle className="spin" /> : <Activity />}
          {busy ? t('测试中') : result || error ? t('重新测试') : t('测试联机')}
        </button>
      </div>
      {result && (
        <div className="row">
          <span>
            {t('平均延迟　{time}', { time: result.received ? result.averageMs.toFixed(1) + ' ms' : '—' })}
          </span>
          <span>{t('丢包　{loss}%', { loss: Math.round((1 - result.received / result.sent) * 100) })}</span>
        </div>
      )}
      {error && <small role="alert">{error}</small>}
      {partial && <small>{t('游戏可能会卡顿。建议双方先暂停下载，再测一次。')}</small>}
      {result?.received === 0 && <small>{t('请确认双方使用同一版本，并检查防火墙是否允许织界联网。')}</small>}
    </section>
  )
}
