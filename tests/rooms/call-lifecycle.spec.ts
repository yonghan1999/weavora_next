import { expect, test } from '@playwright/test'
import { CallLifecycle } from '../../src/session/callLifecycle'

function fixture() {
  const log: string[] = []
  let finish!: () => void, reject!: (error: Error) => void
  const released = new Promise<void>((resolve, fail) => {
    finish = resolve
    reject = fail
  })
  const room = {
    async leave(immediate?: boolean) {
      log.push(immediate ? 'immediate' : 'room')
    },
  }
  const voice = { close: () => log.push('mic') }
  const lease = {
    close(graceful?: boolean) {
      log.push(graceful ? 'reserve' : 'release')
      return released
    },
  }
  const calls = new CallLifecycle<{ room: typeof room; voice: typeof voice; lease?: typeof lease }>()
  let game = true
  const exit = {
    detached() {
      expect(calls.current).toBeNull()
      if (game) log.push('stop game')
      game = false
    },
    released: () => log.push('refresh'),
    failed: (e: unknown) => log.push(String(e)),
  }
  return { calls, log, room, voice, lease, finish, reject, exit }
}

test('a repeated leave waits for the same reservation and never closes media twice', async () => {
  const { calls, room, voice, lease, finish, exit, log } = fixture()
  calls.attach({ room, voice, lease })
  const result = calls.leave(false, exit)
  expect(log).toEqual(['stop game', 'reserve', 'mic'])
  expect(calls.leave(false, exit)).toBe(result)
  expect(calls.leaving).toBe(result)
  finish()
  await result
  expect(log).toEqual(['stop game', 'reserve', 'mic', 'room', 'refresh'])
})

test('page hide bypasses the reservation and a late release does not refresh another call', async () => {
  const { calls, room, voice, lease, finish, exit, log } = fixture()
  calls.attach({ room, voice, lease })
  await calls.leave(true, exit)
  expect(log).toEqual(['stop game', 'release', 'immediate', 'mic'])
  const next = { room, voice: { close: () => log.push('next mic') } }
  calls.attach(next)
  finish()
  calls.abortStart(voice)
  expect(calls.current).toBe(next)
  await calls.leave(false, exit)
  expect(log.slice(4)).toEqual(['room', 'next mic'])
})

test('failed reservation still releases the room once and reports the failure', async () => {
  const { calls, room, voice, lease, reject, exit, log } = fixture()
  calls.attach({ room, voice, lease })
  const result = calls.leave(false, exit)
  reject(Error('reservation failed'))
  await result
  expect(log).toEqual(['stop game', 'reserve', 'mic', 'room', 'refresh', 'Error: reservation failed'])
})

function admission(id: string, log: string[]) {
  const lease = {
    details: { room: { kind: 'voice', parentId: 'squad' } },
    async close() {
      log.push(id + ' closed')
    },
  }
  let resolve!: (value: typeof lease) => void
  const result = new Promise<typeof lease>((done) => (resolve = done))
  const entry = {
    parentId: 'squad',
    allowed: () => true,
    opening: () => log.push(id + ' opening'),
    acquire(signal: AbortSignal) {
      log.push(id + ' requested')
      signal.addEventListener('abort', () => log.push(id + ' aborted'))
      return result
    },
    admitted: () => log.push(id + ' admitted'),
    failed: () => log.push(id + ' failed'),
  }
  return { entry, lease, grant: () => resolve(lease) }
}

test('cancellation during host transfer releases the prepared lease without starting a second call', async () => {
  const { calls, room, voice, lease, finish, exit, log } = fixture()
  calls.attach({ room, voice, lease })
  const leaving = calls.leave(false, exit)
  const next = admission('new', log)
  const pending = calls.enter({ ...next.entry, prepared: next.lease })
  await Promise.resolve()
  expect(log).toEqual(['stop game', 'reserve', 'mic', 'new opening'])
  expect(calls.leave(false, exit)).toBe(leaving)
  expect(calls.opening).toBe(false)
  finish()
  await pending
  expect(log.slice(4)).toEqual(['room', 'refresh', 'new closed'])
})

test('late admission after cancellation cannot enter or clear a new request', async () => {
  const { calls, exit, log } = fixture()
  const old = admission('old', log)
  const opening = calls.enter(old.entry)
  await Promise.resolve()
  calls.leave(false, exit)
  const next = admission('next', log)
  const replacement = calls.enter(next.entry)
  old.grant()
  await opening
  expect(calls.opening).toBe(true)
  const duplicate = admission('duplicate', log)
  await calls.enter({ ...duplicate.entry, prepared: duplicate.lease })
  next.grant()
  await replacement
  expect(calls.opening).toBe(false)
  expect(log).toEqual([
    'old opening',
    'old requested',
    'old aborted',
    'stop game',
    'next opening',
    'next requested',
    'old closed',
    'duplicate closed',
    'next admitted',
  ])
})

test('a changed account or a call that won the race releases an outstanding claim', async () => {
  for (const change of ['account', 'call']) {
    const { calls, room, voice, log } = fixture()
    const { entry, grant } = admission('old', log)
    let account = 'original'
    const pending = calls.enter({ ...entry, allowed: () => account === 'original' })
    await Promise.resolve()
    if (change === 'account') account = 'other'
    else calls.attach({ room, voice })
    grant()
    await pending
    expect(log).toEqual(['old opening', 'old requested', 'old closed'])
    expect(calls.current?.voice).toBe(change === 'call' ? voice : undefined)
    expect(calls.opening).toBe(false)
  }
})

test('the selected squad and voice activity must match before accepting a lease', async () => {
  for (const mismatch of [{ kind: 'text' }, { parentId: 'other' }]) {
    const { calls, log } = fixture()
    const { entry, lease } = admission('invalid', log)
    Object.assign(lease.details.room, mismatch)
    await calls.enter({ ...entry, prepared: lease })
    expect(log).toEqual(['invalid opening', 'invalid closed', 'invalid failed'])
    expect(calls.opening).toBe(false)
  }
})
