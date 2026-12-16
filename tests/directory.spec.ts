import { expect, test, type WebSocketRoute } from '@playwright/test'

const directory = 'https://101.42.1.164/v1/nodes'
const official = { name: '101.42.1.164', url: 'wss://101.42.1.164/ws', official: true }
const approved = { name: 'node.example.org', url: 'wss://node.example.org/ws', official: false }
const headers = { 'Access-Control-Allow-Origin': '*' }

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
    { ...approved, url: 'wss://[2400:3200::1]:8443/ws', name: '官方' },
    { ...approved, official: true, url: 'wss://other.example.org/ws' },
    ...[
      'ws://node.example.org/ws',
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
  const selection = page.getByLabel('建房信令节点')
  const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))
  await page.goto('/')
  await page.getByPlaceholder('输入你的昵称').fill('测试')
  await button('进入大厅').click()
  await button('网络设置').click()
  await page.getByText('高级网络设置').click()
  await expect(selection).toHaveValue('auto')
  expect(requests).toBe(0)
  await button('刷新公共节点').click()
  await expect(selection.locator('optgroup option')).toHaveText([
    '官方 · 101.42.1.164',
    '已审核 · node.example.org',
    '已审核 · [2400:3200::1]:8443',
  ])
  await selection.selectOption(approved.url)
  await button('完成').click()
  expect(await prefs()).toMatchObject({ signalMode: 'node', server: approved.url })
  expect(JSON.stringify(await prefs())).not.toContain('2400:3200')
  await page.reload()
  await button('网络设置').click()
  await expect(selection).toHaveValue(approved.url)
  expect(requests).toBe(1)
  await selection.selectOption('off')
  await button('完成').click()
  expect(await prefs()).toMatchObject({ signalMode: 'off', server: '' })
  await page.reload()
  await button('网络设置').click()
  await page.getByText('高级网络设置').click()
  await expect(selection).toHaveValue('off')
  await button('仅本地直连').click()
  await expect(selection).toHaveCount(0)
  await button('完成').click()
  expect(await prefs()).toMatchObject({ signalMode: 'off', server: '', lanMode: true })
  expect(requests).toBe(1)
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

for (const unavailable of [false, true]) {
  test(
    unavailable
      ? 'automatic selection retries the official node if the first node cannot create a room'
      : 'a published room stays on its selected node through reconnect and invitation renewal',
    async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('weavora', JSON.stringify({ name: '房主', stun: '', server: '' }))
        Math.random = () => 0.75 // Pick the second of two nodes. Keys still use Web Crypto.
      })
      let refreshes = 0
      await page.route(directory, (route) => {
        refreshes++
        return route.fulfill({ headers, json: { nodes: [official, approved] } })
      })
      const published: string[] = []
      const created: string[] = []
      let active: WebSocketRoute
      await page.routeWebSocket(/^wss:/, (ws) => {
        ws.onMessage((frame) => {
          const msg = JSON.parse(String(frame))
          if (ws.url() === 'wss://101.42.1.164/numbers') {
            expect(msg.type).toBe('publish')
            published.push(msg.url)
            ws.send(JSON.stringify({ type: 'published', number: '123456789' }))
            return
          }
          expect(msg.type).toBe('create')
          created.push(ws.url())
          if (unavailable && ws.url() === approved.url) return ws.close()
          active = ws
          ws.send(JSON.stringify({ type: 'created', room: msg.room, owner: 'owner', link: true }))
        })
      })
      await page.goto('/')
      const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
      await click('创建房间')
      await click('创建并进入')
      const expected = unavailable ? official.url : approved.url
      await expect.poll(() => published).toEqual([expected])
      await click('邀请队友')
      if (unavailable) {
        expect(created).toEqual([approved.url, official.url])
        await expect(page.getByLabel('邀请链接', { exact: true })).toHaveValue(
          /^https:\/\/101\.42\.1\.164\/#[\w-]{22}$/,
        )
      } else {
        // A third-party landing page must not be given the invitation secret.
        await expect(page.getByLabel('邀请链接', { exact: true })).toHaveCount(0)
        const invitation = page.getByLabel('邀请', { exact: true })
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
  await page.routeWebSocket(/^wss:/, (ws) => {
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
