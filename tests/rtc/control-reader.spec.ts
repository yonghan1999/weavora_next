import { test, expect } from '@playwright/test'
import { ControlReader } from '../../src/rtc/controlReader'

const chat = JSON.stringify({ type: 'chat', text: 'hi' })

function exhaust(reader: ControlReader) {
  for (let i = 0; i < 60; i++) expect(reader.read(chat, false)).toEqual({ type: 'chat', text: 'hi' })
}

test('each link charges dropped messages and caps idle credit at one burst', () => {
  let now = 0
  const reader = new ControlReader(() => now)
  const other = new ControlReader(() => now)
  exhaust(reader)
  expect(reader.read(chat, false)).toBeUndefined()
  expect(other.read(chat, false)).toBeDefined()
  now = 50
  expect(reader.read(chat, false)).toBeUndefined()
  now = 150
  expect(reader.read(chat, false)).toBeDefined()
  now += 60_000
  exhaust(reader)
  expect(reader.read(chat, false)).toBeUndefined()
})

test('the reserved list follows the current host on every frame and bye always passes', () => {
  let now = 0
  const reader = new ControlReader(() => now)
  exhaust(reader)
  const reserved = ['welcome', 'roster', 'refresh', 'denied', 'handoff', 'survey', 'hostBans', 'byeAck']
  for (const type of reserved) expect(reader.read(JSON.stringify({ type }), true)).toEqual({ type })
  for (const host of [true, false]) expect(reader.read('{"type":"bye"}', host)).toEqual({ type: 'bye' })
  now = 50
  expect(reader.read(chat, false)).toBeDefined()
  for (const type of reserved) expect(reader.read(JSON.stringify({ type }), false)).toBeUndefined()
  for (const type of ['chat', 'sync', 'switch', 'routes', 'hello', 'mesh', 'toString'])
    expect(reader.read(JSON.stringify({ type }), true)).toBeUndefined()
})

test('bad envelopes still reach role-specific error handling even when ordinary traffic is exhausted', () => {
  const reader = new ControlReader(() => 0)
  const frame = '{"type":"bye"}'
  const limit = frame.padEnd(64000)
  expect(reader.read(limit, false)).toEqual({ type: 'bye' })
  exhaust(reader)
  for (const host of [true, false]) {
    for (const bad of [new ArrayBuffer(16), null, 'null', '{', limit + ' ']) {
      expect(() => reader.read(bad, host)).toThrow()
    }
  }
})
