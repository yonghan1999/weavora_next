import { expect, test } from '@playwright/test'

// External services stay offline in this UI test. The separate stun-local
// suite exercises actual Chromium ICE and UDP with a loopback STUN endpoint.
test('the IP panel separates direct, mapped, and web addresses and preserves custom nodes', async ({
  page,
}) => {
  const probed: string[] = []
  await page.exposeFunction('recordProbe', (url: string) => probed.push(url))
  await page.addInitScript(() => {
    class Fixture {
      url: string
      localDescription?: { sdp: string }
      onicecandidate?: (e: unknown) => void
      constructor(options: RTCConfiguration) {
        this.url = String(options.iceServers?.[0].urls)
      }
      createDataChannel() {}
      close() {}
      async setLocalDescription() {
        await (window as any).recordProbe(this.url)
        this.onicecandidate?.({ candidate: { type: 'host', address: '2400:3200::1' } })
        this.onicecandidate?.({ candidate: { type: 'host', address: 'test.local' } })
        this.onicecandidate?.({ candidate: { type: 'srflx', address: '100.64.0.4' } })
        this.localDescription = {
          sdp: 'a=candidate:1 1 udp 1234 8.8.4.4 50000 typ srflx raddr 192.168.0.2 rport 50000',
        }
        this.onicecandidate?.({ candidate: null })
      }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: Fixture })
  })
  let web = 0
  await page.route(/^https:\/\/api6?\.ipify\.org\//, (route) => {
    web++
    const v6 = route.request().url().includes('api6.')
    return route.fulfill({ body: v6 ? '::1' : '1.1.1.1\n', headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await page.getByPlaceholder('输入你的昵称').fill('雨音')
  await button('进入大厅').click()
  await page.getByTitle('网络诊断与公网 IP').click()
  expect(probed).toEqual([])
  await button('检测公网 IP').click()
  await expect(page.getByText('8.8.4.4', { exact: true })).toHaveCount(1)
  await expect(page.getByText('2400:3200::1')).toBeVisible()
  await expect(page.locator('dialog')).not.toContainText('100.64.0.4')
  const cn = ['stun:stun.miwifi.com:3478', 'stun:stun.hitv.com:3478', 'stun:stun.chat.bilibili.com:3478']
  expect(probed.sort()).toEqual([...cn].sort())
  expect(web).toBe(0)
  await button('通过 ipify 查询网页出口 IP').click()
  await expect(page.getByText('1.1.1.1', { exact: true })).toBeVisible()
  await expect(page.locator('.ip-line')).toHaveCount(3)
  await page.getByText('高级网络设置').click()
  const field = page.getByLabel('STUN 节点 · 每行一个')
  await field.fill('stun:custom.example:3478')
  await expect(page.getByText('8.8.4.4')).toHaveCount(0)
  await button('添加国内节点').click()
  await button('添加国内节点').click()
  await button('添加国际节点').click()
  const list = [
    'stun:custom.example:3478',
    ...cn,
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
  ].join('\n')
  await expect(field).toHaveValue(list)
  await button('完成').click()
  const prefs = await page.evaluate(() => localStorage.getItem('weavora')!)
  expect(JSON.parse(prefs).stun).toBe(list)
  expect(prefs).not.toMatch(/8\.8\.4\.4|1\.1\.1\.1|2400:3200/)
  await page.reload()
  await page.getByTitle('网络诊断与公网 IP').click()
  await expect(field).toHaveValue(list)
  await button('仅本地直连').click()
  await button('完成').click()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!).stun)).toBe('')
})

test('IP classification rejects local, documentation and malformed addresses', async ({ page }) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/stun.ts'
    const { publicIP, validateServers, diagnose }: typeof import('../src/stun') = await import(path)
    const notPublic = [
      '127.0.0.1',
      '169.254.4.5',
      '172.16.2.1',
      '10.1.2.3',
      '100.127.1.2',
      '203.0.113.9',
      '::ffff:192.168.1.1',
      '::1',
      'fe80::1',
      'fd12::1',
      '2001:db8::1',
      'bad.local',
      '2001:4860::1%eth0',
      '12345',
    ]
    const controller = new AbortController()
    controller.abort()
    const [entry] = await diagnose(['stun:localhost:3478'], controller.signal)
    const invalid = ['stun:test.com:0', 'stun:test.com:65536', 'turn:example.com', 'stun:me@host:3478']
    return {
      rejected: notPublic.every((v) => !publicIP(v)),
      valid: publicIP('::ffff:1.1.1.1'),
      status: entry.status,
      invalid: invalid.every((value) => {
        try {
          validateServers(value)
          return false
        } catch {
          return true
        }
      }),
    }
  })
  expect(result).toEqual({ rejected: true, valid: '1.1.1.1', status: 'aborted', invalid: true })
})
