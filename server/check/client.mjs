// Smoke test using the existing Weavora Room, Signal, and WebRTC implementations.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { listener } from './listener.mjs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import { chromium } from '@playwright/test'

const [bin] = process.argv.slice(2)
if (!bin) throw Error('Expected signal binary path')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const dev = await createServer({
  root: fileURLToPath(new URL('../../', import.meta.url)),
  cacheDir: 'node_modules/.vite-signal',
  server: { host: '127.0.0.1', port: 0, hmr: false },
})
const child = spawn(resolve(bin), ['-listen', '127.0.0.1:0'], {
  env: { ...process.env, WEAVORA_PROTOCOL_TEST: '1' },
  stdio: ['ignore', 'ignore', 'pipe'],
})
const exit = once(child, 'exit')
const rooms = []
async function until(label, check) {
  for (let i = 0; i < 180; i++) {
    if (await check()) return
    await sleep(80)
  }
  for (const room of rooms)
    console.error(
      await room.evaluate(({ state }) => ({
        phase: state.phase,
        error: state.error,
        status: state.members.map((m) => m.status),
      })),
    )
  throw Error('Timeout waiting for ' + label)
}
try {
  const address = await listener(child)
  await dev.listen()
  const url = 'ws://' + address + '/ws'
  for (const name of ['Host', 'A', 'B']) {
    const page = await browser.newPage({ locale: 'zh-CN' })
    await page.goto(dev.resolvedUrls.local[0] + 'mark.svg')
    const room = await page.evaluateHandle(
      async ({ name, url }) => {
        const { Room } = await import('/src/rtc/rtc.ts')
        const audio = new AudioContext()
        const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
        return new Room(
          { name, avatar: '' },
          { server: url, lan: '', allowLocal: true, stun: [], track },
          () => {},
          () => {},
          () => {},
        )
      },
      { name, url },
    )
    rooms.push(room)
  }
  const [host, a, b] = rooms
  const connected = async () =>
    (
      await Promise.all(
        rooms.map((room) =>
          room.evaluate(
            (r) =>
              r.state.phase === 'connected' &&
              r.state.members.length === 3 &&
              r.state.members.every(
                (m) =>
                  m.status === 'connected' &&
                  (m.id === r.state.me ||
                    (r.links.get(m.id)?.active && r.links.get(m.id).control.readyState === 'open')),
              ),
          ),
        ),
      )
    ).every(Boolean)
  await host.evaluate((r) => r.create('Local test', 4, 'test'))
  await until('room creation', () => host.evaluate((r) => !!r.state.code))
  const code = await host.evaluate((r) => r.state.code)
  const invitation = url + '#' + code
  await Promise.all([a, b].map((peer) => peer.evaluate((r, invite) => r.join(invite, 'test'), invitation)))
  await until('all three RTC peers', connected)
  console.log('PASS full invitation, password and three peer connections')
  await host.evaluate((r) => r.revoke())
  await until('code rotation', () => host.evaluate((r, c) => !!r.state.code && r.state.code !== c, code))
  await host.evaluate((r) => r.send('rotate'))
  await until('rotation sync', () => a.evaluate((r) => r.state.messages.some((m) => m.text === 'rotate')))
  const before = await a.evaluateHandle((r) => ({
    link: r.links.get(r.state.host),
    ip: r.state.members.find((m) => m.id === r.state.me).ip,
  }))
  await before.evaluate((s) => s.link.control.close())
  await until(
    'reconnection',
    async () =>
      (await connected()) &&
      a.evaluate(
        (r, s) =>
          r.links.get(r.state.host) !== s.link &&
          r.state.members.find((m) => m.id === r.state.me).ip === s.ip,
        before,
      ),
  )
  console.log('PASS room credential rotation and automatic reconnect with unchanged game IP')
  child.kill()
  await exit
  await until('offline signaling', () => host.evaluate((r) => !r.state.code))
  await a.evaluate((r) => r.send('offline'))
  for (const room of [host, b])
    await until('peer chat', () => room.evaluate((r) => r.state.messages.some((m) => m.text === 'offline')))
  assert.equal(await connected(), true)
  console.log('PASS peer chat survives local signal server exit')
} finally {
  if (child.exitCode === null && !child.killed) child.kill()
  await Promise.all([browser.close(), dev.close()])
}
