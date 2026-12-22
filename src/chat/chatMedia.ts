import { type AccountClient, type ChatAttachment, ServiceError } from '../account/account'
import { chatImage, validImage } from './chatImage'
import { chatFileLimit, validFile } from '../files/fileName'
import { t } from '../i18n'

export type Target = { roomId: string } | { userId: string }
export type Pending = { file: File; thumb?: string; preview?: string }
export type Uploaded = { attachment: ChatAttachment; nonce: string }
// Leave room for the JSON envelope after base64 in the 32 KiB account API.
const chunk = 22 * 1024
const jpeg = 'data:image/jpeg;base64,'
const decode = (encoded: string) => Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
async function checksum(buffer: ArrayBuffer) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))
  return Array.from(hash, (n) => n.toString(16).padStart(2, '0')).join('')
}
export function sizeLabel(size: number) {
  return size < 1024
    ? size + ' B'
    : size < 1048576
      ? Math.ceil(size / 1024) + ' KiB'
      : (size / 1048576).toFixed(1) + ' MiB'
}
export async function prepareFile(file: File, image: boolean): Promise<Pending> {
  if (image) {
    const preview = await chatImage(file, 'post')
    const name = file.name.replace(/\.[^.]*$/, '') + '.jpg'
    file = new File([decode(preview.slice(jpeg.length))], validFile(name, 1) ? name : 'image.jpg', {
      type: 'image/jpeg',
    })
    // Derive both views from the same still frame. Do not decode a large
    // original twice or include its metadata in the thumbnail.
    const thumb = await chatImage(file, 'preview')
    return { file, preview, thumb }
  }
  if (!validFile(file.name, file.size)) throw Error(t('文件名无效，请重命名后再发送'))
  if (!file.size) throw Error(t('无法发送空文件。'))
  if (file.size > chatFileLimit)
    throw Error(t('单个文件最多 5 MiB（5,242,880 字节），更大的文件请在通话里发送。'))
  return { file }
}

function endpoint(target: Target) {
  return 'roomId' in target ? 'rooms/' : 'social/'
}
export function discard(client: AccountClient, target: Target, attachmentId: string) {
  void client.call(endpoint(target) + 'discard', { ...target, attachmentId }).catch(() => {})
}

type Transfer = { client: AccountClient; target: Target; signal: AbortSignal; progress: (n: number) => void }

function pause(signal: AbortSignal, ms: number) {
  signal.throwIfAborted()
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, Math.ceil(ms))
    signal.addEventListener('abort', finish, { once: true })
  })
}

// The center allows 600 part requests per account per minute. Share this
// pace across chats and directions without delaying ordinary messages.
const nextPart = new WeakMap<AccountClient, number>()
async function pace({ client, signal }: Transfer) {
  const now = performance.now()
  const slot = Math.max(now, nextPart.get(client) ?? 0)
  nextPart.set(client, slot + 100)
  if (slot > now) await pause(signal, slot - now)
  signal.throwIfAborted()
}

export function uncertain(error: unknown) {
  return error instanceof ServiceError && ['unavailable', 'ip_test_unavailable'].includes(error.code)
}

// Retry only operations that the server can acknowledge more than once.
// A new prepare would reserve a second copy of the file.
export async function retryTransfer<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  let failures = 0
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      return await run()
    } catch (e) {
      if (attempt >= 15) throw e
      if (uncertain(e)) {
        if (++failures > 2) throw e
      } else if (!(e instanceof ServiceError && e.code === 'media_wait')) throw e
      await pause(signal, 500 + Math.random() * 500)
    }
  }
}

async function parts(job: Transfer, attachment: ChatAttachment, bytes: Uint8Array, sending: boolean) {
  const { client, target, signal, progress } = job
  const { size, id } = attachment
  const path = endpoint(target) + (sending ? 'upload' : 'download')
  for (let offset = 0; offset < size; offset += chunk) {
    signal.throwIfAborted()
    const end = Math.min(offset + chunk, size)
    const data = sending ? encode(bytes.subarray(offset, end)) : undefined
    const response = await retryTransfer(signal, async () => {
      await pace(job)
      return client.call<{ data: string }>(path, { ...target, attachmentId: id, offset, data }, signal)
    })
    if (!sending) {
      const part = decode(response.data)
      if (part.length !== end - offset) throw new ServiceError('invalid_response')
      bytes.set(part, offset)
    }
    progress(Math.floor((end * 100) / size))
  }
  signal.throwIfAborted()
}

export async function upload(job: Transfer, pending: Pending): Promise<Uploaded> {
  const { client, target, signal } = job
  const { file, thumb } = pending
  // Hash and upload the same bounded snapshot, even if the original changes.
  const buffer = await file.arrayBuffer().catch(() => {
    throw Error(t('无法读取或发送文件，请重试'))
  })
  const meta = { name: file.name, size: file.size, sha256: await checksum(buffer), thumb }
  signal.throwIfAborted()
  const { id } = await client.call<{ id: string }>(
    endpoint(target) + 'prepare',
    { ...target, ...meta },
    signal,
  )
  const attachment = { id, ...meta }
  try {
    await parts(job, attachment, new Uint8Array(buffer), true)
    return { attachment, nonce: crypto.randomUUID().replaceAll('-', '') }
  } catch (e) {
    discard(client, target, id)
    throw e
  }
}

export async function download(job: Transfer, attachment: ChatAttachment) {
  const bytes = new Uint8Array(attachment.size)
  await parts(job, attachment, bytes, false)
  if ((await checksum(bytes.buffer)) !== attachment.sha256) throw Error(t('文件校验失败，请重新发送'))
  job.signal.throwIfAborted()
  if (attachment.thumb) {
    let raw = ''
    for (let i = 0; i < bytes.length; i += chunk) raw += String.fromCharCode(...bytes.subarray(i, i + chunk))
    const preview = jpeg + btoa(raw)
    if (!validImage(preview, 'post')) throw new ServiceError('invalid_response')
    return { preview, blob: new Blob([bytes], { type: 'image/jpeg' }) }
  }
  return { blob: new Blob([bytes], { type: 'application/octet-stream' }) }
}
export function saveFile(name: string, blob: Blob) {
  if (!validFile(name, blob.size)) return
  const a = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    a.download = name
    a.href = url
    document.body.append(a)
    a.click()
  } finally {
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
}
