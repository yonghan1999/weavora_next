import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  FilePlus2,
  Paperclip,
  Pause,
  Play,
  Send,
  X,
} from 'lucide-react'
import type { RoomEngine } from '../contract'
import { callNames } from '../playerNames'
import { eligibleSize } from './fileAssist'
import { canChooseFile } from './fileStorage'
import { chatFileLimit } from './fileName'
import type { FileTransfer } from './fileTransfers'
import { err, Modal, type Notice } from '../shared'
import { locale, t } from '../i18n'
import './filePanel.css'

type Props = { room: RoomEngine; notice: Notice }

const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
function size(bytes: number) {
  const total = bytes
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  const rounded = Number(bytes.toFixed(2))
  // Do not tell a player their over-limit file is the size of the limit.
  if (unit === 2 && rounded === chatFileLimit / 1024 ** 2 && total > chatFileLimit)
    return total.toLocaleString(locale()) + ' B'
  return rounded + ' ' + units[unit]
}

function remaining(seconds: number) {
  if (seconds < 60) return t('约 {n} 秒', { n: Math.ceil(seconds) })
  if (seconds < 3600) return t('约 {n} 分钟', { n: Math.ceil(seconds / 60) })
  return t('约 {n} 小时', { n: Math.ceil(seconds / 360) / 10 })
}

function active(f: FileTransfer) {
  return ['queued', 'pending', 'choosing', 'transferring', 'paused', 'reconnecting'].includes(f.status)
}

export function fileRisk(room?: RoomEngine) {
  const files = room?.state.transfers ?? []
  const unsaved = files.filter((f) => f.blob && f.downloadRequestedAt === undefined)
  const ongoing = files.filter(active)
  const requested = files.filter((f) => f.blob && f.downloadRequestedAt !== undefined)
  const signature = JSON.stringify([unsaved.map((f) => f.id), ongoing.map((f) => f.id)])
  return { unsaved, ongoing, requested, signature, atRisk: !!(ongoing.length || unsaved.length) }
}

// Call transfers are ephemeral. The browser can report a download request,
// but only the player can verify that a file was actually saved.
export function CallFileWarning({ room, notice }: Props) {
  const [open, view] = useState(false)
  const { ongoing, unsaved, requested } = fileRisk(room)
  const first = unsaved[0] ?? ongoing[0] ?? requested[0]
  if (!first && !open) return null
  return (
    <div className="exitFiles">
      <div role="alert">
        {!!unsaved.length && <p>{t('还有 {n} 个文件待保存，离开后会丢失。', { n: unsaved.length })}</p>}
        {!!ongoing.length && (
          <p>{t('还有 {n} 个文件在传输或等待确认，离开会中断。', { n: ongoing.length })}</p>
        )}
        {!!requested.length && <p>{t('已请求下载，请确认文件已保存再离开。')}</p>}
      </div>
      <button type="button" className="btn" onClick={() => view(true)}>
        {unsaved.length ? t('查看并保存') : t('查看文件传输')}
      </button>
      {open &&
        createPortal(
          <Modal title={t('文件传输')} close={() => view(false)}>
            <Transfers room={room} notice={notice} first={first?.id} />
          </Modal>,
          document.querySelector('main') ?? document.body,
        )}
    </div>
  )
}

function status(f: FileTransfer) {
  const incoming = f.direction === 'receive'
  switch (f.status) {
    case 'queued':
      return t('排队中')
    case 'paused':
      return f.pausedHere ? t('已暂停') : f.budgetPaused ? t('网络拥挤，自动暂停') : t('对方已暂停')
    case 'reconnecting':
      return t('等待重连')
    case 'pending':
      return incoming ? t('等待你接收') : t('等待对方接收')
    case 'choosing':
      return t('正在选择保存位置')
    case 'transferring': {
      if (f.bytes === f.size) return t('正在校验')
      const percent = Math.floor((f.bytes / f.size) * 100)
      return t(incoming ? '接收中 {n}%' : '发送中 {n}%', { n: f.bytes && !percent ? '<1' : percent })
    }
    case 'complete':
      if (!incoming) return t('已送达')
      if (!f.blob) return t('已保存')
      return f.downloadRequestedAt === undefined ? t('待保存') : t('已请求下载')
    case 'rejected':
      return incoming ? t('已拒绝') : t('对方已拒绝')
    case 'cancelled':
      return t('已取消')
    case 'failed':
      return t('传输失败')
  }
}

function save(f: FileTransfer) {
  // The protocol validates the filename and only exposes verified bytes.
  // Download on a user gesture. Never navigate to or preview received data.
  if (f.status !== 'complete' || !f.blob || f.direction !== 'receive') return
  const a = document.createElement('a')
  const url = URL.createObjectURL(f.blob)
  try {
    a.download = f.name
    a.href = url
    document.body.append(a)
    a.click()
  } finally {
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 5000)
  }
}

function NewFile({
  room,
  close,
  files,
  pick,
}: Props & { close: () => void; files: File[]; pick: (files: File[]) => void }) {
  const s = room.state
  const peers = s.members.filter((m) => m.id !== s.me)
  const { label } = callNames(s)
  const connected = peers.filter((m) => m.status === 'connected')
  // Never silently redirect a selected file if the intended recipient leaves.
  const [target, select] = useState(connected.length === 1 ? connected[0].id : '')
  const [additional, setAdditional] = useState<string[]>([])
  const input = useRef<HTMLInputElement>(null)
  const peer = connected.find((m) => m.id === target)
  const candidates =
    peer && files.length === 1 && eligibleSize(files[0].size) && room.files.canAssist(peer.id)
      ? connected.filter((m) => m !== peer && room.files.canAssist(m.id))
      : []
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState('')
  const draft = useRef(0)
  useLayoutEffect(() => {
    setPreparing(false)
    setError('')
    // Closing the dialog or replacing a draft cancels a pending send.
    return () => {
      draft.current++
    }
  }, [room, files, target, additional])
  useLayoutEffect(() => setAdditional([]), [room, files, target])
  async function send() {
    if (!files.length || !peer || preparing) return
    const generation = draft.current
    setError('')
    try {
      if (additional.length) {
        if (additional.some((id) => !candidates.some((m) => m.id === id)))
          throw Error(t('文件连接尚未就绪，请稍后重试'))
        room.files.sendGroup([peer.id, ...additional], files[0])
        close()
        return
      }
      if (!room.canShare(peer.id)) {
        setPreparing(true)
        await room.ensureSharing(peer.id)
        if (generation !== draft.current) return
        if (
          !room.canShare(peer.id) ||
          !room.state.members.some((m) => m.id === peer.id && m.status === 'connected')
        )
          throw Error(t('文件连接尚未就绪，请稍后重试'))
      }
      room.files.sendMany(peer.id, files)
      close()
    } catch (error) {
      if (generation === draft.current) setError(err(error))
    } finally {
      if (generation === draft.current) setPreparing(false)
    }
  }
  return (
    <div className="file-compose" aria-busy={preparing}>
      <label className="field">
        {t('接收队友')}
        <select
          aria-label={t('接收队友')}
          disabled={preparing}
          value={peer?.id ?? ''}
          onChange={(e) => select(e.target.value)}
        >
          <option value="" disabled>
            {connected.length
              ? t('请选择队友')
              : peers.length
                ? t('请等待队友连接')
                : t('请先邀请队友加入房间')}
          </option>
          {peers.map((m) => (
            <option key={m.id} value={m.id} disabled={!connected.includes(m)}>
              {label(m)} · {m.ip}
              {m.status !== 'connected'
                ? t('（连接中）')
                : m.path === 'relay'
                  ? t('（发送时连接服务器）')
                  : m.path === 'turn'
                    ? t('已自动限速')
                    : ''}
            </option>
          ))}
        </select>
      </label>
      {(candidates.length > 0 || additional.length > 0) && (
        <fieldset className="file-assist" disabled={preparing}>
          <legend>{t('增加接收者（互助实验）')}</legend>
          {candidates.map((m) => (
            <label className="row" key={m.id}>
              <input
                type="checkbox"
                checked={additional.includes(m.id)}
                disabled={!additional.includes(m.id) && additional.length >= 6}
                onChange={(e) =>
                  setAdditional(
                    e.target.checked ? [...additional, m.id] : additional.filter((id) => id !== m.id),
                  )
                }
              />
              <bdi>
                {label(m)} · {m.ip}
              </bdi>
            </label>
          ))}
          {additional.some((id) => !candidates.some((m) => m.id === id)) && (
            <button className="link" onClick={() => setAdditional([])}>
              {t('队友已断开，清除额外接收者')}
            </button>
          )}
          <p>{t('按选择顺序两人一组，双方同意后可直传文件块。未加入互助的接收者仍由你发送。')}</p>
        </fieldset>
      )}
      <input
        ref={input}
        type="file"
        hidden
        multiple
        aria-label={t('选择文件')}
        onChange={(e) => {
          const batch = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (batch.length) pick(batch)
        }}
      />
      <button type="button" className="file-pick" disabled={preparing} onClick={() => input.current?.click()}>
        <FilePlus2 size={24} />
        <span className="grow">
          {files.length ? t('已选 {count} 个文件', { count: files.length }) : t('选择文件或拖到这里')}
          <small>
            {files.length
              ? size(files.reduce((sum, f) => sum + f.size, 0)) + ' · ' + t('点击更换')
              : t('支持多选，不限文件大小')}
          </small>
        </span>
      </button>
      {!!files.length && (
        <ul className="file-selection">
          {files.map((file, i) => (
            <li className="row" key={i}>
              <bdi className="grow" title={file.name}>
                {file.name}
              </bdi>
              <small>{size(file.size)}</small>
              <button
                className="icon"
                disabled={preparing}
                title={t('移除文件')}
                aria-label={t('移除 {name}', { name: file.name })}
                onClick={() => pick(files.filter((_, j) => j !== i))}
              >
                <X size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <p>{t('对方逐个同意后依次传输，语音和游戏优先。')}</p>
      {(peer?.path === 'turn' || peer?.path === 'relay') && (
        <p>{t('连接不稳定时，文件传输可能变慢。文件已加密，服务器不保存。')}</p>
      )}
      {error && <p role="alert">{error}</p>}
      <button className="btn primary full" disabled={preparing || !peer || !files.length} onClick={send}>
        <Send />
        {preparing ? t('正在连接队友…') : t('确认发送')}
      </button>
    </div>
  )
}

function TransferRow({
  room,
  notice,
  f,
  label,
}: Props & { f: FileTransfer; label: ReturnType<typeof callNames>['label'] }) {
  const incoming = f.direction === 'receive'
  const [discarding, confirmDiscard] = useState(false)
  const [assist, setAssist] = useState(false)
  const other = f.assist && room.state.members.find((m) => m.id === f.assist?.other)
  const peer = room.state.members.find(
    (m) => m.id === f.peer && (!f.participant || m.accountId === f.participant.accountId),
  )
  const progress = ['transferring', 'paused', 'reconnecting'].includes(f.status)
  async function run(action: 'accept' | 'reject' | 'cancel' | 'dismiss' | 'save' | 'pause' | 'resume') {
    try {
      if (action === 'save') {
        save(f)
        room.files.downloadRequested(f.id)
      } else if (action === 'accept') await room.files.accept(f.id, assist && !!other)
      else await room.files[action](f.id)
    } catch (error) {
      notice(err(error))
    }
  }
  return (
    <li>
      <div className="row">
        {incoming ? <ArrowDownToLine /> : <ArrowUpFromLine />}
        <bdi className="grow">{f.name}</bdi>
        {!active(f) && (
          <button
            className="icon"
            title={t('清除记录')}
            onClick={() =>
              f.blob && f.downloadRequestedAt === undefined ? confirmDiscard(true) : void run('dismiss')
            }
          >
            <X size={16} />
          </button>
        )}
      </div>
      {discarding && f.blob && f.downloadRequestedAt === undefined && (
        <div className="exitFiles">
          <p role="alert">{t('文件还未保存。清除记录后无法再保存。')}</p>
          <button className="btn" onClick={() => confirmDiscard(false)}>
            {t('取消')}
          </button>
          <button className="btn danger" onClick={() => void run('dismiss')}>
            {t('确认放弃')}
          </button>
        </div>
      )}
      <small>
        {incoming ? t('来自') : t('发给')}{' '}
        <bdi>
          {peer
            ? label(peer)
            : f.participant
              ? label(f.participant) + ' · ' + t('已离房的队友')
              : t('已离房的队友')}
        </bdi>
        {peer && (
          <>
            {' '}
            · <bdi className="file-address">{peer.ip}</bdi>
          </>
        )}{' '}
        · {progress && size(f.bytes) + ' / '}
        {size(f.size)}
      </small>
      {incoming && f.status === 'pending' && (
        <p>
          {canChooseFile() && !(f.assist?.seed && assist)
            ? t('接收时请选择空间足够的保存位置，文件校验通过后自动保存。')
            : t('请预留足够的磁盘空间。文件会暂存在本机，校验通过后请点击「保存文件」。')}
        </p>
      )}
      {incoming && f.status === 'pending' && f.assist && other && (
        <label className="row">
          <input type="checkbox" checked={assist} onChange={(e) => setAssist(e.target.checked)} />
          <span>
            {f.assist.seed
              ? t('同意在 2 分钟内将已核验的文件块直传给另一接收者，文件请手动保存：')
              : t('允许另一位队友帮忙发送部分文件内容')}{' '}
            <bdi>
              {label(other)} · {other.ip}
            </bdi>
          </span>
        </label>
      )}
      {incoming && f.assisting && (
        <button className="link" onClick={() => room.files.revoke(f.id)}>
          {t('停止文件互助')}
        </button>
      )}
      {!!f.assistedBytes && <small>{t('已通过互助校验 {size}', { size: size(f.assistedBytes) })}</small>}
      {f.blob && (
        <p>
          {f.downloadRequestedAt === undefined
            ? t('请点击「保存文件」，等下载完成后再清除记录或离房。')
            : t('请确认下载完成后再清除记录或离房。若下载已取消，可再次保存。')}
        </p>
      )}
      {progress && <progress aria-label={t('文件传输进度')} value={f.bytes} max={f.size || 1} />}
      {f.status === 'transferring' && !!f.rate && f.size > f.bytes && (
        <small className="file-rate">
          {size(f.rate)}/s · {remaining((f.size - f.bytes) / f.rate)}
        </small>
      )}
      {f.status === 'reconnecting' && <p>{t('连接恢复后自动续传，请保持在房间内。最多等待 2 分钟。')}</p>}
      <div className="file-actions row">
        <small className={'grow ' + (f.status === 'complete' ? 'green' : '')}>{status(f)}</small>
        {incoming && f.status === 'pending' ? (
          <>
            <button className="btn" onClick={() => run('reject')}>
              {t('拒绝')}
            </button>
            <button className="btn primary" onClick={() => run('accept')}>
              {t('接收')}
            </button>
          </>
        ) : active(f) ? (
          <>
            {f.status === 'transferring' && f.bytes < f.size && (
              <button className="btn" onClick={() => run('pause')}>
                <Pause size={14} />
                {t('暂停')}
              </button>
            )}
            {f.status === 'paused' && f.pausedHere && (
              <button className="btn" onClick={() => run('resume')}>
                <Play size={14} />
                {t('继续')}
              </button>
            )}
            <button className="btn" onClick={() => run('cancel')}>
              {t('取消传输')}
            </button>
          </>
        ) : (
          f.blob && (
            <button className="btn primary" onClick={() => run('save')}>
              {t('保存文件')}
            </button>
          )
        )}
      </div>
      {f.error && <small role="alert">{f.error}</small>}
    </li>
  )
}

function Transfers({ room, notice, first }: Props & { first?: string }) {
  const files = room.state.transfers
  if (!files?.length) return null
  // Keep the item the user opened at the top, even as new offers arrive.
  const selected = files.find((f) => f.id === first)
  const rows = selected ? [selected, ...files.filter((f) => f !== selected)] : files
  const { label } = callNames(room.state)
  return (
    <div className="file-history">
      <h4>{t('本次传输 · {count}', { count: files.length })}</h4>
      {files.some((f) => f.direction === 'receive') && <p>{t('只接收可信文件，谨慎运行程序。')}</p>}
      <ul>
        {rows.map((f) => (
          <TransferRow key={f.id} room={room} notice={notice} f={f} label={label} />
        ))}
      </ul>
    </div>
  )
}

// The account binding is verified by the room. Never match a nickname or
// silently switch to another device while a direct offer is being confirmed.
export function callRecipient(room: RoomEngine, account: string) {
  const state = room.state
  if (state.phase !== 'connected') return
  const peers = state.members.filter(
    (m) => m.id !== state.me && m.accountId === account && m.status === 'connected',
  )
  if (peers.length === 1) return peers[0].id
}

export function CallFileConfirmation({
  room,
  peerId,
  recipient,
  file,
  close,
  sent,
}: {
  room: RoomEngine
  peerId: string
  recipient: { id: string; playerId: string; name: string }
  file: File
  close: () => void
  sent: () => void
}) {
  const [preparing, wait] = useState(false)
  const [error, warn] = useState('')
  const live = useRef(false)
  useLayoutEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const connected = callRecipient(room, recipient.id) === peerId
  async function send() {
    if (preparing || callRecipient(room, recipient.id) !== peerId) return
    wait(true)
    warn('')
    try {
      if (!room.canShare(peerId)) await room.ensureSharing(peerId)
      if (!live.current || callRecipient(room, recipient.id) !== peerId) return
      if (!room.canShare(peerId)) throw Error(t('文件连接尚未就绪，请稍后重试'))
      room.files.sendMany(peerId, [file])
      sent()
    } catch (e) {
      if (live.current) warn(err(e))
    } finally {
      if (live.current) wait(false)
    }
  }
  return (
    <Modal title={t('在通话中发送文件')} close={close}>
      <div className="sqFileConfirm">
        <b>
          {t('接收队友')} · <bdi>{recipient.name}</bdi>
        </b>
        <small dir="ltr">ID · {recipient.playerId}</small>
        <p>
          <bdi>{room.state.name}</bdi>
        </p>
        <bdi>{file.name}</bdi> · {size(file.size)}
      </div>
      <p>{t('只把此文件发给上述队友。对方同意后才开始传输，私信草稿会保留。')}</p>
      {!connected ? (
        <p role="alert">{t('对方已离开或连接发生变化，请重新确认。')}</p>
      ) : (
        error && <p role="alert">{error}</p>
      )}
      <div className="row actions">
        <button type="button" className="btn" onClick={close}>
          {t('取消')}
        </button>
        <button type="button" className="btn primary" disabled={!connected || preparing} onClick={send}>
          {preparing ? t('正在连接队友…') : t('确认发送')}
        </button>
      </div>
    </Modal>
  )
}

// Keep an actionable transfer visible when the player is browsing a squad.
// The same transfer UI is used here and in the call, including consent.
export function CallTransfers({ room, notice }: Props) {
  const [first, view] = useState<string>()
  const files = room.state.transfers ?? []
  const pending = files.filter((f) => f.direction === 'receive' && f.status === 'pending')
  const saves = files.filter((f) => f.blob && f.downloadRequestedAt === undefined)
  const current = pending[0] ?? saves[0] ?? files.find(active)
  return (
    <>
      {current && (
        <button className="row sqTransfers" onClick={() => view(current.id)}>
          {current.direction === 'receive' ? <ArrowDownToLine size={15} /> : <ArrowUpFromLine size={15} />}
          <span aria-live="polite">
            {pending.length
              ? t('{n} 个文件待接收', { n: pending.length })
              : saves.length
                ? t('{n} 个文件待保存', { n: saves.length })
                : t('查看文件传输')}
          </span>
        </button>
      )}
      {first && files.some((f) => f.id === first) && (
        <Modal title={t('文件传输')} close={() => view(undefined)}>
          <Transfers room={room} notice={notice} first={first} />
        </Modal>
      )}
    </>
  )
}

export function FileButton(props: Props) {
  const [files, pick] = useState<File[]>()
  const [dragging, setDragging] = useState(false)
  const close = () => pick(undefined)
  useEffect(() => {
    let timer: number
    function reset() {
      clearTimeout(timer)
      setDragging(false)
    }
    function allow(e: DragEvent) {
      if (!e.dataTransfer?.types.includes('Files')) return false
      e.preventDefault()
      const modal = document.querySelector('dialog[open]')
      return modal
        ? !!modal.querySelector('.file-compose:not([aria-busy="true"])')
        : e.target instanceof Element && !!e.target.closest('.chat')
    }
    function over(e: DragEvent) {
      if (!allow(e)) return reset()
      e.dataTransfer!.dropEffect = 'copy'
      setDragging(true)
      clearTimeout(timer)
      timer = window.setTimeout(reset, 400)
    }
    function drop(e: DragEvent) {
      reset()
      if (!allow(e)) return
      const dt = e.dataTransfer!
      if (Array.from(dt.items).some((i) => i.webkitGetAsEntry?.()?.isDirectory)) {
        props.notice(t('请选择文件，文件夹请先压缩。'))
        return
      }
      if (dt.files.length) pick(Array.from(dt.files))
    }
    window.addEventListener('dragover', over)
    window.addEventListener('drop', drop)
    window.addEventListener('dragend', reset)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('dragover', over)
      window.removeEventListener('drop', drop)
      window.removeEventListener('dragend', reset)
    }
  }, [props.notice])
  return (
    <>
      <button className="icon" title={t('发送文件')} aria-label={t('发送文件')} onClick={() => pick([])}>
        <Paperclip size={20} />
      </button>
      {dragging && !files && <div className="file-drop">{t('松开以选择文件')}</div>}
      {files && (
        <Modal title={t('文件传输')} close={close}>
          <div className={dragging ? 'file-hover' : ''}>
            <NewFile {...props} files={files} pick={pick} close={close} />
          </div>
          <Transfers {...props} />
        </Modal>
      )}
    </>
  )
}

function expires(f: FileTransfer) {
  if (f.status === 'failed' || active(f)) return Infinity
  const since = f.blob ? f.downloadRequestedAt : f.finishedAt
  return since === undefined ? Infinity : since + 4000
}

function Activity({ room, notice, files }: Props & { files: FileTransfer[] }) {
  const [open, setOpen] = useState<string>()
  const description = useId()
  const state = useId()
  const [tick, refresh] = useState(0)
  const now = performance.now()
  const visible = files.filter((f) => expires(f) > now)
  const next = Math.min(...visible.map(expires))
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = window.setTimeout(() => refresh((n) => n + 1), Math.ceil(next - performance.now()))
    return () => clearTimeout(timer)
  }, [next, tick])
  const current =
    visible.find((f) => f.direction === 'receive' && f.status === 'pending') ??
    visible.find(active) ??
    visible.find((f) => f.blob && f.downloadRequestedAt === undefined) ??
    visible.at(-1)
  const peer = current?.participant ?? room.state.members.find((m) => m.id === current?.peer)
  return (
    <>
      {current && (
        <button
          className="file-activity"
          aria-label={t('查看文件传输')}
          aria-describedby={description + ' ' + state}
          onClick={() => setOpen(current.id)}
        >
          {current.direction === 'receive' ? <ArrowDownToLine /> : <ArrowUpFromLine />}
          <span className="grow" id={description} aria-live="polite">
            <bdi>{peer ? callNames(room.state).label(peer) : t('已离房的队友')}</bdi> ·{' '}
            <bdi>{current.name}</bdi>
          </span>
          <small>{size(current.size)}</small>
          <b id={state}>{status(current)}</b>
          {visible.length > 1 && <small>{t('共 {count} 项', { count: visible.length })}</small>}
          <ChevronRight size={16} />
        </button>
      )}
      {open && (
        <Modal title={t('文件传输')} close={() => setOpen(undefined)}>
          <Transfers room={room} notice={notice} first={open} />
        </Modal>
      )}
    </>
  )
}

export function FileActivity(props: Props) {
  const files = props.room.state.transfers
  return files?.length ? <Activity {...props} files={files} /> : null
}
