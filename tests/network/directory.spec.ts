import { expectLoginSite } from '../fixtures/developerFixture'
import { quickLobby, signIntoLobby } from '../fixtures/emailFixture'
import { expect, test, type WebSocketRoute } from '@playwright/test'

const directory = 'https://api.weavora.nullptr.work/v1/nodes'
const official = {
  name: 'api.weavora.nullptr.work',
  url: 'wss://api.weavora.nullptr.work/ws',
  official: true,
}
const ipCenter = { name: '101.42.1.164:18080', url: 'ws://101.42.1.164:18080/ws', official: true }
const ipDirectory = 'http://101.42.1.164:18080/v1/nodes'
const secure = { name: 'center.example.org', url: 'wss://center.example.org:8443/ws', official: true }
const approved = { name: 'node.example.org', url: 'wss://node.example.org/ws', official: false }
const plain = { ...approved, url: 'ws://node.example.org/ws' }
const headers = { 'Access-Control-Allow-Origin': '*' }
const remoteSocket = /^wss?:\/\/(?!127\.0\.0\.1:)/

test.beforeEach(async ({ page }) => {
  // Fail closed on an unexpected origin, including the built-in domain.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort())
  await page.routeWebSocket(remoteSocket, (socket) => socket.close())
})

test('signaling follows the selected mode and only keeps a valid explicit server', async ({ page }) => {
  await page.goto('/mark.svg')
  const profiles = await page.evaluate(async () => {
    const path = '/src/shared.tsx'
    const { readSettings }: typeof import('../../src/shared') = await import(path)
    return [
      {},
      { server: 'wss://self.example.org/custom' },
      { signalMode: 'custom', server: 'wss://self.example.org/custom' },
      { signalMode: 'custom', server: 'ws://self.example.org/ws' },
      { signalMode: 'custom', server: 'ws://101.42.1.164:8888/ws' },
      { signalMode: 'custom', server: 'wss://101.42.1.164/ws' },
      { signalMode: 'custom', server: 'ws://192.168.1.1/ws' },
      { signalMode: 'node', server: 'wss://self.example.org/custom' },
      { lanMode: true, server: '', stun: '' },
      { signalMode: 'off', server: 'wss://self.example.org/ws' },
    ].map((saved) => {
      localStorage.setItem('weavora', JSON.stringify(saved))
      const { server, signalMode, lanMode } = readSettings()
      return { server, signalMode, lanMode }
    })
  })
  expect(profiles).toEqual([
    { signalMode: 'auto', server: '', lanMode: false },
    { signalMode: 'auto', server: '', lanMode: false },
    { signalMode: 'custom', server: 'wss://self.example.org/custom', lanMode: false },
    { signalMode: 'custom', server: 'ws://self.example.org/ws', lanMode: false },
    { signalMode: 'custom', server: 'ws://101.42.1.164:8888/ws', lanMode: false },
    { signalMode: 'custom', server: 'wss://101.42.1.164/ws', lanMode: false },
    { signalMode: 'off', server: '', lanMode: false },
    { signalMode: 'off', server: '', lanMode: false },
    { signalMode: 'auto', server: '', lanMode: true },
    { signalMode: 'off', server: '', lanMode: false },
  ])
})

test('directory validation excludes unknown origins and never persists a server list', async ({ page }) => {
  let requests = 0
  const nodes = [
    official,
    approved,
    approved,
    plain,
    { ...approved, url: 'wss://[2400:3200::1]:8443/ws', name: '官方' },
    { ...approved, official: true, url: 'wss://other.example.org/ws' },
    ...[
      'http://node.example.org/ws',
      'ws://node.example.org:80/ws',
      'ws://10.1.2.3/ws',
      'wss://node.example.org/ws?private=1',
      'wss://user@node.example.org/ws',
      'wss://node.example.org/custom',
      'wss://node.example.org:443/ws',
      'wss://localhost/ws',
      'wss://192.168.1.1/ws',
      'wss://[::1]/ws',
      'wss://[::ffff:101:101]/ws',
      'wss://0x01010101/ws',
      'wss://not-a-host.local/ws',
      '1.1.1.1:443',
    ].map((url) => ({ ...approved, url })),
  ]
  await page.route(directory, (route) => {
    requests++
    expect(route.request().headers().referer).toBeUndefined()
    return route.fulfill({ headers, json: { nodes } })
  })
  await page.goto('/mark.svg')
  expect(
    await page.evaluate(async () => {
      const { loadNodes } = await import('/src/network/directory.ts')
      return loadNodes()
    }),
  ).toEqual([official.url, approved.url, 'wss://[2400:3200::1]:8443/ws'])
  expect(requests).toBe(1)
  expect(await page.evaluate(() => localStorage.getItem('weavora'))).toBeNull()
})

test('an old IP preference never enables IP test login on launch or reload', async ({ page }) => {
  await page.addInitScript(
    (center) => localStorage.setItem('weavora', JSON.stringify({ center })),
    ipCenter.url,
  )
  const attempted: string[] = []
  await page.route(ipDirectory, (route) => {
    attempted.push(route.request().url())
    return route.abort()
  })
  await page.goto('/')
  for (let i = 0; i < 2; i++) {
    await expect(page.getByRole('checkbox', { name: 'IP 测试模式' })).toHaveCount(0)
    await expectLoginSite(page, 'api.weavora.nullptr.work')
    await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
    await page.reload()
  }
  expect(attempted).toEqual([])
})

test('new rooms revalidate selected nodes and fail closed on withdrawal or unavailable directory', async ({
  page,
}) => {
  let requests = 0
  await page.route(directory, (route) => {
    requests++
    if (requests === 1) return route.fulfill({ headers, json: { nodes: [official, approved] } })
    if (requests === 2) return route.fulfill({ headers, json: { nodes: [official] } })
    if (requests === 3) return route.fulfill({ headers, json: { nodes: [{ ...approved, official: true }] } })
    return route.abort()
  })
  await page.goto('/mark.svg')
  const result = await page.evaluate(async (node) => {
    const path = '/src/network/directory.ts'
    const { chooseNode }: typeof import('../../src/network/directory') = await import(path)
    return [
      await chooseNode(node),
      await chooseNode(node).catch((e) => e.message),
      await chooseNode(),
      await chooseNode(node).catch((e) => e.message),
      await chooseNode(),
    ]
  }, approved.url)
  expect(result).toEqual([
    approved.url,
    expect.stringContaining('离线或移出目录'),
    official.url,
    expect.stringContaining('无法获取公共节点目录'),
    official.url,
  ])
  expect(requests).toBe(5)
})

test('dual-entry directories require the selected center and exclude its alternate address', async ({
  page,
}) => {
  const nodes = [official, ipCenter, approved, plain, { ...official, official: false }]
  await page.route(directory, (route) => route.fulfill({ headers, json: { nodes } }))
  await page.route(ipDirectory, (route) => route.fulfill({ headers, json: { nodes } }))
  await page.goto('/mark.svg')
  const result = await page.evaluate(
    async ({ center, plain }) => {
      const path = '/src/network/directory.ts'
      const { chooseNode, loadNodes }: typeof import('../../src/network/directory') = await import(path)
      return {
        ws: await loadNodes(undefined, center),
        wss: await loadNodes(),
        pinned: await chooseNode(plain).catch((e) => e.message),
      }
    },
    { center: ipCenter.url, plain: plain.url },
  )
  expect(result).toEqual({
    ws: [ipCenter.url, approved.url, plain.url],
    wss: [official.url, approved.url],
    pinned: expect.stringContaining('离线或移出目录'),
  })
  // A regular node, or a spurious third "official" entry, cannot stand in for the center.
  for (const invalid of [
    [ipCenter, { ...official, official: false }, approved],
    [ipCenter, approved, official],
  ]) {
    nodes.splice(0, nodes.length, ...invalid)
    const result = await page.evaluate(async (center) => {
      const path = '/src/network/directory.ts'
      const { chooseNode, loadNodes }: typeof import('../../src/network/directory') = await import(path)
      return [await loadNodes(undefined, center).catch((e) => e.message), await chooseNode(undefined, center)]
    }, official.url)
    expect(result).toEqual([expect.stringContaining('无法获取公共节点目录'), official.url])
  }
})

test('a saved WSS center handles authenticated number requests, publication and HTTPS invitations', async ({
  page,
}) => {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const numbers = 'wss://center.example.org:8443/numbers'
  const calls: string[][] = []
  await page.addInitScript(
    (center) => localStorage.setItem('weavora', JSON.stringify({ center, stun: '' })),
    secure.url,
  )
  const tickets = new Set<string>()
  await page.routeWebSocket(remoteSocket, (ws) => {
    let first = true
    ws.onMessage((frame) => {
      if (first) {
        first = false
        const ticket = String(frame)
        expect(ticket).toMatch(/^[a-f0-9]{64}$/)
        expect(tickets.has(ticket)).toBe(false)
        tickets.add(ticket)
        return
      }
      const msg = JSON.parse(String(frame))
      calls.push([ws.url(), msg.type])
      if (msg.type === 'create')
        ws.send(JSON.stringify({ type: 'created', room: msg.room, owner: 'x', link: true }))
      if (msg.type === 'publish') {
        expect(msg.url).toBe(secure.url)
        ws.send(JSON.stringify({ type: 'published', number: '123456789' }))
      }
    })
  })
  await page.goto('/')
  await signIntoLobby(page, '测试', true, true)
  await page.reload()
  await quickLobby(page)
  await click('加入房间')
  await page.getByPlaceholder('房主发来的邀请').fill('123456789')
  await click('确认加入')
  await expect.poll(() => calls).toEqual([[numbers, 'request']])
  await click('取消加入')
  await click('创建房间')
  await click('创建并进入')
  await expect
    .poll(() => calls)
    .toEqual([
      [numbers, 'request'],
      [secure.url, 'create'],
      [numbers, 'publish'],
    ])
  await click('邀请队友')
  const shared = await page.getByLabel('邀请', { exact: true }).inputValue()
  expect(shared).toMatch(/^WVI\.[\w-]+$/)
  expect(Buffer.from(shared.slice(4), 'base64url').toString()).toMatch(
    /^wss:\/\/center\.example\.org:8443\/ws#[\w-]{22}$/,
  )
  await expect(page.locator('dialog')).not.toContainText('center.example.org:8443')
  await click('手动交换')
  const manual = page.getByLabel('邀请', { exact: true })
  await expect(manual).toHaveValue(/^WV1\./)
  const previous = await manual.inputValue()
  await click('关闭弹窗')
  await click('查看房间号')
  await expect(page.getByLabel('九位房间号', { exact: true })).toHaveValue('123 456 789')
  await click('手动交换')
  await expect(manual).toHaveValue(previous)
})

test('reconnect and invite renewal stay on the signed-in center and obtain fresh tickets', async ({
  page,
}) => {
  await page.addInitScript(
    (server) => localStorage.setItem('weavora', JSON.stringify({ server, signalMode: 'node', stun: '' })),
    approved.url,
  )
  let refreshes = 0
  await page.route(directory, (route) => {
    refreshes++
    return route.fulfill({ headers, json: { nodes: [official, approved] } })
  })
  const published: string[] = []
  const created: string[] = []
  const tickets = new Set<string>()
  let active: WebSocketRoute
  await page.routeWebSocket(remoteSocket, (ws) => {
    let authenticated = false
    ws.onMessage((frame) => {
      if (!authenticated) {
        expect(String(frame)).toMatch(/^[a-f0-9]{64}$/)
        expect(tickets.has(String(frame))).toBe(false)
        tickets.add(String(frame))
        authenticated = true
        return
      }
      const msg = JSON.parse(String(frame))
      if (ws.url() === new URL('/numbers', official.url).href) {
        expect(msg.type).toBe('publish')
        published.push(msg.url)
        ws.send(JSON.stringify({ type: 'published', number: '123456789' }))
        return
      }
      expect(msg.type).toBe('create')
      created.push(ws.url())
      active = ws
      ws.send(JSON.stringify({ type: 'created', room: msg.room, owner: 'owner', link: true }))
    })
  })
  await page.goto('/')
  await signIntoLobby(page, '房主')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('创建房间')
  await click('创建并进入')
  await expect.poll(() => published).toEqual([official.url])
  await click('邀请队友')
  const field = page.getByLabel('邀请', { exact: true })
  const original = await field.inputValue()
  expect(original).toMatch(/^WVI\.[\w-]+$/)
  expect(Buffer.from(original.slice(4), 'base64url').toString()).toMatch(
    /^wss:\/\/api\.weavora\.nullptr\.work\/ws#[\w-]{22}$/,
  )
  await active!.close()
  await expect.poll(() => published.length).toBe(2)
  await expect(field).toHaveValue(original)
  await click('撤销全部邀请')
  await expect.poll(() => published.length).toBe(3)
  await expect(field).not.toHaveValue(original)
  expect(created).toEqual([official.url, official.url, official.url])
  expect(published).toEqual(created)
  expect(tickets.size).toBe(6)
  expect(refreshes).toBe(0)
})
