import { expectLoginSite, expectPrivateUi } from '../fixtures/developerFixture'
import { expect, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { test } from '../fixtures/clubServer'
import { audit } from '../fixtures/uiAudit'

async function invitePeer(page: Page, peer: Page, name: string) {
  await page.locator('.sqInvite').click()
  await button(page, '生成邀请码').click()
  const link = await page.getByLabel('房间邀请码').inputValue()
  await page.keyboard.press('Escape')
  await button(peer, '加入小队').click()
  await peer.getByLabel('房间号或邀请').fill(link)
  await expect(peer.locator('.sqPreview b')).toHaveText(name)
  const joined = peer.waitForResponse((r) => r.url().endsWith('/rooms/join'))
  await button(peer, '确认加入').click()
  expect(await (await joined).json()).toMatchObject({ ok: true, status: 'member' })
  await expect(peer.getByLabel('大厅消息')).toBeVisible()
  await expect(peer.locator('.sqVoiceDock,.club-request,.room')).toHaveCount(0)
  await expect(page.locator('.sqReview')).toHaveCount(0)
}
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
async function create(p: Page, name: string) {
  await p.getByTitle('新建小队').click()
  await p.getByLabel('小队名称').fill(name)
  await button(p, '选择小队图标').click()
  await button(p, '动物').click()
  await expect(p.locator('.sqIcons button')).toHaveCount(12)
  await p.locator('.sqIcons button').first().click()
  await button(p, '颜色 3').click()
  await button(p, '创建并进入').click()
  await expect(p.getByLabel('大厅消息')).toBeVisible()
}
test('squad hall uses no peer connections, keeps drafts separate, and leaves voice running when browsing', async ({
  page,
  club,
  browser,
}) => {
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  for (const p of [page, peer])
    await p.addInitScript(() => {
      const original = RTCPeerConnection
      window.RTCPeerConnection = class extends original {
        constructor(...args: ConstructorParameters<typeof original>) {
          super(...args)
          sessionStorage.peer = 'opened'
        }
      }
      const mic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = (constraints) => {
        sessionStorage.mic = 'opened'
        return mic(constraints)
      }
    })
  await page.setViewportSize({ width: 1260, height: 740 })
  await Promise.all([
    club.register(page, 'river@example.test', '青溪', true),
    club.register(peer, 'lake@example.test', '湖蓝'),
  ])
  await create(page, '星河战队')
  await expect(page.locator('.sqRail .lucide-cat')).toBeVisible()
  await invitePeer(page, peer, '星河战队')
  await peer.getByLabel('大厅消息').fill('集结')
  await peer.getByLabel('大厅消息').press('Enter')
  await expect(page.locator('.sqPosts article')).toContainText('集结', { timeout: 8000 })
  await page.getByLabel('大厅消息').fill('周五一起玩')
  await page.getByLabel('大厅消息').press('Enter')
  await expect(peer.locator('.sqPosts article')).toHaveCount(2, { timeout: 8000 })
  await button(page, '成员').click()
  await audit(page, 'sq-hall')
  await audit(peer, 'sq-compact')
  for (const p of [page, peer])
    expect(await p.evaluate(() => sessionStorage.peer || sessionStorage.mic)).toBeUndefined()
  await page.getByLabel('大厅消息').fill('留在这个小队')
  await page.getByTitle('创建房间', { exact: true }).click()
  await page.getByLabel('房间名称').fill('周末搭子')
  await button(page, '创建并进入').click()
  await expect(page.getByTitle('进入通话界面')).toBeEnabled()
  await expect(peer.locator('.sqChannel')).toBeEnabled({ timeout: 9000 })
  await peer.locator('.sqChannel').click()
  await expect(peer.locator('.sqDockTitle b')).toHaveText('周末搭子')
  await expect(page.locator('.sqChannel')).toContainText('2/6', { timeout: 17000 })
  await expect(page.locator('.sqDock')).not.toContainText(/通话小队|青溪|湖蓝/)
  await create(page, '深空小队')
  await expect(page.locator('.sqDockTitle b')).toHaveText('周末搭子')
  await expect(page.getByLabel('大厅消息')).toHaveValue('')
  await expect(page.locator('.sqPosts article')).toHaveCount(0)
  await page.getByTitle('星河战队', { exact: true }).click()
  await expect(page.getByLabel('大厅消息')).toHaveValue('留在这个小队')
  expect(await page.evaluate(() => sessionStorage.mic)).toBeUndefined()
  await page.getByTitle('离开房间', { exact: true }).click()
  await button(page, '确认离开').click()
  await expect(page.locator('.sqDock')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('.sqRail .lucide-cat')).toHaveCount(2)
  await peer.close()
})
test('voice preview and test server switch require explicit actions', async ({ page, club }) => {
  await club.register(page, 'mode@example.test', '夜雨')
  await button(page, '语音设置').click()
  await button(page, '测试扬声器').click()
  await button(page, '麦克风测试').click()
  await expect(button(page, '停止测试')).toBeVisible()
  await expect(page.getByText('耳机回听')).toBeVisible()
  await button(page, '停止测试').click()
  await button(page, '通用设置').click()
  const version = page.locator('button.app-version')
  await expect(version).toHaveText('织界 Lite　v0.6.0 Alpha6')
  await version.click({ clickCount: 4 })
  await expect(page.locator('.sqDev')).toHaveCount(0)
  await version.click()
  await expectPrivateUi(page, 'join.example.org')
  await button(page, '进入开发模式').click()
  await expect(page.locator('.dev-host')).toHaveText('join.example.org')
  await page.getByLabel('测试服务器 IP 和端口').fill('127.0.0.1:9090')
  await expect(button(page, '切换到测试服务器')).toBeDisabled()
  await page.getByLabel('测试服务器 IP 和端口').fill('101.42.1.164:18080')
  await button(page, '切换到测试服务器').click()
  await button(page, '退出并切换').click()
  await expect(page.getByLabel('IP 测试模式')).toHaveCount(0)
  await expectLoginSite(page, '101.42.1.164:18080')
  await expect(button(page, '注册账号')).toBeVisible()
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
})

test('a shared room starts muted and opens a LAN only on demand, without a second lease or another call', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(90000)
  const peer = await browser.newPage({ locale: 'zh-CN' })
  let opened = 0
  for (const p of [page, peer]) {
    await club.attach(p)
    await p.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
    await p.route('**/lan/**', (route) =>
      route.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
    )
    await p.routeWebSocket(/\/game\?ip=/, (ws) => {
      opened++
      ws.send('ready')
    })
    await p.goto('/#native=' + 'a'.repeat(64))
    await club.submitRegistration(
      p,
      p === page ? 'desktop@example.test' : 'desktop2@example.test',
      p === page ? '山雀' : '百灵',
    )
    await expect(p.locator('.club-profile')).toBeVisible()
  }
  await create(page, '山谷')
  await invitePeer(page, peer, '山谷')
  const openings: string[] = []
  for (const p of [page, peer])
    p.on('request', (r) => {
      if (r.url().endsWith('/rooms/open')) openings.push(r.postDataJSON().kind)
    })
  await page.getByTitle('创建房间', { exact: true }).click()
  const game = page.getByLabel('游戏名称', { exact: true })
  await expect(game.locator('option')).toHaveText(['其他游戏', '魔兽争霸 III · 冰封王座 1.27'])
  await page.getByLabel('房间名称').fill('自选房间')
  await game.selectOption('war3')
  await expect(page.getByLabel('房间名称')).toHaveCount(0)
  await game.selectOption('other')
  await expect(page.getByLabel('房间名称')).toHaveValue('自选房间')
  await game.selectOption('war3')
  await button(page, '创建并进入').click()
  const dock = page.locator('.sqDock')
  await expect(dock.locator('b')).toHaveText('魔兽争霸 III · 冰封王座 1.27')
  await expect(page.getByTitle('打开麦克风')).toBeEnabled()
  await expect(page.locator('.sqGroup')).toHaveCount(1)
  await peer.locator('.sqChannel').filter({ hasText: '冰封王座' }).click({ timeout: 13000 })
  await expect(peer.getByTitle('打开麦克风')).toBeEnabled({ timeout: 14000 })
  expect(opened).toBe(0)
  await button(page, '开启联机').click()
  await expect(button(page, '关闭联机')).toBeVisible()
  expect(opened).toBe(1)
  await page.getByTitle('联机详情').click()
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  await page.keyboard.press('Escape')
  await peer.getByTitle('进入通话界面').click()
  await expect(peer.locator('.party-footer .myprofile')).not.toContainText('百灵')
  await expect(peer.locator('.roomname')).not.toContainText('通话小队')
  await button(peer, '开启联机').click()
  await expect(page.locator('.room-link [role=status]')).toHaveText('已连接', { timeout: 16000 })
  await expect(peer.locator('.room-link [role=status]')).toHaveText('已连接')
  expect(opened).toBe(2)
  expect(openings).toEqual(['voice'])
  await page.getByTitle('联机详情').click()
  await expect(page.getByTitle('复制游戏地址')).toHaveCount(2)
  await expect(page.getByRole('dialog').getByText('百灵')).toBeVisible()
  await page.keyboard.press('Escape')
  // A locator click can scroll a clipped control into view. Verify both
  // exits actually fit, and can be hit, before permitting any scrolling.
  for (const [width, height] of [
    [760, 520],
    [960, 640],
    [1366, 768],
  ]) {
    await page.setViewportSize({ width, height })
    for (const language of ['en', 'zh-CN']) {
      await page.locator('header select').selectOption(language)
      const exits = page.locator('.sqDock .off,.sqCenter .room-link-toggle')
      await expect(exits).toHaveCount(2)
      const visible = await exits.evaluateAll((buttons) =>
        buttons.map((el) => {
          const rect = el.getBoundingClientRect()
          const nav = el.closest('nav,.sqHeading')!
          const bounds = nav.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          return (
            nav.scrollLeft === 0 && rect.left >= bounds.left && rect.right <= bounds.right && el.contains(hit)
          )
        }),
      )
      expect(visible, language + ' ' + width).toEqual([true, true])
    }
  }
  await button(page, '关闭联机').click()
  await expect(button(page, '开启联机')).toBeVisible()
  await expect(dock).toBeVisible()
  await expect(peer.locator('.room-link [role=status]')).toHaveText('等待队友联机')
  await button(page, '开启联机').click()
  await expect(peer.locator('.room-link [role=status]')).toHaveText('已连接')
  expect(openings).toEqual(['voice'])
  await page.getByTitle('离开房间', { exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('语音和游戏联机将同时断开')
  await button(page, '取消').click()
  await expect(button(page, '关闭联机')).toBeVisible()
  await page.getByTitle('离开房间', { exact: true }).click()
  await button(page, '确认离开').click()
  await expect(dock).toHaveCount(0)
  await expect(peer.locator('.roomname')).toBeVisible()
  await expect(button(peer, '关闭联机')).toBeVisible()
  await peer.close()
})

test('uploaded squad images are resized and reused on refresh', async ({ page, club }) => {
  await club.register(page, 'badge@example.test', '天青', true)
  await button(page, '创建小队').click()
  const bitmap = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 240
    canvas.height = 120
    const context = canvas.getContext('2d')!
    context.fillStyle = '#1875aa'
    context.fillRect(0, 0, 240, 120)
    return canvas.toDataURL().split(',')[1]
  })
  await page
    .locator('.sqPick input[type=file]')
    .setInputFiles({ name: 'icon.png', mimeType: 'image/png', buffer: Buffer.from(bitmap, 'base64') })
  await expect(page.locator('.sqPick img')).toHaveJSProperty('naturalWidth', 96)
  await button(page, '创建并进入').click()
  await expect(page.locator('.sqRail img')).toHaveJSProperty('naturalWidth', 96)
  await page.reload()
  await expect(page.locator('.sqRail img')).toHaveJSProperty('naturalWidth', 96)
  const response = page.waitForResponse('**/v1/rooms/list')
  await page.getByTitle('刷新小队').click()
  expect((await (await response).json()).rooms[0].badge).toBeNull()
  await expect(page.locator('.sqRail img')).toHaveJSProperty('naturalWidth', 96)
})

test('chat attachments in the hall use explicit downloads without opening a call', async ({
  club,
  page,
  browser,
}) => {
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await Promise.all([
    club.register(page, 'sky@example.test', '星空'),
    club.register(peer, 'water@example.test', '水蓝'),
  ])
  await create(page, '森林')
  await invitePeer(page, peer, '森林')
  let reads = 0
  peer.on('request', (r) => {
    if (r.url().endsWith('/rooms/download')) reads++
  })
  const input = page.getByLabel('大厅消息')
  await input.fill('到啦')
  await input.press('ArrowLeft')
  await page.getByTitle('表情', { exact: true }).click()
  await expect(button(page, '😀')).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(button(page, '🎮')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(input).toHaveValue('到🎮啦')
  await input.evaluate(async (el) => {
    const c = document.createElement('canvas')
    c.width = 700
    c.height = 400
    const ctx = c.getContext('2d')!
    ctx.fillStyle = '#1c2341'
    ctx.fillRect(0, 0, 700, 400)
    ctx.fillStyle = '#5fffc6'
    ctx.font = 'bold 88px sans-serif'
    ctx.fillText('GG!', 230, 220)
    const file = new File(
      [await new Promise<Blob>((resolve) => c.toBlob((blob) => resolve(blob!)))],
      'screenshot.png',
      { type: 'image/png' },
    )
    const data = new DataTransfer()
    data.items.add(file)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await expect(page.getByAltText('图片预览')).toBeVisible()
  await page.getByTitle('放大预览').click()
  const review = page.getByRole('dialog', { name: '图片预览' })
  await expect(review.getByAltText('压缩图片')).toHaveJSProperty('naturalWidth', 700)
  await page.keyboard.press('Escape')
  await expect(review).toHaveCount(0)
  await expect(page.locator('.sqPosts article')).toHaveCount(0)
  await input.press('Enter')
  await expect(peer.getByAltText('聊天图片')).toBeVisible({ timeout: 10000 })
  await expect(peer.locator('.sqPosts')).toContainText('到🎮啦')
  expect(reads).toBe(0)
  await peer.getByTitle('查看图片').click()
  await expect(peer.getByRole('dialog').getByAltText('聊天图片')).toHaveJSProperty('naturalWidth', 700)
  const picture = peer.waitForEvent('download')
  await button(peer, '保存图片').click()
  const saved = await picture
  expect(saved.suggestedFilename()).toBe('screenshot.jpg')
  expect((await readFile(await saved.path())).subarray(0, 2)).toEqual(Buffer.from([255, 216]))
  await peer.keyboard.press('Escape')
  const buffer = Buffer.alloc(69001, 137)
  const picker = page.waitForEvent('filechooser')
  await page.getByTitle('发送文件').click()
  await (await picker).setFiles({ name: 'map.bin', buffer, mimeType: 'application/octet-stream' })
  await expect(page.locator('.mediaPending')).toContainText('map.bin')
  await page.getByTitle('发送消息').click()
  await expect(peer.getByTitle('下载文件')).toBeVisible({ timeout: 10000 })
  expect(reads).toBe(1)
  await peer.getByTitle('表情', { exact: true }).click()
  await audit(peer, 'media-hall-compact')
  await peer.setViewportSize({ width: 960, height: 640 })
  await audit(peer, 'media-hall')
  await peer.keyboard.press('Escape')
  const downloaded = peer.waitForEvent('download')
  await peer.getByTitle('下载文件').click()
  const file = await downloaded
  expect(file.suggestedFilename()).toBe('map.bin')
  expect((await readFile(await file.path())).equals(buffer)).toBe(true)
  expect(reads).toBe(5)
  await expect(peer.locator('.sqChannel')).toHaveCount(0)
  await peer.close()
})

test('hall attachment selection, limits, cancellation and retry keep the intended draft', async ({
  club,
  page,
}) => {
  await club.register(page, 'file@example.test', '山岚')
  await create(page, '小森林')
  const input = page.getByLabel('大厅消息')
  const file = page.locator('.chatComposer input[type=file]:not([accept])')
  const bin = { name: 'save.dat', mimeType: 'application/octet-stream', buffer: Buffer.alloc(45057, 73) }
  let prepares = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/rooms/prepare')) prepares++
  })
  await input.fill('第一行')
  await input.press('Shift+Enter')
  await input.pressSequentially('GG')
  await input.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  )
  await expect(input).toHaveValue('第一行\nGG')
  await file.setInputFiles(bin)
  await expect(page.locator('.mediaPending')).toContainText('save.dat')
  await file.setInputFiles({ ...bin, name: 'empty.dat', buffer: Buffer.alloc(0) })
  await expect(page.getByRole('alert')).toContainText('无法发送空文件')
  await expect(page.locator('.mediaPending')).toHaveCount(0)
  await file.setInputFiles({ ...bin, name: 'big.dat', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) })
  await expect(page.getByRole('alert')).toContainText('最多 5 MiB')
  await page
    .locator('.chatComposer input[accept]')
    .setInputFiles({ ...bin, name: 'broken.png', mimeType: 'image/png' })
  await expect(page.getByRole('alert')).toContainText('无法生成聊天图片')
  await file.setInputFiles({ ...bin, name: 'game-save-'.repeat(22) + '.dat' })
  await page.setViewportSize({ width: 760, height: 520 })
  await page.locator('header select').selectOption('en')
  await expect(page.locator('.mediaPending')).toContainText('Server-readable')
  await expect(page.getByTitle('Send image')).toBeEnabled()
  await expect(page.getByTitle('Send files')).toBeEnabled()
  await expect(page.getByTitle('Emoji', { exact: true })).toBeEnabled()
  await audit(page, 'media-pending-en')
  await page.locator('header select').selectOption('zh-CN')
  await page.getByTitle('移除文件').click()
  await expect(page.locator('.mediaPending')).toHaveCount(0)
  await page.locator('.sqPosts').evaluate((el) => {
    const data = new DataTransfer()
    data.items.add(new File([new Uint8Array(45057).fill(73)], 'dropped.dat'))
    for (const event of ['dragover', 'drop'])
      el.dispatchEvent(new DragEvent(event, { dataTransfer: data, bubbles: true, cancelable: true }))
  })
  await expect(page.locator('.mediaPending')).toContainText('dropped.dat')
  expect(prepares).toBe(0)
  await page.route('**/v1/rooms/upload', (route) =>
    route.request().postDataJSON().offset === 0
      ? route.fallback()
      : route.fulfill({ status: 429, json: { error: 'media_wait' } }),
  )
  await input.press('Enter')
  await expect(page.locator('.mediaPending')).toContainText('49%')
  const discarded = page.waitForResponse('**/v1/rooms/discard')
  await page.getByTitle('取消传输').click()
  expect((await discarded).ok()).toBe(true)
  await expect(input).toHaveValue('第一行\nGG')
  await expect(page.locator('.sqPosts article')).toHaveCount(0)
  await expect(page.getByTitle('发送消息')).toBeEnabled()
  await page.unroute('**/v1/rooms/upload')
  await input.press('Enter')
  await expect(page.locator('.sqPosts article p')).toHaveJSProperty('textContent', '第一行\nGG')
  await expect(page.getByTitle('下载文件')).toContainText('dropped.dat')
  await expect(input).toHaveValue('')
  expect(prepares).toBe(2)
  let saved = false
  page.on('download', () => {
    saved = true
  })
  await page.route('**/v1/rooms/download', (route) =>
    route.request().postDataJSON().offset === 0
      ? route.fallback()
      : route.fulfill({ status: 429, json: { error: 'media_wait' } }),
  )
  await page.getByTitle('下载文件').click()
  await expect(page.getByRole('progressbar', { name: '下载进度' })).toHaveAttribute('value', '49')
  await page.getByTitle('取消传输').click()
  await expect(page.getByTitle('下载文件')).toBeEnabled()
  expect(saved).toBe(false)
})

test('hall retries lost chunk and publish replies once per file and refuses damaged downloads', async ({
  club,
  page,
}) => {
  await club.register(page, 'retry@example.test', '水滴')
  await create(page, '沙滩')
  const attempts = await page.evaluateHandle(() => {
    const original = window.fetch.bind(window)
    const calls = { prepare: 0, first: 0, publish: 0, damage: true }
    window.fetch = async (...args) => {
      const res = await original(...args)
      if (!res.ok || !res.url.includes('/v1/rooms/')) return res
      const body = JSON.parse(String(args[1]?.body || '{}'))
      if (res.url.endsWith('/prepare')) calls.prepare++
      if (res.url.endsWith('/upload') && !body.offset && ++calls.first === 1)
        throw new TypeError('simulated missing acknowledgement')
      if (res.url.endsWith('/hall') && body.attachmentId && ++calls.publish <= 3)
        throw new TypeError('simulated lost post response')
      if (res.url.endsWith('/download') && !body.offset && calls.damage) {
        calls.damage = false
        const { data } = await res.json()
        return Response.json({ data: (data[0] === 'A' ? 'B' : 'A') + data.slice(1) })
      }
      return res
    }
    return calls
  })
  const buffer = Buffer.alloc(46001, 39)
  await page.locator('.chatComposer input[type=file]:not([accept])').setInputFiles({
    name: 'map.dat',
    mimeType: 'application/octet-stream',
    buffer,
  })
  await page.getByTitle('发送消息').click()
  await expect(page.getByRole('alert')).toContainText('发送结果待确认', { timeout: 10000 })
  await page.getByTitle('发送消息').click()
  await expect(page.locator('.mediaPending')).toHaveCount(0)
  await expect(page.locator('.sqPosts article')).toHaveCount(1)
  expect(await attempts.jsonValue()).toMatchObject({ prepare: 1, first: 2, publish: 4 })
  let downloads = 0
  page.on('download', () => downloads++)
  await page.getByTitle('下载文件').click()
  await expect(page.getByRole('alert')).toContainText('文件校验失败')
  expect(downloads).toBe(0)
  const saved = page.waitForEvent('download')
  await page.getByTitle('下载文件').click()
  expect((await readFile(await (await saved).path())).equals(buffer)).toBe(true)
  expect(downloads).toBe(1)
})

// The full 5 MiB round trip deliberately takes around a minute at the
// account server's transfer rate. Opt in for release and bandwidth checks.
if (process.env.WEAVORA_CHAT_LIMIT === '1')
  test('5 MiB hall file and simultaneous text delivery in both directions', async ({
    page,
    browser,
    club,
  }) => {
    test.setTimeout(175000)
    const peer = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
    await Promise.all([
      club.register(page, 'start@example.test', '蓝天'),
      club.register(peer, 'end@example.test', '白云'),
    ])
    await create(page, '山海')
    await invitePeer(page, peer, '山海')
    const buffer = Buffer.alloc(5 * 1024 * 1024)
    for (let i = 0; i < buffer.length; ++i) buffer[i] = (i * 191 + (i >> 15)) % 256
    const counts = { upload: 0, download: 0, limited: 0 }
    for (const p of [page, peer])
      p.on('response', (r) => {
        if (r.url().endsWith('/rooms/upload') && r.ok()) counts.upload++
        if (r.url().endsWith('/rooms/download') && r.ok()) counts.download++
        if (r.status() === 429) counts.limited++
      })
    await page.locator('.chatComposer input[type=file]:not([accept])').setInputFiles({
      name: '大型游戏地图.dat',
      buffer,
      mimeType: 'application/octet-stream',
    })
    const start = Date.now()
    await page.getByTitle('发送消息').click()
    await expect.poll(() => counts.upload).toBeGreaterThanOrEqual(12)
    await peer.getByLabel('大厅消息').fill('在线同步测试')
    await peer.getByLabel('大厅消息').press('Enter')
    await expect(page.locator('.sqPosts')).toContainText('在线同步测试', { timeout: 9000 })
    await expect(page.getByTitle('下载文件')).toBeVisible({ timeout: 70000 })
    const uploadMs = Date.now() - start
    await expect(peer.getByTitle('下载文件')).toBeVisible({ timeout: 9000 })
    expect(counts.download).toBe(0)
    const downloaded = peer.waitForEvent('download', { timeout: 75000 })
    const clicked = Date.now()
    await peer.getByTitle('下载文件').click()
    await expect.poll(() => counts.download).toBeGreaterThanOrEqual(12)
    await page.getByLabel('大厅消息').fill('下载进行中')
    await page.getByLabel('大厅消息').press('Enter')
    await expect(peer.locator('.sqPosts')).toContainText('下载进行中', { timeout: 9000 })
    const saved = await downloaded
    expect((await readFile(await saved.path())).equals(buffer)).toBe(true)
    console.log({ ...counts, uploadMs, downloadMs: Date.now() - clicked, bytes: buffer.length })
    expect(counts).toEqual({ upload: 233, download: 233, limited: 0 })
    await peer.close()
  })
