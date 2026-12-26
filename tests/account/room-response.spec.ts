import { expect } from '@playwright/test'
import { validResponse } from '../../src/account/accountResponse'
import { player, setup } from '../fixtures/clubPlayers'
import { test } from '../fixtures/clubServer'

test('claim, open and follow require the credentials of the selected role', () => {
  const id = 'a'.repeat(32)
  const common = { hostId: id, epoch: 1, expiresAt: 1_850_000_060_000 }
  const host = { ...common, hosting: true, lease: 'b'.repeat(32) }
  const guest = { ...common, hosting: false, invite: '' }
  const hostKey = 'B' + 'a'.repeat(86)
  const binding = { userId: id, deviceKey: hostKey, muted: false }
  const handoff = { hostKey, members: [binding] }
  const open = (claim: unknown) => validResponse('rooms/open', { id, claim })
  expect(open(host)).toBe(true)
  expect(open(guest)).toBe(false)
  expect(open(null)).toBe(false)
  for (const claim of [host, guest]) {
    expect(validResponse('rooms/claim', claim)).toBe(true)
    expect(validResponse('rooms/follow', claim)).toBe(false)
    expect(validResponse('rooms/follow', { ...handoff, ...claim })).toBe(true)
  }
  for (const claim of [
    { ...host, epoch: -1 },
    { ...host, expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { ...host, hostId: 'invalid' },
    { ...host, lease: undefined, invite: '' },
    { ...host, lease: id.toUpperCase() },
    { ...host, hosting: 'true' },
    { ...guest, invite: null, lease: host.lease },
  ]) {
    expect(open(claim)).toBe(false)
    expect(validResponse('rooms/claim', claim)).toBe(false)
    expect(validResponse('rooms/follow', { ...handoff, ...claim })).toBe(false)
  }
  for (const invalid of [
    { hostKey: hostKey.slice(1) },
    { members: null },
    { members: [{ ...binding, muted: 1 }] },
    { members: [{ ...binding, deviceKey: '' }] },
    { members: [{ ...binding, userId: undefined }] },
  ])
    expect(validResponse('rooms/follow', { ...host, ...handoff, ...invalid })).toBe(false)
})

test('a loopback activity grants the successor one lease through the account client', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage()
  try {
    const [owner, guest] = await Promise.all([player(club, page, 'River'), player(club, other, 'Lake')])
    const squad = await setup(owner, guest)
    const session = await owner.evaluateHandle(async ({ client }, roomId) => {
      const { id, claim } = await client.call<{ id: string; claim: { lease: string; epoch: number } }>(
        'rooms/open',
        { roomId, name: 'Practice', kind: 'voice', max: 4 },
      )
      return { client, id, claim }
    }, squad)
    const roomId = await session.evaluate(({ id }) => id)
    const proof = await guest.evaluate(async ({ client }, roomId) => {
      const { deviceKey } = await import('/src/rtc/rtcIdentity.ts')
      const entry = await client.call<{ epoch: number; hosting: boolean; invite: string }>('rooms/claim', {
        roomId,
      })
      if (entry.hosting || entry.invite !== '' || 'lease' in entry) throw Error('Unexpected guest grant')
      const body = { roomId, epoch: entry.epoch, deviceKey: await deviceKey() }
      const { proof } = await client.call<{ proof: string }>('rooms/proof', body)
      return { ...body, proof }
    }, roomId)
    const reserved = await session.evaluate(async ({ client, claim, id }, proof) => {
      const { userId } = await client.call<{ userId: string }>('rooms/verify', proof)
      const token = { roomId: id, lease: claim.lease }
      const renewed = await client.call<{ epoch: number; devices: { userId: string }[] }>(
        'rooms/renew',
        token,
      )
      const release = await client.call<{ epoch: number }>('rooms/release', {
        ...token,
        successorId: userId,
        deviceKey: proof.deviceKey,
      })
      return {
        sameEpoch: renewed.epoch === claim.epoch,
        verified: renewed.devices.some((d) => d.userId === userId),
        next: release.epoch,
      }
    }, proof)
    expect(reserved).toEqual({ sameEpoch: true, verified: true, next: 2 })
    const result = await guest.evaluate(
      async ({ client }, body) => {
        const follow = () => client.call<Record<string, unknown>>('rooms/follow', body)
        const first = await follow()
        const second = await follow()
        await client.call('rooms/release', { roomId: body.roomId, lease: first.lease })
        return {
          assigned:
            first.hosting === true && first.hostId === client.user.id && first.hostKey === body.deviceKey,
          exclusive: 'lease' in first && !('invite' in first) && !('lease' in second),
          repeat: second.hosting === false && second.invite === '' && second.epoch === first.epoch,
          epoch: first.epoch,
        }
      },
      { roomId, epoch: proof.epoch, deviceKey: proof.deviceKey },
    )
    expect(result).toEqual({ assigned: true, exclusive: true, repeat: true, epoch: 2 })
  } finally {
    await other.close()
  }
})
