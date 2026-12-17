import { useEffect, useState } from 'react'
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
  ShieldAlert,
  ShieldCheck,
  UsersRound,
} from 'lucide-react'
import { type AccountClient, type JoinRequest, type SavedRoom } from './account'
import { RoomList } from './ClubRooms'
import { Avatar, err } from './shared'
import { locale, t } from './i18n'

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

export function ClubLobby({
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
}: {
  client: AccountClient
  avatar: string
  unread: number
  friendsOnline: number
  revision: number
  create: () => void
  join: () => void
  manage: (room: SavedRoom) => void
  enter: (room: SavedRoom) => void
  friends: () => void
  account: () => void
  audio: () => void
  quick: () => void
}) {
  const [rooms, list] = useState<SavedRoom[]>()
  const [requests, setRequests] = useState<JoinRequest[]>([])
  const [query, search] = useState('')
  const [error, warn] = useState('')
  const [loading, busy] = useState(false)
  const [count, refresh] = useState(0)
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
          list(
            rooms.sort(
              (a, b) =>
                Number(b.online) - Number(a.online) ||
                Number(!!b.pendingCount) - Number(!!a.pendingCount) ||
                b.updatedAt - a.updatedAt,
            ),
          )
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
    const timer = setInterval(visible, 14000)
    window.addEventListener('online', visible)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('online', visible)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [client, revision, count])
  const matchesQuery = (item: { name: string }) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase())
  const matches = rooms?.filter(matchesQuery)
  const pending = requests.filter(matchesQuery)
  return (
    <div className="club-home">
      <nav className="club-nav" aria-label={t('大厅')}>
        <button className="club-profile row" onClick={account}>
          <Avatar user={{ name: client.user.name, avatar }} size={38} />
          <span className="grow">
            <b>{client.user.name}</b>
            <small>{t('账号与安全')}</small>
          </span>
          <ChevronRight size={15} />
        </button>
        <div className="row selected">
          <House />
          {t('我的房间')}
        </div>
        <button className="row" aria-label={t('好友')} onClick={friends}>
          <UsersRound />
          {t('好友')}
          <span className="grow" />
          {unread ? (
            <b className="pill">{unread}</b>
          ) : (
            !!friendsOnline && <small className="green">{t('{n} 在线', { n: friendsOnline })}</small>
          )}
        </button>
        <button className="row" onClick={audio}>
          <AudioLines />
          {t('语音设置')}
        </button>
        <div className="grow" />
        <button className="row" onClick={quick}>
          <Gamepad2 />
          {t('临时组队')}
          <span className="grow" />
          <ChevronRight size={15} />
        </button>
        <small className="club-host row" title={new URL(client.center).host}>
          {client.ipTest ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
          <span>{new URL(client.center).host}</span>
        </small>
      </nav>
      <div className="club-main">
        <div className="hero">
          <h1>{t('和队友一起开黑')}</h1>
          <div className="row">
            <button className="btn primary large" onClick={create}>
              <Plus />
              {t('创建房间')}
            </button>
            <button className="btn glass large" onClick={join}>
              <LogIn />
              {t('加入房间')}
            </button>
          </div>
        </div>
        <div className="club-heading row">
          <h2 className="row">
            <DoorOpen size={20} />
            {t('我的房间')}
          </h2>
          <span className="grow" />
          {(query || (rooms && rooms.length + requests.length > 5)) && (
            <label className="row club-filter">
              <Search size={15} />
              <input
                type="search"
                aria-label={t('搜索房间')}
                placeholder={t('搜索房间')}
                maxLength={48}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
          )}
          <button
            className="icon"
            disabled={loading}
            title={t('刷新房间')}
            onClick={() => refresh((n) => n + 1)}
          >
            <RefreshCw size={16} className={loading ? 'spin' : ''} />
          </button>
        </div>
        <section className="club-rooms">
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
            <p role="status">{t('正在读取房间…')}</p>
          ) : matches && query.trim() && !matches.length && !pending.length ? (
            <p>{t('没有找到匹配的房间')}</p>
          ) : matches && (matches.length > 0 || !pending.length) ? (
            <RoomList rooms={matches} enter={enter} manage={manage} create={create} />
          ) : null}
        </section>
      </div>
    </div>
  )
}
