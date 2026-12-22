import type { Message } from '../contract'

// Persist room text only when enabled. The key is the exact authority,
// account and permanent room; an ephemeral WebRTC room has no storage key.
export type ChatScope = [center: string, accountId: string, roomId: string]
const store = 'rooms'
const limit = 200

async function transact<T>(mode: IDBTransactionMode, run: (rooms: IDBObjectStore) => () => T) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('weavora-chat', 1)
    open.onupgradeneeded = () => open.result.createObjectStore(store)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode)
      const result = run(tx.objectStore(store))
      tx.oncomplete = () => resolve(result())
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

// Drop avatars, system notices, images and any unrelated fields before
// writing. Use the same checks when opening potentially damaged local data.
function textOnly(m: Message): Message[] {
  if (
    !m ||
    m.image ||
    m.recalled ||
    !Number.isSafeInteger(m.time) ||
    m.time < 0 ||
    m.time > 8.64e15 ||
    typeof m.id !== 'string' ||
    !/^[\w-]{22}$/.test(m.id) ||
    typeof m.from !== 'string' ||
    !/^[\w-]{22}$/.test(m.from) ||
    typeof m.name !== 'string' ||
    !m.name ||
    m.name.length > 32 ||
    typeof m.text !== 'string' ||
    !m.text ||
    m.text.length > 2000
  )
    return []
  const { id, from, time, name, text } = m
  return [{ id, from, time, name, text, avatar: '' }]
}

// Merge inside one IDB transaction so a simultaneous window will not
// overwrite newer messages with a stale copy of its whole conversation.
export function roomHistory(scope: ChatScope, changes?: Message[]) {
  return transact(changes ? 'readwrite' : 'readonly', (rooms) => {
    const read = rooms.get(scope)
    let rows: Message[] = []
    read.onsuccess = () => {
      if (Array.isArray(read.result)) rows = read.result.slice(-limit).flatMap(textOnly)
      if (!changes) return
      const messages = new Map(rows.map((m) => [m.from + m.id, m]))
      for (const message of changes) {
        if (message.recalled) messages.delete(message.from + message.id)
        else for (const m of textOnly(message)) messages.set(m.from + m.id, m)
      }
      rows = Array.from(messages.values()).slice(-limit)
      if (rows.length) rooms.put(rows, scope)
      else rooms.delete(scope)
    }
    return () => rows
  })
}

export function clearRoomHistory(scope: ChatScope) {
  return transact('readwrite', (rooms) => {
    rooms.delete(scope)
    return () => undefined
  })
}

// Account deletion should also remove all its local rooms. A shared device
// may still have independent records for another account or private server.
export function clearAccountHistory(center: string, accountId: string) {
  return transact('readwrite', (rooms) => {
    rooms.delete(IDBKeyRange.bound([center, accountId], [center, accountId, []]))
    return () => undefined
  })
}
