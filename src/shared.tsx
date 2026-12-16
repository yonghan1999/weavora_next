import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Camera, Check, Copy, Dices, Minus, Square, X } from 'lucide-react'
import type { Profile } from './contract'
import { native, post } from './platform'
import { audioDefaults } from './audio'
import { defaultStun } from './stun'
import type { SignalMode } from './directory'

export const defaults = {
  ...audioDefaults,
  muted: true,
  name: '',
  avatar: '',
  stun: defaultStun,
  stunDisabled: false,
  signalMode: 'auto' as SignalMode,
  server: '',
  tray: false,
  startup: false,
  hotkey: 'KeyV',
  theme: 'iris',
  // Older versions saved discover:true even when the user never opted in.
  lanMode: false,
}
export type Settings = typeof defaults
export type Patch = (v: Partial<Settings>) => void
export type Notice = (v: string) => void
export function readSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem('weavora') || '{}')
    const settings = { ...defaults, ...saved }
    // 1.1.0 stored only a WSS address. Preserve existing operators and respect
    // explicit opt-out even though both auto and off use an empty server field.
    if (!['auto', 'node', 'custom', 'off'].includes(saved?.signalMode))
      settings.signalMode = settings.server ? 'custom' : 'auto'
    if (settings.signalMode === 'auto' || settings.signalMode === 'off') settings.server = ''
    // Before 1.0.3 an empty list was the default; there was no opt-out marker.
    if (settings.stunDisabled) settings.stun = ''
    else if (!settings.stun?.trim()) settings.stun = defaultStun
    return settings
  } catch {
    return defaults
  }
}
export function err(e: unknown) {
  return e instanceof Error ? e.message : '操作失败，请重试'
}
export async function copy(text: string, notice: Notice) {
  try {
    await navigator.clipboard.writeText(text)
    notice('已复制到剪贴板')
  } catch {
    notice('无法访问剪贴板，请选中文本后按 Ctrl+C')
  }
}
export function CopyButton({ text, notice, label }: { text: string; notice: Notice; label?: string }) {
  const [ok, set] = useState(false)
  return (
    <button
      type="button"
      title={label || '复制'}
      className={label ? 'btn' : 'icon'}
      disabled={!text}
      onClick={() =>
        copy(text, (m) => {
          notice(m)
          if (m.startsWith('已')) {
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
export function Title({ notice, children }: { notice: Notice; children?: ReactNode }) {
  function run(action: string, data?: object) {
    if (native) post('desktop/' + action, data).catch((e) => notice(err(e)))
  }
  return (
    <>
      <header
        onMouseDown={(e) => {
          if (e.button === 0 && !(e.target as HTMLElement).closest('button')) run('drag')
        }}
        onDoubleClick={(e) => {
          if (!(e.target as HTMLElement).closest('button')) run('maximize')
        }}
      >
        <img src="/mark.svg" alt="" />
        <strong>织界</strong>
        <span className="lite">Lite</span>
        <div className="grow" />
        {children}
        {native && (
          <>
            <i className="divider" />
            <button title="最小化" onClick={() => run('minimize')}>
              <Minus />
            </button>
            <button title="最大化或还原" onClick={() => run('maximize')}>
              <Square size={14} />
            </button>
            <button title="关闭" className="close" onClick={() => run('close')}>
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
  useEffect(() => {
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
        close()
      }}
      aria-label={title}
    >
      <div className="dialogbar">
        <h2>{title}</h2>
        <button type="button" className="icon" title="关闭弹窗" onClick={close}>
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
        <img src={user.avatar} alt="头像" />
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
export function ProfileField({ value, patch, notice }: { value: Profile; patch: Patch; notice: Notice }) {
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
      notice('请选择 8 MB 以内的 PNG、JPG 或 WebP 图片')
    }
  }
  return (
    <>
      <div className="row profile">
        <label title="上传头像">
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
          <button title="恢复默认头像" type="button" className="icon" onClick={() => patch({ avatar: '' })}>
            <Dices />
          </button>
        )}
      </div>
      <label className="field">
        昵称
        <input
          autoFocus
          placeholder="输入你的昵称"
          maxLength={32}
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
