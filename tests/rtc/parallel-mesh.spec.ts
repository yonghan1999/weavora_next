import { chromium, expect } from '@playwright/test'
import { test } from '../fixtures/signald'
import { gateway, peer, route } from '../fixtures/wanFixture'

test('four WAN players prepare both ends before admission, then join every peer without serial waits', async ({
  page,
  launchOptions,
  baseURL,
  signald,
}) => {
  const browsers = await Promise.all(Array.from({ length: 3 }, () => chromium.launch(launchOptions)))
  const nets = await Promise.all(
    ['8.8.8.8', '1.1.1.1', '9.9.9.9', '8.8.4.4'].map((ip) => gateway(ip, { slots: 14 })),
  )
  try {
    for (const a of nets) for (const b of nets) if (a !== b) route(a, b)
    const pages = [page, ...(await Promise.all(browsers.map((b) => b.newPage({ baseURL }))))]
    const players = await Promise.all(
      pages.map((p, i) =>
        peer(
          p,
          i ? 'guest' + i : 'Host',
          nets[i],
          nets[i ? 0 : 1],
          undefined,
          undefined,
          signald.url,
          undefined,
          undefined,
          nets.filter((_, j) => j !== i && j !== (i ? 0 : 1)),
        ),
      ),
    )
    const [host, b, c, d] = players
    await host.evaluate(({ room }) => room.create('WAN', 4, 'password'))
    await expect.poll(() => host.evaluate((p) => !!p.room.state.code)).toBe(true)
    const code = await host.evaluate((p) => p.room.state.code)
    for (const [idx, guest] of [b, c, d].entries()) {
      if (guest === d)
        await guest.evaluate(({ room }) => {
          const hello = room['hello'].bind(room)
          room['hello'] = async (link) => {
            Object.assign(window, { release: () => hello(link) })
          }
        })
      await guest.evaluate((p, code) => p.joinLink(code, 'password'), code)
      if (guest === d) {
        await expect
          .poll(() => d.evaluate(({ room }) => [room['meshPool'].size, !!Reflect.get(window, 'release')]))
          .toEqual([2, true])
        for (const p of [b, c])
          await expect.poll(() => p.evaluate(({ room }) => room['meshPool'].size)).toBe(1)
        for (const p of [b, c, d])
          await p.evaluate(({ room }) => {
            const pool = [...room['meshPool']]
            if (
              !pool.every(
                (l) =>
                  !l.peer && !l.pc.remoteDescription && l.pc.getConfiguration().iceCandidatePoolSize === 1,
              )
            )
              throw Error('premature disclosure')
            Object.assign(window, { pools: pool })
          })
        expect(await host.evaluate((p) => p.room.state.members.length)).toBe(3)
        // Hold the first teammate's entire signaling stream. The other
        // pair must finish even if the first has not exchanged SDP yet.
        await d.evaluate(({ room }) => {
          const send = room['exchangeMesh'].bind(room)
          const queue: string[] = []
          let slow = ''
          room['exchangeMesh'] = (id, text) => {
            slow ||= id
            if (id !== slow) return send(id, text)
            queue.push(text)
            return true
          }
          Object.assign(window, {
            independent: () =>
              queue.length > 0 &&
              !room['links'].get(slow)?.active &&
              [...room['links']].some(([id, link]) => id !== room.state.host && id !== slow && link.active),
            resume: () => {
              room['exchangeMesh'] = send
              for (const text of queue) send(slow, text)
            },
          })
          Reflect.get(window, 'release')()
        })
        await expect.poll(() => d.evaluate(() => Reflect.get(window, 'independent')())).toBe(true)
        await d.evaluate(() => Reflect.get(window, 'resume')())
      }
      for (const p of players.slice(0, idx + 2))
        await expect
          .poll(
            () => p.evaluate(({ room }) => room.state.members.filter((m) => m.status === 'connected').length),
            { timeout: 9000 },
          )
          .toBe(idx + 2)
    }
    for (const p of [b, c, d]) {
      expect(
        await p.evaluate(({ room }) =>
          Reflect.get(window, 'pools').every(
            (l: import('../../src/rtc/rtcLink').Link) => l.active && l.fastMesh && room['links'].get(l.peer) === l,
          ),
        ),
      ).toBe(true)
    }
    for (const p of players) {
      expect(await p.evaluate((p) => p.violations)).toEqual([])
      expect(await p.evaluate((p) => p.openTransports())).toBe(3)
      expect(await p.evaluate((p) => p.room['secondPort'].size + p.room['meshPool'].size)).toBe(0)
    }
  } finally {
    await Promise.all(browsers.map((b) => b.close()))
    for (const n of nets) n.close()
  }
})
