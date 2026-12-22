import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, test } from '@playwright/test'

test('local IPv6 assistance never starts while viewing or changing connection preferences', async ({
  page,
}) => {
  let helpers = 0
  await page.route('**/desktop/**', (r) => r.fulfill({ status: 204 }))
  await page.route('**/network/ipv6', (r) => {
    helpers++
    return r.fulfill({ status: 204 })
  })
  await page.addInitScript(() => {
    if (!localStorage.getItem('weavora'))
      localStorage.setItem('weavora', JSON.stringify({ name: '房主', stun: 'stun:127.0.0.1:3478' }))
  })
  const settings = async () => {
    await page.goto('/#native=' + 'b'.repeat(64))
    await signIntoLobby(page, '房主')
    await page.getByTitle('网络设置').click()
    await expect(page.locator('.network-options')).not.toContainText(/IPv6|STUN/)
  }
  await settings()
  const toggle = page.getByRole('switch', { name: '联机辅助' })
  await expect(toggle).toBeChecked()
  await toggle.uncheck()
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await page.getByTitle('网络设置').click()
  await expect(toggle).not.toBeChecked()
  expect(helpers).toBe(0)
})

test('desktop bridge can only add a local IPv6 STUN endpoint during automatic direct discovery', async ({
  page,
}) => {
  const key = 'c'.repeat(64)
  let requests = 0
  await page.route('**/network/ipv6', async (r) => {
    const req = r.request()
    expect(req.method()).toBe('POST')
    expect(req.headers().authorization).toBe('Bearer ' + key)
    expect(req.postDataJSON()).toEqual({})
    requests++
    await r.fulfill({ json: { url: 'stun:[2400:3200::1]:49153' } })
  })
  await page.goto('/mark.svg#native=' + key)
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtcLink.ts'
    const native = '/src/platform.ts'
    const { Link }: typeof import('../../src/rtc/rtcLink') = await import(path)
    const { localIPv6 }: typeof import('../../src/platform') = await import(native)
    const passed: string[][] = []
    const attempts: string[] = []
    const urls = ['stun:127.0.0.1:3478']
    window.RTCPeerConnection = class extends RTCPeerConnection {
      setConfiguration(config: RTCConfiguration) {
        passed.push(config.iceServers!.flatMap((server) => server.urls))
        // Simulate a WebView rejecting a helper. Nothing leaves this PC.
        throw Error('unsupported endpoint')
      }
      async setLocalDescription(): Promise<void> {
        attempts.push(this.getConfiguration().iceTransportPolicy!)
        throw Error('stop before gathering')
      }
    }
    for (const mode of [
      'manual',
      'lan',
      'stun off',
      'turn',
      'direct',
      'mesh',
      'off',
      'malformed',
      'non-public',
      'mapped',
      'failed',
    ]) {
      const discover =
        mode === 'off'
          ? undefined
          : async (signal: AbortSignal) => {
              if (mode === 'malformed') return 'turn:[2400:3200::1]:49153'
              if (mode === 'mapped') return 'stun:[::ffff:808:808]:49153'
              if (mode === 'non-public') return 'stun:[::1]:49153'
              if (mode === 'failed') throw Error('unavailable')
              return localIPv6(signal)
            }
      const relay = [{ urls: 'turn:127.0.0.1:3478', username: 'test', credential: 'test' }]
      const link = new Link(
        mode === 'stun off' ? [] : urls,
        mode !== 'lan',
        mode === 'turn' ? relay : [],
        discover,
      )
      if (mode === 'mesh') link.mesh = true
      else if (mode !== 'manual') link.round = mode === 'turn' ? 3 : 1
      await link.describe().catch(() => {})
      link.close()
    }
    return { passed, attempts }
  })
  expect(requests).toBe(2)
  expect(result.passed).toEqual(Array(2).fill(['stun:[2400:3200::1]:49153', 'stun:127.0.0.1:3478']))
  expect(result.attempts).toHaveLength(11)
  expect(result.attempts.filter((x) => x === 'relay')).toHaveLength(1)
})
