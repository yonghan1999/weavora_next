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
