import { expect, test } from '@playwright/test'

test('host ignores the losing channel closing before hello but reports the last failure', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const room = new Room(
      { name: 'Host', avatar: '' },
      { server: '', lan: '', stun: [], track },
      noop,
      noop,
      noop,
    )
    room.create('Race', 2)
    const first = room['link']('guest')
    const second = room['link']('guest')
    first.round = 1
    second.round = 2
    const paths = new Set<typeof first>()
    for (const link of [first, second]) {
      room['race'](link, paths)
      link.channelOpened = true
      link.onOpen?.()
    }
    second.onClose?.()
    const quiet = second.closed && !first.closed && !room.state.error
    first.onClose?.()
    const reported = first.closed && !!room.state.error
    await room.leave(true)
    await audio.close()
    return { quiet, reported }
  })
  expect(result).toEqual({ quiet: true, reported: true })
})
