import { expect, test } from '@playwright/test'
import {
  activeStatus,
  readFileCommand,
  recoveryReply,
  transferAction,
  type TransferStatus,
} from '../../src/files/fileControl'

const active = ['queued', 'pending', 'choosing', 'transferring', 'paused', 'reconnecting'] as const
const final = ['complete', 'rejected', 'cancelled', 'failed'] as const
const commands = [
  'accept',
  'reject',
  'busy',
  'pause',
  'continue',
  'progress',
  'ack',
  'end',
  'checkpoint',
  'resume',
  'cancel',
  'fail',
  'unknown',
]

test('ordinary transfer commands depend on the local direction and exact stage', () => {
  const allowed = (status: TransferStatus, direction: 'send' | 'receive') =>
    commands.map((type) => transferAction(direction, status, type)).filter(Boolean)
  const stop = ['cancel', 'fail']
  for (const status of active) expect(activeStatus(status)).toBe(true)
  for (const status of ['queued', 'choosing'] as const) {
    expect(allowed(status, 'send')).toEqual(['ack', ...stop])
    expect(allowed(status, 'receive')).toEqual(['invalid', ...stop])
  }
  expect(allowed('pending', 'send')).toEqual(['accept', 'reject', 'busy', 'ack', ...stop])
  expect(allowed('pending', 'receive')).toEqual(['invalid', ...stop])
  for (const status of ['transferring', 'paused'] as const) {
    expect(allowed(status, 'send')).toEqual(['pause', 'continue', 'progress', 'ack', ...stop])
    expect(allowed(status, 'receive')).toEqual(['pause', 'continue', 'end', ...stop])
  }
  // ack still needs a finishing sender. The recovery verifier rejects a crossed checkpoint/resume.
  expect(allowed('reconnecting', 'send')).toEqual(['ack', 'checkpoint', 'resume', ...stop])
  expect(allowed('reconnecting', 'receive')).toEqual(['checkpoint', 'resume', ...stop])
  for (const status of final) {
    expect(activeStatus(status)).toBe(false)
    expect(allowed(status, 'send')).toEqual([])
    expect(allowed(status, 'receive')).toEqual([])
  }
})

test('a recovery barrier cannot bypass direction, consent or a terminal decision', () => {
  for (const status of [...active, ...final]) {
    expect(recoveryReply('receive', status, 'ready')).toBeUndefined()
    expect(recoveryReply('send', status, 'resync')).toBeUndefined()
  }
  for (const status of ['transferring', 'paused', 'reconnecting'] as const) {
    expect(recoveryReply('send', status, 'ready')).toBe('resync')
    expect(recoveryReply('receive', status, 'resync')).toBe('checkpoint')
  }
  for (const status of ['failed', 'cancelled'] as const) {
    expect(recoveryReply('send', status, 'ready')).toBe('cancel')
    expect(recoveryReply('receive', status, 'resync')).toBe('cancel')
  }
  for (const status of ['queued', 'pending', 'choosing', 'rejected'] as const) {
    expect(recoveryReply('send', status, 'ready')).toBeUndefined()
    expect(recoveryReply('receive', status, 'resync')).toBeUndefined()
  }
  expect(recoveryReply('receive', 'complete', 'resync')).toBe('ack')
  expect(recoveryReply('send', 'complete', 'ready')).toBeUndefined()
})

test('only a signed-grant envelope has the larger size limit and payloads are left for the owner', () => {
  const id = 'x'.repeat(22)
  const command = (type: string, length: number) => JSON.stringify({ id, type }).padEnd(length)
  expect(readFileCommand(command('offer', 1024))).toEqual({ id, type: 'offer' })
  expect(readFileCommand(command('assistGrant', 4096))).toEqual({ id, type: 'assistGrant' })
  for (const bad of [
    command('offer', 1025),
    command('assistHave', 1025),
    command('assistGrant', 4097),
    null,
    new ArrayBuffer(64),
    'null',
    '{',
    '{}',
    ...[id + 'x', id.slice(1), id.slice(1) + '/', 1].map((id) => JSON.stringify({ id })),
  ])
    expect(readFileCommand(bad)).toBeUndefined()
  const malformed = { id, type: 'resume', bytes: '0', paused: 0, sum: [] }
  expect(readFileCommand(JSON.stringify(malformed))).toEqual(malformed)
})
