import { useConnectionCheck } from './useConnectionCheck'
import { Activity, LoaderCircle, ShieldCheck } from 'lucide-react'
import { t } from '../i18n'
import { Toggle, type Settings, type Patch, type Notice } from '../shared'
import { defaultStun } from './stun'
import './NetworkSettings.css'

interface Props {
  draft: Settings
  pref: Patch
  notice: Notice
  inRoom: boolean
  allowLan?: boolean
  account?: boolean
  ip?: string
}

export function NetworkSettings({ draft, pref, inRoom, ip, allowLan }: Props) {
  const { enabled, result, busy, check } = useConnectionCheck(draft.stun)
  return (
    <div className="network-options">
      {allowLan && (
        <Toggle
          label={t('仅限同一网络')}
          disabled={inRoom}
          value={draft.lanMode}
          onChange={(lanMode) => pref({ lanMode, stun: lanMode ? '' : defaultStun })}
        />
      )}
      <section className="connection-check">
        <h3 className="row">
          <Activity size={18} />
          {t('检测连接')}
        </h3>
        <p aria-live="polite">
          {result ? t(result) : enabled ? t('检测服务会看到你的网络地址') : t('联机辅助已关闭')}
        </p>
        <button className="btn" disabled={busy || !enabled} onClick={check}>
          {busy && <LoaderCircle className="spin" size={16} />}
          {busy ? t('检测中…') : t('检测连接')}
        </button>
      </section>
      <Toggle
        label={t('联机辅助')}
        disabled={inRoom || draft.lanMode}
        value={enabled}
        onChange={(on) => pref({ stun: on ? defaultStun : '' })}
      />
      <small>
        {inRoom ? t('离开房间后可以修改。') : t('帮助不同网络的队友找到彼此。关闭后，部分队友可能连不上。')}
      </small>
      <h3 className="row">
        <ShieldCheck size={18} />
        {t('联机与隐私')}
      </h3>
      <p>{t('只和信任的人组队。队友可能看到你的网络地址，帮队友连接时会用到少量流量。')}</p>
      {ip && (
        <p>
          {t('我的游戏地址')} <code>{ip}</code>
        </p>
      )}
    </div>
  )
}
