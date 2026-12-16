import { useEffect, useRef, useState } from 'react'
import { AudioLines, ChevronRight, Gamepad2, LoaderCircle, Radio, SlidersHorizontal } from 'lucide-react'
import { connectionSummary, diagnose, servers } from './stun'

// A lobby check is informational only. Each invitation gathers fresh ICE
// addresses on its own UDP sockets, which can have different NAT mappings.
export function InternetPanel({
  stun,
  settings,
  sound,
}: {
  stun: string
  settings: () => void
  sound: () => void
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
    setResult('')
    try {
      const list = await diagnose(nodes, probe.signal)
      if (probe.signal.aborted) return
      setResult(connectionSummary(list))
    } catch {
      if (!probe.signal.aborted) setResult('检测失败，请检查网络后重试。')
    } finally {
      if (!probe.signal.aborted) setBusy(false)
    }
  }
  return (
    <section className="internet">
      <div className="row">
        <Gamepad2 size={21} />
        <h3>在线联机</h3>
        <div className="grow" />
        <button className="link" onClick={settings}>
          <SlidersHorizontal size={15} />
          网络设置
        </button>
      </div>
      <div className="lobby-tools">
        <button
          className="row"
          onClick={sound}
          aria-labelledby="sound-label"
          aria-describedby="sound-summary"
        >
          <span className="tool-icon">
            <AudioLines size={22} />
          </span>
          <span className="grow">
            <strong id="sound-label">语音设置</strong>
            <small id="sound-summary">试试麦克风，调节音量和降噪</small>
          </span>
          <ChevronRight />
        </button>
        <button
          className="row"
          onClick={nodes.length ? check : settings}
          disabled={busy}
          aria-labelledby="check-label"
          aria-describedby="check-summary"
        >
          <span className="tool-icon">{busy ? <LoaderCircle className="spin" /> : <Radio size={22} />}</span>
          <span className="grow">
            <strong id="check-label">
              {!nodes.length ? '联机辅助已关闭' : busy ? '检测中…' : '检测连接'}
            </strong>
            <small id="check-summary">
              {nodes.length ? '检测服务会看到你的网络地址' : '前往网络设置，开启联机辅助'}
            </small>
          </span>
          <ChevronRight />
        </button>
      </div>
      <p aria-live="polite">{result}</p>
    </section>
  )
}
