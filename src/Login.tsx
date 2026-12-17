import { useEffect, useId, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Eye,
  EyeOff,
  LoaderCircle,
  LockKeyhole,
  Mail,
  ShieldAlert,
  ShieldCheck,
  UserRound,
} from 'lucide-react'
import {
  type AccountClient,
  ServiceError,
  accountServer,
  ipTestServer,
  type LoginServer,
  login,
  loginCode,
} from './account'
import { CodeField, validEmail } from './CodeField'
import { type Profile } from './contract'
import { isIpTestCenter, OFFICIAL } from './directory'
import { t } from './i18n'
import { Modal, ProfileField, type Notice } from './shared'

type Mode = 'login' | 'register' | 'reset' | 'guest'

function Guest({
  enter,
  back,
  notice,
}: {
  enter: (profile: Profile) => void
  back: () => void
  notice: Notice
}) {
  const [profile, set] = useState(() => ({
    name: t('玩家{n}', { n: Math.floor(1000 + Math.random() * 9000) }),
    avatar: '',
  }))
  return (
    <form
      className="guest-profile"
      onSubmit={(e) => {
        e.preventDefault()
        const name = profile.name.trim()
        if (!name || /[\u202a-\u202e\u2066-\u2069]/.test(name)) return notice(t('请填写有效昵称'))
        enter({ name, avatar: profile.avatar })
      }}
    >
      <h1>{t('匿名登录')}</h1>
      <p>{t('用昵称即可组队，房间不会保存。')}</p>
      <ProfileField
        value={profile}
        patch={(v) => set((prev) => ({ ...prev, ...v }))}
        notice={notice}
        selectName
      />
      <button className="btn primary large as-guest" disabled={!profile.name.trim()}>
        {t('进入大厅')} <ArrowRight />
      </button>
      <button type="button" className="link auth-back" onClick={back}>
        <ArrowLeft size={15} />
        {t('返回登录')}
      </button>
    </form>
  )
}

export function Login({
  center,
  invitedCenter,
  nickname = '',
  accept,
  close,
  notice,
  enterGuest,
  onEditing,
}: {
  center: string
  invitedCenter?: string
  nickname?: string
  accept: (client: AccountClient) => void
  notice: Notice
  close: () => void
  enterGuest?: (profile: Profile) => void
  onEditing?: (editing: boolean) => void
}) {
  const [mode, setMode] = useState<Mode>('login')
  const [email, update] = useState('')
  const [password, setPassword] = useState('')
  const [visible, reveal] = useState(false)
  const [code, setCode] = useState('')
  const [error, report] = useState('')
  const address = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  function change(next: string) {
    report('')
    setCode(next)
  }
  function switchTo(next: Mode) {
    setMode(next)
    reveal(false)
    setPassword('')
    change('')
  }
  const [name, edit] = useState(nickname.slice(0, 20))
  const [remember, keep] = useState(false)
  const [approvedTest, allowTest] = useState('')
  const [approved, trust] = useState(false)
  const destination = invitedCenter ?? (center.startsWith('wss:') ? center : OFFICIAL)
  const guestIp = isIpTestCenter(center) ? center : undefined
  const [host, site] = useState(new URL(!invitedCenter && guestIp ? guestIp : destination).host)
  const [privateServer, custom] = useState(destination !== OFFICIAL)
  const [sending, busy] = useState(false)
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  const testInvite = invitedCenter && isIpTestCenter(invitedCenter) ? invitedCenter : undefined
  const candidate = invitedCenter ? testInvite : privateServer ? ipTestServer(host) : guestIp
  const ipTest = candidate && approvedTest === candidate ? candidate : undefined
  const needsConsent = !ipTest && (!!testInvite || (privateServer && /^(ws|http):/i.test(host.trim())))
  const showTestAtTop = !privateServer || !!testInvite
  useEffect(() => {
    address.current?.focus({ preventScroll: true })
    address.current?.closest('dialog, .auth-pane')?.scrollTo(0, 0)
  }, [approved, ipTest, mode])
  const editing = mode !== 'login' || !!email || !!password || !!code || sending
  useEffect(() => {
    onEditing?.(editing)
    return () => onEditing?.(false)
  }, [editing, onEditing])
  useEffect(() => {
    // The fieldset is temporarily disabled while the server checks credentials.
    if (sending) return
    if (error === 'invalid_credentials') {
      secret.current?.focus()
      secret.current?.select()
    } else if (error === 'invalid_email') {
      address.current?.focus()
    }
  }, [error, sending])
  const server = (): LoginServer => {
    if (ipTest) return { ipTest }
    if (needsConsent) throw new ServiceError('tls_required')
    return invitedCenter ?? (privateServer ? accountServer(host) : OFFICIAL)
  }
  function resetLogin(test = '') {
    allowTest(test)
    keep(false)
    update('')
    edit('')
    switchTo('login')
  }
  const testSwitch = candidate && (
    <div className="ip-test-option">
      <label className="remember row">
        <input
          type="checkbox"
          aria-label={t('IP 测试模式')}
          aria-describedby="ip-test-warning"
          checked={!!ipTest}
          onChange={(e) => resetLogin(e.target.checked ? candidate : '')}
        />
        <strong>{t('IP 测试模式')}</strong>
        <b dir="ltr">{new URL(candidate).host}</b>
        {ipTest && showTestAtTop && <span>{t('未加密')}</span>}
      </label>
      <small id="ip-test-warning">
        {t('连接未加密，邮箱、验证码和消息可能被截获。仅用测试邮箱，测试数据与正式账号分开。')}
      </small>
    </div>
  )
  // An invitation may suggest a private site. Confirm its origin before
  // collecting credentials, and never change the guest's saved preferences.
  if (invitedCenter && !testInvite && invitedCenter !== center && !approved)
    return (
      <Modal title={t('确认邀请来源')} close={close}>
        <div className="login-server row">
          <ShieldCheck size={18} />
          <b dir="ltr">{host}</b>
        </div>
        <p>{t('这个房间在另一个主站。请先和队友核对上方地址。')}</p>
        <p>{t('登录信息将发送到这个主站。请勿在不同主站使用相同的密码。')}</p>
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
  if (mode === 'guest' && enterGuest)
    return <Guest enter={enterGuest} back={() => switchTo('login')} notice={notice} />

  const testing = !!ipTest || needsConsent
  const registering = mode === 'register'
  const resetting = mode === 'reset'
  const verify = registering || resetting || testing
  const errorId = fieldId + '-error'
  const passwordError = error === 'invalid_password' || error === 'invalid_credentials'
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (sending || needsConsent) return
    if (!validEmail(email)) {
      report('invalid_email')
      address.current?.focus()
      return
    }
    if (verify && code.length !== 6) {
      report('invalid_code')
      return
    }
    const length = Array.from(password).length
    if (!testing && (!password.trim() || length < 8 || length > 128)) {
      report('invalid_password')
      secret.current?.focus()
      return
    }
    reveal(false)
    report('')
    busy(true)
    try {
      const next = await login(
        server(),
        email.trim(),
        ipTest
          ? { action: 'ipTest', code, name }
          : registering
            ? { action: 'register', password, code, name }
            : resetting
              ? { action: 'reset', password, code }
              : { action: 'login', password },
        controller.signal,
        !ipTest && remember,
      )
      if (controller.signal.aborted) {
        void next.signOut().catch(() => {})
        return
      }
      const saved = await next
        .remember(!ipTest && remember, center, controller.signal)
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
      const reason = error instanceof ServiceError ? error.code : 'unavailable'
      report(!verify && reason === 'invalid_code' ? 'invalid_response' : reason)
    } finally {
      busy(false)
    }
  }
  const title = registering
    ? t('注册账号')
    : resetting
      ? t('重设密码')
      : testing
        ? t('IP 测试模式')
        : enterGuest
          ? t('欢迎回来')
          : t('邮箱登录')
  const label = testing
    ? t('登录并进入大厅')
    : registering
      ? t('注册并登录')
      : resetting
        ? t('重设密码并登录')
        : t('登录')
  const serverLabel = (
    <span className={'login-server row' + (testing ? ' ip-test-alert' : '')}>
      {testing ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
      <b dir="ltr">{ipTest ? new URL(ipTest).host : privateServer ? host : new URL(OFFICIAL).host}</b>
      {ipTest && <span>{t('未加密')}</span>}
    </span>
  )
  const back = mode !== 'login' && (
    <button type="button" className="link auth-back" onClick={() => switchTo('login')}>
      <ArrowLeft size={15} />
      {t('返回登录')}
    </button>
  )
  const form = (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={sending} className={'account-login auth-' + mode} aria-busy={sending}>
        {enterGuest && (
          <div className="row auth-title">
            <h1>{title}</h1>
            {back}
          </div>
        )}
        {testing ? (
          testInvite && !ipTest && <p>{t('这是测试房间。请先和队友核对地址，再开启 IP 测试模式。')}</p>
        ) : registering ? (
          <p className="registration-note">{t('验证一次邮箱，下次用密码登录。')}</p>
        ) : resetting ? (
          <p>{t('以前用验证码登录？在这里设置密码。重设后，其他设备将退出登录。')}</p>
        ) : (
          <div className="auth-register-link">
            {t('还没有账号？')}
            <button type="button" className="link" onClick={() => switchTo('register')}>
              {t('注册账号')}
            </button>
          </div>
        )}
        {privateServer && !(showTestAtTop && testing) && serverLabel}
        {showTestAtTop && testSwitch}
        <label className="field">
          {t('邮箱')}
          <span className="auth-input">
            <Mail size={17} />
            <input
              ref={address}
              type="email"
              autoComplete={privateServer || ipTest ? 'off' : 'username'}
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={254}
              disabled={needsConsent}
              placeholder="name@example.com"
              aria-invalid={error === 'invalid_email' || undefined}
              aria-describedby={error === 'invalid_email' ? errorId : undefined}
              value={email}
              onChange={(e) => {
                update(e.target.value)
                change('')
              }}
            />
          </span>
        </label>
        {verify && (
          <CodeField
            key={JSON.stringify([host, privateServer, email, ipTest, mode])}
            ipTest={!!ipTest}
            email={email}
            label={t('邮箱验证码')}
            value={code}
            change={change}
            send={() =>
              loginCode(
                server(),
                email.trim(),
                testing ? 'login' : resetting ? 'reset' : 'register',
                controller.signal,
              )
            }
            blocked={sending || needsConsent}
            invalid={error === 'invalid_code'}
            invalidEmail={() => address.current?.focus()}
          />
        )}
        {!testing && (
          <div className="field">
            <label htmlFor={fieldId}>{t('密码')}</label>
            <div className="auth-input">
              <LockKeyhole size={17} />
              <input
                id={fieldId}
                ref={secret}
                type={visible ? 'text' : 'password'}
                required
                autoComplete={verify ? 'new-password' : privateServer ? 'off' : 'current-password'}
                placeholder={verify ? t('8 到 128 个字符') : t('请输入密码')}
                autoCapitalize="none"
                spellCheck={false}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  if (error !== 'invalid_code') report('')
                }}
                aria-invalid={passwordError || undefined}
                aria-describedby={passwordError ? errorId : undefined}
              />
              <button
                className="icon"
                type="button"
                aria-label={visible ? t('隐藏密码') : t('显示密码')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => reveal(!visible)}
              >
                {visible ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
          </div>
        )}
        {(registering || testing) && (
          <label className="field">
            {t('昵称（可选）')}
            <span className="auth-input">
              <UserRound size={17} />
              <input
                maxLength={20}
                autoComplete="off"
                disabled={needsConsent}
                value={name}
                onChange={(e) => edit(e.target.value)}
                placeholder={testing ? t('已有账号会沿用原昵称') : t('留空自动生成')}
              />
            </span>
          </label>
        )}
        {testing ? (
          ipTest && (
            <small className="ip-code-note">
              {t('只填标有 [IP TEST] 的邮件验证码。退出后需重新开启测试模式。')}
            </small>
          )
        ) : (
          <>
            <div className="row auth-options">
              <label className="remember row">
                <input type="checkbox" checked={remember} onChange={(e) => keep(e.target.checked)} />
                {t('保持登录 30 天')}
              </label>
              {!verify && (
                <button type="button" className="link" onClick={() => switchTo('reset')}>
                  {t('忘记密码？')}
                </button>
              )}
            </div>
            {remember && <small className="auth-warning">{t('仅在私人电脑上勾选。')}</small>}
          </>
        )}
        {error && error !== 'invalid_code' && (
          <div className="auth-error" role="alert" id={errorId}>
            {error === 'not_found' && resetting ? t('这个邮箱尚未注册。') : new ServiceError(error).message}
            {error === 'invalid_credentials' && (
              <button type="button" className="link" onClick={() => switchTo('reset')}>
                {t('首次设置密码')}
              </button>
            )}
            {error === 'not_found' && resetting && (
              <button type="button" className="link" onClick={() => switchTo('register')}>
                {t('注册账号')}
              </button>
            )}
          </div>
        )}
        <div className={testing ? 'auth-actions test-actions' : 'auth-actions'}>
          <button
            className="btn primary large"
            disabled={sending || needsConsent || (verify && code.length !== 6)}
          >
            {label}
            {sending ? <LoaderCircle className="spin" /> : <ArrowRight />}
          </button>
          {enterGuest && mode === 'login' && (
            <button type="button" className="btn large guest-start" onClick={() => switchTo('guest')}>
              <UserRound size={17} />
              {t('匿名登录')}
            </button>
          )}
        </div>
        {!enterGuest && back}
        {!invitedCenter && mode === 'login' && (
          <details className="account-host" open={privateServer}>
            <summary>
              {!privateServer && !ipTest && serverLabel}
              <span>{privateServer ? t('私人主站') : t('使用其他主站')}</span>
            </summary>
            <label className="remember row">
              <input
                type="checkbox"
                checked={privateServer}
                onChange={(e) => {
                  custom(e.target.checked)
                  resetLogin()
                }}
              />
              {t('登录自己部署的主站')}
            </label>
            {privateServer && (
              <>
                <label className="field">
                  {t('主站域名或 IP')}
                  <input
                    autoComplete="off"
                    placeholder="play.example.com"
                    value={host}
                    onChange={(e) => {
                      site(e.target.value)
                      resetLogin()
                    }}
                    maxLength={290}
                  />
                </label>
                {testSwitch ||
                  (needsConsent ? (
                    <small role="alert">{t('测试模式需要公网 IP 和端口。使用域名时请开启加密连接。')}</small>
                  ) : (
                    <small>{t('登录信息将发送到这个主站。请勿在不同主站使用相同的密码。')}</small>
                  ))}
              </>
            )}
          </details>
        )}
      </fieldset>
    </form>
  )
  return enterGuest ? (
    form
  ) : (
    <Modal title={title} close={close}>
      {form}
    </Modal>
  )
}
