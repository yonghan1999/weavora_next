import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Check,
  ChevronRight,
  Crown,
  DoorOpen,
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
  type Friend,
  type Membership,
  parseRoomInvite,
  roleName,
  type RoomDetails,
  type SavedRoom,
  roomInvite,
  type User,
} from './account'
import { locale, t } from './i18n'
import { needsInviteCode, roomTag } from './inviteCode'
import { Code, Scan } from './invitations'
import { Avatar, CopyButton, err, Modal, type Notice } from './shared'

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
  const [name, setName] = useState(t('{name}的房间', { name: client.user.name }))
  const [max, setMax] = useState(12)
  const [busy, setBusy] = useState(false)
  return (
    <Modal title={t('创建房间')} close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!name.trim() || busy) return
          setBusy(true)
          try {
            const { room } = await client.call<{ room: SavedRoom }>('rooms/create', {
              name: name.trim(),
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
          <RoomFields {...{ name, setName, max, setMax }} />
        </fieldset>
        <div className="room-about">
          <Shield size={18} />
          <div>
            <b>{t('房间会一直保留')}</b>
            <p>{t('你和管理员可以邀请、审核新队友。已加入的队友随时能进房，不用等你上线。')}</p>
          </div>
        </div>
        <RoomPrivacy />
        <button className="btn primary full large" disabled={!name.trim() || busy}>
          {busy ? <LoaderCircle className="spin" /> : <Plus />}
          {t('创建并进入')}
        </button>
      </form>
    </Modal>
  )
}

function RoomPrivacy() {
  return (
    <p className="club-consent">
      {t(
        '进房时麦克风和游戏联机均关闭。仅与信任的朋友组队，队友可以看到你的网络地址，也可能借用少量带宽协助连接。',
      )}
    </p>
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
        {t('房间名称')}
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
          {Array.from({ length: 11 }, (_, i) => i + 2).map((n) => (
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
  const [pending, wait] = useState('')
  const [busy, setBusy] = useState(false)
  const link = parseRoomInvite(text)
  const wrong = link && link.center !== client.center
  const invalid = !link && (text.includes('#room=') || text.trim().startsWith(roomTag))
  useEffect(() => {
    if (!pending) return
    let alive = true
    const timer = setInterval(() => {
      void client
        .rooms()
        .then(({ rooms, pending: requests }) => {
          if (!alive || requests.some((r) => r.id === pending)) return
          alive = false
          refresh()
          close()
          // Approval does not itself disclose a new peer's IP or start media.
          notice(
            rooms.some((room) => room.id === pending)
              ? t('申请已通过，从「我的房间」就能进入。')
              : t('这次申请已结束。如需加入，请联系房主。'),
          )
        })
        .catch(() => {})
    }, 4000)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [pending, client])
  if (scanning)
    return (
      <Scan
        close={() => scan(false)}
        notice={notice}
        done={(value) => {
          set(value)
          scan(false)
        }}
      />
    )
  return (
    <Modal title={t('加入房间')} close={close}>
      {pending ? (
        <div className="club-confirm">
          <Check size={32} />
          <h3>{t('已提交申请')}</h3>
          <p>{t('房主或管理员同意后，房间会出现在「我的房间」。你可以先去做别的事。')}</p>
          <button className="btn full primary" onClick={close}>
            {t('回到大厅')}
          </button>
        </div>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            if (busy || !text.trim() || wrong || invalid) return
            if (!link) return quick(text)
            setBusy(true)
            try {
              const { roomId, status } = await client.call<{ roomId: string; status: string }>('rooms/join', {
                invite: link.invite,
              })
              refresh()
              if (!active.current) return
              if (status === 'member') {
                const { room } = await client.details(roomId)
                if (!active.current) return
                close()
                enter(room)
              } else wait(roomId)
            } catch (e) {
              if (active.current) notice(err(e))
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
              rows={3}
              autoFocus
              placeholder={t('粘贴好友发来的邀请，或输入九位房间号')}
              required
              value={text}
              maxLength={64000}
              onChange={(e) => set(e.target.value)}
            />
          </div>
          {link && (
            <div className="invite-origin">
              <small>{t('邀请来自')}</small>
              <b dir="ltr">{new URL(link.center).host}</b>
            </div>
          )}
          {wrong ? (
            <p role="alert">
              {t('这份邀请来自其他主站。请核对地址和端口后，退出当前账号并在对应主站登录。')}
            </p>
          ) : invalid ? (
            <p role="alert">{t('链接不完整，请让队友重新复制邀请。')}</p>
          ) : link ? (
            <p>{t('房主或管理员需要先同意你的申请。如果你已经是成员，可以直接进入。')}</p>
          ) : (
            <p>{t('好友发来的房间邀请和临时组队邀请都可以粘贴到这里。')}</p>
          )}
          {link && !wrong && <RoomPrivacy />}
          <button className="btn primary full" disabled={!text.trim() || busy || wrong || invalid}>
            {link ? t('申请加入') : t('下一步')}
            <ArrowRight />
          </button>
        </form>
      )}
    </Modal>
  )
}

export function RoomList({
  rooms,
  enter,
  manage,
  create,
}: {
  rooms: SavedRoom[]
  enter: Enter
  manage: Enter
  create: () => void
}) {
  if (!rooms.length)
    return (
      <div className="club-empty">
        <span>
          <Users size={28} />
        </span>
        <h3>{t('给小队留个位置')}</h3>
        <p>{t('创建或加入一个房间，下次打开织界就能看到它。')}</p>
        <button className="btn" onClick={create}>
          <Plus />
          {t('新建第一个房间')}
        </button>
      </div>
    )
  return (
    <div className="club-list">
      {rooms.map((room) => (
        <div className="club-item row" key={room.id}>
          <button className="row grow" onClick={() => enter(room)}>
            <span className="club-symbol">
              <DoorOpen size={21} />
              {room.online && <i />}
            </span>
            <span className="grow">
              <b>{room.name}</b>
              <small>
                {room.online ? <span className="green">{t('联机中')}</span> : t('随时可进')} ·{' '}
                {roleName(room.role)} · {room.memberCount}/{room.max}
              </small>
            </span>
            <ChevronRight />
          </button>
          <button
            className="icon manage"
            title={t('管理 {name}', { name: room.name })}
            onClick={() => manage(room)}
          >
            {room.pendingCount ? <b className="pill">{room.pendingCount}</b> : <Settings2 size={19} />}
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
  friends,
  onUpdate,
  finished,
}: Props & {
  roomId: string
  tab: Page
  friends: Friend[]
  onUpdate?: () => void
  finished?: () => void
}) {
  const active = useCurrentView()
  const [details, set] = useState<RoomDetails>()
  const [loading, busy] = useState(false)
  const [error, setError] = useState('')
  const [focus, select] = useState('')
  const [last, key] = useState(0)
  const [page, view] = useState<Page>(tab)
  const [prompt, ask] = useState<Task>()
  const [invite, share] = useState<{ text: string; expiresAt: number }>()
  const encoded = needsInviteCode(client.center)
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
        share({ text: roomInvite(client.center, data.invite), expiresAt: data.expiresAt })
        mark([])
        return
      }
      if (name === 'send') {
        if (!invite || !body.userId) return
        await client.call('social/send', { userId: body.userId, text: invite.text })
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
    return (
      <div className="club-person row" key={user.id}>
        <Avatar user={{ name: user.name, avatar: '' }} size={32} />
        <div className="grow">
          <b>{user.name}</b>
          <small>
            {role ? role + ' · ' : ''}
            {user.id.slice(0, 8)}
          </small>
        </div>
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
            m.role !== 'owner' && room?.online && m.id === room.hostId && t('本次联机主持人'),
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
                  onClick={() => askUser(m, 'remove', t('移出成员'), t('移出后需重新申请才能加入。'))}
                >
                  {t('移出')}
                </button>
                <button
                  className="btn danger"
                  onClick={() => askUser(m, 'ban', t('封禁成员'), t('封禁后不能再申请加入这个房间。'))}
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
                  <p>
                    {encoded
                      ? t('请队友在织界里粘贴邀请码或扫码。邀请码 24 小时内有效，重新生成后旧码失效。')
                      : t(
                          '邀请链接 24 小时内有效。新队友申请后，在成员列表里确认。重新生成后，旧链接会失效。',
                        )}
                  </p>
                  {client.ipTest && (
                    <p className="gold">{t('请让队友在织界里粘贴完整邀请，使用同一 IP 测试主站登录。')}</p>
                  )}
                  {invite && (
                    <>
                      {encoded ? (
                        <>
                          <Code label={t('房间邀请码')} text={invite.text} notice={notice} />
                          <small>{t('邀请码只隐藏地址，接收者可以解码查看。')}</small>
                        </>
                      ) : (
                        <div className="row">
                          <input
                            aria-label={t('房间邀请链接')}
                            readOnly
                            value={invite.text}
                            onFocus={(e) => e.target.select()}
                          />
                          <CopyButton label={t('复制链接')} text={invite.text} notice={notice} />
                        </div>
                      )}
                      <p>
                        {t('有效期至')} {new Date(invite.expiresAt).toLocaleString(locale())}
                      </p>
                      {friends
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
                    {encoded
                      ? invite
                        ? t('重新生成邀请码')
                        : t('生成邀请码')
                      : invite
                        ? t('重新生成链接')
                        : t('生成邀请链接')}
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
                    <ManageFields room={room} loading={loading} save={(body) => action('update', body)} />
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
                              description: t('此房间将从你的列表移除。想回来时需要重新申请。'),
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
}: {
  room: SavedRoom
  loading: boolean
  save: (data: { name: string; max: number }) => Promise<void>
}) {
  const [name, setName] = useState(room.name)
  const [max, setMax] = useState(room.max)
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        void save({ name, max })
      }}
    >
      <RoomFields {...{ name, setName, max, setMax }} min={room.memberCount} />
      <button
        className="btn full"
        disabled={loading || !name.trim() || (name === room.name && max === room.max)}
      >
        {t('保存修改')}
      </button>
    </form>
  )
}
