// An anonymous rejoin hint is just a room-local member ID. It grants nothing
// without a fresh invitation, the original signing key and normal admission.
// Keep no names, addresses, keys, passwords or invitations here.
const prefix = 'weavora.guest/'
const lifetime = 3 * 60_000
const refresh = 30_000

function read(name: string) {
  const [id, until] = (localStorage.getItem(name) ?? '').split('.')
  return /^[\w-]{22}$/.test(id) && Number(until) > Date.now() ? id : undefined
}

export interface GuestSeat {
  previous?: string
  admitted(id: string): void
  release(forget: boolean): void
}

// Concurrent tabs use the same signing key. An exclusive Web Lock stays held
// throughout a call but the browser releases it even on an unclean shutdown.
// Try interrupted seats first, including when an earlier tab left normally.
export async function claimGuestSeat(room: string): Promise<GuestSeat | undefined> {
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(prefix) && !read(key)) localStorage.removeItem(key)
    const names = Array.from({ length: 12 }, (_, index) => prefix + room + '/' + index)
    names.sort((a, b) => Number(!!read(b)) - Number(!!read(a)))
    for (const name of names) {
      let unlock!: () => void
      const held = new Promise<void>((resolve) => (unlock = resolve))
      const acquired = await new Promise<boolean>((resolve, reject) => {
        void navigator.locks
          .request(name, { ifAvailable: true }, (lock) => {
            resolve(!!lock)
            if (lock) return held
          })
          .catch(reject)
      })
      if (!acquired) continue
      let timer: number | undefined
      let closed = false
      return {
        previous: read(name),
        admitted(id) {
          if (closed || timer !== undefined) return
          const remember = () => {
            try {
              localStorage.setItem(name, id + '.' + (Date.now() + lifetime))
            } catch {
              /* Storage is optional. */
            }
          }
          remember()
          timer = window.setInterval(remember, refresh)
        },
        release(forget) {
          if (closed) return
          closed = true
          clearInterval(timer)
          unlock()
          if (forget && timer !== undefined) {
            try {
              localStorage.removeItem(name)
            } catch {
              /* Expires automatically. */
            }
          }
        },
      }
    }
  } catch {
    // Never guess which active tab should be replaced without a lock.
  }
}
