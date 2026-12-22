import { selectedTestSite } from '../account/accountSite'
import { t } from '../i18n'
import { useEffect, useState } from 'react'
import { LoaderCircle, ShieldCheck } from 'lucide-react'
import { numberCenter } from '../network/directory'
import { requestNumber, type NumberRequest } from './roomNumber'
import { CopyButton, Modal, err, type Notice } from '../shared'

export function numberDigits(input: string) {
  return input.trim().replace(/[\s-]/g, '')
}
export function roomNumber(input: string) {
  const digits = numberDigits(input)
  return /^[1-9]\d{8}$/.test(digits) ? digits : ''
}
function grouped(number: string) {
  return number.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')
}

export function NumberCard({ number, error, notice }: { number?: string; error?: string; notice: Notice }) {
  if (!number)
    return (
      <p className="row invite-loading" aria-live="polite">
        <LoaderCircle className="spin" />
        {error ? t('{error}。正在重试，也可以先用下方邀请。', { error: t(error) }) : t('正在获取房间号…')}
      </p>
    )
  return (
    <div className="room-number invite-ticket">
      <div className="row">
        <label>
          {t('九位房间号')}
          <input
            aria-label={t('九位房间号')}
            value={grouped(number)}
            readOnly
            onFocus={(e) => e.target.select()}
          />
        </label>
        <CopyButton text={number} label={t('复制房间号')} notice={notice} />
      </div>
      <small>{t('让队友在大厅输入房间号，双方核对校验码后再同意。')}</small>
    </div>
  )
}

function Check({ check }: { check: string }) {
  return (
    <div className="room-number check-number">
      <span className="row">
        <ShieldCheck size={16} /> {t('核对校验码')}
      </span>
      <strong data-testid="number-check">{check}</strong>
      <small>{t('和队友通个电话，确认你们看到的六位数字完全一致。')}</small>
    </div>
  )
}

export function NumberApproval({
  request,
  full,
  reply,
}: {
  request: NumberRequest
  full: boolean
  reply: (allow: boolean) => void
}) {
  // Don't let a double-click accept the next queued request in the same spot.
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), 600)
    return () => clearTimeout(timer)
  }, [])
  return (
    <Modal title={t('有人申请加入房间')} close={() => reply(false)}>
      <Check check={request.check} />
      <p>{full ? t('房间已满。') : t('同意后，对方可以凭邀请再次进房。只同意你认识的队友。')}</p>
      <div className="row actions">
        <button className="btn" onClick={() => reply(false)}>
          {t('拒绝加入')}
        </button>
        <button className="btn primary" disabled={full || !ready} onClick={() => reply(true)}>
          {t('同意加入')}
        </button>
      </div>
    </Modal>
  )
}

// Don't construct a Room, send a password or start ICE until both players
// have explicitly confirmed. The invitation stays out of URLs and storage.
export function NumberJoin({
  center,
  signalTicket,
  number,
  close,
  retry,
  join,
}: {
  center: string
  signalTicket?: (url: string) => Promise<string>
  number: string
  close: () => void
  retry: () => void
  join: (invite: string) => void
}) {
  const [check, setCheck] = useState('')
  const [node, setNode] = useState('')
  const [invite, setInvite] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    void requestNumber(
      numberCenter(center),
      number,
      (check, url) => {
        setCheck(check)
        setNode(url)
      },
      signal,
      signalTicket,
    ).then(
      ({ url, code }) => {
        if (signal.aborted) return
        setInvite(url + '#' + code)
        timer = window.setTimeout(() => {
          setInvite('')
          setError(t('核对超时，请重新申请'))
        }, 60_000)
      },
      (e) => {
        if (!signal.aborted) setError(err(e))
      },
    )
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [center, number])
  return (
    <Modal title={t('加入 {number}', { number: grouped(number) })} close={close}>
      {error ? (
        <p role="alert" className="diagnostic-error">
          {error}
        </p>
      ) : (
        <>
          {check && <Check check={check} />}
          {node && (!signalTicket || (node.startsWith('ws:') && !selectedTestSite(node))) && (
            <div className="invite-origin">
              {node.startsWith('ws:') && !selectedTestSite(node) && (
                <small className="diagnostic-error">{t('邀请服务未加密，连接信息可能被截获或篡改。')}</small>
              )}
              <small>{t('只在这次使用。进房时麦克风和游戏联机都会关闭。')}</small>
            </div>
          )}
          {invite ? (
            <p>{t('房主已同意。确认校验码一致后再连接，不一致请取消。')}</p>
          ) : (
            <p className="row" aria-live="polite">
              <LoaderCircle className="spin" />
              {check ? t('等待房主确认，最多 60 秒…') : t('正在查找房间…')}
            </p>
          )}
        </>
      )}
      <div className="row actions">
        <button className="btn" onClick={close}>
          {t('取消加入')}
        </button>
        {error ? (
          <button className="btn primary" onClick={retry}>
            {t('重新输入邀请')}
          </button>
        ) : (
          <button className="btn primary" disabled={!invite || !check} onClick={() => join(invite)}>
            {t('已核对，连接房间')}
          </button>
        )}
      </div>
    </Modal>
  )
}
