import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Download, FileText, ImagePlus, Paperclip, Send, Smile, X } from 'lucide-react'
import { type AccountClient, type ChatAttachment } from '../account/account'
import {
  type Target,
  type Pending,
  type Uploaded,
  download,
  saveFile,
  upload,
  prepareFile,
  discard,
  retryTransfer,
  uncertain,
  sizeLabel,
} from './chatMedia'
import { chatFileLimit, validFile } from '../files/fileName'
import { validImage } from './chatImage'
import { faces } from './chatFaces'
import { err, Modal } from '../shared'
import { t } from '../i18n'
import './chatTools.css'

type Scope = { client: AccountClient; target: Target }
type Props = Scope & {
  draft: string
  edit: (s: string) => void
  disabled?: boolean
  shareInCall?: (file: File) => void
  send: (text: string, media?: Uploaded) => Promise<void>
}
function FileName({ name }: { name: string }) {
  // Truncate the stem first, so a long filename does not hide its extension.
  const dot = name.lastIndexOf('.')
  const end = dot > 0 && name.length - dot <= 16 ? dot : name.length
  return (
    <b className="mediaName" title={name} dir="ltr">
      <bdi>{name.slice(0, end)}</bdi>
      {name.slice(end)}
    </b>
  )
}

function useTransfer() {
  const active = useRef<AbortController | undefined>(undefined)
  const [percent, progress] = useState<number>()
  const [error, fail] = useState('')
  useEffect(() => () => active.current?.abort(), [])
  function start() {
    const controller = new AbortController()
    active.current = controller
    fail('')
    progress(0)
    return controller.signal
  }
  function stop() {
    active.current = undefined
    progress(undefined)
  }
  const cancel = () => active.current?.abort()
  return { start, stop, cancel, percent, progress, error, fail }
}
export function ChatComposer({ client, target, draft, edit, disabled, send, shareInCall }: Props) {
  const dm = 'userId' in target
  const input = useRef<HTMLTextAreaElement>(null)
  const caret = useRef<number | undefined>(undefined)
  const picker = useRef<HTMLInputElement>(null)
  const picture = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const [emoji, toggle] = useState(false)
  const [pending, set] = useState<Pending>()
  const [large, keepLarge] = useState<File>()
  const [review, showReview] = useState(false)
  // Only the same draft may retry an unconfirmed publish. Never upload the
  // file twice just because the response was lost.
  const unconfirmed = useRef<{ text: string; media: Uploaded } | undefined>(undefined)
  function release() {
    const last = unconfirmed.current
    if (last) discard(client, target, last.media.attachment.id)
    unconfirmed.current = undefined
  }
  useEffect(() => release, [client, dm ? target.userId : target.roomId])
  const [preparing, prepare] = useState(false)
  const [sending, wait] = useState(false)
  const { start, stop, cancel, percent, progress, error, fail } = useTransfer()
  const busy = sending || preparing
  const locked = disabled || busy
  const ready = !locked && (!!draft.trim() || !!pending)
  const [dragging, drag] = useState(false)
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + (el.offsetHeight - el.clientHeight) + 'px'
    if (caret.current !== undefined) {
      el.setSelectionRange(caret.current, caret.current)
      caret.current = undefined
    }
  }, [draft, emoji])
  useEffect(() => {
    if (!emoji) return
    form.current?.querySelector<HTMLButtonElement>('.mediaFaces button')?.focus({ preventScroll: true })
    function outside(e: PointerEvent) {
      if (!form.current?.contains(e.target as Node)) toggle(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [emoji])
  async function pick(files: FileList, image?: boolean, folder = false) {
    if (locked || !files.length) return
    toggle(false)
    release()
    set(undefined)
    keepLarge(undefined)
    showReview(false)
    if (folder || files.length > 1) {
      fail(folder ? t('请选择文件，文件夹请先压缩。') : t('请一次选择一个附件。'))
      return
    }
    const file = files[0]
    prepare(true)
    fail('')
    try {
      set(await prepareFile(file, image ?? /^image\/(jpeg|png|webp)$/.test(file.type)))
      input.current?.focus()
    } catch (e) {
      if (dm && file.size > chatFileLimit && validFile(file.name, file.size)) keepLarge(file)
      fail(err(e))
    } finally {
      prepare(false)
    }
  }
  useEffect(() => {
    const area = form.current?.closest<HTMLElement>('.friend-talk,.sqCenter')
    if (!area) return
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      if (!locked) {
        e.dataTransfer.dropEffect = 'copy'
        drag(true)
      }
    }
    const leave = (e: DragEvent) => {
      if (!area.contains(e.relatedTarget as Node | null)) drag(false)
    }
    const drop = (e: DragEvent) => {
      drag(false)
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      const folder = Array.from(e.dataTransfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)
      void pick(e.dataTransfer.files, undefined, folder)
    }
    area.addEventListener('dragover', over)
    area.addEventListener('dragleave', leave)
    area.addEventListener('drop', drop)
    return () => {
      area.removeEventListener('dragover', over)
      area.removeEventListener('dragleave', leave)
      area.removeEventListener('drop', drop)
    }
  }, [locked])
  async function submit() {
    if (!ready) return
    wait(true)
    keepLarge(undefined)
    toggle(false)
    fail('')
    const text = draft.trim()
    try {
      if (pending) {
        const signal = start()
        if (unconfirmed.current?.text !== text) release()
        const media =
          unconfirmed.current?.media ?? (await upload({ client, target, signal, progress }, pending))
        unconfirmed.current = { text, media }
        signal.throwIfAborted()
        // Once submitted the server may already have published it.
        progress(undefined)
        await retryTransfer(signal, () => send(text, media))
        unconfirmed.current = undefined
      } else await send(text)
      set(undefined)
    } catch (e) {
      if (unconfirmed.current && uncertain(e)) fail(t('发送结果待确认，请联网后重试。'))
      else {
        release()
        if (!(e instanceof DOMException && e.name === 'AbortError')) fail(err(e))
      }
    } finally {
      stop()
      wait(false)
      input.current?.focus()
    }
  }
  function insert(face: string) {
    const el = input.current!
    const start = el.selectionStart ?? draft.length,
      end = el.selectionEnd ?? draft.length
    const value = draft.slice(0, start) + face + draft.slice(end)
    if (value.length > 500) {
      fail(t('消息最多 500 个字符。'))
      return
    }
    caret.current = start + face.length
    edit(value)
    fail('')
    toggle(false)
    el.focus()
  }
  return (
    <form
      ref={form}
      className={'chatComposer' + (dragging ? ' dragging' : '')}
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && emoji) {
          e.preventDefault()
          e.stopPropagation()
          toggle(false)
          input.current?.focus()
        }
      }}
    >
      {error && (
        <div role="alert">
          {error}
          {large && shareInCall && (
            <button type="button" className="link" onClick={() => shareInCall(large)}>
              {t('去通话传文件')}
            </button>
          )}
        </div>
      )}
      {preparing && <small role="status">{t('正在准备附件…')}</small>}
      {pending && (
        <div className="mediaPending">
          {pending.preview ? (
            <button
              className="mediaReview"
              type="button"
              title={t('放大预览')}
              onClick={() => showReview(true)}
            >
              <img src={pending.preview} alt={t('图片预览')} />
            </button>
          ) : (
            <FileText size={22} />
          )}
          <div className="grow">
            <FileName name={pending.file.name} />
            <small role="status">
              {pending.preview && t('压缩图片') + ' · '}
              {sizeLabel(pending.file.size)} ·{' '}
              {percent !== undefined
                ? t('发送中 {n}%', { n: percent })
                : sending
                  ? t('正在发送…')
                  : t('主站可读取，最多保留 1 小时。')}
            </small>
            {percent !== undefined && <progress value={percent} max={100} aria-label={t('发送进度')} />}
          </div>
          <button
            type="button"
            className="icon"
            disabled={busy && percent === undefined}
            title={percent !== undefined ? t('取消传输') : t('移除文件')}
            onClick={() => {
              if (percent !== undefined) cancel()
              else {
                release()
                set(undefined)
                fail('')
              }
            }}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {pending?.preview && review && (
        <Modal wide title={t('图片预览')} close={() => showReview(false)}>
          <img src={pending.preview} className="chat-preview" alt={t('压缩图片')} />
          <p>{t('需要原图时，请用回形针选择文件。')}</p>
        </Modal>
      )}
      <div className={'row mediaInput' + (dm ? ' friend-compose' : '')}>
        {emoji && (
          <div
            className="mediaFaces"
            role="group"
            aria-label={t('选择表情')}
            onKeyDown={(e) => {
              const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -6, ArrowDown: 6 }
              if (!Object.hasOwn(step, e.key)) return
              e.preventDefault()
              const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
              const index = buttons.indexOf(e.target as HTMLButtonElement)
              buttons[(index + step[e.key as keyof typeof step] + buttons.length) % buttons.length]?.focus()
            }}
          >
            {faces.map((face) => (
              <button type="button" key={face} disabled={locked} onClick={() => insert(face)}>
                {face}
              </button>
            ))}
          </div>
        )}
        <input
          hidden
          type="file"
          ref={picture}
          accept="image/png,image/jpeg,image/webp"
          onChange={(e) => {
            if (e.target.files) void pick(e.target.files, true)
            e.target.value = ''
          }}
        />
        <input
          hidden
          type="file"
          ref={picker}
          onChange={(e) => {
            if (e.target.files) void pick(e.target.files, false)
            e.target.value = ''
          }}
        />
        <button
          className="icon"
          type="button"
          disabled={locked}
          title={t('发送图片')}
          onClick={() => picture.current?.click()}
        >
          <ImagePlus size={19} />
        </button>
        <button
          className="icon"
          type="button"
          disabled={locked}
          title={t('发送文件')}
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={19} />
        </button>
        <textarea
          className="grow"
          ref={input}
          rows={1}
          autoComplete="off"
          title={t('回车发送，Shift + 回车换行')}
          aria-label={dm ? t('私信内容') : t('大厅消息')}
          placeholder={dm ? t('发送临时私信') : disabled ? t('你已被禁言') : t('给小队发消息')}
          maxLength={500}
          value={draft}
          readOnly={busy}
          disabled={disabled}
          onFocus={() => toggle(false)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault()
              void pick(e.clipboardData.files)
            }
          }}
          onChange={(e) => {
            edit(e.target.value)
            if (large) keepLarge(undefined)
            if (error && !unconfirmed.current) fail('')
          }}
        />
        <button
          type="button"
          className="icon"
          disabled={locked}
          title={t('表情')}
          aria-expanded={emoji}
          onClick={() => toggle(!emoji)}
        >
          <Smile size={19} />
        </button>
        <button className="btn primary" title={dm ? t('发送私信') : t('发送消息')} disabled={!ready}>
          <Send />
        </button>
      </div>
    </form>
  )
}

export function ChatMedia({ client, target, attachment: a }: Scope & { attachment: ChatAttachment }) {
  const { start, stop, cancel, percent, progress, error, fail } = useTransfer()
  const [preview, show] = useState<{ preview: string; blob: Blob }>()
  const [saved, mark] = useState(false)
  const image = !!a.thumb
  if (!validFile(a.name, a.size) || (image && (!validImage(a.thumb, 'preview') || !a.name.endsWith('.jpg'))))
    return <small>{t('附件不可用')}</small>
  async function get() {
    if (percent !== undefined) return
    const signal = start()
    try {
      const result = await download({ client, target, signal, progress }, a)
      if (signal.aborted) return
      if (result.preview) show({ preview: result.preview, blob: result.blob })
      else {
        saveFile(a.name, result.blob)
        mark(true)
      }
    } catch (e) {
      if (!signal.aborted) fail(err(e))
    } finally {
      stop()
    }
  }
  return (
    <div className="chatMedia">
      <button
        type="button"
        className={'mediaCard' + (image ? ' picture' : '')}
        disabled={percent !== undefined}
        onClick={get}
        title={image ? t('查看图片') : t('下载文件')}
      >
        {image ? <img src={a.thumb} alt={t('聊天图片')} /> : <FileText size={24} />}
        <span>
          <FileName name={a.name} />
          <small>
            {sizeLabel(a.size)} ·{' '}
            {percent !== undefined
              ? percent + '%'
              : image
                ? t('查看图片')
                : saved
                  ? t('已请求下载')
                  : t('下载文件')}
          </small>
          {percent !== undefined && <progress value={percent} max={100} aria-label={t('下载进度')} />}
        </span>
        {!image && <Download size={17} />}
      </button>
      {percent !== undefined && (
        <button type="button" className="icon" title={t('取消传输')} onClick={cancel}>
          <X size={16} />
        </button>
      )}
      {error && <small role="alert">{error}</small>}
      {preview && (
        <Modal wide title={t('查看图片')} close={() => show(undefined)}>
          <img className="chat-preview" alt={t('聊天图片')} src={preview.preview} />
          <button type="button" className="btn" onClick={() => saveFile(a.name, preview.blob)}>
            <Download />
            {t('保存图片')}
          </button>
        </Modal>
      )}
    </div>
  )
}
