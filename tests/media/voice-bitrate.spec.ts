import { expect, test, type Page } from '@playwright/test'
import type { VoiceQuality } from '../../src/media/voiceQuality'

type Start = [profile?: VoiceQuality, peers?: number]

async function directVoice(page: Page, forward: Start = [], backward: Start = []) {
  await page.goto('/mark.svg')
  const profiles = { forward, backward }
  return page.evaluateHandle(async ({ forward, backward }) => {
    const path = '/src/rtc/rtcLink.ts'
    const { Link }: typeof import('../../src/rtc/rtcLink') = await import(path)
    const quality = '/src/media/voiceQuality.ts'
    const { voiceLimit }: typeof import('../../src/media/voiceQuality') = await import(quality)
    const a = new Link([])
    const b = new Link([])
    const ctx = new AudioContext({ sampleRate: 48000 })
    const audio = ctx.createMediaStreamDestination()
    audio.channelCount = 1
    const source = ctx.createOscillator()
    source.connect(audio)
    source.start()
    const [track] = audio.stream.getAudioTracks()
    track.contentHint = 'speech'
    // Match Room: apply the first audio transaction only once the selected
    // transport has opened. Before that Chromium may still reset the encoder.
    const ready = [a, b].map(
      (link) =>
        new Promise<void>((resolve) => {
          link.onOpen = resolve
        }),
    )
    await a.accept(await b.describe(await a.describe()))
    await Promise.all(ready)
    await Promise.all([a.enable(track, ...forward), b.enable(track, ...backward)])
    const mic = a.pc.getTransceivers().find((t) => t.sender.track === track)!
    const sender = mic.sender
    const other = b.pc.getSenders().find((s) => s.track === track)!
    const realStats = a.pc.getStats.bind(a.pc)
    // Only substitute receiver feedback. Keep the real peer connection,
    // codec and asynchronous setParameters, including unchanged polls.
    function feedback(link: InstanceType<typeof Link>, timestamp: number, fractionLost: number) {
      link.pc.getStats = async () =>
        new Map<string, object>([
          // The screen soundtrack has its own audio transceiver. Its
          // newer loss report must not throttle or mask microphone feedback.
          ['screen', { type: 'outbound-rtp', kind: 'audio', mid: link.screenAudio.mid }],
          [
            'remote-screen',
            {
              type: 'remote-inbound-rtp',
              kind: 'audio',
              localId: 'screen',
              timestamp: timestamp + 10,
              fractionLost: 0.6,
            },
          ],
          ['remote-audio', { type: 'remote-inbound-rtp', kind: 'audio', timestamp, fractionLost }],
          [
            'remote-video',
            { type: 'remote-inbound-rtp', kind: 'video', timestamp: timestamp + 10, fractionLost: 0.5 },
          ],
          ['local-audio', { type: 'inbound-rtp', kind: 'audio', packetsReceived: 100, packetsLost: 30 }],
        ])
      return link.stats()
    }
    return {
      async opusTarget() {
        const stats = await realStats()
        const row = [...stats.values()].find(
          (r) => r.type === 'outbound-rtp' && r.kind === 'audio' && r.mid === mic.mid,
        )
        if (row?.packetsSent > 0 && stats.get(row.codecId)?.mimeType.toLowerCase() === 'audio/opus')
          return row.targetBitrate
      },
      encodings: () => ({
        audio: sender.getParameters().encodings[0],
        video: a.video.sender.getParameters().encodings[0],
        other: other.getParameters().encodings[0],
      }),
      async limit(profile: VoiceQuality, peers = 1, reverse = false) {
        const link = reverse ? b : a
        link.setVoiceLimit(voiceLimit(profile, peers))
        await link['voiceUpdate']
        return (reverse ? other : sender).getParameters().encodings[0].maxBitrate
      },
      async sample(reports: [number, number][], reverse = false) {
        const link = reverse ? b : a
        const rates = []
        for (const [timestamp, fractionLost] of reports) {
          await feedback(link, timestamp, fractionLost)
          await link['voiceUpdate']
          rates.push((reverse ? other : sender).getParameters().encodings[0].maxBitrate)
        }
        return rates
      },
      async lowerWhileUpdating(timestamp: number) {
        // Pause the real 192 → 256 kbit/s write while the user changes presets.
        const writes: (number | undefined)[] = []
        const set = sender.setParameters.bind(sender)
        let resume!: () => void
        const blocked = new Promise<void>((resolve) => {
          resume = resolve
        })
        let started!: () => void
        const entered = new Promise<void>((resolve) => {
          started = resolve
        })
        sender.setParameters = async (params) => {
          writes.push(params.encodings[0].maxBitrate)
          started()
          await blocked
          await set(params)
        }
        a.setVoiceLimit(voiceLimit('max'))
        const request = feedback(a, timestamp, 0)
        await entered
        a.setVoiceLimit(voiceLimit('hd'))
        a.setVoiceLimit(voiceLimit('smooth'))
        await Promise.resolve()
        const inFlight = writes.length
        resume()
        await request
        await a['voiceUpdate']
        return { inFlight, writes }
      },
      close() {
        a.close()
        b.close()
        track.stop()
        return ctx.close()
      },
    }
  }, profiles)
}

test('default Opus starts at 256 kbit/s and fully recovers after a loss spike', async ({ page }) => {
  const session = await directVoice(page, [], ['ultra'])
  try {
    const initial = await session.evaluate((o) => o.encodings())
    expect(initial.audio).toMatchObject({ maxBitrate: 256000, priority: 'high', networkPriority: 'high' })
    expect(initial.other.maxBitrate).toBe(192000)
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(256000)
    expect(await session.evaluate((o) => o.sample([[1, 0.15]]))).toEqual([48000])
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(48000)
    expect(await session.evaluate((o, reports) => o.sample(reports), cleanReports(2, 9))).toEqual([
      48000, 64000, 80000, 96000, 128000, 160000, 192000, 256000, 256000,
    ])
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(256000)
    expect((await session.evaluate((o) => o.encodings())).other).toEqual(initial.other)
  } finally {
    await session.evaluate((o) => o.close())
  }
})

test('each direct Opus sender prioritizes voice, adapts to fresh receiver reports and recovers independently', async ({
  page,
}) => {
  const session = await directVoice(page, ['smooth'], ['hd'])
  try {
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(64000)
    const initial = await session.evaluate((o) => o.encodings())
    expect(initial.audio).toMatchObject({ maxBitrate: 64000, priority: 'high', networkPriority: 'high' })
    expect(initial.other.maxBitrate).toBe(128000)
    expect(initial.video.priority).not.toBe('high')
    expect(await session.evaluate((o) => o.limit('hd'))).toBe(64000)
    // report timestamp, fraction lost, expected target kb/s
    const cases: [number, number, number][] = [
      [1, 0, 64],
      [1, 0, 64], // one unique clean report is insufficient
      [2, 0, 80],
      [3, 0.07, 64],
      [3, 0.07, 64], // same RTCP report
      [2, 0.12, 64], // out of order
      [4, 0.04, 64],
      [5, 0.14, 32],
      [6, 0.12, 16],
      [7, 0.25, 16], // floor
      [8, 0, 16],
      [9, 0.02, 16], // interrupted recovery
      [10, 0, 16],
      [11, 0, 24],
      [12, 0, 32],
      [13, 0, 48],
      [14, 0, 64],
      [15, 0, 80],
      [16, 0, 96],
      [17, 0, 128],
      [18, 0, 128], // ceiling
      [19, 0.02, 96], // rates above 80 require a clean connection
      [20, 0.03, 80],
      [21, 0, 80],
      [22, 0, 96],
      [23, 0, 128],
      [24, 0.07, 64], // no extra time spent at high rates after a loss spike
      [25, 0, 64],
      [26, 0, 80],
      [27, 0, 96],
      [28, 0, 128],
      [29, 0.12, 48],
      [30, 0, 48],
      [31, 0, 64],
      [32, 0, 80],
      [33, 0, 96],
      [34, 0, 128],
    ]
    const samples = await session.evaluate((o, rows) => o.sample(rows.map(([t, loss]) => [t, loss])), cases)
    expect(samples).toEqual(cases.map(([, , kbps]) => kbps * 1000))
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(128000)
    const final = await session.evaluate((o) => o.encodings())
    expect(final.audio).toMatchObject({ maxBitrate: 128000, priority: 'high', networkPriority: 'high' })
    expect(final.video).toEqual(initial.video)
    expect(final.other).toEqual(initial.other)
  } finally {
    await session.evaluate((o) => o.close())
  }
})

function cleanReports(first: number, count: number): [number, number][] {
  return Array.from({ length: count }, (_, i) => [first + i, 0])
}

test('live profile ceilings reach 192 and 256 kbit/s Opus while only the lossy direction backs off', async ({
  page,
}) => {
  const session = await directVoice(page, ['auto'], ['auto'])
  try {
    const initial = await session.evaluate(
      async (o, clean) => {
        await o.limit('ultra')
        await o.limit('max', 1, true)
        return Promise.all([o.sample(clean), o.sample(clean, true)])
      },
      cleanReports(1, 8),
    )
    expect(initial).toEqual([
      [64000, 80000, 96000, 128000, 160000, 192000, 192000, 192000],
      [64000, 80000, 96000, 128000, 160000, 192000, 256000, 256000],
    ])
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(192000)
    expect(await session.evaluate((o) => o.limit('max'))).toBe(192000)
    expect(await session.evaluate((o) => o.sample([[9, 0]]))).toEqual([256000])
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(256000)
    expect(
      await session.evaluate((o) =>
        o.sample([
          [10, 0.15],
          [10, 0.15],
        ]),
      ),
    ).toEqual([48000, 48000])
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(48000)
    expect((await session.evaluate((o) => o.encodings())).other.maxBitrate).toBe(256000)
    expect(await session.evaluate((o) => o.limit('smooth'))).toBe(48000)
    expect(await session.evaluate((o) => o.limit('max'))).toBe(48000)
    expect(await session.evaluate((o, reports) => o.sample(reports), cleanReports(11, 2))).toEqual([
      48000, 64000,
    ])
    expect(await session.evaluate((o) => o.limit('smooth'))).toBe(64000)
    expect(await session.evaluate((o, reports) => o.sample(reports), cleanReports(13, 2))).toEqual([
      64000, 64000,
    ])
  } finally {
    await session.evaluate((o) => o.close())
  }
})

test('automatic limits share the voice budget across peers and rapid decreases win over pending writes', async ({
  page,
}) => {
  const session = await directVoice(page, ['auto', 2], ['auto', 11])
  try {
    const initial = await session.evaluate((o) => o.encodings())
    expect(initial.audio.maxBitrate).toBe(64000)
    expect(initial.other.maxBitrate).toBe(32000)
    expect(await session.evaluate((o, reports) => o.sample(reports), cleanReports(1, 7))).toEqual([
      64000, 80000, 96000, 128000, 160000, 192000, 256000,
    ])
    // Round down to a supported Opus rate for non-divisors of the 512 kb/s budget.
    expect(await session.evaluate((o) => o.limit('auto', 3))).toBe(160000)
    expect(await session.evaluate((o) => o.limit('auto', 4))).toBe(128000)
    expect(await session.evaluate((o) => o.limit('auto', 11))).toBe(32000)
    expect(await session.evaluate((o) => o.limit('auto', 1))).toBe(32000)
    expect(await session.evaluate((o, reports) => o.sample(reports), cleanReports(8, 7))).toEqual([
      48000, 64000, 80000, 96000, 128000, 160000, 192000,
    ])
    expect(await session.evaluate((o) => o.lowerWhileUpdating(15))).toEqual({
      inFlight: 1,
      writes: [256000, 64000],
    })
    await expect.poll(() => session.evaluate((o) => o.opusTarget())).toBe(64000)
    expect((await session.evaluate((o) => o.encodings())).audio).toMatchObject({
      maxBitrate: 64000,
      priority: 'high',
    })
  } finally {
    await session.evaluate((o) => o.close())
  }
})

test('an unavailable priority hint does not break direct voice settings', async ({ page }) => {
  await page.goto('/mark.svg')
  const actual = await page.evaluate(async () => {
    const path = '/src/rtc/rtcLink.ts'
    const { Link }: typeof import('../../src/rtc/rtcLink') = await import(path)
    const a = new Link([])
    const ctx = new AudioContext()
    const [track] = ctx.createMediaStreamDestination().stream.getAudioTracks()
    try {
      await a.describe()
      const sender = a.pc.getTransceivers().find((t) => t.receiver.track === a.remoteTrack)!.sender
      const set = sender.setParameters.bind(sender)
      const writes: (number | undefined)[] = []
      sender.setParameters = async (params) => {
        writes.push(params.encodings[0].maxBitrate)
        if (params.encodings[0].networkPriority === 'high') {
          throw new DOMException('Unsupported hint', 'NotSupportedError')
        }
        await set(params)
      }
      await a.enable(track)
      return [writes, sender.track === track, sender.getParameters().encodings[0].maxBitrate]
    } finally {
      a.close()
      track.stop()
      await ctx.close()
    }
  })
  expect(actual).toEqual([[256000, 256000], true, 256000])
})
