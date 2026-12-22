// Only explicit "stay signed in" sessions have a vault record. This protects
// the bytes at rest, not a compromised browser origin or an unlocked desktop.
import type { Settings } from '../shared'

export type LocalProfile = {
  avatar: string
  history: boolean
  network?: Pick<Settings, 'stun' | 'signalMode' | 'server'>
}
type Credential = LocalProfile & { guestCenter: string; center: string; token: string; expiresAt: number }
export type SavedLogin = Credential & { id: string }
type RecordData = {
  id: string
  center: string
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
  key: CryptoKey
}
// Restoration requires both the ciphertext and a fresh, random opt-in receipt.
// Revoking the receipt is synchronous even when IndexedDB or the network fails.
// It contains no token, profile or server identity.
function storageFor(guestCenter: string) {
  return guestCenter.startsWith('ws:')
    ? { slot: 'ip-test', receipt: 'weavora.remember.test' }
    : { slot: 'active', receipt: 'weavora.remember' }
}
const table = 'logins'
const encoder = new TextEncoder()
function binding(record: { id: string; center: string }) {
  return encoder.encode(JSON.stringify([record.id, record.center]))
}

async function vault<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => () => T) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('weavora-login', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(table)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(table, mode)
      const result = run(tx.objectStore(table))
      tx.oncomplete = () => resolve(result())
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

// A late response from a different window, a previous sign-in or a
// disconnected device must never overwrite a new session or undo sign-out.
function replace(slot: string, previousId?: string, record?: RecordData, signal?: AbortSignal) {
  return vault('readwrite', (store) => {
    let changed = false
    const read = store.get(slot)
    read.onsuccess = () => {
      if (signal?.aborted || (previousId !== undefined && read.result?.id !== previousId)) return
      if (record) store.put(record, slot)
      else store.delete(slot)
      changed = true
    }
    return () => changed
  })
}
export async function rememberLogin(data: Credential, previousId?: string, signal?: AbortSignal) {
  const { slot, receipt } = storageFor(data.guestCenter)
  const id = previousId ?? crypto.randomUUID()
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: binding({ id, center: data.center }) },
    key,
    encoder.encode(JSON.stringify(data)),
  )
  signal?.throwIfAborted()
  if (!(await replace(slot, previousId, { id, center: data.center, iv, ciphertext, key }, signal)))
    throw Error('Session changed')
  if (!previousId) {
    try {
      signal?.throwIfAborted()
      localStorage.setItem(receipt, id)
    } catch (error) {
      await replace(slot, id).catch(() => {})
      throw error
    }
  }
  return id
}
export async function forgetLogin(guestCenter: string, id?: string, signal?: AbortSignal) {
  const { slot, receipt } = storageFor(guestCenter)
  signal?.throwIfAborted()
  // If browser storage is locked, still try the independent deletion path.
  try {
    if (!id || localStorage.getItem(receipt) === id) localStorage.removeItem(receipt)
  } catch {
    // A vault deletion prevents restoration even if the receipt survives.
  }
  return replace(slot, id, undefined, signal)
}
export async function loadLogin(guestCenter = ''): Promise<SavedLogin | undefined> {
  const { slot, receipt } = storageFor(guestCenter)
  const optedIn = localStorage.getItem(receipt)
  if (!optedIn) return
  const data = await vault<RecordData | undefined>('readonly', (store) => {
    const read = store.get(slot)
    return () => read.result
  })
  if (!data || data.id !== optedIn) return
  try {
    const bytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: data.iv, additionalData: binding(data) },
      data.key,
      data.ciphertext,
    )
    const record = JSON.parse(new TextDecoder().decode(bytes))
    if (localStorage.getItem(receipt) !== optedIn) return
    if (
      typeof data.id === 'string' &&
      data.id &&
      typeof record.guestCenter === 'string' &&
      record.center === data.center &&
      /^[0-9a-f]{64}$/.test(record.token) &&
      Number.isSafeInteger(record.expiresAt) &&
      typeof record.avatar === 'string' &&
      typeof record.history === 'boolean'
    )
      return { ...record, id: data.id }
  } catch {
    // A corrupt or stale vault must never cause a request to a different site.
  }
  await forgetLogin(guestCenter, data.id)
}
