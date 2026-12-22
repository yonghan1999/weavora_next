import { useConnectionCheck } from './useConnectionCheck'
import { t } from '../i18n'
import { AudioLines, ChevronRight, Gamepad2, LoaderCircle, Radio, SlidersHorizontal } from 'lucide-react'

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
  const { enabled, result, busy, check } = useConnectionCheck(stun)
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
            <button onClick={enabled ? check : settings} disabled={busy} aria-describedby="check-summary">
              {!enabled ? t('联机辅助已关闭') : busy ? t('检测中…') : t('检测连接')}
            </button>
            <small id="check-summary">
              {enabled ? t('检测服务会看到你的网络地址') : t('前往网络设置，开启联机辅助')}
            </small>
          </span>
          <ChevronRight />
        </div>
      </div>
      <p aria-live="polite">{result && t(result)}</p>
    </section>
  )
}
