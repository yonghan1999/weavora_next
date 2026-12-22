import { ChatComposer, ChatMedia } from '../chat/ChatTools'
import { CallFileConfirmation, callRecipient } from '../files/FilePanel'
import { namesakeTags } from '../playerNames'
import { validPlayerId } from './accountResponse'
import type { RoomEngine } from '../contract'
import type { Uploaded } from '../chat/chatMedia'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  ArrowLeft,
  Ban,
  Check,
  ChevronRight,
  DoorOpen,
  Ellipsis,
  MessageCircle,
  RefreshCw,
  Search,
  UserPlus,
  UserRoundMinus,
  Users,
  X,
} from 'lucide-react'
import {
  AccountClient,
  type DirectMessage,
  type Friend,
  type Friends,
  type Membership,
  roleName,
  type Presence,
  type User,
  ServiceError,
  parseRoomInvite,
} from './account'
import { locale, t } from '../i18n'
import { Avatar, CopyButton, err, Modal, type Notice } from '../shared'
import './friends.css'

type Thread = { messages: DirectMessage[]; unread: number; hidden?: boolean }
type Snapshot = Friends & {
  status: Presence
  threads: Map<string, Thread>
  ready: boolean
  error: string
}
type Action = 'request' | 'accept' | 'reject' | 'cancel' | 'remove' | 'block' | 'unblock'

// One feed per authenticated client, never shared between accounts or origins.
// Both the history and unread counts are kept in memory for this login only.
class Feed {
  private state: Snapshot = {
    friends: [],
    incoming: [],
    outgoing: [],
    blocked: [],
    status: 'online',
    threads: new Map(),
    ready: false,
    error: '',
  }
  readonly drafts = new Map<string, string>()
  private listeners = new Set<() => void>()
  private alive = false
  private foreground = false
  private waiting?: Promise<void>
  private again = false
  private lastList = 0
  private lastInbox = 0
  constructor(private client?: AccountClient) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  snapshot = () => this.state
  private update(change: Partial<Snapshot>) {
    if (!this.alive) return
    this.state = { ...this.state, ...change }
    for (const notify of this.listeners) notify()
  }

  start() {
    if (!this.client) return
    this.alive = true
    void this.refresh()
    const timer = setInterval(() => {
      // Slow links may exceed the poll interval. Only explicit actions
      // should queue another request behind an in-flight one.
      if (this.waiting) return
      const now = Date.now()
      // Leave enough of the shared request budget for a full 12-player LAN.
      if (now - this.lastList >= (this.foreground ? 8000 : 20000)) void this.refresh()
      else if (this.state.friends.length && now - this.lastInbox >= (this.foreground ? 4000 : 5000))
        void this.refresh(false)
    }, 1000)
    const online = () => void this.refresh()
    window.addEventListener('online', online)
    return () => {
      this.alive = false
      clearInterval(timer)
      window.removeEventListener('online', online)
    }
  }
  panel(ready?: () => void) {
    let open = true
    this.foreground = true
    void this.refresh().then(() => {
      if (open) ready?.()
    })
    return () => {
      open = false
      this.foreground = false
    }
  }

  // Serialize inbox reads (consumed on delivery). A manual action during a
  // poll queues one fresh list, so a late response cannot undo that action.
  refresh(withList = true): Promise<void> {
    if (!this.alive || !this.client) return Promise.resolve()
    if (this.waiting) {
      this.again ||= withList
      return this.waiting
    }
    this.waiting = this.poll(withList).finally(() => {
      this.waiting = undefined
      if (this.again && this.alive) {
        this.again = false
        return this.refresh()
      }
    })
    return this.waiting
  }
  private async poll(withList: boolean) {
    if (!this.client) return
    try {
      if (withList) {
        this.lastList = Date.now()
        const list = await this.client.call<Friends>('social/list', { status: this.state.status })
        if (!this.alive) return
        const contacts = new Set(list.friends.map((p) => p.id))
        for (const id of this.drafts.keys()) if (!contacts.has(id)) this.drafts.delete(id)
        const threads = new Map([...this.state.threads].filter(([id]) => contacts.has(id)))
        this.update({ ...list, threads, ready: true, error: '' })
      }
      if (!this.state.friends.length) return
      this.lastInbox = Date.now()
      const { messages } = await this.client.call<{ messages: DirectMessage[] }>('social/inbox')
      if (!this.alive || !messages.length) return
      const threads = new Map(this.state.threads)
      for (const message of messages) {
        this.append(threads, message.from, message, true)
        if (!this.state.friends.some((f) => f.id === message.from)) this.again = true
      }
      this.update({ threads })
    } catch (e) {
      this.update({ ready: true, error: err(e) })
    }
  }
  private append(threads: Map<string, Thread>, id: string, msg: DirectMessage, incoming: boolean) {
    const thread = threads.get(id) ?? { messages: [], unread: 0 }
    // Keep insertion order as the local activity order. A new message brings
    // a dismissed shortcut back without having to store any chat on disk.
    threads.delete(id)
    threads.set(id, {
      messages: [...thread.messages.slice(-99), msg],
      unread: Math.min(100, thread.unread + Number(incoming)),
    })
  }
  openChat(id: string) {
    if (!this.state.friends.some((f) => f.id === id)) return
    const threads = new Map(this.state.threads)
    const thread = threads.get(id) ?? { messages: [], unread: 0 }
    threads.delete(id)
    threads.set(id, { ...thread, hidden: false })
    this.update({ threads })
  }
  hideChat(id: string) {
    const thread = this.state.threads.get(id)
    if (!thread) return
    const threads = new Map(this.state.threads)
    threads.set(id, { ...thread, hidden: true })
    this.update({ threads })
  }
  read(id: string) {
    const thread = this.state.threads.get(id)
    if (!thread?.unread) return
    const threads = new Map(this.state.threads)
    threads.set(id, { ...thread, unread: 0 })
    this.update({ threads })
  }
  status(status: Presence) {
    this.update({ status })
    void this.refresh()
  }
  async manage(action: Action, userId: string) {
    if (!this.alive || !this.client) return
    await this.client.call('social/' + action, { userId })
    if (action === 'remove' || action === 'block') {
      const threads = new Map(this.state.threads)
      this.drafts.delete(userId)
      threads.delete(userId)
      this.update({ threads })
    }
    await this.refresh()
  }
  async send(userId: string, text: string, media?: Uploaded) {
    if (!this.alive || !this.client) return
    const attachment = media?.attachment
    await this.client.call('social/send', { userId, text, attachmentId: attachment?.id, nonce: media?.nonce })
    if (!this.alive || !this.state.friends.some((f) => f.id === userId)) return
    const threads = new Map(this.state.threads)
    this.append(
      threads,
      userId,
      { from: this.client.user.id, text, attachment, time: Date.now(), id: crypto.randomUUID() },
      false,
    )
    this.update({ threads })
  }
}

export function useFriends(client?: AccountClient) {
  const feed = useMemo(() => new Feed(client), [client])
  const current = useSyncExternalStore(feed.subscribe, feed.snapshot)
  useEffect(() => feed.start(), [feed])
  const unread = current.incoming.length + [...current.threads.values()].reduce((n, v) => n + v.unread, 0)
  const tags = useMemo(() => namesakeTags(current.friends), [current.friends])
  return { ...current, feed, unread, tags, selfId: client?.user.id }
}
type Social = ReturnType<typeof useFriends>
type Props = {
  client: AccountClient
  social: Social
  notice: Notice
  close: () => void
  join: (text: string) => void
  initialId?: string
  call?: { room: RoomEngine; show: () => void }
}
type Tab = 'friends' | 'requests' | 'find' | 'blocks'

function statusText(status: Presence | 'offline') {
  return { online: t('在线'), away: t('离开'), busy: t('忙碌'), invisible: t('隐身'), offline: t('离线') }[
    status
  ]
}
function Face({ user, status }: { user: User; status?: Presence | 'offline' }) {
  return (
    <span className="friend-face">
      <Avatar user={{ name: user.name, avatar: '' }} size={33} />
      {status && <i className={'friend-dot ' + status} />}
    </span>
  )
}

export function RecentChats({ social, openChat }: { social: Social; openChat: (id: string) => void }) {
  const contacts = new Map(social.friends.map((user) => [user.id, user]))
  const recent = [...social.threads].reverse().filter(([id, thread]) => !thread.hidden && contacts.has(id))
  if (!recent.length) return null
  return (
    <div className="recent-chats" role="group" aria-label={t('最近私信')}>
      {recent.map(([id, { unread }]) => {
        const user = contacts.get(id)!
        const name = user.name + ' · ID ' + user.playerId
        const label = unread
          ? t('与 {name} 私聊，{n} 条未读', { name, n: unread })
          : t('与 {name} 私聊', { name })
        const dismiss = t('关闭 {name} 的私聊快捷入口', { name })
        return (
          <div className="recent-chat" key={id}>
            <button
              type="button"
              className="recent-open"
              title={label}
              aria-label={label}
              onClick={() => openChat(id)}
            >
              <Avatar user={{ name: user.name, avatar: '' }} size={36} />
              {unread > 0 && <span className="friend-badge">{unread > 99 ? '99+' : unread}</span>}
            </button>
            <button
              type="button"
              className="recent-dismiss"
              title={dismiss}
              aria-label={dismiss}
              onClick={() => social.feed.hideChat(id)}
            >
              <X size={13} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="friend-empty">
      <Users size={28} />
      <b>{title}</b>
      {children}
    </div>
  )
}

type MemberActionProps = Pick<Props, 'social' | 'notice'> & {
  user: User
  openChat: (id: string) => void
  actionOnly?: boolean
}

export function SquadMemberCard({
  user,
  social,
  notice,
  close,
  openChat,
}: MemberActionProps & { user: Membership; close: () => void }) {
  return (
    <Modal title={t('成员资料')} close={close}>
      <div className="row sqCardIdentity">
        <Avatar user={{ name: user.name, avatar: '' }} size={46} />
        <div className="grow">
          <b dir="auto">{user.name}</b>
          <small>
            {roleName(user.role)}
            {user.id === social.selfId && ' · ' + t('我')}
          </small>
        </div>
        <CopyButton label={t('复制 ID')} text={user.playerId} notice={notice} />
      </div>
      <div className="row sqCardId">
        <small>ID</small>
        <code dir="ltr">{user.playerId}</code>
      </div>
      <MemberFriendAction
        actionOnly
        {...{ user, social, notice }}
        openChat={(id) => {
          close()
          openChat(id)
        }}
      />
    </Modal>
  )
}

// The caller resolves this user against the account server's room roster.
// A room nickname, transport peer ID or avatar cannot identify a friend.
export function MemberFriendAction(props: MemberActionProps) {
  const { social, user } = props
  if (!social.selfId || user.id === social.selfId || !/^[a-f0-9]{32}$/.test(user.id)) return null
  return <MemberAction key={social.selfId + user.id} {...props} />
}

function MemberAction({ user, social, notice, openChat, actionOnly }: MemberActionProps) {
  const { feed, blocked, friends, incoming, outgoing } = social
  const [ready, loaded] = useState(false)
  const [busy, wait] = useState(false)
  const [hint, show] = useState('')
  const live = useRef(false)
  useEffect(() => {
    live.current = true
    loaded(false)
    const close = feed.panel(() => loaded(true))
    return () => {
      live.current = false
      close()
    }
  }, [feed])

  const matches = (person: User) => person.id === user.id
  const blockedHere = blocked.some(matches)
  const friend = friends.some(matches)
  const received = incoming.some(matches)
  const sent = outgoing.some(matches)
  async function act() {
    if (!ready || busy || blockedHere || sent) return
    if (!social.error && friend) return openChat(user.id)
    wait(true)
    show('')
    try {
      if (social.error) return await feed.refresh()
      await feed.manage(received ? 'accept' : 'request', received ? user.id : user.playerId)
      if (live.current) notice(received ? t('已添加为好友') : t('好友申请已发出'))
    } catch (e) {
      // A request can be withdrawn, or either account blocked, between
      // reading the roster and clicking. Never infer which party blocked.
      if (e instanceof ServiceError && ['not_found', 'forbidden'].includes(e.code)) {
        show(t('暂时无法添加这位队友。'))
        await feed.refresh()
      } else show(err(e))
    } finally {
      wait(false)
    }
  }

  function control() {
    if (!ready) return { label: t('正在加载好友…') }
    if (blockedHere) return { label: t('已拉黑'), Icon: Ban }
    if (sent) return { label: t('等待对方同意'), Icon: Check }
    if (social.error) return { label: t('刷新好友列表'), Icon: RefreshCw }
    if (friend) return { label: t('发私信'), Icon: MessageCircle }
    if (received) return { label: t('同意申请'), Icon: Check }
    return { label: t('加好友'), Icon: UserPlus }
  }
  const { label, Icon } = control()
  return (
    <div className="member-friend">
      <div className="row">
        {!actionOnly && (
          <div className="grow">
            <div className="row">
              <small>{t('主站账号')}</small>
              <b dir="auto" title={user.name}>
                {user.name}
              </b>
            </div>
            <small dir="ltr" title={user.playerId}>
              ID · {user.playerId}
            </small>
          </div>
        )}
        <button
          type="button"
          className={'btn' + (actionOnly ? ' full' : '') + (ready && !blockedHere && !sent ? ' primary' : '')}
          onClick={() => void act()}
          disabled={!ready || busy || blockedHere || sent}
        >
          {Icon && <Icon size={16} />}
          {label}
        </button>
      </div>
      {(social.error || (hint && !friend && !received && !sent)) && (
        <small className="friend-error" role="alert">
          {hint || social.error}
        </small>
      )}
    </div>
  )
}

export function FriendsPanel(props: Props) {
  // A different login cannot inherit the previous account's search, active
  // conversation, confirmation dialog or draft, even without closing the panel.
  return <FriendsView key={props.client.center + props.client.user.id + (props.initialId ?? '')} {...props} />
}

function FriendsView({ client, social, close, notice, join, initialId, call }: Props) {
  const { feed, incoming, outgoing, blocked, friends, threads } = social
  const [tab, view] = useState<Tab>(!initialId && incoming.length && !friends.length ? 'requests' : 'friends')
  const [active, select] = useState(initialId ?? '')
  const [busy, wait] = useState(false)
  const [query, edit] = useState('')
  const [found, match] = useState<User>()
  const [hint, show] = useState('')
  const [danger, ask] = useState<{ user: User; action: 'remove' | 'block' }>()
  const selected = friends.find((f) => f.id === active)
  const key = query.trim()
  const live = useRef(false)
  useEffect(() => {
    live.current = true
    const done = feed.panel()
    return () => {
      live.current = false
      done()
    }
  }, [feed])
  function change(next: Tab) {
    view(next)
    ask(undefined)
    show('')
    match(undefined)
    edit('')
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return
    wait(true)
    show('')
    try {
      await fn()
    } catch (error) {
      if (live.current) show(err(error))
    } finally {
      if (live.current) wait(false)
    }
  }
  function manage(user: User, action: Action) {
    void run(async () => {
      await feed.manage(action, action === 'request' ? user.playerId : user.id)
      if (!live.current) return
      ask(undefined)
      if (action === 'request') {
        notice(t('好友申请已发出'))
        change('requests')
      }
      if (action === 'accept') {
        select(user.id)
        change('friends')
      }
      if (action === 'remove' || action === 'block') select('')
    })
  }
  function person(user: User, buttons: React.ReactNode) {
    return (
      <div key={user.id} className="friend-person row">
        <Face user={user} />
        <div className="grow">
          <b dir="auto">{user.name}</b>
          <small dir="ltr" title={user.playerId}>
            ID · {user.playerId}
          </small>
        </div>
        <div className="row">{buttons}</div>
      </div>
    )
  }
  const total = [...threads.values()].reduce((n, v) => n + v.unread, 0)
  const tabs: [Tab, string, number][] = [
    ['friends', t('我的好友'), total],
    ['requests', t('好友申请'), incoming.length],
    ['find', t('添加好友'), 0],
    ['blocks', t('黑名单'), 0],
  ]
  function find(e: React.FormEvent) {
    e.preventDefault()
    void run(async () => {
      match(undefined)
      if (!validPlayerId(key)) return show(t('请输入 8 位数字 ID。'))
      if (key === client.user.playerId) return show(t('这是你自己的 ID。'))
      const { user } = await client.call<{ user: User }>('social/search', { userId: key })
      if (user.playerId !== key) throw new ServiceError('invalid_response')
      match(user)
    })
  }
  function result(user: User) {
    if (friends.some((f) => f.id === user.id))
      return (
        <button
          className="btn"
          onClick={() => {
            select(user.id)
            change('friends')
          }}
        >
          {t('发私信')}
        </button>
      )
    if (incoming.some((f) => f.id === user.id))
      return (
        <button className="btn primary" disabled={busy} onClick={() => manage(user, 'accept')}>
          {t('接受申请')}
        </button>
      )
    if (outgoing.some((f) => f.id === user.id)) return <small>{t('等待对方同意')}</small>
    return (
      <button className="btn primary" disabled={busy} onClick={() => manage(user, 'request')}>
        <UserPlus />
        {t('发送申请')}
      </button>
    )
  }
  const ordered = [...friends].sort((a, b) => {
    const diff = Number(!!threads.get(b.id)?.unread) - Number(!!threads.get(a.id)?.unread)
    return diff || Number(b.online) - Number(a.online)
  })
  return (
    <Modal title={t('好友')} wide close={close}>
      <div className="friends-shell">
        <div className="friend-own row">
          <div className="row grow">
            <small>{t('我的 ID')}</small>
            <code dir="ltr">{client.user.playerId}</code>
            <CopyButton text={client.user.playerId} notice={notice} label={t('复制 ID')} />
          </div>
          <label className="friend-status row">
            <i className={'friend-dot ' + social.status} />
            <select
              aria-label={t('我的在线状态')}
              value={social.status}
              onChange={(e) => feed.status(e.target.value as Presence)}
            >
              {(['online', 'away', 'busy', 'invisible'] as const).map((s) => (
                <option key={s} value={s}>
                  {statusText(s)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="friend-tabs row">
          {tabs.map(([id, label, badge]) => (
            <button key={id} aria-pressed={id === tab} disabled={busy} onClick={() => change(id)}>
              {label}
              {badge > 0 && <span className="friend-badge">{badge}</span>}
            </button>
          ))}
          <button className="icon" title={t('刷新好友列表')} onClick={() => void feed.refresh()}>
            <RefreshCw size={16} />
          </button>
        </div>
        {(hint || social.error) && (
          <div className="friend-error" role="alert">
            {hint || social.error}
          </div>
        )}
        <div className="friend-page">
          {danger ? (
            <div className="friend-confirm">
              <h3>
                {danger.action === 'block'
                  ? t('将「{name}」加入黑名单？', { name: danger.user.name })
                  : t('删除好友「{name}」？', { name: danger.user.name })}
              </h3>
              <code dir="ltr">ID · {danger.user.playerId}</code>
              <p>
                {danger.action === 'block'
                  ? t('双方将解除好友关系，不能再发送私信和好友申请。')
                  : t('私信会清空，下次聊天需重新添加好友。')}
              </p>
              <div className="row">
                <button className="btn" disabled={busy} onClick={() => ask(undefined)}>
                  {t('取消')}
                </button>
                <button
                  className="btn danger"
                  disabled={busy}
                  onClick={() => manage(danger.user, danger.action)}
                >
                  {danger.action === 'block' ? t('确认拉黑') : t('确认删除')}
                </button>
              </div>
            </div>
          ) : tab === 'find' ? (
            <div className="friend-find">
              <form onSubmit={find}>
                <label htmlFor="friend-id">{t('输入好友的 ID')}</label>
                <div className="row">
                  <input
                    id="friend-id"
                    inputMode="numeric"
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t('8 位数字 ID')}
                    value={query}
                    onChange={(e) => {
                      edit(e.target.value)
                      match(undefined)
                      show('')
                    }}
                    disabled={busy}
                    maxLength={48}
                  />
                  <button className="btn primary" disabled={busy || !key}>
                    <Search />
                    {t('查找')}
                  </button>
                </div>
              </form>
              {found ? (
                person(found, result(found))
              ) : (
                <p>{t('让朋友打开「好友」，复制顶部的 ID 发给你。')}</p>
              )}
            </div>
          ) : !social.ready ? (
            <Empty title={t('正在加载好友…')} />
          ) : tab === 'requests' ? (
            <div className="friend-scroll">
              {incoming.length > 0 && <h4>{t('收到的申请')}</h4>}
              {incoming.map((user) =>
                person(
                  user,
                  <>
                    <button className="btn primary" disabled={busy} onClick={() => manage(user, 'accept')}>
                      <Check size={15} />
                      {t('同意')}
                    </button>
                    <button className="btn" disabled={busy} onClick={() => manage(user, 'reject')}>
                      {t('拒绝')}
                    </button>
                    <button
                      className="icon"
                      disabled={busy}
                      title={t('加入黑名单')}
                      onClick={() => ask({ user, action: 'block' })}
                    >
                      <Ban />
                    </button>
                  </>,
                ),
              )}
              {outgoing.length > 0 && <h4>{t('发出的申请')}</h4>}
              {outgoing.map((user) =>
                person(
                  user,
                  <button className="btn" disabled={busy} onClick={() => manage(user, 'cancel')}>
                    {t('撤回申请')}
                  </button>,
                ),
              )}
              {!incoming.length && !outgoing.length && <Empty title={t('暂无好友申请')} />}
            </div>
          ) : tab === 'blocks' ? (
            <div className="friend-scroll">
              {blocked.map((user) =>
                person(
                  user,
                  <button className="btn" disabled={busy} onClick={() => manage(user, 'unblock')}>
                    {t('解除拉黑')}
                  </button>,
                ),
              )}
              {!blocked.length && <Empty title={t('黑名单为空')} />}
            </div>
          ) : !friends.length ? (
            <Empty title={t('还没有好友')}>
              <button className="btn primary" onClick={() => change('find')}>
                <UserPlus />
                {t('查找好友')}
              </button>
            </Empty>
          ) : (
            <div className={'friend-layout' + (selected ? ' chatting' : '')}>
              <div className="friend-contacts">
                <small>
                  {t('在线 {n} / {total}', {
                    n: friends.filter((f) => f.online).length,
                    total: friends.length,
                  })}
                </small>
                {ordered.map((f) => (
                  <button
                    className="row"
                    key={f.id}
                    aria-pressed={f.id === selected?.id}
                    onClick={() => select(f.id)}
                  >
                    <Face user={f} status={f.status} />
                    <span className="grow">
                      <b dir="auto">{f.name}</b>
                      <small>
                        {social.tags.has(f.id) && (
                          <bdi className="friendTag" title={f.playerId}>
                            {social.tags.get(f.id)}
                          </bdi>
                        )}
                        {statusText(f.status)}
                      </small>
                    </span>
                    {threads.get(f.id)?.unread ? (
                      <span className="friend-badge">{threads.get(f.id)?.unread}</span>
                    ) : (
                      <ChevronRight size={14} />
                    )}
                  </button>
                ))}
              </div>
              {selected ? (
                <Conversation
                  key={selected.id}
                  peer={selected}
                  call={call}
                  social={social}
                  client={client}
                  join={join}
                  back={() => select('')}
                  ask={(action) => ask({ user: selected, action })}
                  notice={notice}
                />
              ) : (
                <div className="friend-empty">
                  <MessageCircle size={28} />
                  <b>{t('选择好友，发送临时私信')}</b>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Conversation({
  peer,
  call,
  social,
  client,
  join,
  back,
  ask,
  notice,
}: Pick<Props, 'social' | 'client' | 'join' | 'notice' | 'call'> & {
  peer: Friend
  back: () => void
  ask: (action: 'remove' | 'block') => void
}) {
  const [draft, setDraft] = useState(() => social.feed.drafts.get(peer.id) ?? '')
  const [direct, offer] = useState<{ room: RoomEngine; peerId: string; file: File }>()
  const peerId = call && callRecipient(call.room, peer.id)
  function edit(value: string) {
    if (value) social.feed.drafts.set(peer.id, value)
    else social.feed.drafts.delete(peer.id)
    setDraft(value)
  }
  const [options, toggle] = useState(false)
  const thread = social.threads.get(peer.id)
  const box = useRef<HTMLDivElement>(null)
  const messages = thread?.messages
  const unread = thread?.unread
  const { feed } = social
  useEffect(() => feed.openChat(peer.id), [feed, peer.id])
  useEffect(() => {
    const read = () => {
      if (!options && !document.hidden && unread) feed.read(peer.id)
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [feed, peer.id, unread, options])
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [messages])
  return (
    <div className="friend-talk">
      <div className="row friend-head">
        <button className="icon friend-back" onClick={back} title={t('返回好友列表')}>
          <ArrowLeft />
        </button>
        <b className="grow" dir="auto">
          {peer.name}
        </b>
        {social.tags.has(peer.id) && (
          <bdi className="friendTag" title={peer.playerId}>
            {social.tags.get(peer.id)}
          </bdi>
        )}
        <small>{statusText(peer.status)}</small>
        <button
          className="icon"
          onClick={() => toggle(!options)}
          aria-expanded={options}
          title={t('好友选项')}
        >
          <Ellipsis />
        </button>
      </div>
      {options ? (
        <div className="friend-options">
          <div className="friend-person row">
            <Face user={peer} />
            <code dir="ltr">{peer.playerId}</code>
          </div>
          <CopyButton text={peer.playerId} label={t('复制好友 ID')} notice={notice} />
          <button className="btn danger" onClick={() => ask('remove')}>
            <UserRoundMinus />
            {t('删除好友')}
          </button>
          <button className="btn danger" onClick={() => ask('block')}>
            <Ban />
            {t('加入黑名单')}
          </button>
        </div>
      ) : (
        <>
          <div className="friend-history" ref={box} role="log" aria-label={t('临时私信')}>
            {!messages?.length && (
              <div className="friend-empty">
                <MessageCircle />
                <small>{t('发一条消息，约个时间一起玩。')}</small>
              </div>
            )}
            {messages?.map((m) => {
              const own = m.from === client.user.id
              const link = parseRoomInvite(m.text)
              return (
                <div key={m.id} className={'friend-message' + (own ? ' mine' : '')}>
                  <small>
                    {new Date(m.time).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}
                  </small>
                  {link && !own && link.center === client.center ? (
                    <button className="btn" onClick={() => join(m.text)}>
                      <DoorOpen />
                      {t('查看房间邀请')}
                      <ChevronRight />
                    </button>
                  ) : (
                    m.text && <span dir="auto">{link ? t('房间邀请') : m.text}</span>
                  )}
                  {m.attachment && (
                    <ChatMedia
                      key={m.attachment.id}
                      client={client}
                      target={{ userId: peer.id }}
                      attachment={m.attachment}
                    />
                  )}
                </div>
              )
            })}
          </div>
          <ChatComposer
            key={peer.id}
            client={client}
            target={{ userId: peer.id }}
            draft={draft}
            edit={edit}
            disabled={!peer.online}
            shareInCall={call && peerId ? (file) => offer({ room: call.room, peerId, file }) : undefined}
            send={async (text, media) => {
              await feed.send(peer.id, text, media)
              if (feed.drafts.get(peer.id) === draft || !feed.drafts.has(peer.id)) edit('')
            }}
          />
          {direct && call?.room === direct.room && (
            <CallFileConfirmation
              {...direct}
              recipient={peer}
              close={() => offer(undefined)}
              sent={call.show}
            />
          )}
          <small className="friend-privacy">
            {peer.online ? t('主站可读取私信，退出登录会清空本机对话。') : t('好友离线，暂时不能发送私信。')}
          </small>
        </>
      )}
    </div>
  )
}
