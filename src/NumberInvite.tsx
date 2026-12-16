import { useEffect, useState } from 'react'
import { LoaderCircle, ShieldCheck } from 'lucide-react'
import { numberCenter } from './directory'
import { requestNumber, type NumberRequest } from './roomNumber'
import { CopyButton, Modal, err, type Notice } from './shared'

export function roomNumber(input: string) {
  const digits = input.trim().replace(/[\s-]/g, '')
  return /^[1-9]\d{8}$/.test(digits) ? digits : ''
}
function grouped(number: string) {
  return number.replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3')
}

export function NumberCard({ number, error, notice }: { number?: string; error?: string; notice: Notice }) {
  if (!number) return <p aria-live="polite">{error ? error + '，稍后自动重试。' : '正在获取九位房间号…'}</p>
  return (
    <div className="room-number">
      <div className="row">
        <label>
          九位房间号
          <input
            aria-label="九位房间号"
            value={grouped(number)}
            readOnly
            onFocus={(e) => e.target.select()}
          />
        </label>
        <CopyButton text={number} label="复制房间号" notice={notice} />
      </div>
      <small>队友在大厅输入号码后，核对六位校验码并批准申请。撤销邀请会更换号码。</small>
    </div>
  )
}

function Check({ check }: { check: string }) {
  return (
    <div className="room-number check-number">
      <span className="row">
        <ShieldCheck size={16} /> 本次校验码
      </span>
      <strong data-testid="number-check">{check}</strong>
      <small>用电话或其他可信方式核对，双方的六位数字应完全相同。</small>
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
    <Modal title="有人申请通过房间号加入" close={() => reply(false)}>
      <Check check={request.check} />
      <p>{full ? '房间已满。' : '同意后，对方会获得可重复使用的邀请。请核对校验码，只批准认识的队友。'}</p>
      <div className="row actions">
        <button className="btn" onClick={() => reply(false)}>
          拒绝加入
        </button>
        <button className="btn primary" disabled={full || !ready} onClick={() => reply(true)}>
          同意加入
        </button>
      </div>
    </Modal>
  )
}

// Don't construct a Room, send a password or start ICE until both players
// have explicitly confirmed. The invitation stays out of URLs and storage.
export function NumberJoin({
  center,
  number,
  close,
  retry,
  join,
}: {
  center: string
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
    ).then(
      ({ url, code }) => {
        if (signal.aborted) return
        setInvite(url + '#' + code)
        timer = window.setTimeout(() => {
          setInvite('')
          setError('核对超时，请重新申请')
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
    <Modal title={'加入 ' + grouped(number)} close={close}>
      {error ? (
        <p role="alert" className="diagnostic-error">
          {error}
        </p>
      ) : (
        <>
          {check && <Check check={check} />}
          {node && (
            <div className="invite-origin">
              本次信令服务<b dir="ltr">{new URL(node).host}</b>
              {node.startsWith('ws:') && (
                <small className="diagnostic-error">信令使用明文 WS。请核对校验码。</small>
              )}
              <small>不会更改常用节点。加入时麦克风和游戏联机均关闭。</small>
            </div>
          )}
          {invite ? (
            <p>房主已同意。确认校验码一致后再连接，不一致请取消。</p>
          ) : (
            <p className="row" aria-live="polite">
              <LoaderCircle className="spin" />
              {check ? '等待房主确认，最多 60 秒…' : '正在联系房间号服务…'}
            </p>
          )}
        </>
      )}
      <div className="row actions">
        <button className="btn" onClick={close}>
          取消加入
        </button>
        {error ? (
          <button className="btn primary" onClick={retry}>
            重新输入邀请
          </button>
        ) : (
          <button className="btn primary" disabled={!invite || !check} onClick={() => join(invite)}>
            已核对，连接房间
          </button>
        )}
      </div>
    </Modal>
  )
}
