import { useId, useRef, useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, ChevronRight, FilePlus2, Paperclip, Send, X } from 'lucide-react'
import type { RoomEngine } from './contract'
import { canChooseFile } from './fileStorage'
import type { FileTransfer } from './fileTransfers'
import { err, Modal, type Notice } from './shared'
import './filePanel.css'

type Props = { room: RoomEngine; notice: Notice }

const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
function size(bytes: number) {
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return Number(bytes.toFixed(2)) + ' ' + units[unit]
}

function active(f: FileTransfer) {
  return f.status === 'pending' || f.status === 'choosing' || f.status === 'transferring'
}

function status(f: FileTransfer) {
  const incoming = f.direction === 'receive'
  switch (f.status) {
    case 'pending':
      return incoming ? '等待你接收' : '等待对方接收'
    case 'choosing':
      return '正在选择保存位置'
    case 'transferring': {
      if (f.bytes === f.size) return '正在校验'
      const percent = Math.floor((f.bytes / f.size) * 100)
      return (incoming ? '接收中 ' : '发送中 ') + (f.bytes && !percent ? '<1' : percent) + '%'
    }
    case 'complete':
      if (!incoming) return '已送达'
      return f.blob ? '已接收' : '已保存'
    case 'rejected':
      return incoming ? '已拒绝' : '对方已拒绝'
    case 'cancelled':
      return '已取消'
    case 'failed':
      return '传输失败'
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

function NewFile({ room, notice, close }: Props & { close: () => void }) {
  const s = room.state
  const peers = s.members.filter((m) => m.id !== s.me)
  const direct = peers.filter((m) => m.status === 'connected' && m.path !== 'relay')
  // Never silently redirect a selected file if the intended recipient leaves.
  const [target, select] = useState(direct.length === 1 ? direct[0].id : '')
  const [file, pick] = useState<File>()
  const input = useRef<HTMLInputElement>(null)
  const peer = direct.find((m) => m.id === target)
  function send() {
    if (!file || !peer) return
    try {
      room.files.send(peer.id, file)
      close()
    } catch (error) {
      notice(err(error))
    }
  }
  return (
    <div className="file-compose">
      <label className="field">
        接收队友
        <select aria-label="接收队友" value={peer?.id ?? ''} onChange={(e) => select(e.target.value)}>
          <option value="" disabled>
            {direct.length ? '请选择队友' : peers.length ? '请等待与队友建立直连' : '请先邀请队友加入房间'}
          </option>
          {peers.map((m) => (
            <option key={m.id} value={m.id} disabled={!direct.includes(m)}>
              {m.name} · {m.ip}
              {m.status !== 'connected' ? '（连接中）' : m.path === 'relay' ? '（经队友转发）' : ''}
            </option>
          ))}
        </select>
      </label>
      <input
        ref={input}
        type="file"
        hidden
        aria-label="选择文件"
        onChange={(e) => {
          const next = e.target.files?.[0]
          e.target.value = ''
          if (next) pick(next)
        }}
      />
      <button type="button" className="file-pick" onClick={() => input.current?.click()}>
        <FilePlus2 size={24} />
        <span className="grow">
          {file ? <bdi>{file.name}</bdi> : '选择文件'}
          <small>{file ? size(file.size) + ' · 点击更换' : '一次发送一个文件，不限大小'}</small>
        </span>
      </button>
      <p>仅限直连的队友。对方同意后才传输，文件不会上传到服务器。</p>
      <button className="btn primary full" disabled={!peer || !file} onClick={send}>
        <Send />
        确认发送
      </button>
    </div>
  )
}

function TransferRow({ room, notice, f }: Props & { f: FileTransfer }) {
  const incoming = f.direction === 'receive'
  const peer = room.state.members.find((m) => m.id === f.peer)
  async function run(action: 'accept' | 'reject' | 'cancel' | 'dismiss' | 'save') {
    try {
      if (action === 'save') save(f)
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
          <button className="icon" title="清除记录" onClick={() => run('dismiss')}>
            <X size={16} />
          </button>
        )}
      </div>
      <small>
        {incoming ? '来自' : '发给'} <bdi>{peer?.name || '已离房的队友'}</bdi>
        {peer && ' · ' + peer.ip} · {f.status === 'transferring' && size(f.bytes) + ' / '}
        {size(f.size)}
      </small>
      {incoming && f.status === 'pending' && (
        <p>
          {canChooseFile()
            ? '接收时请选择空间足够的保存位置，文件校验通过后自动保存。'
            : '请预留足够的磁盘空间。文件会暂存在本机，校验通过后请点击「保存文件」。'}
        </p>
      )}
      {f.blob && <p>请点击「保存文件」，等下载完成后再清除记录或离房。</p>}
      {f.status === 'transferring' && (
        <progress aria-label="文件传输进度" value={f.bytes} max={f.size || 1} />
      )}
      <div className="file-actions row">
        <small className={'grow ' + (f.status === 'complete' ? 'green' : '')}>{status(f)}</small>
        {incoming && f.status === 'pending' ? (
          <>
            <button className="btn" onClick={() => run('reject')}>
              拒绝
            </button>
            <button className="btn primary" onClick={() => run('accept')}>
              接收
            </button>
          </>
        ) : active(f) ? (
          <button className="btn" onClick={() => run('cancel')}>
            取消传输
          </button>
        ) : (
          f.blob && (
            <button className="btn primary" onClick={() => run('save')}>
              保存文件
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
  return (
    <div className="file-history">
      <h4>本次传输 · {files.length}</h4>
      {files.some((f) => f.direction === 'receive') && <p>只接收可信文件，谨慎运行程序。</p>}
      <ul>
        {rows.map((f) => (
          <TransferRow key={f.id} room={room} notice={notice} f={f} />
        ))}
      </ul>
    </div>
  )
}

export function FileButton(props: Props) {
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  return (
    <>
      <button className="icon" title="发送文件" aria-label="发送文件" onClick={() => setOpen(true)}>
        <Paperclip size={20} />
      </button>
      {open && (
        <Modal title="文件传输" close={close}>
          <NewFile {...props} close={close} />
          <Transfers {...props} />
        </Modal>
      )}
    </>
  )
}

function Activity({ room, notice, files }: Props & { files: FileTransfer[] }) {
  const [open, setOpen] = useState<string>()
  const description = useId()
  const state = useId()
  const current =
    files.find((f) => f.direction === 'receive' && f.status === 'pending') ??
    files.find(active) ??
    files[files.length - 1]
  const incoming = current.direction === 'receive'
  const peer = room.state.members.find((m) => m.id === current.peer)
  return (
    <>
      <button
        className="file-activity"
        aria-label="查看文件传输"
        aria-describedby={description + ' ' + state}
        onClick={() => setOpen(current.id)}
      >
        {incoming ? <ArrowDownToLine /> : <ArrowUpFromLine />}
        <span className="grow" id={description} aria-live="polite">
          <bdi>{peer?.name || '已离房的队友'}</bdi> · <bdi>{current.name}</bdi>
        </span>
        <small>{size(current.size)}</small>
        <b id={state}>{status(current)}</b>
        {files.length > 1 && <small>共 {files.length} 项</small>}
        <ChevronRight size={16} />
      </button>
      {open && (
        <Modal title="文件传输" close={() => setOpen(undefined)}>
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
