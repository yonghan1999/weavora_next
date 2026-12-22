import { SquadBadge } from './SquadBadge'
import { RecentChats } from '../account/Friends'
import type { ReactNode } from 'react'
import { SquadHall, type SquadProps, ActivityDock } from './SquadHall'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AudioLines,
  ChevronRight,
  Clock3,
  DoorOpen,
  Gamepad2,
  House,
  LogIn,
  Plus,
  RefreshCw,
  Search,
  Star,
  Inbox,
  UsersRound,
} from 'lucide-react'
import { type AccountClient, type JoinRequest, type SavedRoom } from '../account/account'
import { RoomList } from './ClubRooms'
import { Avatar, err } from '../shared'
import { locale, t } from '../i18n'
import './rooms.css'

type Filter = 'all' | 'active' | 'starred' | 'review'

// Without opt-in, keep stars only for this session. Remembered stars are
// scoped by both the selected center and the account.
const sessionStars = new WeakMap<AccountClient, Set<string>>()

function roomStarsKey(center: string, userId: string) {
  return 'weavora.stars.' + JSON.stringify([center, userId])
}

export function clearRoomStars(center: string, userId: string) {
  try {
    localStorage.removeItem(roomStarsKey(center, userId))
  } catch {
    // Storage may be unavailable in a temporary profile.
  }
}

function readStars(key: string) {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(ids) && ids.every((id) => typeof id === 'string')) return new Set<string>(ids)
  } catch {
    // Some temporary profiles don't allow storage.
  }
  return new Set<string>()
}

function PendingRoom({
  request,
  client,
  refresh,
}: {
  request: JoinRequest
  client: AccountClient
  refresh: () => void
}) {
  const [asking, confirm] = useState(false)
  const [sending, busy] = useState(false)
  const [error, warn] = useState('')
  async function withdraw() {
    if (sending) return
    busy(true)
    warn('')
    try {
      // Approval can win a race with this request. Only the main server
      // decides whether this becomes a membership or disappears.
      await client.withdraw(request)
      confirm(false)
      refresh()
    } catch (e) {
      warn(err(e))
    } finally {
      busy(false)
    }
  }
  const date = new Date(request.requestedAt)
  return (
    <div className="club-request">
      <div className="row">
        <Clock3 size={17} />
        <div className="grow">
          <b title={request.name}>{request.name}</b>
          <small>
            <time dateTime={date.toISOString()}>
              {date.toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          </small>
        </div>
        {asking ? (
          <>
            <button
              className="btn"
              disabled={sending}
              onClick={() => {
                confirm(false)
                warn('')
              }}
            >
              {t('取消')}
            </button>
            <button className="btn danger" disabled={sending} onClick={() => void withdraw()}>
              {t('确认撤回')}
            </button>
          </>
        ) : (
          <button className="btn" onClick={() => confirm(true)}>
            {t('撤回申请')}
          </button>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}

type LobbyProps = SquadProps & {
  roomView?: ReactNode
  client: AccountClient
  avatar: string
  unread: number
  friendsOnline: number
  revision: number
  create: () => void
  join: () => void
  invite: (room: SavedRoom) => void
  manage: (room: SavedRoom) => void
  enter: (room: SavedRoom) => void
  friends: () => void
  account: () => void
  audio: () => void
  quick: () => void
}

export function ClubLobby(props: LobbyProps) {
  const starsKey = roomStarsKey(props.client.center, props.client.user.id)
  return <Lobby key={starsKey} starsKey={starsKey} {...props} />
}

function Lobby(all: LobbyProps & { starsKey: string }) {
  const {
    starsKey,
    client,
    avatar,
    unread,
    friendsOnline,
    revision,
    create,
    join,
    manage,
    enter,
    friends,
    account,
    audio,
    quick,
  } = all
  const [filter, select] = useState<Filter>('all')
  const [stars, setStars] = useState(
    () => sessionStars.get(client) ?? (client.remembered ? readStars(starsKey) : new Set<string>()),
  )
  const [temporary, setTemporary] = useState(false)
  const [listed, list] = useState<SavedRoom[]>()
  const voiceSquad = all.voice?.room.parentId
  // Keep the active room visible before the next server count update.
  const rooms = useMemo(
    () =>
      listed
        ?.map((room) => (!room.online && room.id === voiceSquad ? { ...room, online: true } : room))
        .sort(
          (a, b) =>
            Number(b.online) - Number(a.online) ||
            Number(!!b.pendingCount) - Number(!!a.pendingCount) ||
            b.updatedAt - a.updatedAt,
        ),
    [listed, voiceSquad],
  )
  const [requests, setRequests] = useState<JoinRequest[]>([])
  const [query, search] = useState('')
  const [error, warn] = useState('')
  const [loading, busy] = useState(false)
  const [count, refresh] = useState(0)
  const hallStatus = useCallback((id: string, changes: Pick<SavedRoom, 'hallUnread' | 'pendingCount'>) => {
    list((old) => old?.map((room) => (room.id === id ? { ...room, ...changes } : room)))
  }, [])
  function toggleStar(room: SavedRoom) {
    const next = new Set(rooms?.filter((r) => stars.has(r.id)).map((r) => r.id))
    if (!next.delete(room.id)) next.add(room.id)
    setStars(next)
    sessionStars.set(client, next)
    if (!client.remembered) return
    try {
      if (next.size) localStorage.setItem(starsKey, JSON.stringify([...next]))
      else localStorage.removeItem(starsKey)
      setTemporary(false)
    } catch {
      setTemporary(true)
    }
  }
  useEffect(() => {
    let active = true,
      fetching = false
    async function load() {
      if (fetching || !active) return
      fetching = true
      busy(true)
      try {
        const { rooms, pending } = await client.rooms()
        if (active) {
          setRequests(pending)
          list(rooms)
          warn('')
        }
      } catch (e) {
        if (active) warn(err(e))
      } finally {
        fetching = false
        if (active) busy(false)
      }
    }
    const visible = () => {
      if (!document.hidden) void load()
    }
    void load()
    const timer = setInterval(visible, 8000)
    window.addEventListener('online', visible)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('online', visible)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [client, revision, count])
  const activeSquad = rooms?.find((r) => r.id === all.squad?.id) ?? all.squad
  const matchesQuery = (item: { name: string; notice?: string }) =>
    [item.name, item.notice].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  const filters = [
    { id: 'all', icon: House, name: t('我的小队'), items: rooms },
    { id: 'active', icon: AudioLines, name: t('正在组队'), items: rooms?.filter((r) => r.online) },
    { id: 'starred', icon: Star, name: t('星标小队'), items: rooms?.filter((r) => stars.has(r.id)) },
    { id: 'review', icon: Inbox, name: t('待我审核'), items: rooms?.filter((r) => r.pendingCount) },
  ] as const
  const current = filters.find((item) => item.id === filter)!
  const matches = current.items
    ?.filter(matchesQuery)
    .sort((a, b) => Number(stars.has(b.id)) - Number(stars.has(a.id)))
  const pending = filter === 'all' ? requests.filter(matchesQuery) : []
  const friendCount = unread ? String(unread) : friendsOnline ? t('{n} 在线', { n: friendsOnline }) : ''
  return (
    <div className="club-home">
      <nav className="sqRail" aria-label={t('我的小队')}>
        <button
          aria-pressed={!all.roomView && !activeSquad}
          aria-label={t('小队首页')}
          title={t('小队首页')}
          onClick={() => all.browse()}
        >
          <House />
        </button>
        <RecentChats social={all.social} openChat={all.chat} />
        <div className="sqLine" />
        {rooms
          ?.slice()
          .sort((a, b) => Number(stars.has(b.id)) - Number(stars.has(a.id)) || a.id.localeCompare(b.id))
          .map((r) => {
            const label = [
              r.name,
              r.hallUnread && t('大厅有新消息'),
              r.pendingCount && t('待审核 {n}', { n: r.pendingCount }),
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <button
                key={r.id}
                title={label}
                aria-label={label}
                aria-pressed={r.id === (all.roomView ? voiceSquad : activeSquad?.id)}
                onClick={() => (r.pendingCount && r.id === activeSquad?.id ? manage(r) : enter(r))}
              >
                <SquadBadge value={r.badge} />
                {!!r.pendingCount && <i className="sqRequests">{r.pendingCount}</i>}
                {r.hallUnread && <i className="sqUnread" />}
              </button>
            )
          })}
        <button title={t('新建小队')} onClick={create}>
          <Plus />
        </button>
        <button title={t('通过邀请加入')} onClick={join}>
          <LogIn />
        </button>
      </nav>
      {all.roomView ? (
        <div className="party-wrap">{all.roomView}</div>
      ) : activeSquad ? (
        <SquadHall key={activeSquad.id} {...all} squad={activeSquad} hallStatus={hallStatus} />
      ) : (
        <>
          <nav className="clubSidebar" aria-label={t('大厅')}>
            <div className="clubNavSpace">
              <div className="club-nav">
                <button className="club-profile row" onClick={account}>
                  <Avatar user={{ name: client.user.name, avatar }} size={38} />
                  <span className="grow">
                    <b>{client.user.name}</b>
                    <small>{t('账号与安全')}</small>
                  </span>
                  <ChevronRight size={15} />
                </button>
                {filters.map(({ id, icon: Icon, name, items }) =>
                  id === 'review' && !items?.length && filter !== id ? null : (
                    <button
                      key={id}
                      className={'row ' + (filter === id ? 'selected' : '')}
                      aria-pressed={filter === id}
                      onClick={() => {
                        select(id)
                        search('')
                      }}
                    >
                      <Icon />
                      {name}
                      <span className="grow" />
                      {items && (
                        <small className={id === 'review' && items.length ? 'pill' : ''}>
                          {items.length}
                        </small>
                      )}
                    </button>
                  ),
                )}
                <div className="club-divider" />
                <button className="row clubTool" title={t('好友')} onClick={friends}>
                  <UsersRound />
                  <span>{t('好友')}</span>
                  <span className="grow" />
                  {friendCount &&
                    (unread ? (
                      <b className="pill">{friendCount}</b>
                    ) : (
                      <small className="green">{friendCount}</small>
                    ))}
                </button>
                <button
                  className="row clubTool"
                  aria-label={t('语音设置')}
                  title={t('语音设置')}
                  onClick={audio}
                >
                  <AudioLines />
                  <span>{t('语音设置')}</span>
                </button>
                <div className="grow" />
                <button
                  className="row clubTool"
                  aria-label={t('临时组队')}
                  title={t('临时组队')}
                  onClick={quick}
                >
                  <Gamepad2 />
                  <span>{t('临时组队')}</span>
                  <span className="grow" />
                  <ChevronRight size={15} />
                </button>
              </div>
            </div>
            <ActivityDock {...all} />
          </nav>
          <div className="club-main">
            <div className="hero">
              <h1>{t('和队友一起开黑')}</h1>
              <div className="row">
                <button className="btn primary large" onClick={create}>
                  <Plus />
                  {t('创建小队')}
                </button>
                <button className="btn glass large" onClick={join}>
                  <LogIn />
                  {t('加入小队')}
                </button>
              </div>
            </div>
            <div className="club-heading row">
              <h2 className="row">
                <DoorOpen size={20} />
                {current.name}
              </h2>
              <span className="grow" />
              {(query || (rooms && rooms.length + requests.length > 0)) && (
                <label className="row club-filter">
                  <Search size={15} />
                  <input
                    type="search"
                    aria-label={t('搜索小队')}
                    placeholder={t('搜索小队')}
                    maxLength={48}
                    value={query}
                    onChange={(e) => search(e.target.value)}
                  />
                </label>
              )}
              <button
                className="icon"
                disabled={loading}
                title={t('刷新小队')}
                onClick={() => refresh((n) => n + 1)}
              >
                <RefreshCw size={16} className={loading ? 'spin' : ''} />
              </button>
            </div>
            <section key={filter} className="club-rooms">
              {!!stars.size && (temporary || !client.remembered) && filter === 'starred' && (
                <p role="status">{t('星标仅在本次登录期间保留。')}</p>
              )}
              {error && (
                <div className="row" role="alert">
                  <p className="grow">{error}</p>
                  <button className="btn" disabled={loading} onClick={() => refresh((n) => n + 1)}>
                    {t('重试')}
                  </button>
                </div>
              )}
              {pending.length > 0 && (
                <details className="club-pending" open={pending.length === 1 || !matches?.length || !!query}>
                  <summary>
                    {t('等待通过的申请')} · {pending.length}
                  </summary>
                  {pending.map((request) => (
                    <PendingRoom
                      key={request.id + ':' + request.requestedAt}
                      request={request}
                      client={client}
                      refresh={() => refresh((n) => n + 1)}
                    />
                  ))}
                </details>
              )}
              {!rooms && !error ? (
                <p role="status">{t('正在读取小队…')}</p>
              ) : matches && query.trim() && !matches.length && !pending.length ? (
                <p>{t('没有找到匹配的小队')}</p>
              ) : matches && !matches.length && filter !== 'all' ? (
                <div className="club-empty">
                  <current.icon size={26} />
                  <p>
                    {filter === 'starred'
                      ? t('点击小队旁的星星，常玩的小队会排在前面。')
                      : filter === 'active'
                        ? t('现在没有进行中的房间。')
                        : t('目前没有需要你审核的申请。')}
                  </p>
                  <button className="btn" onClick={() => select('all')}>
                    {t('查看全部小队')}
                  </button>
                </div>
              ) : matches && (matches.length > 0 || !pending.length) ? (
                <RoomList
                  review={filter === 'review'}
                  rooms={matches}
                  enter={enter}
                  manage={manage}
                  quick={quick}
                  stars={stars}
                  toggleStar={toggleStar}
                />
              ) : null}
            </section>
          </div>
        </>
      )}
    </div>
  )
}
