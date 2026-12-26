import { connectVoice } from '../fixtures/squadFixture'
import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { audit } from '../fixtures/uiAudit'

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}
async function create(page: Page, name: string) {
  await button(page, '创建小队').click()
  await page.getByLabel('小队名称').fill(name)
  await expect(page.getByLabel('人数上限')).toHaveValue('80')
  await button(page, '创建并进入').click()
  await connectVoice(page, name)
  await expect(page.locator('.roomname h2')).toHaveText(name)
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
}
async function invite(page: Page) {
  await button(page, '邀请队友').click()
  await button(page, '生成邀请码').click()
  const link = page.getByLabel('房间邀请码')
  await expect(link).toHaveValue(/^WVR\.[\w-]+$/)
  const text = await link.inputValue()
  expect(Buffer.from(text.slice(4), 'base64url').toString()).toMatch(
    /^https:\/\/join\.example\.org\/#room=[0-9a-f]{32}$/,
  )
  await page.keyboard.press('Escape')
  return text
}
async function leave(page: Page) {
  await button(page, '离开房间').click()
  await expect(page.getByRole('dialog')).toContainText('离开后仍在小队里')
  await button(page, '确认离开').click()
  await page.getByTitle('小队首页').click()
  await expect(button(page, '创建小队')).toBeVisible()
}
async function enter(page: Page, name: string, join = true) {
  await page.locator('.club-item>.grow').filter({ hasText: name }).click()
  await connectVoice(page, name, join)
  await expect(page.locator('.roomname h2')).toHaveText(name, { timeout: 18000 })
}
async function acceptInvite(page: Page, link: string) {
  await button(page, '加入小队').click()
  await page.getByLabel('房间号或邀请').fill(link)
  await expect(page.locator('.sqPreview b')).toBeVisible()
  const joined = page.waitForResponse('**/v1/rooms/join')
  await button(page, '确认加入').click()
  expect(await (await joined).json()).toMatchObject({ ok: true, status: 'member' })
  await expect(page.getByLabel('大厅消息')).toBeVisible()
  await expect(page.locator('.sqDock, .club-request, .roomname')).toHaveCount(0)
}

test('saved rooms persist after logout, reload and explicit exit. Dissolve requires two actions', async ({
  page,
  club,
}) => {
  await club.register(page, 'keeper@example.test', '青鸟', true)
  await create(page, '夜行小队')
  await leave(page)
  await page.reload()
  await expect(page.locator('.club-item')).toContainText('夜行小队')
  await enter(page, '夜行小队', false)
  await leave(page)
  await page.getByTitle('管理 夜行小队').click()
  await button(page, '房间设置').click()
  await button(page, '解散房间').click()
  await button(page, '取消').click()
  await expect(button(page, '解散房间')).toBeVisible()
  await button(page, '解散房间').click()
  await button(page, '确认 · 解散房间').click()
  await expect(page.locator('.club-empty')).toBeVisible()
  await page.locator('.club-profile').click()
  await button(page, '退出登录').click()
  await page.reload()
  await expect(button(page, '登录')).toBeVisible()
})

test('an invite grants membership immediately, with mute, promotion and host handoff still enforced', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(95000)
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await Promise.all([
    club.register(page, 'alice@example.test', '凌霄'),
    club.register(other, 'bob@example.test', '如风'),
  ])
  await create(page, '双排')
  await acceptInvite(other, await invite(page))
  await connectVoice(other, '双排', true)
  await expect(page.locator('.person')).toHaveCount(2)
  await expect(button(other, '邀请队友')).toHaveCount(0)
  await other.locator('.composer textarea').fill('能听到吗')
  await other.locator('.composer textarea').press('Enter')
  await expect(page.getByText('能听到吗', { exact: true })).toBeVisible()
  await page.locator('.club-manage').click()
  await page.getByTitle('管理 如风').click()
  await button(page, '禁言').click()
  await expect(other.locator('.myprofile')).toContainText('已禁言')
  await page.getByTitle('管理 如风').click()
  await button(page, '解除禁言').click()
  await expect(other.locator('.myprofile')).not.toContainText('已禁言', { timeout: 16000 })
  await page.getByTitle('管理 如风').click()
  await button(page, '任命管理员').click()
  await expect(other.locator('.club-manage')).toContainText('管理房间', { timeout: 16000 })
  await page.keyboard.press('Escape')
  await leave(page)
  await expect(other.locator('.roomname h2')).toHaveText('双排', { timeout: 20000 })
  await expect(other.getByLabel('房主')).toHaveCount(0, { timeout: 17000 })
  await other.locator('.club-manage').click()
  await button(other, '房间设置').click()
  await expect(button(other, '解散房间')).toHaveCount(0)
  await expect(button(other, '退出成员列表')).toBeVisible()
  await other.keyboard.press('Escape')
  await leave(other)
  await enter(other, '双排', false)
  await expect(button(other, '邀请队友')).toBeVisible()
  await enter(page, '双排')
  await expect(other.locator('.person')).toHaveCount(2)
  await expect(other.getByLabel('房主')).toHaveCount(1)
  await other.close()
})

test('pasting a squad invite in quick join goes straight to one quiet confirmation', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  try {
    await Promise.all([
      club.register(page, 'leader@example.test', '领航员'),
      club.register(other, 'pilot@example.test', '飞行员'),
    ])
    await create(page, '周末小队')
    const code = await invite(page)
    await button(other, '临时组队').click()
    await button(other, '加入房间').click()
    const dialog = other.getByRole('dialog')
    await dialog.getByLabel('房间密码（可选）').fill('temporary')
    let joins = 0
    other.on('request', (request) => {
      if (request.url().endsWith('/v1/rooms/join')) joins++
    })
    await dialog.getByLabel('房间号或邀请').fill(code)
    await expect(dialog.locator('.sqPreview b')).toHaveText('周末小队')
    await expect(dialog.locator('input[type=password]')).toHaveCount(0)
    expect(joins).toBe(0)
    await button(other, '确认加入').click()
    await expect(other.getByLabel('大厅消息')).toBeVisible()
    expect(joins).toBe(1)
    await expect(other.locator('.sqVoiceDock, .roomname, .club-request')).toHaveCount(0)
  } finally {
    await other.close()
  }
})

test('a submitted invitation stays fixed until completion and dismissal cancels automatic entry', async ({
  club,
  page,
}) => {
  await club.register(page, 'queue@example.test', '准备中')
  await create(page, '晚班')
  const text = await invite(page)
  await leave(page)
  await button(page, '加入小队').click()
  const input = page.getByLabel('房间号或邀请')
  await input.fill(text)
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/v1/rooms/join', async (r) => {
    await gate
    await r.fallback()
  })
  const sent = page.waitForRequest('**/v1/rooms/join')
  const result = page.waitForResponse('**/v1/rooms/join')
  let claims = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/v1/rooms/claim')) claims++
  })
  await button(page, '确认加入').click()
  await sent
  await expect(input).toBeDisabled()
  await expect(button(page, '确认加入')).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.locator('.club-profile').click()
  release()
  await result
  await expect(button(page, '退出登录')).toBeVisible()
  expect(claims).toBe(0)
})

test('accepted membership survives reload and an existing member can reuse the same invite without entering voice', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(80000)
  const guest = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await Promise.all([
    club.register(page, 'willow@example.test', '柳树'),
    club.register(guest, 'winter@example.test', '初雪', true),
  ])
  const name = '青空小队'.repeat(10)
  await create(page, name)
  const link = await invite(page)
  const mutations: string[] = []
  guest.on('request', (r) => {
    if (/rooms\/(withdraw|approve|claim|open)$/.test(r.url())) mutations.push(r.url())
  })
  await acceptInvite(guest, link)
  await guest.reload()
  await expect(guest.locator('.club-request')).toHaveCount(0)
  await expect(guest.locator('.club-item')).toContainText(name)
  await acceptInvite(guest, link)
  await guest.getByTitle('小队首页').click()
  await expect(guest.locator('.club-item')).toHaveCount(1)
  await page.locator('.club-manage').click()
  await expect(page.locator('.club-person')).toHaveCount(2)
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(mutations).toEqual([])
  await enter(guest, name)
  await expect(page.locator('.person')).toHaveCount(2)
  await guest.close()
})

test('a revoked invite cannot add a member even after the guest has previewed it', async ({
  page,
  club,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN' })
  await Promise.all([
    club.register(page, 'dawn@example.test', '晨'),
    club.register(other, 'dusk@example.test', '暮'),
  ])
  await create(page, '周末')
  const share = await invite(page)
  await button(other, '加入小队').click()
  await other.getByLabel('房间号或邀请').fill(share)
  await expect(other.locator('.sqPreview b')).toHaveText('周末')
  await button(page, '邀请队友').click()
  await button(page, '撤销全部邀请').click()
  await button(page, '确认 · 撤销全部邀请').click()
  await expect(page.getByText('已更新', { exact: true })).toBeVisible()
  await button(other, '确认加入').click()
  await expect(other.getByRole('alert')).toContainText('邀请已失效')
  await expect(button(other, '确认加入')).toBeDisabled()
  await other.keyboard.press('Escape')
  await expect(other.locator('.club-empty')).toBeVisible()
  await expect(other.locator('.club-item,.roomname,.club-request')).toHaveCount(0)
  await other.close()
})

test('only the owner can edit the announcement and locked themes never override a room', async ({
  page,
  club,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await club.register(page, 'leader@example.test', '夜雨', true)
  await create(page, '云上小队')
  await button(page, '管理房间').click()
  await button(page, '房间设置').click()
  await page.getByLabel('房间公告').fill('周六晚八点集合')
  await button(page, '落日晚霞').click()
  await expect(button(page, '保存修改')).toBeDisabled()
  await audit(page, 'room-theme-preview')
  await page.getByLabel('主题兑换码').fill('a'.repeat(32))
  await button(page, '为本房间兑换').click()
  await expect(page.getByText(/兑换码无效/)).toBeVisible()
  await expect(page.getByLabel('主题兑换码')).toHaveValue('')
  await button(page, '经典').click()
  await button(page, '保存修改').click()
  await expect(page.locator('.party-announcement')).toContainText('周六晚八点集合')
  await page.keyboard.press('Escape')
  await button(page, '语音大厅').click()
  await audit(page, 'room-live-announcement')
  await leave(page)
  await page.reload()
  await page.getByPlaceholder('搜索小队').fill('周六')
  await expect(page.locator('.club-notice')).toHaveText('周六晚八点集合')
  await audit(page, 'room-announcement')
  await enter(page, '云上小队', false)
  await expect(page.locator('.party-announcement')).toContainText('周六晚八点集合')
})

async function callProbe(page: Page) {
  return page.evaluateHandle(async () => {
    const leasePath = '/src/rooms/roomLease.ts'
    const voicePath = '/src/media/audio.ts'
    const { RoomLease }: typeof import('../../src/rooms/roomLease') = await import(leasePath)
    const { Voice }: typeof import('../../src/media/audio') = await import(voicePath)
    const handlers: Parameters<typeof RoomLease.prototype.attach>[1][] = []
    const attach = RoomLease.prototype.attach
    RoomLease.prototype.attach = function (room, events) {
      handlers.push(events)
      attach.call(this, room, events)
    }
    let stopped = 0
    const close = Voice.prototype.close
    Voice.prototype.close = function () {
      stopped++
      close.call(this)
    }
    return {
      handlers,
      counts: () => [handlers.length, stopped],
    }
  })
}

test('removal stops the current call while an old membership event cannot stop or reopen its replacement', async ({
  page,
  club,
}) => {
  await club.register(page, 'session-events@example.test', '新叶')
  const probe = await callProbe(page)
  await create(page, '小径')
  await leave(page)
  await enter(page, '小径', false)
  expect(await probe.evaluate((p) => p.counts())).toEqual([2, 1])
  await probe.evaluate(({ handlers }) => {
    handlers[0].updated()
    handlers[0].reconnect()
    handlers[0].removed('旧房间已移除')
  })
  await expect(page.locator('.roomname h2')).toHaveText('小径')
  expect(await page.locator('.toast').count()).toBe(0)
  expect(await probe.evaluate((p) => p.counts())).toEqual([2, 1])
  await probe.evaluate(({ handlers }) => handlers[1].removed('当前房间已移除'))
  await expect(page.locator('.toast')).toContainText('当前房间已移除')
  await expect(page.locator('.roomname, .sqDock')).toHaveCount(0)
  await probe.evaluate(({ handlers }) => handlers[1].removed('重复移除'))
  expect(await probe.evaluate((p) => p.counts())).toEqual([2, 2])
  await expect(page.locator('.toast')).toContainText('当前房间已移除')
})

test('failed startup closes the microphone, releases the host lease and allows an explicit new call', async ({
  page,
  club,
}) => {
  await club.register(page, 'session-rollback@example.test', '竹林')
  const probe = await callProbe(page)
  await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const create = Room.prototype.create
    Room.prototype.create = function () {
      Room.prototype.create = create
      throw Error('模拟建房中断')
    }
  })
  await button(page, '创建小队').click()
  await page.getByLabel('小队名称').fill('星光')
  await button(page, '创建并进入').click()
  await page.getByTitle('创建房间', { exact: true }).click()
  await page.getByLabel('房间名称').fill('一号')
  const released = page.waitForResponse('**/v1/rooms/release')
  await button(page, '创建并进入').click()
  await expect(page.locator('.toast')).toContainText('模拟建房中断')
  expect((await released).ok()).toBe(true)
  expect(await probe.evaluate((p) => p.counts())).toEqual([1, 1])
  await expect(page.locator('.roomname, .sqDock')).toHaveCount(0)
  await connectVoice(page, '二号')
  await expect(page.locator('.roomname h2')).toHaveText('二号')
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
  expect(await probe.evaluate((p) => p.counts())).toEqual([2, 1])
})
