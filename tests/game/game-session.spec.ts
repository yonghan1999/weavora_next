import { test, expect } from '@playwright/test'
import { GameSession } from '../../src/session/gameSession'

type Controls = Parameters<GameSession['toggle']>[0]

function gameFixture() {
  const game = new GameSession()
  const log: unknown[] = []
  const attempts: Parameters<Controls['open']>[] = []
  let current = true
  const controls: Controls = {
    current: () => current,
    connected: false,
    state: (value) => log.push(value),
    flag: (enabled) => log.push({ enabled }),
    notice: (message) => log.push(message),
    clearNotice: () => log.push('clear'),
    open(ready, progress) {
      const index = attempts.push([ready, progress])
      return {
        discovery: () => 'searching',
        receive: (id, bytes) => log.push([index, id, bytes.length]),
        close() {
          log.push('closed ' + index)
          ready(false, 'stale close')
        },
      }
    },
  }
  return { game, log, attempts, controls, replace: () => (current = false) }
}

test('cancel invalidates even a synchronous close callback, and only the new bridge receives packets', () => {
  const { game, log, controls, attempts } = gameFixture()
  game.toggle(controls)
  attempts[0][1]('authorizing')
  game.toggle(controls)
  expect(log).toEqual(['clear', 'connecting', 'authorizing', 'closed 1', undefined, { enabled: false }])
  expect(game.discovery('peer')).toBe('idle')
  game.receive('peer', new Uint8Array(32))
  game.toggle(controls)
  attempts[0][0](true)
  attempts[0][1]('authorizing')
  attempts[1][0](true)
  game.receive('peer', new Uint8Array(32))
  expect(game.discovery('peer')).toBe('searching')
  game.toggle({ ...controls, connected: true })
  expect(log.slice(6)).toEqual([
    'clear',
    'connecting',
    undefined,
    { enabled: true },
    [2, 'peer', 32],
    'closed 2',
    'disconnected',
    { enabled: false },
  ])
  expect(attempts).toHaveLength(2)
})

test('a failed open or lost authorization requires explicit retry and cannot change another call', () => {
  const { game, log, controls, attempts, replace } = gameFixture()
  game.toggle({
    ...controls,
    open() {
      throw Error('unavailable')
    },
  })
  expect(log).toEqual([
    'clear',
    'connecting',
    { failure: '游戏联机已断开，请重试' },
    '游戏联机已断开，请重试',
  ])
  expect(attempts).toHaveLength(0)
  game.toggle(controls)
  attempts[0][0](false, 'denied', 'reason')
  attempts[0][0](true)
  expect(log.slice(4)).toEqual(['clear', 'connecting', { failure: 'reason' }, { enabled: false }, 'denied'])
  expect(attempts).toHaveLength(1)
  game.toggle(controls)
  replace()
  attempts[1][0](true)
  attempts[1][1]('authorizing')
  game.close()
  game.close()
  game.toggle(controls)
  expect(log.slice(9)).toEqual(['clear', 'connecting', 'closed 2'])
  expect(attempts).toHaveLength(2)
})
