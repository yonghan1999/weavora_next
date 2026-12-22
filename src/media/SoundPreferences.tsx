import { useEffect, useRef } from 'react'
import { Check, Play } from 'lucide-react'
import { t } from '../i18n'
import { Range, Toggle, type Notice, type Patch, type Settings } from '../shared'
import { playCue, quiet, score, soundThemes, type Cue, type SoundTheme } from './soundThemes'
import './soundThemes.css'

// Show the envelope of the actual local recording, sampled at a low rate.
const themes = (Object.keys(soundThemes) as SoundTheme[]).map((id) => {
  const samples = score(id, 'login', 8000)
  const bars = Array.from({ length: 28 }, (_, i) => {
    const from = Math.floor((i * samples.length) / 28)
    const to = Math.floor(((i + 1) * samples.length) / 28)
    const peak = samples.subarray(from, to).reduce((max, n) => Math.max(max, Math.abs(n)), 0)
    return Math.min(30, 2 + Math.round(190 * peak))
  })
  return { id, ...soundThemes[id], bars }
})

export function SoundPreferences({
  settings: p,
  patch,
  notice,
}: {
  settings: Settings
  patch: Patch
  notice: Notice
}) {
  const preview = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => preview.current?.(), [p.volume, p.deaf, p.output, p.soundVolume, p.soundTheme])
  function listen(cue: Cue) {
    preview.current = playCue(p, cue, () => notice(t('无法试听，请检查扬声器或耳机。')))
  }
  return (
    <div className="sound-themes">
      <h3>{t('开场音效')}</h3>
      <p>{t('只在这台设备上播放。切到后台或关闭耳机时自动静音。')}</p>
      <div className="sound-options" role="radiogroup" aria-label={t('选择音色')}>
        {themes.map(({ id, title, description, bars }) => (
          <label key={id} className={'sound-preset sound-' + id}>
            <input
              type="radio"
              name="sound-theme"
              value={id}
              checked={p.soundTheme === id}
              onChange={() => patch({ soundTheme: id })}
            />
            <strong>{t(title)}</strong>
            {p.soundTheme === id && <Check size={14} aria-hidden="true" />}
            <svg viewBox="0 0 112 32" aria-hidden="true">
              {bars.map((height, i) => (
                <rect key={i} x={4 * i + 1} y={(32 - height) / 2} width="2.5" height={height} rx="1.25" />
              ))}
            </svg>
            <small>{t(description)}</small>
          </label>
        ))}
      </div>
      <Range label={t('音效音量')} value={p.soundVolume} onChange={(soundVolume) => patch({ soundVolume })} />
      {quiet(p) && <p role="status">{t('试听前请打开耳机，并调高扬声器和音效音量。')}</p>}
      {(['login', 'entry'] as const).map((cue) => (
        <div className="sound-event" key={cue}>
          {cue === 'login' ? (
            <Toggle
              label={t('登录成功时播放')}
              value={p.loginSound}
              onChange={(loginSound) => patch({ loginSound })}
            />
          ) : (
            <Toggle
              label={t('进入房间时播放')}
              value={p.entrySound}
              onChange={(entrySound) => patch({ entrySound })}
            />
          )}
          <button
            type="button"
            className="btn"
            aria-label={cue === 'login' ? t('试听登录音效') : t('试听入房音效')}
            disabled={quiet(p)}
            onClick={() => listen(cue)}
          >
            <Play size={13} aria-hidden="true" />
            {t('试听')}
          </button>
        </div>
      ))}
    </div>
  )
}
