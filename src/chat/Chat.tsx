import { faces } from './chatFaces'
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  AtSign,
  ChevronDown,
  Copy,
  Crown,
  Hash,
  Headphones,
  ImagePlus,
  MessageSquare,
  Send,
  Smile,
  Ticket,
  Trash2,
  Undo2,
  UserPlus,
} from 'lucide-react'
import type { Member, Message, RoomEngine } from '../contract'
import type { RoomLease } from '../rooms/roomLease'
import { roleName } from '../account/account'
import { ChatHeader } from '../media/ScreenPanel'
import { FileButton, FileActivity } from '../files/FilePanel'
import { Avatar, copy, err, Modal, type Notice } from '../shared'
import { chatImage } from './chatImage'
import { clearRoomHistory, roomHistory, type ChatScope } from './chatHistory'
import { locale, t } from '../i18n'
import './chat.css'

type ChatProps = {
  room: RoomEngine
  notice: Notice
  invite: (mode?: 'number') => void
  lease?: RoomLease
  history: boolean
  alerts: boolean
  announcement?: string
  lounge?: ReactNode
}

// The same component can survive a room switch. Scope all drafts, unread
// badges and local records to the active player and session.
export function Chat(props: ChatProps) {
  const { lease, room } = props
  const scope = useMemo<ChatScope | undefined>(
    () => lease && [lease.center, lease.userId, lease.roomId],
    [lease?.center, lease?.userId, lease?.roomId],
  )
  return <Conversation key={JSON.stringify([scope, room.state.me])} {...props} scope={scope} />
}

function useHistory(scope: ChatScope | undefined, enabled: boolean, messages: Message[], notice: Notice) {
  const [archive, setArchive] = useState<Message[]>([])
  const [hidden, setHidden] = useState(new Set<string>())
  const [failed, fail] = useState(false)
  const [clearing, pending] = useState(false)
  const revision = useRef(0)
  const previous = useRef(new Map<string, Message>())
  const archived = useRef(new Set<string>())
  useEffect(() => {
    if (!scope || !enabled) {
      setArchive([])
      return
    }
    const generation = ++revision.current
    roomHistory(scope)
      .then((past) => {
        if (generation === revision.current) setArchive(past)
      })
      .catch(() => {
        if (generation === revision.current) fail(true)
      })
    return () => {
      revision.current++
    }
  }, [scope, enabled])

  useEffect(() => {
    if (!scope) return
    // Only persist newly arriving messages. Enabling history mid-session
    // cannot backfill private text sent with saving turned off.
    const changes = messages.filter((m) => {
      if (!m.from || m === previous.current.get(m.id)) return false
      if (m.recalled) return archived.current.delete(m.id)
      if (!enabled || m.image || !m.text) return false
      archived.current.add(m.id)
      return true
    })
    previous.current = new Map(messages.map((m) => [m.id, m]))
    for (const id of archived.current) if (!previous.current.has(id)) archived.current.delete(id)
    if (changes.length) roomHistory(scope, changes).catch(() => fail(true))
  }, [messages, scope, enabled])

  async function clear() {
    if (!scope || clearing) return
    pending(true)
    revision.current++
    try {
      await clearRoomHistory(scope)
      setArchive([])
      setHidden(new Set(messages.map((m) => m.id)))
      fail(false)
      notice(t('已清除这个房间的本机聊天记录'))
    } catch {
      notice(t('清除失败，请检查设备存储权限。'))
    } finally {
      pending(false)
    }
  }

  const live = useMemo(() => messages.filter((m) => !hidden.has(m.id)), [messages, hidden])
  const past = useMemo(() => {
    const current = new Set(messages.map((m) => m.from + m.id))
    return enabled ? archive.filter((m) => !current.has(m.from + m.id)) : []
  }, [archive, enabled, messages])
  return { live, past, failed, clearing, clear }
}

// Match an exact nickname. Never treat a nickname as a regular expression or
// an address such as user@example.org as a mention.
function addressed(text: string, name?: string) {
  if (!name) return false
  const token = '@' + name
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    if (at && !/[\s(（【]/u.test(text[at - 1])) continue
    const after = text[at + token.length]
    if (!after || /[\s,，.。!！?？、:：;；)）】]/u.test(after)) return true
  }
  return false
}

function chime() {
  // A short, quiet local chime. Do not request microphone or OS notification
  // permissions, and tolerate browsers which block background playback.
  try {
    const context = new AudioContext()
    if (context.state !== 'running') {
      void context.close()
      return
    }
    const source = context.createOscillator()
    const gain = context.createGain()
    const start = context.currentTime
    source.frequency.setValueAtTime(660, start)
    source.frequency.setValueAtTime(880, start + 0.07)
    gain.gain.setValueAtTime(0, start)
    gain.gain.linearRampToValueAtTime(0.036, start + 0.01)
    gain.gain.linearRampToValueAtTime(0, start + 0.19)
    source.connect(gain).connect(context.destination)
    source.onended = () => void context.close()
    source.start()
    source.stop(start + 0.2)
  } catch {
    // Unread counts and mention highlighting work without audio.
  }
}

const ChatMessage = memo(function ChatMessage({
  message: m,
  mine,
  crownLabel,
  mention,
  time,
  preview,
  recall,
  notice,
  loaded,
}: {
  message: Message
  mine?: boolean
  crownLabel?: string
  mention?: boolean
  time: Intl.DateTimeFormat
  preview: (id: string) => void
  recall?: (id: string) => void
  notice: Notice
  loaded: () => void
}) {
  if (!m.from) return <div className="system">{m.notice ? t(m.notice.key, m.notice.values) : m.text}</div>
  return (
    <div className={'message' + (mention ? ' addressed' : '')}>
      <Avatar user={m} />
      <div>
        <div className="row chat-author">
          <b dir="auto">{m.name}</b>
          {crownLabel && <Crown size={14} aria-label={crownLabel} className="gold" />}
          <small>
            <time dateTime={new Date(m.time).toISOString()}>{time.format(m.time)}</time>
          </small>
          {mention && <AtSign size={14} aria-label={t('提到了我')} />}
        </div>
        {m.recalled ? (
          <small className="chat-recalled">{t('消息已撤回')}</small>
        ) : m.image ? (
          <button className="chat-thumb" onClick={() => preview(m.id)} title={t('查看图片')}>
            <img src={m.image} loading="lazy" alt={t('聊天图片')} onLoad={loaded} />
          </button>
        ) : (
          <div className="msgtext" dir="auto">
            {m.text}
          </div>
        )}
      </div>
      {!m.recalled && (
        <span className="chat-tools">
          {m.text && (
            <button title={t('复制消息')} className="icon" onClick={() => copy(m.text, notice)}>
              <Copy size={15} />
            </button>
          )}
          {mine && recall && (
            <button className="icon" title={t('撤回消息')} onClick={() => recall(m.id)}>
              <Undo2 size={16} />
            </button>
          )}
        </span>
      )}
    </div>
  )
})

function Conversation({
  room,
  notice,
  invite,
  lease,
  history,
  alerts,
  lounge,
  announcement,
  scope,
}: ChatProps & { scope?: ChatScope }) {
  const s = room.state
  const me = s.members.find((m) => m.id === s.me)
  const owner = lease ? s.members.find((m) => m.accountId === lease.details.room.ownerId)?.id : s.host
  const number = !lease && s.host === s.me && s.number
  const canInvite = lease ? lease.manager : s.host === s.me
  const { live, past, failed, clearing, clear } = useHistory(scope, history, s.messages, notice)
  const panel = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const previous = useRef(s.messages.at(-1)?.id)
  const lastSound = useRef(-Infinity)
  const [unread, count] = useState(0)
  const [voiceView, setVoiceView] = useState(false)
  const [mention, marked] = useState(false)
  const [confirm, ask] = useState(false)
  const [image, show] = useState('')
  const preview = image ? live.find((m) => m.id === image)?.image : undefined
  const lang = locale()
  const time = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang])
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    [lang],
  )
  const { loaded, clearUnread, bottom, recall, notify } = useMemo(() => {
    function clearUnread() {
      if (!voiceView && pinned.current && !document.hidden && document.hasFocus()) {
        count(0)
        marked(false)
      }
    }
    function loaded() {
      if (!voiceView && panel.current && pinned.current) panel.current.scrollTop = panel.current.scrollHeight
    }
    function bottom() {
      pinned.current = true
      loaded()
      clearUnread()
    }
    return { loaded, clearUnread, bottom, recall: (id: string) => room.recall(id), notify: notice }
  }, [room, voiceView])

  useLayoutEffect(() => {
    loaded()
    clearUnread()
  }, [loaded, clearUnread])

  useEffect(() => {
    document.addEventListener('visibilitychange', clearUnread)
    window.addEventListener('focus', clearUnread)
    return () => {
      document.removeEventListener('visibilitychange', clearUnread)
      window.removeEventListener('focus', clearUnread)
    }
  }, [clearUnread])

  useEffect(loaded, [loaded, past])

  useEffect(() => {
    const last = live.at(-1)
    if (last?.id === previous.current) {
      loaded()
      return
    }
    const after = live.findLastIndex((m) => m.id === previous.current)
    previous.current = last?.id
    const incoming = live.slice(after + 1).filter((m) => m.from && m.from !== s.me && !m.recalled)
    if (incoming.length) {
      const background = document.hidden || !document.hasFocus()
      const match = incoming.find((m) => addressed(m.text, me?.name))
      if (!pinned.current || background || voiceView) {
        count((n) => n + incoming.length)
        if (match) marked(true)
      }
      if (alerts && (background || match) && !me?.deaf && performance.now() - lastSound.current > 2500) {
        lastSound.current = performance.now()
        chime()
      }
    }
    if (last?.from === s.me) bottom()
    else loaded()
  }, [live, alerts, s.me, me?.name, me?.deaf, bottom, loaded, voiceView])

  useEffect(() => {
    const title = t('织界 Lite')
    document.title = (unread ? (mention ? '@ ' : '') + '(' + unread + ') ' : '') + title
    return () => {
      document.title = t('织界 Lite')
    }
  }, [unread, mention, lang])

  return (
    <section className={'chat' + (voiceView ? ' voice-view' : '')}>
      <ChatHeader room={room} notice={notice}>
        {lounge && (
          <nav className="room-channels" aria-label={t('房间频道')}>
            <button aria-pressed={!voiceView} title={t('房间聊天')} onClick={() => setVoiceView(false)}>
              <Hash size={17} />
              <span>{t('房间聊天')}</span>
              {voiceView && !!unread && (
                <b className="pill">
                  {mention && '@'}
                  {unread}
                </b>
              )}
            </button>
            <button
              aria-pressed={voiceView}
              aria-label={t('语音大厅')}
              title={t('语音大厅')}
              onClick={() => setVoiceView(true)}
            >
              <Headphones size={17} />
              <span>{t('语音大厅')}</span>
            </button>
          </nav>
        )}
      </ChatHeader>
      {announcement && (
        <div className="party-announcement" role="status">
          <strong>{t('房间公告')}</strong>
          <span dir="auto">{announcement}</span>
        </div>
      )}
      {voiceView && lounge}
      <div
        className="messages"
        role="log"
        aria-label={t('聊天记录')}
        ref={panel}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 40
          clearUnread()
        }}
      >
        <div className={lease ? 'welcome party-welcome' : 'welcome'}>
          {!lease && (
            <>
              <MessageSquare />
              <h2>{t('欢迎来到 {room}', { room: s.name })}</h2>
              <p>
                {s.members.length > 1
                  ? t('点队友头像可以调音量。双方连接后，在游戏里建房或加入。')
                  : !s.host
                    ? t('房间里只剩你一人，可以继续查看聊天记录。')
                    : number
                      ? t('把房间号发给队友，收到申请后一起核对六位数字。')
                      : t('可以先开麦聊天，游戏联机按需开启。')}
              </p>
            </>
          )}
          <div className="chat-retention">
            <small>
              {!lease
                ? t('离开房间后，本机的聊天记录会自动清除。')
                : failed
                  ? t('本机无法保存聊天记录，请检查存储权限。')
                  : history
                    ? t('本机只保留最近 200 条文字，图片不保存。')
                    : t('当前未开启本机聊天记录。')}
            </small>
            {lease && (
              <button className="icon" title={t('清除本机聊天记录')} onClick={() => ask(true)}>
                <Trash2 size={15} />
              </button>
            )}
          </div>
          {!lease && canInvite && s.members.length === 1 && (
            <button className="link" onClick={() => invite(number ? 'number' : undefined)}>
              {number ? (
                <>
                  <Ticket />
                  {t('查看房间号')}
                </>
              ) : (
                <>
                  <UserPlus />
                  {s.messages.length ? t('邀请新队友') : t('邀请第一位队友')}
                </>
              )}
            </button>
          )}
        </div>
        {past.map((m) => (
          <ChatMessage
            key={'old' + m.from + m.id}
            message={m}
            time={date}
            preview={show}
            notice={notify}
            loaded={loaded}
          />
        ))}
        {!!past.length && <div className="chat-boundary">{t('本次进入房间')}</div>}
        {live.map((m) => (
          <ChatMessage
            key={m.id}
            message={m}
            mine={m.from === s.me}
            crownLabel={owner && m.from === owner ? (lease ? roleName('owner') : t('房主')) : undefined}
            mention={m.from !== s.me && !m.recalled && addressed(m.text, me?.name)}
            time={time}
            preview={show}
            recall={recall}
            notice={notify}
            loaded={loaded}
          />
        ))}
      </div>
      <FileActivity room={room} notice={notice} />
      <Composer
        room={room}
        notice={notice}
        silenced={!!(me?.silenced || lease?.mine?.muted)}
        unread={unread}
        mention={mention}
        bottom={bottom}
      />
      {preview && (
        <Modal wide title={t('查看图片')} close={() => show('')}>
          <img alt={t('聊天图片')} className="chat-preview" src={preview} />
        </Modal>
      )}
      {confirm && (
        <Modal
          title={t('清除本机聊天记录')}
          close={() => {
            if (!clearing) ask(false)
          }}
        >
          <p>{t('将清空此设备上这个房间的聊天记录，其他队友的记录不会改变。清除后无法恢复。')}</p>
          <div className="row actions">
            <button className="btn" disabled={clearing} onClick={() => ask(false)}>
              {t('取消')}
            </button>
            <button
              className="btn danger"
              disabled={clearing}
              onClick={async () => {
                await clear()
                count(0)
                marked(false)
                ask(false)
              }}
            >
              {t('确认清除')}
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
}

type Mention = { start: number; end: number; query: string }

function Composer({
  room,
  notice,
  silenced,
  unread,
  mention,
  bottom,
}: {
  room: RoomEngine
  notice: Notice
  silenced: boolean
  unread: number
  mention: boolean
  bottom: () => void
}) {
  const s = room.state
  const allowed = s.phase === 'connected' && !silenced
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const tools = useRef<HTMLDivElement>(null)
  const [text, set] = useState('')
  const [menu, open] = useState<'emoji' | Mention>()
  const caret = useRef<number | null>(null)
  const [index, select] = useState(0)
  const [image, show] = useState<{ file: File; preview: string }>()
  const [busy, wait] = useState(false)
  const friends = s.members.filter((m) => m.id !== s.me)
  const target = menu && menu !== 'emoji' ? menu : undefined
  const options = target
    ? friends.filter((m) => m.name.toLowerCase().includes(target.query.toLowerCase()))
    : []
  const selected = index < options.length ? index : 0

  // Restore the caret as soon as React commits the new draft. A later
  // animation frame would move it back over the player's next keystroke.
  useLayoutEffect(() => {
    const pos = caret.current
    if (pos === null) return
    caret.current = null
    input.current?.setSelectionRange(pos, pos)
  }, [text, menu])

  useEffect(() => {
    if (!menu) return
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !tools.current?.contains(e.target)) open(undefined)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menu])
  useEffect(() => {
    if (options.length)
      document.getElementById('chat-option-' + selected)?.scrollIntoView({ block: 'nearest' })
  }, [selected, options.length])
  useEffect(() => {
    if (!allowed) {
      open(undefined)
      show(undefined)
    }
  }, [allowed])

  function send() {
    if (!allowed || !text.trim()) return
    room.send(text)
    set('')
    open(undefined)
    input.current?.focus()
    bottom()
  }
  function insert(value: string, range?: Mention) {
    const field = input.current!
    const start = range?.start ?? field.selectionStart
    const end = range?.end ?? field.selectionEnd
    const next = text.slice(0, start) + value + text.slice(end)
    if (next.length > 2000) return notice(t('每条消息最多 2000 个字符。'))
    caret.current = start + value.length
    set(next)
    open(undefined)
    field.focus()
  }
  function choose(m: Member) {
    if (!target) return
    const gap = target.start && !/[\s(（【]/u.test(text[target.start - 1]) ? ' ' : ''
    insert(gap + '@' + m.name + ' ', target)
  }
  function change(field: HTMLTextAreaElement) {
    set(field.value)
    const end = field.selectionStart
    const match = field.value.slice(0, end).match(/(?:^|[\s(（【])@([^@\n]{0,32})$/u)
    select(0)
    open(match ? { start: end - match[1].length - 1, end, query: match[1] } : undefined)
  }
  function keydown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape' && menu) {
      e.preventDefault()
      open(undefined)
      return
    }
    if (!e.shiftKey && options.length) {
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        choose(options[selected])
        return
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        select((selected + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) open(undefined)
  }
  async function preview(file: File) {
    if (!allowed || busy || image) return
    open(undefined)
    wait(true)
    try {
      const preview = await chatImage(file)
      show({ file, preview })
    } catch (e) {
      notice(err(e))
    } finally {
      wait(false)
    }
  }
  async function sendImage() {
    if (!image || busy || !allowed) return
    wait(true)
    try {
      await room.sendImage(image.file)
      show(undefined)
      bottom()
      requestAnimationFrame(() => input.current?.focus())
    } catch (e) {
      notice(err(e))
    } finally {
      wait(false)
    }
  }

  return (
    <div
      className="composer row"
      ref={tools}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && menu) {
          open(undefined)
          input.current?.focus()
        }
      }}
    >
      {!!unread && menu !== 'emoji' && !options.length && (
        <button className="unread" onClick={bottom}>
          {mention && <AtSign size={14} aria-label={t('提到了我')} />}
          {unread === 1 ? t('1 条新消息') : t('{n} 条新消息', { n: unread })} <ChevronDown size={16} />
        </button>
      )}
      {menu === 'emoji' && (
        <div className="emoji" role="group" aria-label={t('选择表情')}>
          {faces.map((face) => (
            <button key={face} onClick={() => insert(face)}>
              {face}
            </button>
          ))}
        </div>
      )}
      {!!options.length && (
        <div className="chat-options" id="chat-options" role="listbox" aria-label={t('提到队友')}>
          {options.map((m, i) => (
            <button
              key={m.id}
              id={'chat-option-' + i}
              role="option"
              aria-selected={selected === i}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(m)}
            >
              <Avatar user={m} size={26} />
              <span dir="auto">{m.name}</span>
            </button>
          ))}
        </div>
      )}
      <FileButton room={room} notice={notice} />
      <input
        hidden
        type="file"
        ref={picker}
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void preview(file)
        }}
      />
      <button
        className="icon"
        disabled={!allowed || busy}
        title={t('发送图片')}
        onClick={() => {
          open(undefined)
          picker.current?.click()
        }}
      >
        <ImagePlus size={20} />
      </button>
      <button
        className="icon"
        disabled={!allowed || !friends.length}
        title={t('提到队友')}
        aria-haspopup="listbox"
        aria-expanded={!!options.length}
        onClick={() => {
          const field = input.current!
          field.focus()
          select(0)
          open(target ? undefined : { start: field.selectionStart, end: field.selectionEnd, query: '' })
        }}
      >
        <AtSign size={20} />
      </button>
      <button
        className="icon"
        disabled={!allowed}
        title={t('表情')}
        aria-expanded={menu === 'emoji'}
        onClick={() => open(menu === 'emoji' ? undefined : 'emoji')}
      >
        <Smile size={20} />
      </button>
      <textarea
        ref={input}
        rows={1}
        disabled={!allowed}
        aria-label={t('消息内容')}
        placeholder={silenced ? t('你已被禁言') : t('发消息给队友…')}
        title={t('回车发送，Shift + 回车换行')}
        aria-autocomplete="list"
        aria-controls={options.length ? 'chat-options' : undefined}
        aria-activedescendant={options.length ? 'chat-option-' + selected : undefined}
        maxLength={2000}
        value={silenced ? '' : text}
        onClick={() => open(undefined)}
        onChange={(e) => change(e.target)}
        onKeyDown={keydown}
        onPaste={(e) => {
          const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'))
          if (!file) return
          e.preventDefault()
          void preview(file)
        }}
      />
      {text.length >= 1850 && <small className="chat-limit">{text.length}/2000</small>}
      <button className="send" title={t('发送')} disabled={!allowed || !text.trim()} onClick={send}>
        <Send />
      </button>
      {image && allowed && (
        <Modal
          title={t('发送图片')}
          close={() => {
            if (!busy) show(undefined)
          }}
        >
          <img className="chat-preview" alt={t('图片预览')} src={image.preview} />
          <p>{t('房间里的队友会收到这张压缩图片。发送原图请使用「发送文件」。')}</p>
          <div className="row actions">
            <button className="btn" disabled={busy} onClick={() => show(undefined)}>
              {t('取消')}
            </button>
            <button className="btn primary" disabled={busy} onClick={sendImage}>
              <Send />
              {t('发送到房间')}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
