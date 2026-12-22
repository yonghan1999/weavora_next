import { useEffect, useRef, useState } from 'react'
import { t } from '../i18n'
import { AudioLines, ChevronRight, Gamepad2, LoaderCircle, Radio, SlidersHorizontal } from 'lucide-react'
import { connectionSummaryKey, diagnose, servers } from './stun'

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
  // Keep only the message key so changing languages never requires storing or retrying the IP probe.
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
      setResult(connectionSummaryKey(list))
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
        <h3>{t('在线联机')}</h3>
        <div className="grow" />
        <button className="link" onClick={settings}>
          <SlidersHorizontal size={15} />
          {t('网络设置')}
        </button>
      </div>
      <div className="lobby-tools">
        <div className="row">
          <span className="tool-icon">
            <AudioLines size={22} />
          </span>
          <span className="grow">
            <button onClick={sound} aria-describedby="sound-summary">
              {t('语音设置')}
            </button>
            <small id="sound-summary">{t('试试麦克风，调节音量和降噪')}</small>
          </span>
          <ChevronRight />
        </div>
        <div className="row">
          <span className="tool-icon">{busy ? <LoaderCircle className="spin" /> : <Radio size={22} />}</span>
          <span className="grow">
            <button
              onClick={nodes.length ? check : settings}
              disabled={busy}
              aria-describedby="check-summary"
            >
              {!nodes.length ? t('联机辅助已关闭') : busy ? t('检测中…') : t('检测连接')}
            </button>
            <small id="check-summary">
              {nodes.length ? t('检测服务会看到你的网络地址') : t('前往网络设置，开启联机辅助')}
            </small>
          </span>
          <ChevronRight />
        </div>
      </div>
      <p aria-live="polite">{result && t(result)}</p>
    </section>
  )
}
