// The desktop runtime may lack the save picker. In that case keep a disk-backed
// File in origin-private storage until the user explicitly downloads it.
type Picker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
const picker = window as Window & { showSaveFilePicker?: Picker }

export function canChooseFile() {
  return typeof picker.showSaveFilePicker === 'function'
}

const folder = 'weavora-incoming'
const lockName = (id: string) => folder + '/' + id

// An interrupted browser shutdown can skip asynchronous cleanup. Only delete
// our own temporary files and leave other live windows' files alone.
export async function cleanFileCache() {
  try {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle(folder)
    for await (const name of dir.keys()) {
      if (!/^[\w-]{22}$/.test(name)) continue
      await navigator.locks.request(lockName(name), { ifAvailable: true }, async (lock) => {
        if (lock) await dir.removeEntry(name).catch(() => {})
      })
    }
  } catch {
    // No cache yet or storage unavailable. Report errors on actual receipt.
  }
}

async function temporaryFile(id: string) {
  const root = await navigator.storage.getDirectory()
  const dir = await root.getDirectoryHandle(folder, { create: true })
  let unlock!: () => void
  const held = new Promise<void>((resolve) => (unlock = resolve))
  await new Promise<void>((resolve, reject) => {
    void navigator.locks
      .request(lockName(id), () => {
        resolve()
        return held
      })
      .catch(reject)
  })
  try {
    const handle = await dir.getFileHandle(id, { create: true })
    return {
      handle,
      remove: async () => {
        try {
          // Chromium can resolve abort() just before releasing its exclusive
          // writer. Keep our Web Lock across a few asynchronous removal attempts.
          for (let attempt = 1; ; attempt++) {
            try {
              await dir.removeEntry(id)
              return
            } catch (error) {
              if (
                attempt >= 4 ||
                !(error instanceof DOMException) ||
                error.name !== 'NoModificationAllowedError'
              )
                throw error
            }
          }
        } finally {
          unlock()
        }
      },
    }
  } catch (error) {
    unlock()
    throw error
  }
}

export async function openDestination(id: string, name: string, stillWanted: () => boolean) {
  // Invoke directly on the accept gesture. Never convert a cancelled picker
  // into a request to download elsewhere.
  const chosen = canChooseFile() ? await picker.showSaveFilePicker!({ suggestedName: name }) : undefined
  if (!stillWanted()) return
  const temp = chosen ? undefined : await temporaryFile(id)
  const handle = chosen ?? temp!.handle
  // Persistent failures are retried by cleanFileCache on the next startup.
  const remove = () => temp?.remove().catch(() => {})
  try {
    // Chromium writes to a swap file. Only close() publishes the new bytes.
    // Exclusive mode avoids two simultaneous transfers to the same path.
    const options = { keepExistingData: false, mode: 'exclusive' }
    const writer = await handle.createWritable(options)
    return {
      write: (bytes: Uint8Array<ArrayBuffer>) => writer.write(bytes),
      async commit() {
        await writer.close()
        if (temp) {
          const file = await handle.getFile()
          return file.slice(0, file.size, 'application/octet-stream')
        }
      },
      async discard() {
        await writer.abort().catch(() => {})
        await remove()
      },
    }
  } catch (error) {
    await remove()
    throw error
  }
}

export type Destination = NonNullable<Awaited<ReturnType<typeof openDestination>>>
