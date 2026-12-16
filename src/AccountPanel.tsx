import { useEffect, useId, useRef, useState } from 'react'
import { ArrowRight, Check, Globe2, LoaderCircle, LogOut, Mail, Monitor, ShieldCheck } from 'lucide-react'
import {
  AccountClient,
  ServiceError,
  accountServer,
  login,
  loginCode,
  type Account,
  type Device,
  type CodePurpose,
} from './account'
import { OFFICIAL } from './directory'
import { languagePreference, locale, setLanguage, t, type Preference } from './i18n'
import { Avatar, CopyButton, Modal, err, type Notice } from './shared'

export function Language({ compact = false }: { compact?: boolean }) {
  return (
    <label className={compact ? 'lang-compact row' : 'field'}>
      {compact ? <Globe2 size={15} /> : t('界面语言')}
      <select
        aria-label="Language / 语言"
        value={languagePreference()}
        onChange={(e) => setLanguage(e.target.value as Preference)}
      >
        <option value="auto">{t('跟随系统')}</option>
        <option value="zh-CN">简体中文</option>
        <option value="en">English</option>
      </select>
    </label>
  )
}

function validEmail(email: string) {
  return /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email.trim())
}

function CodeField({
  email,
  send,
  value,
  change,
  label,
  blocked,
  invalid,
  invalidEmail,
}: {
  email: string
  send: () => Promise<unknown>
  value: string
  change: (v: string) => void
  label: string
  blocked?: boolean
  invalid?: boolean
  invalidEmail?: () => void
}) {
  const id = useId()
  const [result, show] = useState<'sent' | { error: string }>()
  const [sending, busy] = useState(false)
  const [until, wait] = useState(0)
  const [now, tick] = useState(Date.now)
  const focus = useRef<HTMLInputElement>(null)
  const edits = useRef(0)
  useEffect(() => {
    // The form temporarily disables every field while the server checks the
    // code. Wait for re-enabling before selecting the rejected digits.
    if (invalid && !blocked) {
      focus.current?.focus()
      focus.current?.select()
    }
  }, [invalid, blocked])
  const remaining = Math.max(0, Math.ceil((until - now) / 1000))
  useEffect(() => {
    if (!until) return
    const timer = setInterval(() => {
      tick(Date.now())
      if (Date.now() >= until) clearInterval(timer)
    }, 500)
    return () => clearInterval(timer)
  }, [until])
  async function request() {
    if (sending || remaining || blocked) return
    if (!validEmail(email)) {
      show({ error: t('请检查邮箱地址。') })
      invalidEmail?.()
      return
    }
    // Mail can reach the player before this request completes. Focus now,
    // then only clear the previous code if nobody entered a new one.
    const start = edits.current
    focus.current?.focus()
    focus.current?.select()
    show(undefined)
    busy(true)
    try {
      await send()
      if (!focus.current) return
      if (start === edits.current) change('')
      show('sent')
      tick(Date.now())
      wait(Date.now() + 60_000)
    } catch (e) {
      if (focus.current) show({ error: err(e) })
    } finally {
      busy(false)
    }
  }
  const sendError = result !== 'sent' && result?.error
  const error = sendError || (invalid && !blocked ? t('验证码不正确或已过期，请检查后重试。') : '')
  const feedback = error || (result === 'sent' && remaining ? t('验证码已发送，5 分钟内有效。') : '')
  return (
    <div className="field">
      <div className="row code-label">
        <label htmlFor={id}>{label}</label>
        {feedback && (
          <small id={id + '-feedback'} role={error ? 'alert' : 'status'}>
            {feedback}
          </small>
        )}
      </div>
      <div className="row code-input">
        <input
          type="text"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          id={id}
          ref={focus}
          placeholder={t('6 位验证码')}
          aria-invalid={invalid || undefined}
          aria-describedby={feedback ? id + '-feedback' : undefined}
          maxLength={6}
          pattern="[0-9]{6}"
          value={value}
          onChange={(e) => {
            edits.current++
            show(undefined)
            change(e.target.value.replace(/\D/g, '').slice(0, 6))
          }}
        />
        <button
          className="btn"
          type="button"
          disabled={!email.trim() || sending || !!remaining || blocked}
          onClick={request}
        >
          {sending ? (
            <LoaderCircle className="spin" />
          ) : remaining ? (
            t('{n} 秒后重发', { n: remaining })
          ) : until ? (
            t('重新发送')
          ) : (
            t('获取验证码')
          )}
        </button>
      </div>
    </div>
  )
}

type Common = { notice: Notice; close: () => void }

export function Login({
  center,
  invitedCenter,
  nickname,
  accept,
  close,
  notice,
}: Common & {
  center: string
  invitedCenter?: string
  nickname: string
  accept: (client: AccountClient) => void
}) {
  const [email, update] = useState('')
  const [code, setCode] = useState('')
  const [invalid, reject] = useState(false)
  const address = useRef<HTMLInputElement>(null)
  function change(next: string) {
    reject(false)
    setCode(next)
  }
  const [name, edit] = useState(nickname.slice(0, 20))
  const [remember, keep] = useState(false)
  const [approved, trust] = useState(false)
  // The native dialog initially focuses its first button when showModal
  // runs, before the email field can receive normal keyboard input.
  useEffect(() => {
    address.current?.focus()
  }, [approved])
  const destination = invitedCenter ?? (center.startsWith('wss:') ? center : OFFICIAL)
  const [host, site] = useState(new URL(destination).host)
  const [privateServer, custom] = useState(destination !== OFFICIAL)
  const [sending, busy] = useState(false)
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  const server = () => invitedCenter ?? (privateServer ? accountServer(host) : OFFICIAL)
  // An invitation may suggest a private site. Confirm its origin before
  // collecting credentials, and never change the guest's saved preferences.
  if (invitedCenter && invitedCenter !== center && !approved)
    return (
      <Modal title={t('确认邀请来源')} close={close}>
        <div className="login-server row">
          <ShieldCheck size={18} />
          <b dir="ltr">{host}</b>
        </div>
        <p>{t('这个房间在另一个主站。请先和队友核对上方地址。')}</p>
        <p>{t('继续后，邮箱和验证码只会发送到这个主站，原来的账号和房间不会转过去。')}</p>
        <div className="row actions">
          <button className="btn" onClick={close}>
            {t('取消')}
          </button>
          <button className="btn primary" onClick={() => trust(true)}>
            {t('地址正确，继续登录')}
            <ArrowRight />
          </button>
        </div>
      </Modal>
    )
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (sending) return
    busy(true)
    try {
      const next = await login(server(), email.trim(), code, name, controller.signal, remember)
      if (controller.signal.aborted) {
        void next.signOut().catch(() => {})
        return
      }
      const saved = await next
        .remember(remember, center, controller.signal)
        .then(() => true)
        .catch(() => false)
      if (controller.signal.aborted) {
        void next.signOut().catch(() => {})
        return
      }
      accept(next)
      if (!saved) notice(t('本机无法记住登录，下次请重新验证。'))
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof ServiceError && error.code === 'invalid_code') reject(true)
      else notice(err(error))
    } finally {
      busy(false)
    }
  }
  return (
    <Modal title={t('邮箱登录')} close={close}>
      <form onSubmit={submit}>
        <fieldset disabled={sending} className="account-login">
          <p>{t('登录后可以保存房间、添加好友，换台电脑也能继续玩。首次验证会自动创建账号。')}</p>
          <div className="login-server row">
            <ShieldCheck size={15} />
            <b dir="ltr">{privateServer ? host : new URL(OFFICIAL).host}</b>
          </div>
          <label className="field">
            {t('邮箱地址')}
            <input
              ref={address}
              type="email"
              autoComplete="email"
              required
              maxLength={254}
              disabled={sending}
              placeholder="name@example.com"
              value={email}
              onChange={(e) => {
                update(e.target.value)
                change('')
              }}
            />
          </label>
          <CodeField
            key={JSON.stringify([host, privateServer, email])}
            email={email}
            label={t('邮箱验证码')}
            value={code}
            change={change}
            send={() => loginCode(server(), email.trim(), controller.signal)}
            blocked={sending}
            invalid={invalid}
            invalidEmail={() => address.current?.focus()}
          />
          <label className="field">
            {t('首次使用的昵称（可选）')}
            <input
              maxLength={20}
              value={name}
              onChange={(e) => edit(e.target.value)}
              placeholder={t('已有账号会沿用原昵称')}
            />
          </label>
          <label className="remember row">
            <input type="checkbox" checked={remember} onChange={(e) => keep(e.target.checked)} />
            {t('保持登录 30 天，公共电脑请勿勾选')}
          </label>
          {!remember && <small className="temp-login">{t('关闭客户端后退出，临时登录最长 24 小时。')}</small>}
          <button
            className="btn primary full large"
            disabled={sending || code.length !== 6 || !validEmail(email)}
          >
            {sending ? <LoaderCircle className="spin" /> : <Mail />}
            {t('登录并进入大厅')}
            <ArrowRight />
          </button>
          {!invitedCenter && (
            <details className="account-host" open={privateServer}>
              <summary>{privateServer ? t('私人主站') : t('使用其他主站')}</summary>
              <label className="remember row">
                <input
                  type="checkbox"
                  checked={privateServer}
                  onChange={(e) => {
                    custom(e.target.checked)
                    change('')
                  }}
                />
                {t('登录自己部署的主站')}
              </label>
              {privateServer && (
                <>
                  <label className="field">
                    {t('主站域名')}
                    <input
                      autoComplete="off"
                      placeholder="play.example.com"
                      value={host}
                      onChange={(e) => {
                        site(e.target.value)
                        change('')
                      }}
                      maxLength={290}
                    />
                  </label>
                  <small>
                    {t('邮箱和验证码会发送至此主站。仅使用可信的站点，账号和房间在不同主站之间独立。')}
                  </small>
                </>
              )}
            </details>
          )}
        </fieldset>
      </form>
    </Modal>
  )
}

export function ManageAccount({
  client,
  avatar,
  notice,
  close,
  logOut,
  updated,
}: Common & {
  client: AccountClient
  avatar: string
  logOut: (deleted?: boolean) => void
  updated: () => void
}) {
  const [devices, list] = useState<Device[]>()
  const [active, tab] = useState<'profile' | 'change' | 'delete'>('profile')
  const [code, change] = useState('')
  const [newCode, verify] = useState('')
  const [email, update] = useState('')
  const [sending, busy] = useState(false)
  const [confirmed, confirm] = useState(false)
  const { user } = client
  const activeView = useRef(true)
  useEffect(
    () => () => {
      activeView.current = false
    },
    [],
  )
  async function act(task: () => Promise<void>) {
    if (sending) return
    busy(true)
    try {
      await task()
    } catch (error) {
      if (activeView.current) notice(err(error))
    } finally {
      busy(false)
    }
  }
  useEffect(() => {
    if (active !== 'profile') return
    let alive = true
    void client
      .call<{ sessions: Device[] }>('account/sessions')
      .then(({ sessions }) => {
        if (alive) list(sessions)
      })
      .catch((error) => {
        if (alive) notice(err(error))
      })
    return () => {
      alive = false
    }
  }, [active, client])
  function back() {
    tab('profile')
    change('')
    verify('')
    update('')
    confirm(false)
  }
  const send = (purpose: CodePurpose) => () => client.code(purpose, purpose === 'new' ? email : user.email)
  return (
    <Modal
      title={active === 'profile' ? t('账号与安全') : active === 'change' ? t('更换邮箱') : t('注销账号')}
      close={() => {
        if (!sending) close()
      }}
    >
      <div className="account-header row">
        <Avatar user={{ ...user, avatar }} size={46} />
        <div className="grow">
          <b>{user.name}</b>
          <small>{user.email}</small>
        </div>
      </div>
      {active === 'profile' ? (
        <>
          <div className="id-card">
            <small>{t('玩家 ID')}</small>
            <div className="row">
              <code className="grow">{user.id}</code>
              <CopyButton text={user.id} notice={notice} />
            </div>
            <small>
              <ShieldCheck size={14} /> {new URL(client.center).host}
            </small>
          </div>
          <h4>{t('已登录设备')}</h4>
          {devices?.map((d) => (
            <div className="account-device row" key={d.id}>
              <Monitor />
              <div className="grow">
                <b>{d.device}</b>
                <small>{new Date(d.createdAt).toLocaleString(locale())}</small>
              </div>
              {d.current ? (
                <small className="green">{t('当前设备')}</small>
              ) : (
                <button
                  className="link"
                  disabled={sending}
                  onClick={() =>
                    void act(async () => {
                      await client.call('account/revoke', { id: d.id })
                      if (!activeView.current) return
                      list(devices.filter((x) => x.id !== d.id))
                      notice(t('已退出该设备'))
                    })
                  }
                >
                  {t('退出设备')}
                </button>
              )}
            </div>
          ))}
          <div className="row actions">
            <button className="link danger" disabled={sending} onClick={() => tab('delete')}>
              {t('注销账号')}
            </button>
            <div className="grow" />
            <button className="btn" disabled={sending} onClick={() => tab('change')}>
              {t('更换邮箱')}
            </button>
            <button className="btn" disabled={sending} onClick={() => logOut()}>
              <LogOut />
              {t('退出登录')}
            </button>
          </div>
        </>
      ) : (
        <form
          key={active}
          onSubmit={(e) => {
            e.preventDefault()
            void act(async () => {
              if (active === 'delete') {
                if (!confirmed) return
                await client.call('account/delete', { code })
                logOut(true)
              } else {
                const res = await client.call<{ user: Account }>('account/email', {
                  email,
                  oldCode: code,
                  newCode,
                })
                client.user.email = res.user.email
                if (!activeView.current) return
                updated()
                back()
                notice(t('邮箱已更新，其他设备已退出。'))
              }
            })
          }}
        >
          <fieldset disabled={sending} className="account-login">
            <p>
              {active === 'delete'
                ? t('注销会永久删除你的账号、好友关系和你创建的房间。想保留房间，请先转让房主。')
                : t('请分别验证原邮箱和新邮箱。更换成功后，其他设备会退出登录。')}
            </p>
            <CodeField
              email={user.email}
              send={send(active)}
              value={code}
              change={change}
              label={t('当前邮箱验证码')}
            />
            {active === 'change' ? (
              <>
                <label className="field">
                  {t('新邮箱')}
                  <input
                    type="email"
                    required
                    value={email}
                    maxLength={254}
                    onChange={(e) => {
                      update(e.target.value)
                      verify('')
                    }}
                  />
                </label>
                <CodeField
                  key={email}
                  email={email}
                  send={send('new')}
                  value={newCode}
                  change={verify}
                  label={t('新邮箱验证码')}
                />
              </>
            ) : (
              <label className="remember row">
                <input
                  required
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => confirm(e.target.checked)}
                />
                {t('我了解此操作无法撤销')}
              </label>
            )}
            <div className="row actions">
              <button className="btn" disabled={sending} type="button" onClick={back}>
                {t('返回')}
              </button>
              <button
                className={active === 'change' ? 'btn primary' : 'btn danger'}
                disabled={
                  sending || code.length !== 6 || (active === 'change' ? newCode.length !== 6 : !confirmed)
                }
              >
                {active === 'change' ? t('确认更换') : t('永久注销')}
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </Modal>
  )
}
