import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Camera, Check, Copy, Dices, Minus, Square, X } from 'lucide-react'
import type { Profile } from './contract'
import { native, post } from './platform'
import { audioDefaults } from './media/audio'
import { soundDefaults, soundThemes } from './media/soundThemes'
import { voiceQuality } from './media/voiceQuality'
import { defaultStun, internetEndpoint, parseServers } from './network/stun'
import { OFFICIAL, permittedNode, publicNode, type SignalMode } from './network/directory'
import { endpoint } from './rtc/rtcSignal'
import { t } from './i18n'

export const defaults = {
  ...audioDefaults,
  ...soundDefaults,
  voiceQuality: voiceQuality(),
  muted: true,
  name: '',
  avatar: '',
  stun: defaultStun,
  discoverIPv6: true,
  signalMode: 'auto' as SignalMode,
  center: OFFICIAL,
  server: '',
  history: false,
  alerts: true,
  tray: false,
  closeToTray: true,
  startup: false,
  hotkey: 'KeyV',
  theme: 'iris',
  lanMode: false,
}
export type Settings = typeof defaults
export type Patch = (v: Partial<Settings>) => void
export type Notice = (v: string) => void
export const hotkeys = [
  'Space',
  'Mouse4',
  'Mouse5',
  'ShiftLeft',
  'ControlLeft',
  ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (x) => 'Key' + x),
  ...Array.from({ length: 12 }, (_, i) => 'F' + (i + 1)),
]

export function validateCenter(value: string) {
  const center = endpoint(value.trim().replace(/^http/i, 'ws'))
  if (!publicNode(center)) throw Error(t('中心服务器需要公网 IP 或域名，路径为 /ws'))
  return center
}

export function validateSignalServer({ lanMode, signalMode, server, center }: Settings) {
  if (lanMode || signalMode === 'auto' || signalMode === 'off') return ''
  if (signalMode === 'node') {
    if (!permittedNode(center, server)) throw Error(t('请重新选择公共节点'))
    return server
  }
  if (!server.trim()) throw Error(t('请填写自定义邀请地址，或改为自动选择'))
  const url = endpoint(server.trim())
  if (!internetEndpoint(url)) throw Error(t('请填写双方可达的公网邀请地址'))
  return url
}

export function readSettings(): Settings {
  const settings = { ...defaults }
  try {
    const saved = JSON.parse(localStorage.getItem('weavora') || '{}')
    for (const [key, fallback] of Object.entries(defaults)) {
      const value = saved?.[key]
      if (typeof value === typeof fallback) Object.assign(settings, { [key]: value })
    }
  } catch {
    return settings
  }
  for (const key of ['gain', 'volume', 'soundVolume'] as const) {
    if (settings[key] < 0 || settings[key] > 100) settings[key] = defaults[key]
  }
  settings.voiceQuality = voiceQuality(settings.voiceQuality)
  if (!Object.hasOwn(soundThemes, settings.soundTheme)) settings.soundTheme = defaults.soundTheme
  if (!hotkeys.includes(settings.hotkey)) settings.hotkey = defaults.hotkey
  if (!['blue', 'light'].includes(settings.theme)) settings.theme = defaults.theme
  if (!['auto', 'node', 'custom', 'off'].includes(settings.signalMode))
    settings.signalMode = defaults.signalMode

  if (settings.lanMode) {
    settings.stun = ''
    if (settings.signalMode !== 'off') settings.signalMode = 'auto'
  } else if (settings.stun !== '') {
    try {
      settings.stun = parseServers(settings.stun).join('\n') || defaultStun
    } catch {
      settings.stun = defaultStun
    }
  }
  try {
    settings.center = validateCenter(settings.center)
    settings.server = validateSignalServer(settings)
  } catch {
    // A broken explicit selection must not switch the user to another service.
    if (!publicNode(settings.center)) settings.center = ''
    settings.signalMode = 'off'
    settings.server = ''
  }
  return settings
}
export function err(e: unknown) {
  return e instanceof Error ? e.message : t('操作失败，请重试')
}
export async function copy(text: string, notice: Notice) {
  try {
    await navigator.clipboard.writeText(text)
    notice(t('已复制到剪贴板'))
    return true
  } catch {
    notice(t('无法访问剪贴板，请选中文本后按 Ctrl+C'))
    return false
  }
}
export function CopyButton({ text, notice, label }: { text: string; notice: Notice; label?: string }) {
  const [ok, set] = useState(false)
  return (
    <button
      type="button"
      title={label || t('复制')}
      className={label ? 'btn' : 'icon'}
      disabled={!text}
      onClick={() =>
        copy(text, notice).then((copied) => {
          if (copied) {
            set(true)
            setTimeout(() => set(false), 1500)
          }
        })
      }
    >
      {ok ? <Check /> : <Copy />}
      {label}
    </button>
  )
}
export function Title({
  notice,
  children,
  closeToTray,
}: {
  notice: Notice
  children?: ReactNode
  closeToTray: boolean
}) {
  const closeLabel = closeToTray ? t('收起到系统托盘') : t('退出织界')
  function run(action: string, data?: object) {
    if (native) post('desktop/' + action, data).catch((e) => notice(err(e)))
  }
  return (
    <>
      <header
        onMouseDown={(e) => {
          if (e.button === 0 && !(e.target as HTMLElement).closest('button, select, label, input, a'))
            run('drag')
        }}
        onDoubleClick={(e) => {
          if (!(e.target as HTMLElement).closest('button, select, label, input, a')) run('maximize')
        }}
      >
        <img src="/mark.svg" alt="" />
        <strong>{t('织界')}</strong>
        <span className="lite">Lite</span>
        <div className="grow" />
        {children}
        {native && (
          <>
            <i className="divider" />
            <button title={t('最小化')} onClick={() => run('minimize')}>
              <Minus />
            </button>
            <button title={t('最大化或还原')} onClick={() => run('maximize')}>
              <Square size={14} />
            </button>
            <button
              title={closeLabel}
              aria-label={closeLabel}
              className="close"
              onClick={() => run(closeToTray ? 'hide' : 'quit')}
            >
              <X />
            </button>
          </>
        )}
      </header>
      {native &&
        ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'].map((edge) => (
          <div
            className={'resize ' + edge}
            key={edge}
            onMouseDown={(e) => {
              if (!e.button) run('resize', { edge })
            }}
          />
        ))}
    </>
  )
}
export function Modal({
  children,
  title,
  close,
  wide = false,
}: {
  children: ReactNode
  title: string
  close: () => void
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  // Close while the dialog is still attached so the browser can restore
  // keyboard focus to the control that opened it.
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : ''}
      onCancel={(e) => {
        e.preventDefault()
        // React propagates a nested dialog's cancel to its parent. Escape
        // should dismiss only the topmost dialog (e.g. a photo over a DM).
        e.stopPropagation()
        close()
      }}
      aria-label={title}
    >
      <div className="dialogbar">
        <h2>{title}</h2>
        <button type="button" className="icon" title={t('关闭弹窗')} onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  )
}
const colors = ['#9286fd', '#4fa2ea', '#ec927b', '#70c7b4', '#db82b4', '#c59bf8']
export function Avatar({ user, size = 36 }: { user: Profile; size?: number }) {
  const i = Array.from(user.name).reduce((s, c) => s + c.codePointAt(0)!, 0)
  return (
    <span style={{ width: size, height: size, background: colors[i % colors.length] }} className="avatar">
      {/^data:image\/(jpeg|webp|png);base64,/.test(user.avatar) ? (
        <img src={user.avatar} alt={t('头像')} />
      ) : (
        <svg viewBox="0 0 64 64" aria-hidden="true">
          <circle r="28" cx="18" cy="10" fill="#fff" opacity=".14" />
          <path
            d={
              i % 2
                ? 'M9 45 Q8 29 16 25 L15 9 Q16 5 28 21 H38 Q53 4 51 13 L49 28 Q56 32 55 46 L54 64 H9Z'
                : 'M10 66 L8 40 Q8 33 12 27 L9 11 Q9 8 25 19 Q33 17 40 19 Q56 7 55 12 L52 28 Q57 34 56 46 L54 67Z'
            }
            fill="#f4f0ff"
          />
          <rect x="14" y="28" width="37" height="21" rx="10" fill="#212038" />
          <path d="M25 36v5m15-5v5" stroke="#9df7ff" strokeWidth="3.5" strokeLinecap="round" />
          <path
            d="M19 55l8 4 6-3 6 3 7-4"
            stroke={colors[i % colors.length]}
            strokeWidth="4"
            strokeLinejoin="round"
            fill="none"
          />
        </svg>
      )}
    </span>
  )
}
export function ProfileField({
  value,
  patch,
  notice,
  maxLength = 32,
  selectName = false,
}: {
  value: Profile
  patch: Patch
  notice: Notice
  maxLength?: number
  selectName?: boolean
}) {
  async function pick(file?: File) {
    if (!file) return
    try {
      if (file.size > 8_000_000 || !/^image\/(png|jpeg|webp)$/.test(file.type)) throw Error()
      const bitmap = await createImageBitmap(file)
      const s = Math.min(bitmap.width, bitmap.height),
        canvas = document.createElement('canvas')
      canvas.width = canvas.height = 112
      canvas
        .getContext('2d')!
        .drawImage(bitmap, (bitmap.width - s) / 2, (bitmap.height - s) / 2, s, s, 0, 0, 112, 112)
      bitmap.close()
      patch({ avatar: canvas.toDataURL('image/webp', 0.82) })
    } catch {
      notice(t('请选择 8 MB 以内的 PNG、JPG 或 WebP 图片'))
    }
  }
  return (
    <>
      <div className="row profile">
        <label title={t('上传头像')}>
          <Avatar user={value} size={70} />
          <span>
            <Camera size={14} />
          </span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            hidden
            onChange={(e) => {
              pick(e.target.files?.[0])
              e.target.value = ''
            }}
          />
        </label>
        {value.avatar && (
          <button
            title={t('恢复默认头像')}
            type="button"
            className="icon"
            onClick={() => patch({ avatar: '' })}
          >
            <Dices />
          </button>
        )}
      </div>
      <label className="field">
        {t('昵称')}
        <input
          autoFocus
          onFocus={selectName ? (e) => e.target.select() : undefined}
          placeholder={t('输入你的昵称')}
          maxLength={maxLength}
          required
          value={value.name}
          onChange={(e) => patch({ name: e.target.value })}
        />
      </label>
    </>
  )
}
export function Toggle({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string
  value: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className="toggle">
      {label}
      <input
        role="switch"
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  )
}
export function Range({
  label,
  value,
  onChange,
}: {
  label: string
  value: number
  onChange: (v: number) => void
}) {
  return (
    <label className="row range">
      {label}
      <input type="range" value={value} aria-label={label} onChange={(e) => onChange(+e.target.value)} />
      <small>{value}%</small>
    </label>
  )
}
