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
    const { readSettings }: typeof import('../src/shared') = await import(path)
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

test('directory refresh is explicit, validates node origins and persists only the selection', async ({
  page,
}) => {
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
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const selection = page.getByLabel('建房邀请服务')
  const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))
  await page.goto('/')
  await button('匿名登录').click()
  await page.getByPlaceholder('输入你的昵称').fill('测试')
  await button('进入大厅').click()
  await button('网络设置').click()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(page.getByLabel('中心服务器')).toHaveValue(official.url)
  await expect(selection).toHaveValue('auto')
  expect(requests).toBe(0)
  await button('刷新公共节点').click()
  await expect(selection.locator('optgroup option')).toHaveText([
    '中心 · WSS · api.weavora.nullptr.work',
    '公共 · WSS · node.example.org',
    '公共 · WSS · [2400:3200::1]:8443',
  ])
  await selection.selectOption(approved.url)
  await button('完成').click()
  expect(await prefs()).toMatchObject({ center: official.url, signalMode: 'node', server: approved.url })
  expect(JSON.stringify(await prefs())).not.toContain('2400:3200')
  await page.reload()
  await button('网络设置').click()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(selection).toHaveValue(approved.url)
  expect(requests).toBe(1)
  await selection.selectOption('off')
  await button('完成').click()
  expect(await prefs()).toMatchObject({ signalMode: 'off', server: '' })
  await page.reload()
  await button('网络设置').click()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(selection).toHaveValue('off')
  await button('同一网络').click()
  await expect(selection).toHaveCount(0)
  await button('完成').click()
  expect(await prefs()).toMatchObject({ signalMode: 'off', server: '', lanMode: true })
  expect(requests).toBe(1)
})

test('an explicit IP center survives a restart until the user restores the secure default', async ({
  page,
}) => {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const center = page.getByLabel('中心服务器')
  const selection = page.getByLabel('建房邀请服务')
  await page.goto('/')
  await click('匿名登录')
  await page.getByPlaceholder('输入你的昵称').fill('测试')
  await click('进入大厅')
  await click('网络设置')
  await page.getByText('高级网络设置', { exact: true }).click()
  await center.fill(ipCenter.url)
  await selection.selectOption(ipCenter.url)
  await click('完成')
  await page.reload()
  await click('网络设置')
  await expect(page.getByText(/邀请服务未加密/)).toBeVisible()
  await expect(center).toBeHidden()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(center).toHaveValue(ipCenter.url)
  await expect(selection).toHaveValue(ipCenter.url)
  await expect(page.getByText(/中心连接未加密/)).toBeVisible()
  await click('恢复默认中心')
  await expect(center).toHaveValue(official.url)
  await expect(selection).toHaveValue('auto')
  await expect(page.getByText(/中心连接未加密/)).toHaveCount(0)
  await click('完成')
  await page.reload()
  await click('网络设置')
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(center).toHaveValue(official.url)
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
    const path = '/src/directory.ts'
    const { chooseNode }: typeof import('../src/directory') = await import(path)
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
      const path = '/src/directory.ts'
      const { chooseNode, loadNodes }: typeof import('../src/directory') = await import(path)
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
      const path = '/src/directory.ts'
      const { chooseNode, loadNodes }: typeof import('../src/directory') = await import(path)
      return [await loadNodes(undefined, center).catch((e) => e.message), await chooseNode(undefined, center)]
    }, official.url)
    expect(result).toEqual([expect.stringContaining('无法获取公共节点目录'), official.url])
  }
})

test('a saved WSS center handles directory refresh, number requests, publication and HTTPS invitations', async ({
  page,
}) => {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  const numbers = 'wss://center.example.org:8443/numbers'
  const calls: string[][] = []
  await page.route('https://center.example.org:8443/v1/nodes', (route) =>
    route.fulfill({ headers, json: { nodes: [official, secure, plain, approved] } }),
  )
  await page.routeWebSocket(remoteSocket, (ws) => {
    ws.onMessage((frame) => {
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
  await click('匿名登录')
  await page.getByPlaceholder('输入你的昵称').fill('测试')
  await click('进入大厅')
  await click('网络设置')
  await page.getByText('高级网络设置', { exact: true }).click()
  await click('关闭 STUN')
  await page.getByLabel('中心服务器').fill(secure.url)
  await click('刷新公共节点')
  const selection = page.getByLabel('建房邀请服务')
  await expect(selection.locator('optgroup option')).toHaveText([
    '中心 · WSS · center.example.org:8443',
    '公共 · WSS · node.example.org',
  ])
  await selection.selectOption(secure.url)
  await click('完成')
  await page.reload()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
    center: secure.url,
    signalMode: 'node',
    server: secure.url,
    stun: '',
  })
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

test('a failed first WSS attempt retries the same node without a downgrade to the WS center', async ({
  page,
}) => {
  await page.addInitScript((center) => {
    localStorage.setItem('weavora', JSON.stringify({ name: '房主', stun: '', center }))
    Math.random = () => 0.75
  }, ipCenter.url)
  await page.route(ipDirectory, (route) => route.fulfill({ headers, json: { nodes: [ipCenter, approved] } }))
  const attempts: string[] = []
  await page.routeWebSocket(remoteSocket, (ws) => {
    attempts.push(ws.url())
    if (attempts.length === 1) ws.onMessage(() => ws.close())
  })
  await page.goto('/')
  await page.getByRole('button', { name: '创建房间', exact: true }).click()
  await page.getByRole('button', { name: '创建并进入' }).click()
  await expect.poll(() => attempts).toEqual([approved.url, approved.url])
})

for (const unavailable of [false, true]) {
  test(
    unavailable
      ? 'automatic selection retries the WS center if the first WS node cannot create a room'
      : 'a published room stays on its selected node through reconnect and invitation renewal',
    async ({ page }) => {
      const center = unavailable ? ipCenter : official
      await page.addInitScript(
        (center) => {
          localStorage.setItem('weavora', JSON.stringify({ name: '房主', stun: '', server: '', center }))
          Math.random = () => 0.75 // Pick the second of two nodes. Keys still use Web Crypto.
        },
        unavailable ? ipCenter.url : undefined,
      )
      let refreshes = 0
      const chosen = unavailable ? plain : approved
      await page.route(unavailable ? ipDirectory : directory, (route) => {
        refreshes++
        return route.fulfill({ headers, json: { nodes: [center, chosen] } })
      })
      const published: string[] = []
      const created: string[] = []
      let active: WebSocketRoute
      await page.routeWebSocket(remoteSocket, (ws) => {
        ws.onMessage((frame) => {
          const msg = JSON.parse(String(frame))
          if (ws.url() === new URL('/numbers', center.url).href) {
            expect(msg.type).toBe('publish')
            published.push(msg.url)
            ws.send(JSON.stringify({ type: 'published', number: '123456789' }))
            return
          }
          expect(msg.type).toBe('create')
          created.push(ws.url())
          if (unavailable && ws.url() === chosen.url) return ws.close()
          active = ws
          ws.send(JSON.stringify({ type: 'created', room: msg.room, owner: 'owner', link: true }))
        })
      })
      await page.goto('/')
      const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
      await click('创建房间')
      await click('创建并进入')
      const expected = unavailable ? ipCenter.url : approved.url
      await expect.poll(() => published).toEqual([expected])
      await click('邀请队友')
      // Neither WS nor a third-party landing page may be given the invitation secret.
      await expect(page.getByLabel('邀请链接', { exact: true })).toHaveCount(0)
      const invitation = page.getByLabel('邀请', { exact: true })
      if (unavailable) {
        expect(created).toEqual([plain.url, ipCenter.url])
        await expect(invitation).toHaveValue(/^WVI\.[\w-]+$/)
        const encoded = await invitation.inputValue()
        expect(Buffer.from(encoded.slice(4), 'base64url').toString()).toMatch(
          /^ws:\/\/101\.42\.1\.164:18080\/ws#[\w-]{22}$/,
        )
        await expect(page.locator('dialog')).not.toContainText(ipCenter.name)
      } else {
        const original = await invitation.inputValue()
        expect(original).toMatch(/^wss:\/\/node\.example\.org\/ws#[\w-]{22}$/)
        await active!.close()
        await expect.poll(() => published.length).toBe(2)
        await expect(invitation).toHaveValue(original)
        await click('撤销全部邀请')
        await expect.poll(() => published.length).toBe(3)
        await expect(invitation).not.toHaveValue(original)
        expect(created).toEqual([approved.url, approved.url, approved.url])
        expect(published).toEqual(created)
      }
      expect(refreshes).toBe(1)
      expect(JSON.parse(await page.evaluate(() => localStorage.getItem('weavora')!)).server).toBe('')
    },
  )
}

test('a withdrawn selection stays offline even after a manual invitation is generated', async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem('weavora', JSON.stringify({ name: '房主', stun: '', server, signalMode: 'node' }))
  }, approved.url)
  await page.route(directory, (route) => route.fulfill({ headers, json: { nodes: [official] } }))
  const attempts: string[] = []
  await page.routeWebSocket(remoteSocket, (ws) => {
    attempts.push(ws.url())
  })
  await page.goto('/')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('创建房间')
  await click('创建并进入')
  await expect(page.locator('aside')).toContainText('已离线或移出目录')
  await click('邀请队友')
  await expect(page.getByLabel('邀请', { exact: true })).toHaveValue(/^WV1\./)
  await click('自动邀请')
  await expect(page.getByRole('dialog')).toContainText('已离线或移出目录')
  expect(attempts).toEqual([])
})
