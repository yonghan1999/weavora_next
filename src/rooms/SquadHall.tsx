import { ChatComposer, ChatMedia } from '../chat/ChatTools'
import { CallTransfers, CallFileWarning, fileRisk } from '../files/FilePanel'
import { RoomLink } from '../invites/RoomLink'
import type { GameState } from '../game/linkStatus'
import { SquadBadge } from './SquadBadge'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Hash,
  Headphones,
  Gamepad2,
  Plus,
  Settings,
  Mic,
  MicOff,
  PhoneOff,
  Users,
  Ellipsis,
  MessagesSquare,
  UserPlus,
  AudioLines,
  ChevronRight,
  LoaderCircle,
} from 'lucide-react'
import { Avatar, Modal, err, type Notice } from '../shared'
import type {
  AccountClient,
  Activity,
  ActivitySpec,
  HallPage,
  SavedRoom,
  Membership,
} from '../account/account'
import { ServiceError } from '../account/account'
import { locale, t } from '../i18n'
import type { FileRoom, RoomData } from '../contract'
import { RoomLease, type Replacement } from './roomLease'
import { SquadMemberCard, type useFriends } from '../account/Friends'
import { namesakeTags } from '../playerNames'
import './squads.css'

export type SquadProps = {
  squad?: SavedRoom
  browse: (room?: SavedRoom) => void
  social: ReturnType<typeof useFriends>
  chat: (id: string) => void
  notice: Notice
  start: (parent: SavedRoom, spec: ActivitySpec, id?: string, replacement?: Replacement) => void
  voice?: {
    stopShare?: () => void
    room: SavedRoom
    engine: FileRoom & RoomData<'host'>
    muted: boolean
    silenced: boolean
    toggle: () => void
    focus: () => void
    leave: () => void
    game: () => void
    gameDetails: () => void
    loading: boolean
    gameState?: GameState
    warning: string
  }
}
type Props = SquadProps & {
  client: AccountClient
  avatar: string
  squad: SavedRoom
  hallStatus: (id: string, changes: Pick<SavedRoom, 'hallUnread' | 'pendingCount'>) => void
  manage: (r: SavedRoom) => void
  invite: (r: SavedRoom) => void
  friends: () => void
  audio: () => void
  account: () => void
  revision: number
}
export function ActivityDock({ voice, squad, notice }: SquadProps) {
  if (!voice) return null
  const { engine, room, muted, silenced } = voice
  const connected = engine.state.phase === 'connected'
  const mic = silenced ? t('已禁言') : muted ? t('打开麦克风') : t('关闭麦克风')
  return (
    <section className="sqDock sqVoiceDock" aria-label={t('当前房间')}>
      <button
        className="sqDockTitle row"
        title={t('进入通话界面')}
        onClick={voice.focus}
        disabled={!connected}
      >
        {connected ? (
          <AudioLines size={17} aria-hidden="true" />
        ) : (
          <LoaderCircle size={17} className="spin" />
        )}
        <b className="grow" dir="auto" title={room.name}>
          {room.name}
        </b>
        <ChevronRight size={15} aria-hidden="true" />
      </button>
      <CallTransfers key={room.id} room={engine} notice={notice} />
      {voice.stopShare && (
        <button className="btn danger full" onClick={voice.stopShare}>
          {t('停止共享')}
        </button>
      )}
      {voice.warning && <small role="alert">{voice.warning}</small>}
      {squad?.id !== room.parentId && (
        <RoomLink
          compact
          room={engine}
          loading={voice.loading}
          gameState={voice.gameState}
          toggle={voice.game}
          details={voice.gameDetails}
        />
      )}
      <div className="row sqControls">
        <button className="btn grow" title={mic} disabled={silenced || !connected} onClick={voice.toggle}>
          {muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
          <span>{silenced ? t('已禁言') : muted ? t('开麦') : t('静音')}</span>
        </button>
        <button className="btn off" title={t('离开房间')} onClick={voice.leave}>
          <PhoneOff aria-hidden="true" />
          <span>{t('退房')}</span>
        </button>
      </div>
    </section>
  )
}

const drafts = new WeakMap<AccountClient, Map<string, string>>()
export function SquadHall(props: Props) {
  const { client, squad, voice, social, notice, revision, hallStatus } = props
  const id = squad.id
  const [draft, edit] = useState(() => drafts.get(client)?.get(id) ?? '')
  const [page, show] = useState<HallPage>()
  const [people, list] = useState<Membership[]>([])
  const [profile, inspect] = useState('')
  const roster = useMemo(() => new Map(people.map((member) => [member.id, member])), [people])
  const tags = useMemo(() => namesakeTags(people), [people])
  const viewed = roster.get(profile)
  const [members, toggle] = useState(false)
  const [menu, more] = useState('')
  useEffect(() => {
    if (!menu) return
    const exit = (e: KeyboardEvent) => {
      if (e.key === 'Escape') more('')
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [menu])
  const [error, warn] = useState('')
  const [dialog, open] = useState<{ activity?: Activity; from?: string }>()
  const [game, choose] = useState('other')
  const changing = useRef<AbortController | undefined>(undefined)
  const [checking, check] = useState(false)
  const [switchError, showSwitchError] = useState('')
  useEffect(() => () => changing.current?.abort(), [])
  const sameCall = voice?.room.parentId === id
  const previous = voice?.room
  const changed = !!dialog && previous?.id !== dialog.from
  const switchingCall = dialog?.from ? voice?.engine : undefined
  const files = fileRisk(switchingCall)
  function dismiss() {
    changing.current?.abort()
    changing.current = undefined
    check(false)
    open(undefined)
  }
  const [name, rename] = useState('')
  const [seats, resize] = useState(6)
  const box = useRef<HTMLDivElement>(null)
  const bottom = useRef(true)
  const acknowledged = useRef('')
  const acknowledging = useRef('')
  const load = useRef<(text?: string, attachmentId?: string) => Promise<void>>(async () => {})
  const pending = useRef<{ text: string; nonce: string; attachmentId?: string } | undefined>(undefined)
  function change(value: string) {
    if (!drafts.has(client)) drafts.set(client, new Map())
    if (value) drafts.get(client)!.set(id, value)
    else drafts.get(client)!.delete(id)
    edit(value)
  }
  useEffect(() => {
    let live = true,
      previous: HallPage | undefined,
      queue = Promise.resolve(),
      busy = false
    async function request(text?: string, attachmentId?: string) {
      if (!live) return
      busy = true
      try {
        if (
          text !== undefined &&
          (pending.current?.text !== text || pending.current.attachmentId !== attachmentId)
        )
          pending.current = { text, attachmentId, nonce: crypto.randomUUID().replaceAll('-', '') }
        const data = await client.call<HallPage>('rooms/hall', {
          roomId: id,
          after: previous?.posts.at(-1)?.seq,
          instance: previous?.instance,
          ...(text !== undefined ? pending.current : {}),
        })
        if (!live) {
          if (text && drafts.get(client)?.get(id)?.trim() === text) drafts.get(client)?.delete(id)
          return
        }
        const old = previous?.posts.filter((post) => data.first !== null && post.seq >= data.first) ?? []
        previous = { ...data, posts: data.reset ? data.posts : [...old, ...data.posts].slice(-100) }
        if (previous.pendingCount !== lastPending) {
          lastPending = previous.pendingCount
          hallStatus(id, { pendingCount: lastPending })
        }
        show(previous)
        warn('')
        if (text !== undefined) {
          pending.current = undefined
          change('')
          bottom.current = true
        }
      } catch (e) {
        if (!live) return
        if (e instanceof ServiceError && ['forbidden', 'not_found'].includes(e.code) && text === undefined) {
          drafts.get(client)?.delete(id)
          props.browse()
          notice(err(e))
        } else if (text !== undefined) throw e
        else warn(err(e))
      } finally {
        busy = false
      }
    }
    let lastPending: number | undefined
    load.current = (text, attachmentId) => {
      const result = queue.then(() => request(text, attachmentId))
      queue = result.catch(() => {})
      return result
    }
    const refresh = () => {
      if (!busy && !document.hidden) void load.current()
    }
    void load.current()
    const timer = setInterval(refresh, 3500)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    return () => {
      live = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [id, client, hallStatus])
  const lastRevision = useRef(revision)
  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision
      void load.current()
    }
  }, [revision])
  useEffect(() => {
    let live = true
    void client
      .details(id)
      .then((d) => {
        if (live) list(d.members)
      })
      .catch((e) => {
        if (live) warn(err(e))
      })
    return () => {
      live = false
    }
  }, [client, id, squad.updatedAt, revision, members])
  useEffect(() => {
    const log = box.current
    if (!log || !page) return
    if (bottom.current) log.scrollTop = log.scrollHeight
    const last = page.posts.at(-1)
    if (!last || !page.posts.some((p) => p.from !== client.user.id)) return
    const { instance } = page
    const key = instance + '/' + last.seq
    // Reading the list or receiving a background poll is not a read receipt.
    // Only acknowledge the last rendered post in a visible, unobscured hall.
    const read = () => {
      if (
        acknowledged.current === key ||
        acknowledging.current === key ||
        document.hidden ||
        document.querySelector('dialog[open]') ||
        !log.clientHeight ||
        log.scrollHeight - log.scrollTop - log.clientHeight > 3
      )
        return
      acknowledging.current = key
      void client
        .call('rooms/read', { roomId: id, instance, seq: last.seq })
        .then(() => {
          if (acknowledging.current === key) {
            acknowledged.current = key
            hallStatus(id, { hallUnread: false })
          }
        })
        .catch(() => {})
        .finally(() => {
          if (acknowledging.current === key) acknowledging.current = ''
        })
    }
    read()
    log.addEventListener('scroll', read)
    document.addEventListener('visibilitychange', read)
    document.addEventListener('close', read, true)
    return () => {
      log.removeEventListener('scroll', read)
      document.removeEventListener('visibilitychange', read)
      document.removeEventListener('close', read, true)
    }
  }, [page, client, id, hallStatus])
  const pendingCount = page ? page.pendingCount : squad.pendingCount
  const muted = people.find((m) => m.id === client.user.id)?.muted
  const available = page?.activities.filter((a) => a.kind === 'voice')
  function launch(activity?: Activity) {
    if (activity && voice?.room.id === activity.id) return voice.focus()
    // Joining a listed room starts muted. Confirm only a change that would
    // end another call, its LAN, pending transfers or an active share.
    if (activity && !voice) {
      props.start(squad, { kind: 'voice', name: activity.name, max: activity.max }, activity.id)
      return
    }
    showSwitchError('')
    const taken = new Set(available?.map((a) => a.name))
    if (sameCall) taken.add(voice.room.name)
    let i = 1
    while (taken.has(t('{n} 号房', { n: i }))) i++
    rename(activity?.name ?? t('{n} 号房', { n: i }))
    choose('other')
    resize(activity?.max ?? 6)
    open({ activity, from: voice?.room.id })
  }
  const roomTitle =
    dialog?.activity?.name ?? (game === 'war3' ? t('魔兽争霸 III · 冰封王座 1.27') : name.trim())
  async function submit() {
    if (!dialog || !roomTitle || changing.current || changed) return
    const spec: ActivitySpec = { kind: 'voice', name: roomTitle, max: seats }
    const target = dialog.activity?.id
    if (!dialog.from) {
      props.start(squad, spec, target)
      dismiss()
      return
    }
    const job = new AbortController()
    changing.current = job
    check(true)
    showSwitchError('')
    try {
      const lease = await RoomLease.replacement(client, id, spec, target, job.signal)
      if (job.signal.aborted) return void lease.close()
      if (files.signature !== fileRisk(switchingCall).signature) {
        void lease.close()
        throw Error(t('文件状态已变化，请重新确认。'))
      }
      props.start(squad, spec, target, { from: dialog.from, lease })
      dismiss()
    } catch (e) {
      if (!job.signal.aborted) {
        showSwitchError(err(e))
        changing.current = undefined
        check(false)
      }
    }
  }
  function channels() {
    return (
      <div className="sqGroup">
        <div className="row">
          <small className="grow">{t('组队房间')}</small>
          <button
            className="icon"
            disabled={muted}
            aria-label={t('新建组队房间')}
            title={t('创建房间')}
            onClick={() => launch()}
          >
            <Plus size={17} aria-hidden="true" />
          </button>
        </div>
        {available?.map((a) => {
          const active = a.id === voice?.room.id
          // A prior verified login can try to recover a lost seat. Never
          // sacrifice a live call on the strength of this hint alone.
          const recover = !voice && a.canRetry === true
          const full = a.count >= a.max && !recover
          return (
            <button
              key={a.id}
              type="button"
              title={
                active
                  ? t('回到通话')
                  : a.ready
                    ? full
                      ? t('房间已满')
                      : recover
                        ? t('尝试重新加入，进入后保持静音')
                        : t('静音加入房间')
                    : t('正在建立连接')
              }
              className={'row sqChannel' + (active ? ' currentRoom' : '')}
              aria-current={active || undefined}
              disabled={!active && (!a.ready || full)}
              onClick={() => launch(a)}
            >
              <Headphones size={17} aria-hidden="true" />
              <b className="grow" dir="auto" title={a.name}>
                {a.name}
              </b>
              <small>{!a.ready ? t('连接中…') : a.count + '/' + a.max}</small>
            </button>
          )
        })}
        {available?.length === 0 && !sameCall && <small className="sqNoRoom">{t('还没有房间')}</small>}
      </div>
    )
  }
  return (
    <>
      <nav className="sqNav">
        <button
          className="row sqHeading"
          title={t('管理 {name}', { name: squad.name })}
          onClick={() => props.manage(squad)}
        >
          <b className="grow">{squad.name}</b>
          <Settings size={17} />
        </button>
        <div className="sqChannels grow">
          {squad.role !== 'member' && (
            <button className="sqInvite row" onClick={() => props.invite(squad)}>
              <UserPlus size={16} />
              {t('邀请队友')}
            </button>
          )}
          {channels()}
        </div>
        <ActivityDock {...props} />
        {!voice && (
          <div className="sqMe row">
            <button className="row grow" onClick={props.account} title={t('账号与安全')}>
              <Avatar user={{ name: client.user.name, avatar: props.avatar }} size={32} />
              <b>{client.user.name}</b>
            </button>
            <button className="icon" title={t('语音设置')} aria-label={t('语音设置')} onClick={props.audio}>
              <Headphones size={18} />
            </button>
          </div>
        )}
      </nav>
      <section className="sqCenter">
        <div className="sqHeading row">
          <Hash size={20} />
          <b className="grow">{t('开黑大厅')}</b>
          <button className="btn sqFriendsButton" onClick={props.friends}>
            <MessagesSquare />
            {t('好友')}
            {social.unread > 0 && <span className="pill">{social.unread}</span>}
          </button>
          {!!pendingCount && (
            <button className="btn sqReview" onClick={() => props.manage(squad)}>
              {t('待审核 {n}', { n: pendingCount })}
            </button>
          )}
          <button className="btn" onClick={() => props.manage(squad)}>
            <Users />
            {squad.memberCount}/{squad.max}
          </button>
          {sameCall ? (
            <RoomLink
              room={voice.engine}
              loading={voice.loading}
              gameState={voice.gameState}
              toggle={voice.game}
              details={voice.gameDetails}
            />
          ) : (
            <button className="btn primary" disabled={muted} onClick={() => launch()}>
              <Gamepad2 aria-hidden="true" />
              {t('创建房间')}
            </button>
          )}
        </div>
        {squad.notice && <div className="sqNotice">{squad.notice}</div>}
        <div
          className="sqPosts grow"
          role="log"
          ref={box}
          onScroll={(e) => {
            const el = e.currentTarget
            bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 3
          }}
        >
          {page && !page.posts.length && (
            <div className="sqWelcome">
              <div className="squad-emblem" aria-hidden="true">
                <Headphones size={20} />
                <SquadBadge value={squad.badge} />
                <Gamepad2 size={22} />
              </div>
              <h2 dir="auto">{squad.name}</h2>
              {sameCall && (
                <button
                  className="btn open-active-room"
                  disabled={voice.engine.state.phase !== 'connected'}
                  onClick={voice.focus}
                >
                  <AudioLines size={18} aria-hidden="true" />
                  {t('进入房间')}
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              )}
              {!sameCall &&
                available?.length === 1 &&
                available[0].ready &&
                (available[0].count < available[0].max || (!voice && available[0].canRetry)) && (
                  <button className="btn enter-only-room" onClick={() => launch(available[0])}>
                    <Headphones size={17} aria-hidden="true" />
                    <bdi>{available[0].name}</bdi>
                    <span>{t('加入房间')}</span>
                  </button>
                )}
            </div>
          )}
          {page?.posts.map((post) => (
            <article key={post.seq}>
              <button
                className="sqPostAvatar"
                title={t('查看 {name} 的资料', { name: post.name })}
                disabled={!roster.has(post.from)}
                onClick={() => inspect(post.from)}
              >
                <Avatar
                  user={{ name: post.name, avatar: post.from === client.user.id ? props.avatar : '' }}
                  size={35}
                />
              </button>
              <div className="grow">
                {roster.has(post.from) ? (
                  <button className="sqPostName" onClick={() => inspect(post.from)}>
                    <b dir="auto">{post.name}</b>
                  </button>
                ) : (
                  <b dir="auto">{post.name}</b>
                )}
                {tags.has(post.from) && <bdi className="friendTag sqPostTag">{tags.get(post.from)}</bdi>}
                <time>
                  {new Date(post.time).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}
                </time>
                {post.text && <p dir="auto">{post.text}</p>}
                {post.attachment && (
                  <ChatMedia
                    key={post.attachment.id}
                    client={client}
                    target={{ roomId: id }}
                    attachment={post.attachment}
                  />
                )}
              </div>
            </article>
          ))}
        </div>
        {error && <div role="alert">{error}</div>}
        <div className="sqForm">
          <ChatComposer
            key={id}
            client={client}
            target={{ roomId: id }}
            draft={draft}
            edit={change}
            disabled={muted}
            send={(text, media) => load.current(text, media?.attachment.id)}
          />
          <small>{t('消息保留 1 小时，服务器可读。')}</small>
        </div>
      </section>
      <aside className="sqPeople">
        <div className="sqHeading row">
          <button aria-pressed={!members} onClick={() => toggle(false)}>
            {t('好友')}
          </button>
          <button aria-pressed={members} onClick={() => toggle(true)}>
            {t('成员')}
          </button>
          <button className="icon" title={t('查找好友')} onClick={props.friends}>
            <UserPlus size={17} />
          </button>
        </div>
        {!members && (
          <small>
            {t('在线 {n} / {total}', {
              n: social.friends.filter((f) => f.online).length,
              total: social.friends.length,
            })}
          </small>
        )}
        {(members ? people : social.friends).map((user) => {
          const friend = social.friends.find((f) => f.id === user.id)
          const active = available?.find((a) => a.hostId === user.id && a.ready)
          const count = social.threads.get(user.id)?.unread
          return (
            <div key={user.id}>
              <div className="row sqPerson">
                <button
                  className="row grow"
                  onContextMenu={(e) => {
                    if (friend) {
                      e.preventDefault()
                      more(user.id)
                    }
                  }}
                  onClick={() => (members ? inspect(user.id) : props.chat(user.id))}
                >
                  <Avatar
                    user={{ ...user, avatar: user.id === client.user.id ? props.avatar : '' }}
                    size={32}
                  />
                  <span className="grow">
                    <b>{user.name}</b>
                    <small className={friend?.online ? 'green' : ''}>
                      {!members && social.tags.has(user.id) && (
                        <bdi className="friendTag" title={'ID · ' + user.playerId}>
                          {social.tags.get(user.id)}
                        </bdi>
                      )}
                      {active?.name ?? (friend?.online ? t('在线') : friend ? t('离线') : t('成员'))}
                      {members &&
                        ' · ' + (user.id === client.user.id ? t('我') : (tags.get(user.id) ?? user.playerId))}
                    </small>
                  </span>
                  {count ? <strong>{count}</strong> : null}
                </button>
                {friend && (
                  <button
                    className="icon"
                    title={t('好友选项')}
                    onClick={() => more(menu === user.id ? '' : user.id)}
                  >
                    <Ellipsis size={16} />
                  </button>
                )}
              </div>
              {friend && menu === user.id && (
                <div className="sqMenu">
                  <button
                    onClick={() => {
                      more('')
                      props.chat(user.id)
                    }}
                  >
                    {t('发私信')}
                  </button>
                  <button
                    onClick={() => {
                      more('')
                      if (active) launch(active)
                      else {
                        if (!social.feed.drafts.has(user.id))
                          social.feed.drafts.set(user.id, t('现在有空一起玩吗？'))
                        props.chat(user.id)
                      }
                    }}
                  >
                    {active ? t('一起玩') : t('问问他')}
                  </button>
                </div>
              )}
            </div>
          )
        })}
        {!members && !social.friends.length && (
          <button className="sqEmpty" onClick={props.friends}>
            {t('查找好友')}
          </button>
        )}
      </aside>
      {viewed && (
        <SquadMemberCard
          user={viewed}
          {...{ notice, social }}
          openChat={props.chat}
          close={() => inspect('')}
        />
      )}
      {dialog && (
        <Modal title={dialog.activity ? t('切换房间') : t('创建房间')} close={dismiss}>
          <form
            className="open-party"
            onSubmit={(e) => {
              e.preventDefault()
              if (!files.atRisk) void submit()
            }}
          >
            {!dialog.activity && (
              <>
                <div className="create-fields">
                  <label className="field">
                    {t('游戏名称')}
                    <select
                      autoFocus
                      aria-label={t('游戏名称')}
                      value={game}
                      disabled={checking}
                      onChange={(e) => choose(e.target.value)}
                    >
                      <option value="other">{t('其他游戏')}</option>
                      <option value="war3">{t('魔兽争霸 III · 冰封王座 1.27')}</option>
                    </select>
                  </label>
                  <label className="field">
                    {t('人数上限')}
                    <select
                      aria-label={t('人数上限')}
                      value={seats}
                      disabled={checking}
                      onChange={(e) => resize(Number(e.target.value))}
                    >
                      {[2, 3, 4, 5, 6, 7, 8].map((n) => (
                        <option key={n} value={n}>
                          {t('{n} 人', { n })}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {game === 'other' && (
                  <label className="field">
                    {t('房间名称')}
                    <input
                      required
                      maxLength={48}
                      autoComplete="off"
                      disabled={checking}
                      value={name}
                      placeholder={t('例如，周末开黑')}
                      onFocus={(e) => e.currentTarget.select()}
                      onChange={(e) => rename(e.target.value)}
                    />
                  </label>
                )}
              </>
            )}
            {previous && !changed && (
              <div className="sqSwitch">
                <small>{t('当前房间')}</small>
                <b dir="auto">{previous.name}</b>
                <small>{dialog.activity ? t('即将加入') : t('即将新建')}</small>
                <b dir="auto">{roomTitle}</b>
                <p>{t('切换后，原房间的语音、联机和共享会断开。')}</p>
              </div>
            )}
            <small className="room-entry-note">
              <MicOff size={15} aria-hidden="true" />
              {t('进房默认静音，联机由你开启。')}
            </small>
            {switchingCall && <CallFileWarning room={switchingCall} notice={notice} />}
            {(changed || switchError) && (
              <p role="alert">{changed ? t('当前连接已变化，请关闭后重新选择。') : switchError}</p>
            )}
            <div className="row actions">
              {dialog.from && (
                <button type="button" className="btn" onClick={dismiss}>
                  {t('取消')}
                </button>
              )}
              <button
                type={files.atRisk ? 'button' : 'submit'}
                onClick={files.atRisk ? () => void submit() : undefined}
                className={files.atRisk ? 'btn danger' : 'btn primary' + (dialog.from ? '' : ' full')}
                disabled={checking || changed || !roomTitle}
              >
                {checking
                  ? t('正在检查房间…')
                  : files.atRisk
                    ? t('放弃文件并切换')
                    : dialog.from
                      ? t('离开后再加入')
                      : t('创建并进入')}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  )
}
