import { useEffect, useId, useRef, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { err } from './shared'
import { t } from './i18n'

export function validEmail(email: string) {
  return /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email.trim())
}

export function CodeField({
  email,
  ipTest = false,
  send,
  value,
  change,
  label,
  blocked,
  invalid,
  invalidEmail,
}: {
  email: string
  ipTest?: boolean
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
          autoComplete={ipTest ? 'off' : 'one-time-code'}
          disabled={blocked}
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
