import { useEffect, useRef, useState } from 'react'
import { Check, Globe2, LogOut, Monitor, ShieldAlert, ShieldCheck } from 'lucide-react'
import { AccountClient, type Account, type Device, type CodePurpose } from './account'
import { CodeField } from './CodeField'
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

type Common = { notice: Notice; close: () => void }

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
              {client.ipTest ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}{' '}
              {new URL(client.center).host}
              {client.ipTest && ' · ' + t('IP 测试模式')}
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
              ipTest={client.ipTest}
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
                  ipTest={client.ipTest}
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
