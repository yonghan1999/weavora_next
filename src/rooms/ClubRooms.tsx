import { BadgePicker, SquadBadge } from './SquadBadge'
import { SquadMemberCard, type useFriends } from '../account/Friends'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Star,
  Gamepad2,
  Crown,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  Settings2,
  Shield,
  Users,
  UserRoundPlus,
} from 'lucide-react'
import {
  AccountClient,
  ServiceError,
  type Membership,
  parseRoomInvite,
  roleName,
  type RoomDetails,
  type RoomTheme,
  type SavedRoom,
  roomInvite,
  type User,
} from '../account/account'
import { locale, t } from '../i18n'
import { roomTag } from '../invites/inviteCode'
import { playerInvite } from '../invites/playerInvite'
import { Code, Scan } from '../invites/invitations'
import { Avatar, err, Modal, type Notice } from '../shared'

type Props = {
  client: AccountClient
  close: () => void
  notice: Notice
  refresh: () => void
}
type Enter = (room: SavedRoom) => void

// The server may commit a request just as the user dismisses a dialog.
// Refresh the list, but never open a call or dismiss another dialog later.
function useCurrentView() {
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  return active
}
export function NewRoom({ client, close, notice, refresh, enter }: Props & { enter: Enter }) {
  const active = useCurrentView()
  const [name, setName] = useState(t('{name}的小队', { name: client.user.name }))
  const [badge, choose] = useState('0:0')
  const [uploading, setUploading] = useState(false)
  const [max, setMax] = useState(80)
  const [busy, setBusy] = useState(false)
  return (
    <Modal title={t('创建小队')} close={close}>
      <form
        className="create-squad"
        onSubmit={async (e) => {
          e.preventDefault()
          if (!name.trim() || busy || uploading) return
          setBusy(true)
          try {
            const { room } = await client.call<{ room: SavedRoom }>('rooms/create', {
              name: name.trim(),
              badge,
              max,
            })
            refresh()
            if (!active.current) return
            close()
            enter(room)
          } catch (e) {
            if (active.current) notice(err(e))
          } finally {
            setBusy(false)
          }
        }}
      >
        <fieldset disabled={busy} className="account-login">
          <BadgePicker uploading={setUploading} value={badge} change={choose} />
          <RoomFields {...{ name, setName, max, setMax }} />
        </fieldset>
        <button className="btn primary full large" disabled={!name.trim() || busy || uploading}>
          {busy ? <LoaderCircle className="spin" /> : <Plus />}
          {t('创建并进入')}
        </button>
      </form>
    </Modal>
  )
}

function RoomFields({
  name,
  max,
  setMax,
  setName,
  min = 2,
}: {
  name: string
  max: number
  setMax: (v: number) => void
  setName: (v: string) => void
  min?: number
}) {
  return (
    <div className="create-fields">
      <label className="field">
        {t('小队名称')}
        <input
          autoFocus
          onFocus={(e) => e.target.select()}
          required
          value={name}
          maxLength={48}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="field">
        {t('人数上限')}
        <select value={max} onChange={(e) => setMax(Number(e.target.value))}>
          {Array.from({ length: 80 - 1 }, (_, i) => i + 2).map((n) => (
            <option key={n} disabled={n < min} value={n}>
              {t('{n} 人', { n })}
            </option>
          ))}
        </select>
      </label>
    </div>
  )
}

export function JoinClub({
  client,
  initial,
  close,
  refresh,
  enter,
  notice,
  quick,
}: Props & {
  initial: string
  enter: Enter
  quick: (text: string) => void
}) {
  const active = useCurrentView()
  const [text, set] = useState(initial)
  const [scanning, scan] = useState(false)
  const [busy, setBusy] = useState(false)
  const link = parseRoomInvite(text)
  const wrong = link && link.center !== client.center
  const invalid = !link && (text.includes('#room=') || text.trim().startsWith(roomTag))
  const token = link && !wrong && !scanning ? link.invite : undefined
  const [preview, showPreview] = useState<{
    token: string
    squad?: Pick<SavedRoom, 'name' | 'badge'>
    error?: string
  }>()
  const [attempt, retry] = useState(0)
  const shown = preview?.token === token ? preview : undefined
  const disabled = !text.trim() || busy || wrong || invalid || (!!link && !shown?.squad)
  useEffect(() => {
    if (!token) return
    const controller = new AbortController()
    const { signal } = controller
    void client
      .call<Pick<SavedRoom, 'name' | 'badge'>>('rooms/preview', { invite: token }, signal)
      .then((squad) => {
        if (!signal.aborted) showPreview({ token, squad })
      })
      .catch((e) => {
        if (!signal.aborted)
          showPreview({
            token,
            error:
              e instanceof ServiceError && e.code === 'not_found'
                ? t('邀请已失效，请让队友重新生成。')
                : err(e),
          })
      })
    return () => controller.abort()
  }, [client, token, attempt])
  if (scanning)
    return (
      <Scan
        close={() => scan(false)}
        notice={notice}
        done={(value) => {
          showPreview(undefined)
          set(value)
          scan(false)
        }}
      />
    )
  return (
    <Modal title={t('加入小队')} close={close}>
      <form
        className="join-form squadJoin"
        onSubmit={async (e) => {
          e.preventDefault()
          if (disabled) return
          if (!link) return quick(text)
          setBusy(true)
          try {
            const { roomId, status } = await client.call<{ roomId: string; status: string }>('rooms/join', {
              invite: link.invite,
            })
            // A membership is final before the optional detail fetch. Never
            // report a successful join as a failed invitation if that fetch drops.
            refresh()
            if (!active.current) return
            if (status !== 'member') throw new ServiceError('invalid_response')
            const details = await client.details(roomId).catch(() => undefined)
            if (!active.current) return
            close()
            if (details) enter(details.room)
            else notice(t('已加入小队，可从「我的小队」进入。'))
          } catch (e) {
            if (active.current) {
              if (e instanceof ServiceError && e.code === 'not_found')
                showPreview({ token: link.invite, error: t('邀请已失效，请让队友重新生成。') })
              else notice(err(e))
            }
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="row join-title">
          <label htmlFor="club-invite">{t('房间号或邀请')}</label>
          <button type="button" className="link" disabled={busy} onClick={() => scan(true)}>
            {t('扫描邀请')}
          </button>
        </div>
        <div className="field">
          <textarea
            id="club-invite"
            disabled={busy}
            rows={2}
            autoFocus
            placeholder={t('粘贴好友发来的邀请，或输入九位房间号')}
            required
            value={playerInvite(text)}
            maxLength={64000}
            onChange={(e) => {
              if (parseRoomInvite(e.target.value)?.invite !== token) showPreview(undefined)
              set(e.target.value)
            }}
          />
        </div>
        {token &&
          (shown?.squad ? (
            <div className="sqPreview row" role="status">
              <SquadBadge value={shown.squad.badge} />
              <div className="grow">
                <small>{t('受邀加入小队')}</small>
                <b dir="auto">{shown.squad.name}</b>
              </div>
            </div>
          ) : shown?.error ? (
            <div className="row" role="alert">
              <p className="grow">{shown.error}</p>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  showPreview(undefined)
                  retry((n) => n + 1)
                }}
              >
                {t('重试')}
              </button>
            </div>
          ) : (
            <p role="status">{t('正在读取小队…')}</p>
          ))}
        {wrong ? (
          <p role="alert">{t('这份邀请来自其他服务器。请和队友使用同一服务器后再试。')}</p>
        ) : invalid ? (
          <p role="alert">{t('链接不完整，请让队友重新复制邀请。')}</p>
        ) : null}
        <button className="btn primary full" disabled={disabled}>
          {link ? t('确认加入') : t('下一步')}
          <ArrowRight />
        </button>
      </form>
    </Modal>
  )
}

export function RoomList({
  review,
  stars,
  toggleStar,
  rooms,
  enter,
  manage,
  quick,
}: {
  rooms: SavedRoom[]
  review: boolean
  stars: Set<string>
  toggleStar: Enter
  enter: Enter
  manage: Enter
  quick: () => void
}) {
  if (!rooms.length)
    return (
      <div className="club-empty starter">
        <div className="starter-symbol">
          <Gamepad2 size={28} aria-hidden="true" />
        </div>
        <div className="grow">
          <h3>{t('还没有小队')}</h3>
          <p>{t('只玩一局？用房间号和队友碰面。')}</p>
        </div>
        <button className="btn" onClick={quick}>
          {t('快速进房')}
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
    )
  return (
    <div className="club-list">
      {rooms.map((room) => (
        <div
          className={'club-item row' + (room.online ? ' is-live' : '')}
          key={room.id}
          data-room-theme={room.theme}
        >
          <button
            className="row grow"
            title={room.name}
            onClick={() => (review ? manage(room) : enter(room))}
          >
            <span className="club-symbol">
              <SquadBadge value={room.badge} />
              {room.online && <i />}
            </span>
            <span className="grow">
              <span className="row squadCardName">
                <b dir="auto">{room.name}</b>
                {room.hallUnread && (
                  <span className="sqNew" title={t('大厅有新消息')}>
                    {t('新消息')}
                  </span>
                )}
              </span>
              {room.notice && (
                <span className="club-notice" title={room.notice} dir="auto">
                  {room.notice}
                </span>
              )}
              <small>
                {review ? (
                  t('查看申请')
                ) : room.online ? (
                  <span className="green">{t('正在组队')}</span>
                ) : (
                  t('随时可进')
                )}{' '}
                · {room.role !== 'member' && roleName(room.role) + ' · '}
                {t('成员 {n}/{max}', { n: room.memberCount, max: room.max })}
              </small>
            </span>
          </button>
          <button
            className="icon club-star"
            aria-pressed={stars.has(room.id)}
            title={
              stars.has(room.id)
                ? t('取消星标 {name}', { name: room.name })
                : t('星标 {name}', { name: room.name })
            }
            onClick={() => toggleStar(room)}
          >
            <Star size={17} fill={stars.has(room.id) ? 'currentColor' : 'none'} />
          </button>
          <button
            className="icon manage"
            title={t('管理 {name}', { name: room.name })}
            aria-label={room.pendingCount ? t('待审核 {n}', { n: room.pendingCount }) : undefined}
            onClick={() => manage(room)}
          >
            {room.pendingCount ? (
              <b className="pill" aria-label={t('{n} 条申请', { n: room.pendingCount })}>
                {room.pendingCount}
              </b>
            ) : (
              <Settings2 size={19} />
            )}
          </button>
        </div>
      ))}
    </div>
  )
}

type Task = { title: string; description: string; action: string; body?: Record<string, unknown> }
type Page = 'members' | 'invite' | 'settings'
export function RoomManager({
  client,
  roomId,
  tab,
  close,
  refresh,
  notice,
  social,
  openChat,
  onUpdate,
  voiceHost,
  sendInvite,
  finished,
}: Props & {
  roomId: string
  tab: Page
  social: ReturnType<typeof useFriends>
  openChat: (id: string) => void
  sendInvite: (id: string, text: string) => Promise<void>
  voiceHost?: string
  onUpdate?: () => void
  finished?: () => void
}) {
  const active = useCurrentView()
  const [details, set] = useState<RoomDetails>()
  const [loading, busy] = useState(false)
  const [error, setError] = useState('')
  const [focus, select] = useState('')
  const [profile, inspect] = useState('')
  const viewed = details?.members.find((m) => m.id === profile)
  const [last, key] = useState(0)
  const [page, view] = useState<Page>(tab)
  const [prompt, ask] = useState<Task>()
  const [invite, share] = useState<{ text: string; expiresAt: number }>()
  const [sent, mark] = useState<string[]>([])
  useEffect(() => {
    let alive = true
    let pending = false
    async function load() {
      if (pending) return
      pending = true
      try {
        const data = await client.details(roomId)
        if (alive) {
          set(data)
          setError('')
        }
      } catch (e) {
        if (alive) setError(err(e))
      } finally {
        pending = false
      }
    }
    void load()
    const timer = setInterval(load, 6500)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [roomId, client, last])
  const room = details?.room
  const owner = room?.role === 'owner'
  const manager = owner || room?.role === 'admin'
  function askUser(m: User, action: string, title: string, description: string) {
    ask({
      title,
      description: t('成员「{name}」', { name: m.name }) + ' · ' + description,
      action,
      body: { userId: m.id },
    })
  }
  async function action(name: string, body: Record<string, unknown> = {}) {
    if (loading) return
    busy(true)
    try {
      if (name === 'invite') {
        const data = await client.call<{ invite: string; expiresAt: number }>('rooms/invite', { roomId })
        if (!active.current) return
        share({ text: roomInvite(client.center, data.invite, true), expiresAt: data.expiresAt })
        mark([])
        return
      }
      if (name === 'send') {
        if (!invite || !body.userId) return
        await sendInvite(String(body.userId), playerInvite(invite.text))
        if (!active.current) return
        mark((old) => [...old, String(body.userId)])
        notice(t('邀请已发送'))
        return
      }
      await client.call('rooms/' + name, { roomId, ...body })
      // The active call fetches its own current roster. Never enforce a
      // delayed UI snapshot as an order to kick or mute a player.
      if (name !== 'dissolve' && name !== 'leave') onUpdate?.()
      if (!active.current) {
        refresh()
        return
      }
      if (['dissolve', 'leave'].includes(name)) {
        refresh()
        close()
        finished?.()
        notice(name === 'dissolve' ? t('房间已解散') : t('已退出成员列表'))
        return
      }
      if (name === 'revoke') share(undefined)
      select('')
      ask(undefined)
      key((n) => n + 1)
      refresh()
      notice(t('已更新'))
    } catch (e) {
      if (active.current) notice(err(e))
    } finally {
      busy(false)
    }
  }
  function person(user: User, controls: React.ReactNode, role?: string) {
    const label = (
      <>
        <Avatar user={{ name: user.name, avatar: '' }} size={32} />
        <span className="grow">
          <b dir="auto">{user.name}</b>
          <small>
            {role ? role + ' · ' : ''}
            ID · {user.playerId}
          </small>
        </span>
      </>
    )
    return (
      <div className="club-person row" key={user.id}>
        {role ? (
          <button
            className="row grow sqRosterProfile"
            title={t('查看 {name} 的资料', { name: user.name })}
            onClick={() => {
              select('')
              inspect(user.id)
            }}
          >
            {label}
          </button>
        ) : (
          label
        )}
        {controls}
      </div>
    )
  }
  function member(m: Membership) {
    const self = m.id === client.user.id
    const editable = !self && (owner || (manager && m.role === 'member'))
    const userId = m.id
    return (
      <div key={m.id}>
        {person(
          m,
          <>
            {m.muted && <small className="warning">{t('已禁言')}</small>}
            {m.role === 'owner' ? <Crown className="gold" /> : m.role === 'admin' ? <Shield /> : null}
            {editable && (
              <button
                className="icon"
                title={t('管理 {name}', { name: m.name })}
                onClick={() => select(focus === m.id ? '' : m.id)}
              >
                <MoreHorizontal />
              </button>
            )}
          </>,
          [
            roleName(m.role),
            m.role !== 'owner' && m.id === (voiceHost ?? room?.hostId) && t('本次联机主持人'),
            self && t('我'),
          ]
            .filter(Boolean)
            .join(' · '),
        )}
        {focus === m.id && editable && (
          <div className="manager-actions row">
            {owner && (
              <button
                className="btn"
                disabled={loading}
                onClick={() => void action('role', { userId, role: m.role === 'admin' ? 'member' : 'admin' })}
              >
                {m.role === 'admin' ? t('解除管理员') : t('任命管理员')}
              </button>
            )}
            {m.role === 'member' && (
              <>
                <button
                  className="btn"
                  disabled={loading}
                  onClick={() => void action('mute', { userId, muted: !m.muted })}
                >
                  {m.muted ? t('解除禁言') : t('禁言')}
                </button>
                <button
                  className="btn danger"
                  onClick={() => askUser(m, 'remove', t('移出成员'), t('移出后，可通过有效邀请重新加入。'))}
                >
                  {t('移出')}
                </button>
                <button
                  className="btn danger"
                  onClick={() => askUser(m, 'ban', t('封禁成员'), t('封禁后无法再加入。'))}
                >
                  {t('封禁')}
                </button>
              </>
            )}
            {owner && (
              <button
                className="btn"
                onClick={() =>
                  askUser(m, 'transfer', t('转让房主'), t('转让后你将成为普通成员，只有新房主能重新任命你。'))
                }
              >
                {t('转让房主')}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }
  return (
    <Modal title={room?.name ?? t('房间管理')} close={close}>
      {viewed && (
        <SquadMemberCard user={viewed} {...{ notice, social, openChat }} close={() => inspect('')} />
      )}
      {prompt ? (
        <section>
          <h3>{prompt.title}</h3>
          <p>{prompt.description}</p>
          <div className="actions row">
            <button className="btn" onClick={() => ask(undefined)}>
              {t('取消')}
            </button>
            <button
              className="btn danger"
              disabled={loading}
              onClick={() => void action(prompt.action, prompt.body)}
            >
              {t('确认') + ' · ' + prompt.title}
            </button>
          </div>
        </section>
      ) : (
        <>
          {!!error && <p role="alert">{error}</p>}
          {!details || !room ? (
            !error && <LoaderCircle className="spin" />
          ) : (
            <>
              <div className="club-tabs row">
                <button className={page === 'members' ? 'selected' : ''} onClick={() => view('members')}>
                  {t('成员列表')}
                  {!!details.pending.length && ' · ' + details.pending.length}
                </button>
                {manager && (
                  <button className={page === 'invite' ? 'selected' : ''} onClick={() => view('invite')}>
                    {t('邀请队友')}
                  </button>
                )}
                <button className={page === 'settings' ? 'selected' : ''} onClick={() => view('settings')}>
                  {t('房间设置')}
                </button>
              </div>
              {(page === 'members' || (page === 'invite' && !manager)) && (
                <>
                  {manager && details.pending.length > 0 && (
                    <>
                      <h4>{t('入房申请')}</h4>
                      {details.pending.map((m) =>
                        person(
                          m,
                          <>
                            <button
                              className="btn"
                              disabled={loading}
                              onClick={() => void action('reject', { userId: m.id })}
                            >
                              {t('拒绝')}
                            </button>
                            <button
                              className="btn primary"
                              disabled={loading}
                              onClick={() => void action('approve', { userId: m.id })}
                            >
                              {t('同意')}
                            </button>
                          </>,
                        ),
                      )}
                    </>
                  )}
                  <h4>
                    {t('房间成员')} · {room.memberCount}/{room.max}
                  </h4>
                  {details.members.map(member)}
                  {manager && !!details.banned.length && (
                    <>
                      <h4>{t('已封禁')}</h4>
                      {details.banned.map((m) =>
                        person(
                          m,
                          <button
                            className="btn"
                            disabled={loading}
                            onClick={() => void action('unban', { userId: m.id })}
                          >
                            {t('解除封禁')}
                          </button>,
                        ),
                      )}
                    </>
                  )}
                </>
              )}
              {page === 'invite' && manager && (
                <>
                  <p>{t('拿到邀请就能加入，请只发给队友。')}</p>
                  {invite && (
                    <>
                      <Code
                        label={t('房间邀请码')}
                        text={playerInvite(invite.text)}
                        share={invite.text}
                        notice={notice}
                      />
                      <p>
                        {t('有效期至')} {new Date(invite.expiresAt).toLocaleString(locale())}
                      </p>
                      {social.friends
                        .filter((f) => f.online && !details.members.some((m) => m.id === f.id))
                        .map((f) =>
                          person(
                            f,
                            <button
                              className="btn"
                              disabled={loading || sent.includes(f.id)}
                              onClick={() => void action('send', { userId: f.id })}
                            >
                              {sent.includes(f.id) ? t('已发送') : t('发送邀请')}
                            </button>,
                          ),
                        )}
                    </>
                  )}
                  <button
                    className="btn primary full"
                    disabled={loading}
                    onClick={() => void action('invite')}
                  >
                    <Link2 />
                    {invite ? t('重新生成邀请码') : t('生成邀请码')}
                  </button>
                  <button
                    className="link"
                    onClick={() =>
                      ask({
                        title: t('撤销全部邀请'),
                        description: t('包括其他管理员创建的邀请链接。已加入的成员不受影响。'),
                        action: 'revoke',
                      })
                    }
                  >
                    {t('撤销全部邀请')}
                  </button>
                </>
              )}
              {page === 'settings' && (
                <>
                  {owner ? (
                    <ManageFields
                      key={room.id}
                      room={room}
                      loading={loading}
                      save={(body) => action('update', body)}
                      redeem={(code) => action('redeem', { code })}
                    />
                  ) : (
                    <p>{t('房主可以修改房间名称和人数上限。')}</p>
                  )}
                  <p>{t('只想结束这次联机，请在房间底部选择「离开房间」。')}</p>
                  <button
                    className="btn danger full"
                    onClick={() =>
                      ask(
                        owner
                          ? {
                              title: t('解散房间'),
                              description: t('房间和所有成员记录将被删除，无法恢复。'),
                              action: 'dissolve',
                            }
                          : {
                              title: t('退出成员列表'),
                              description: t('离开后，需通过邀请重新加入。'),
                              action: 'leave',
                            },
                      )
                    }
                  >
                    {owner ? t('解散房间') : t('退出成员列表')}
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  )
}
function ManageFields({
  room,
  loading,
  save,
  redeem,
}: {
  redeem?: (code: string) => Promise<void>
  room: SavedRoom
  loading: boolean
  save: (data: {
    name: string
    max: number
    notice: string
    theme: RoomTheme
    badge: string
  }) => Promise<void>
}) {
  const [name, setName] = useState(room.name)
  const [max, setMax] = useState(room.max)
  const [notice, announce] = useState(room.notice ?? '')
  const [uploading, setUploading] = useState(false)
  const [badge, choose] = useState(room.badge ?? '0:0')
  const [theme, select] = useState<RoomTheme>(room.theme ?? 'classic')
  const [gift, type] = useState('')
  const normalized = gift.replace(/[- ]/g, '').toLowerCase()
  const canApply = !uploading && (theme === 'classic' || !!room.unlocked)
  const changed =
    name.trim() !== room.name ||
    max !== room.max ||
    notice.trim() !== (room.notice ?? '') ||
    badge !== (room.badge ?? '0:0') ||
    theme !== (room.theme ?? 'classic')
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!loading && canApply && changed) void save({ name, max, notice, theme, badge })
      }}
    >
      <BadgePicker uploading={setUploading} value={badge} change={choose} />
      <RoomFields {...{ name, setName, max, setMax }} min={room.memberCount} />
      <label className="field">
        {t('房间公告')}
        <input
          placeholder={t('例如，周五晚八点集合，记得更新游戏')}
          maxLength={100}
          value={notice}
          onChange={(e) => announce(e.target.value)}
        />
      </label>
      <small>{t('大厅和房间内都能看到，仅对本房间成员可见。')}</small>
      {redeem && (
        <section className="party-themes">
          <h4>
            {t('小队主题')} · {room.unlocked ? t('已解锁') : t('选一个预览')}
          </h4>
          <div className="party-options">
            {(['classic', 'aurora', 'sunset'] as const).map((id) => (
              <button
                type="button"
                key={id}
                aria-pressed={theme === id}
                data-room-theme={id}
                onClick={() => select(id)}
              >
                {id === 'classic' ? t('经典') : id === 'aurora' ? t('极光海') : t('落日晚霞')}
              </button>
            ))}
          </div>
          {!room.unlocked && (
            <details open={!canApply || undefined}>
              <summary>{t('兑换小队主题')}</summary>
              <p>{t('房主兑换后，整个房间都能使用两款主题。解散房间后失效，不能转给其他房间。')}</p>
              <div className="row">
                <input
                  aria-label={t('主题兑换码')}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t('粘贴主题兑换码')}
                  value={gift}
                  maxLength={48}
                  onChange={(e) => type(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault()
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={loading || !/^[a-f0-9]{32}$/.test(normalized)}
                  onClick={() => {
                    void redeem(normalized)
                    type('')
                  }}
                >
                  {t('为本房间兑换')}
                </button>
              </div>
            </details>
          )}
          {room.unlocked && <small>{t('保存后，所有队友都能看到新主题。')}</small>}
        </section>
      )}
      <button className="btn full" disabled={loading || !name.trim() || !canApply || !changed}>
        {t('保存修改')}
      </button>
    </form>
  )
}
