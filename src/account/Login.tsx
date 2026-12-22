import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Eye, EyeOff, LoaderCircle, LockKeyhole, Mail, UserRound } from 'lucide-react'
import { type AccountClient, ServiceError, type LoginServer, login, loginCode } from './account'
import { CodeField, validEmail } from './CodeField'
import { OFFICIAL } from '../network/directory'
import { selectedTestSite } from './accountSite'
import { t } from '../i18n'
import { Modal, type Notice } from '../shared'

type Mode = 'login' | 'register' | 'reset'

export function Login({
  center,
  invitedCenter,
  accept,
  close,
  notice,
  embedded = false,
  onEditing,
}: {
  center: string
  invitedCenter?: string
  accept: (client: AccountClient) => void
  notice: Notice
  close: () => void
  embedded?: boolean
  onEditing?: (editing: boolean) => void
}) {
  const [mode, setMode] = useState<Mode>('login')
  const [email, update] = useState('')
  const [password, setPassword] = useState('')
  const [visible, reveal] = useState(false)
  const [confirmation, confirmPassword] = useState('')
  const [confirmationVisible, revealConfirmation] = useState(false)
  const [checked, check] = useState(false)
  const [code, setCode] = useState('')
  const [error, report] = useState('')
  const address = useRef<HTMLInputElement>(null)
  const secret = useRef<HTMLInputElement>(null)
  const repeat = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  function change(next: string) {
    report('')
    setCode(next)
  }
  function switchTo(next: Mode) {
    setMode(next)
    reveal(false)
    setPassword('')
    revealConfirmation(false)
    confirmPassword('')
    check(false)
    change('')
  }
  const [name, edit] = useState('')
  const [remember, keep] = useState(false)
  const server: LoginServer = selectedTestSite(center) ? { ipTest: center } : center
  const [sending, busy] = useState(false)
  const [controller] = useState(() => new AbortController())
  useEffect(() => () => controller.abort(), [controller])
  useLayoutEffect(() => {
    address.current?.focus({ preventScroll: true })
    address.current?.closest('dialog, .auth-pane')?.scrollTo(0, 0)
  }, [mode])
  const editing = mode !== 'login' || !!email || !!password || !!code || sending
  useLayoutEffect(() => {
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
  // Never ask for credentials for a different, undisclosed destination.
  // An invitation cannot select a new account site on the player's behalf.
  if (invitedCenter && invitedCenter !== center)
    return (
      <Modal title={t('确认邀请来源')} close={close}>
        <p>{t('这份邀请来自其他服务器。请和队友使用同一服务器后再试。')}</p>
        <div className="row actions">
          <button className="btn" onClick={close}>
            {t('取消')}
          </button>
        </div>
      </Modal>
    )
  const registering = mode === 'register'
  const resetting = mode === 'reset'
  const verify = registering || resetting
  const errorId = fieldId + '-error'
  const repeatId = fieldId + '-repeat'
  const mismatch = registering && checked && password !== confirmation
  const passwordError = error === 'invalid_password' || error === 'invalid_credentials'
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (sending) return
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
    if (!password.trim() || length < 8 || length > 128) {
      report('invalid_password')
      secret.current?.focus()
      return
    }
    if (registering && password !== confirmation) {
      report('')
      check(true)
      repeat.current?.focus()
      repeat.current?.select()
      return
    }
    reveal(false)
    revealConfirmation(false)
    report('')
    busy(true)
    try {
      const next = await login(
        server,
        email.trim(),
        registering
          ? { action: 'register', password, code, name }
          : resetting
            ? { action: 'reset', password, code }
            : { action: 'login', password },
        controller.signal,
        remember,
      )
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
      : embedded
        ? t('欢迎回来')
        : t('邮箱登录')
  const label = registering ? t('注册并登录') : resetting ? t('重设密码并登录') : t('登录')
  const back = mode !== 'login' && (
    <button type="button" className="link auth-back" onClick={() => switchTo('login')}>
      <ArrowLeft size={15} />
      {t('返回登录')}
    </button>
  )
  const form = (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={sending} className={'account-login auth-' + mode} aria-busy={sending}>
        {embedded && (
          <div className="row auth-title">
            <h1>{title}</h1>
            {back}
          </div>
        )}
        {registering ? (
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
        <label className="field">
          {t('邮箱')}
          <span className="auth-input">
            <Mail size={17} />
            <input
              ref={address}
              type="email"
              autoComplete={center !== OFFICIAL ? 'off' : 'username'}
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={254}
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
            key={JSON.stringify([center, email, mode])}
            email={email}
            label={t('邮箱验证码')}
            value={code}
            change={change}
            send={() => loginCode(server, email.trim(), resetting ? 'reset' : 'register', controller.signal)}
            blocked={sending}
            invalid={error === 'invalid_code'}
            invalidEmail={() => address.current?.focus()}
          />
        )}
        <div className="field">
          <label htmlFor={fieldId}>{t('密码')}</label>
          <div className="auth-input">
            <LockKeyhole size={17} />
            <input
              id={fieldId}
              ref={secret}
              type={visible ? 'text' : 'password'}
              required
              autoComplete={verify ? 'new-password' : center !== OFFICIAL ? 'off' : 'current-password'}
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
        {registering && (
          <div className="field">
            <label htmlFor={repeatId}>{t('确认密码')}</label>
            <div className="auth-input">
              <LockKeyhole size={17} />
              <input
                id={repeatId}
                ref={repeat}
                type={confirmationVisible ? 'text' : 'password'}
                required
                autoComplete="new-password"
                placeholder={t('再次输入密码')}
                autoCapitalize="none"
                spellCheck={false}
                value={confirmation}
                onChange={(e) => confirmPassword(e.target.value)}
                onBlur={() => {
                  if (confirmation) check(true)
                }}
                aria-invalid={mismatch || undefined}
                aria-describedby={mismatch ? repeatId + '-error' : undefined}
              />
              <button
                className="icon"
                type="button"
                aria-label={confirmationVisible ? t('隐藏确认密码') : t('显示确认密码')}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => revealConfirmation(!confirmationVisible)}
              >
                {confirmationVisible ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </div>
            {mismatch && (
              <small role="alert" id={repeatId + '-error'} className="auth-error">
                {confirmation ? t('两次输入的密码不一致。') : t('请再次输入密码。')}
              </small>
            )}
          </div>
        )}
        {registering && (
          <label className="field">
            {t('昵称（可选）')}
            <span className="auth-input">
              <UserRound size={17} />
              <input
                maxLength={20}
                autoComplete="off"
                value={name}
                onChange={(e) => edit(e.target.value)}
                placeholder={t('留空自动生成')}
              />
            </span>
          </label>
        )}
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
        {error && error !== 'invalid_code' && (
          <div className="auth-error" role="alert" id={errorId}>
            {error === 'not_found' && resetting ? t('这个邮箱尚未注册。') : new ServiceError(error).message}
            {error === 'invalid_credentials' && (
              <button type="button" className="link" onClick={() => switchTo('reset')}>
                {t('通过邮箱重设')}
              </button>
            )}
            {error === 'not_found' && resetting && (
              <button type="button" className="link" onClick={() => switchTo('register')}>
                {t('注册账号')}
              </button>
            )}
          </div>
        )}
        <div className="auth-actions">
          <button className="btn primary large" disabled={sending || (verify && code.length !== 6)}>
            {label}
            {sending ? <LoaderCircle className="spin" /> : <ArrowRight />}
          </button>
        </div>
        {!embedded && back}
      </fieldset>
    </form>
  )
  return embedded ? (
    form
  ) : (
    <Modal title={title} close={close}>
      {form}
    </Modal>
  )
}
