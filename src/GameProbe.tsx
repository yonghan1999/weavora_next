import { useEffect, useRef, useState } from 'react'
import { Activity, LoaderCircle } from 'lucide-react'
import { post } from './platform'
import { err } from './shared'
import './GameProbe.css'

type Result = { sent: number; received: number; averageMs: number }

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

  return (
    <section className="game-probe">
      <div className="row">
        <div className="grow">
          <b>虚拟网卡 UDP</b>
          <div role="status">
            {busy ? (
              '正在等待队友回包…'
            ) : result ? (
              <span className={result.received ? 'green' : ''}>
                {result.received ? '双向可达' : '未收到回包'} · {result.received}/{result.sent} 次回复
              </span>
            ) : error ? (
              '未完成测试'
            ) : (
              '发送 10 个测试包，约需 4 秒'
            )}
          </div>
        </div>
        <button className="btn" onClick={run} disabled={busy}>
          {busy ? <LoaderCircle className="spin" /> : <Activity />}
          {busy ? '测试中' : result || error ? '重新测试' : '测试联机'}
        </button>
      </div>
      {result && (
        <div className="row">
          <span>平均往返　{result.received ? result.averageMs.toFixed(1) + ' ms' : '—'}</span>
          <span>丢包　{Math.round((1 - result.received / result.sent) * 100)}%</span>
        </div>
      )}
      {error && <small role="alert">{error}</small>}
      {result?.received === 0 && (
        <small>请确认双方都使用 1.1.0 或更新版本，并检查防火墙是否允许织界收发 UDP 数据。</small>
      )}
    </section>
  )
}
