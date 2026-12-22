import { readFile } from 'node:fs/promises'
import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { audit } from '../fixtures/uiAudit'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const escape = (page: Page) => page.keyboard.press('Escape')
const compact = { width: 760, height: 520 }

async function reachable(page: Page, selector: string) {
  await expect
    .poll(() =>
      page.locator(selector).evaluate((el) => {
        const r = el.getBoundingClientRect()
        const box = el.closest('dialog, nav')?.getBoundingClientRect()
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.left >= 0 &&
          r.top >= 0 &&
          r.bottom <= innerHeight &&
          r.right <= innerWidth &&
          (!box ||
            (r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right)) &&
          [0.1, 0.5, 0.9].every((point) =>
            el.contains(document.elementFromPoint(r.left + r.width * 0.5, r.top + r.height * point)),
          )
        )
      }),
    )
    .toBe(true)
}

async function create(page: Page, name: string) {
  await page.getByTitle('新建小队').click()
  await page.getByLabel('小队名称').fill(name)
  await button(page, '创建并进入').click()
  await expect(page.getByLabel('大厅消息')).toBeVisible()
}

// Check before Playwright can scroll a clipped shortcut into view. Include
// heights on both sides of the former fixed window breakpoints.
async function checkHomeTools(page: Page, squad: string, state: string) {
  await page.getByTitle('小队首页').click()
  const initial = page.viewportSize()!
  for (const language of ['en', 'zh-CN']) {
    await page.locator('header select').selectOption(language)
    for (const [width, height] of [
      [760, 520],
      [760, 554],
      [760, 555],
      [760, 560],
      [760, 590],
      [760, 591],
      [760, 600],
      [760, 610],
      [760, 611],
      [860, 600],
      [861, 600],
      [900, 600],
      [960, 640],
      [1366, 768],
    ]) {
      await page.setViewportSize({ width, height })
      await checkRail(page)
      const clipped = await page.locator('.clubSidebar').evaluate((el) => {
        const menu = el.querySelector('.club-nav')!
        const issues: string[] = []
        if (menu.scrollHeight > menu.clientHeight + 1)
          issues.push('overflow ' + menu.scrollHeight + '/' + menu.clientHeight)
        const profile = menu.querySelector('.club-profile')!
        const hit = profile.getBoundingClientRect()
        for (const label of profile.querySelectorAll('b,small')) {
          const text = label.getBoundingClientRect()
          if (text.top < hit.top - 0.5 || text.bottom > hit.bottom + 0.5) issues.push('account label')
        }
        for (const node of el.querySelectorAll('.club-nav button,.sqDock button')) {
          const b = node.getBoundingClientRect()
          if (
            b.width <= 0 ||
            b.height <= 0 ||
            ![0.1, 0.5, 0.9].every((y) =>
              node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height * y)),
            )
          )
            issues.push(node.className || 'host')
        }
        return issues
      })
      expect(clipped, [state, language, width, height].join(' ')).toEqual([])
      if ((state === 'save' || state === 'offer') && height === 520)
        await expect(page.locator('.clubTool').first()).toHaveAccessibleName(
          language === 'en' ? 'Friends 1 online' : '好友 1 在线',
        )
      if (height === 520 || (height === 640 && state === 'save'))
        await audit(page, 'review-home-' + state + '-' + height + '-' + language)
      if (width === 861 && state === 'idle' && language === 'en') {
        await page.locator('.club-profile').hover()
        await audit(page, 'review-profile-hover')
      }
    }
  }
  await page.setViewportSize(initial)
  await page.locator('.sqRail').getByTitle(squad).click()
}

async function invite(page: Page) {
  await page.locator('.sqInvite').click()
  await button(page, '生成邀请码').click()
  const invitation = await page.getByLabel('房间邀请码').inputValue()
  await escape(page)
  return invitation
}

async function checkRail(page: Page) {
  await expect(page.locator('.sqRail > button').first()).toBeVisible()
  const issues = await page.locator('.sqRail').evaluate((rail) => {
    const nodes = [...rail.querySelectorAll<HTMLElement>(':scope > button,.recent-open')]
    const rects = nodes.map((node) => node.getBoundingClientRect())
    const center = rects[0].left + rects[0].width / 2
    const problems: string[] = []
    if (rail.scrollWidth > rail.clientWidth + 1) problems.push('rail overflow')
    for (let i = 0; i < nodes.length; i++) {
      const r = rects[i]
      if (Math.abs(r.left + r.width / 2 - center) > 1) problems.push('horizontal alignment ' + i)
      if (i && r.top < rects[i - 1].bottom) problems.push('overlap ' + i)
      if (!nodes[i].contains(document.elementFromPoint(center, r.top + r.height / 2)))
        problems.push('not clickable ' + i)
    }
    return problems
  })
  expect(issues).toEqual([])
}

async function enterPreview(page: Page, squad: string) {
  await expect(page.locator('.sqPreview b')).toHaveText(squad)
  await reachable(page, '.squadJoin > button.primary')
  const joined = page.waitForResponse('**/v1/rooms/join')
  await button(page, '确认加入').click()
  expect((await (await joined).json()).status).toBe('member')
  await expect(page.getByLabel('大厅消息')).toBeVisible()
  await expect(page.locator('.sqNav .sqHeading')).toContainText(squad)
  await expect(page.locator('.sqReview,.sqRequests,.sqDock')).toHaveCount(0)
  await expect(page.getByText('已提交申请')).toHaveCount(0)
}

async function joinSquad(page: Page, link: string, squad: string) {
  await page.getByTitle('通过邀请加入').click()
  await page.getByLabel('房间号或邀请').fill(link)
  await enterPreview(page, squad)
}

async function prepareRoom(page: Page, name: string, seats = 6) {
  await page.getByTitle('创建房间', { exact: true }).click()
  await page.getByLabel('游戏名称').selectOption({ label: '其他游戏' })
  await page.getByLabel('人数上限').selectOption(String(seats))
  await page.getByLabel('房间名称').fill(name)
}

async function mutedInRoom(page: Page, name: string) {
  const dock = page.locator('.sqDock')
  await expect(dock.locator('.sqDockTitle')).toHaveText(name, { timeout: 16000 })
  await expect(dock.getByTitle('打开麦克风')).toBeEnabled({ timeout: 16000 })
  await expect(dock.getByTitle('离开房间')).toBeEnabled()
  await expect(dock.getByRole('button')).toHaveCount(3)
  await expect(page.locator('.sqChannel.currentRoom')).toContainText(name, { timeout: 13000 })
  await expect(page.locator('.sqGameDock, .sqDockMembers')).toHaveCount(0)
  await reachable(page, '.sqDock .sqControls .off')
}

async function createRoom(page: Page, name: string, seats = 6) {
  await prepareRoom(page, name, seats)
  await button(page, '创建并进入').click()
  await mutedInRoom(page, name)
}

async function joinRoom(page: Page, name: string) {
  const room = page.locator('.sqChannel').filter({ hasText: name })
  await expect(room).toHaveAttribute('title', '静音加入房间', { timeout: 15000 })
  await room.click()
  await mutedInRoom(page, name)
}

async function leaveRoom(page: Page) {
  await page.locator('.sqDock').getByTitle('离开房间').click()
  await button(page, '确认离开').click()
  await expect(page.locator('.sqDock')).toHaveCount(0)
}

async function pairVoice(host: Page, peer: Page) {
  await createRoom(host, '练习房')
  await joinRoom(peer, '练习房')
  for (const p of [host, peer]) {
    await expect(p.locator('.sqChannel.currentRoom')).toContainText('2/6', { timeout: 16000 })
    await expect(p.locator('.sqNav .sqDockTitle')).toHaveText('练习房')
  }
}

async function sendText(page: Page, text: string) {
  await page.getByLabel('大厅消息').fill(text)
  await page.getByLabel('大厅消息').press('Enter')
  await expect(page.locator('.sqPosts')).toContainText(text)
}

test('invitation previews are inert, stay bound to the pasted invite and require current authority', async ({
  page,
  club,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await Promise.all([
    club.register(page, 'owner@example.test', '春风'),
    club.register(other, 'applicant@example.test', '白露'),
  ])
  await create(page, '北队')
  const expired = await invite(page)
  const north = await invite(page)
  await create(page, '南队')
  const south = await invite(page)
  let attempts = 0
  other.on('request', (r) => {
    if (r.url().endsWith('/rooms/join')) attempts++
  })
  await other.getByTitle('通过邀请加入').click()
  const field = other.getByLabel('房间号或邀请')
  await field.fill(expired)
  await expect(other.getByRole('alert')).toContainText('邀请已失效')
  await expect(button(other, '确认加入')).toBeDisabled()
  await field.fill(north)
  await expect(other.locator('.sqPreview b')).toHaveText('北队')
  await field.fill(south)
  await expect(other.locator('.sqPreview b')).toHaveText('南队')
  await expect(other.locator('.sqPreview .sqBadge')).toBeVisible()
  await reachable(other, '.squadJoin > button.primary')
  await audit(other, 'review-invite')
  await other.keyboard.press('Escape')
  await other.locator('header select').selectOption('en')
  await other.locator('.sqRail > button:last-child').click()
  await other.locator('#club-invite').fill(south)
  await expect(other.locator('.sqPreview b')).toHaveText('南队')
  await reachable(other, '.squadJoin > button.primary')
  await audit(other, 'review-invite-en')
  await escape(other)
  await other.locator('header select').selectOption('zh-CN')
  await other.getByTitle('通过邀请加入').click()
  await field.fill(south)
  await expect(other.locator('.sqPreview b')).toHaveText('南队')
  expect(attempts).toBe(0)
  await expect(page.locator('.sqReview')).toHaveCount(0)
  await invite(page)
  await button(other, '确认加入').click()
  await expect(other.getByRole('alert')).toContainText('邀请已失效')
  await expect(other.locator('.sqPreview')).toHaveCount(0)
  await expect(button(other, '确认加入')).toBeDisabled()
  expect(attempts).toBe(1)
  await other.close()
})

test('QR and friend invites both preview, cancel safely, then join chat without opening a room', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(60000)
  await page.setViewportSize(compact)
  const friend = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await Promise.all([
    club.register(page, 'share-owner@example.test', '夏日'),
    club.register(friend, 'share-friend@example.test', '飞鸟'),
  ])
  await button(page, '好友').click()
  await button(friend, '好友').click()
  const theirId = await friend.locator('.friend-own code').innerText()
  expect(theirId).toMatch(/^[1-9][0-9]{7}$/)
  await button(page, '添加好友').click()
  await page.getByLabel('输入好友的 ID').fill(theirId)
  await button(page, '查找').click()
  await button(page, '发送申请').click()
  await expect(page.getByText('发出的申请')).toBeVisible()
  await friend.getByTitle('刷新好友列表').click()
  await friend.getByRole('button', { name: /好友申请/ }).click()
  await button(friend, '同意').click()
  await expect(friend.getByLabel('私信内容')).toBeVisible()
  await escape(friend)
  await page.getByTitle('刷新好友列表').click()
  await escape(page)
  const posted: string[] = []
  friend.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (/\/rooms\/(join|claim|open)$/.test(path)) posted.push(path.split('/').pop()!)
  })
  await create(page, '星图队')
  await page.locator('.sqInvite').click()
  await button(page, '生成邀请码').click()
  await page.getByTitle('显示二维码').click()
  const image = await page.getByAltText('邀请二维码').getAttribute('src')
  expect(image?.startsWith('data:image/png;base64,')).toBe(true)
  await escape(page)
  await friend.getByTitle('通过邀请加入').click()
  await button(friend, '扫描邀请').click()
  await friend.locator('dialog input[type=file]').setInputFiles({
    name: 'invite.png',
    mimeType: 'image/png',
    buffer: Buffer.from(image!.split(',')[1], 'base64'),
  })
  await enterPreview(friend, '星图队')
  expect(posted).toEqual(['join'])
  await sendText(friend, '扫码进来了')
  await expect(page.locator('.sqPosts')).toContainText('扫码进来了', { timeout: 10000 })
  await expect(page.locator('.sqReview,.sqRequests')).toHaveCount(0)
  await create(page, '云海队')
  await page.locator('.sqInvite').click()
  await button(page, '生成邀请码').click()
  const contact = page.locator('.club-person').filter({ hasText: theirId })
  await contact.getByRole('button', { name: '发送邀请' }).click()
  await expect(contact.getByRole('button', { name: '已发送' })).toBeDisabled()
  await escape(page)
  await expect(friend.locator('.recent-open .friend-badge')).toHaveText('1', { timeout: 11000 })
  await checkRail(friend)
  await friend.locator('.recent-open').click()
  await button(friend, '查看房间邀请').click()
  await expect(friend.locator('.sqPreview b')).toHaveText('云海队')
  await escape(friend)
  expect(posted).toEqual(['join'])
  await expect(friend.locator('.sqNav .sqHeading')).toContainText('星图队')
  await friend.locator('.recent-open').click()
  await button(friend, '查看房间邀请').click()
  await enterPreview(friend, '云海队')
  expect(posted).toEqual(['join', 'join'])
  await expect(page.locator('.sqReview,.sqRequests')).toHaveCount(0)
  await friend.close()
})

test('hall notifications follow visible squads and ignore a direct join while a dialog covers chat', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(90000)
  const mate = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  const third = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await page.setViewportSize(compact)
  await Promise.all([
    club.register(page, 'captain@example.test', '小舟'),
    club.register(mate, 'reader@example.test', '海浪'),
    club.register(third, 'guest@example.test', '花朵'),
  ])
  for (const name of ['第一队', '第二队']) {
    await create(page, name)
    await joinSquad(mate, await invite(page), name)
    await expect(page.locator('.sqCenter .sqHeading')).toContainText('2/80', { timeout: 14000 })
    await expect(page.locator('.sqReview,.sqRequests')).toHaveCount(0)
    if (name === '第一队') {
      await audit(page, 'review-direct')
      await page.locator('header select').selectOption('en')
      await expect(button(page, 'Invite players')).toHaveCount(1)
      await expect(button(page, 'Create room')).toBeVisible()
      await audit(page, 'review-direct-en')
      await page.locator('header select').selectOption('zh-CN')
    }
  }
  const link = await invite(page)
  await page.getByTitle('小队首页').click()
  await joinSquad(third, link, '第二队')
  await page.getByTitle('刷新小队').click()
  await expect(page.locator('.club-item').filter({ hasText: '第二队' })).toContainText('3/80')
  await expect(page.locator('.sqRail .sqRequests,.sqRail .sqUnread')).toHaveCount(0)
  await sendText(mate, '第二队消息')
  await mate.locator('.sqRail').getByTitle('第一队').click()
  await sendText(mate, '第一队消息')
  await expect(page.locator('.sqRail .sqUnread')).toHaveCount(2, { timeout: 14000 })
  await expect(mate.locator('.sqReview,.sqRail .sqRequests,.sqRail .sqUnread')).toHaveCount(0)
  await expect(page.locator('.club-item .sqNew')).toHaveCount(2)
  await page.locator('.club-nav button').filter({ hasText: '正在组队' }).click()
  await expect(page.locator('.club-item')).toHaveCount(0)
  await button(page, '查看全部小队').click()
  await audit(page, 'review-two-unread')
  await page.locator('.sqRail').getByTitle('第一队').click()
  await expect(page.locator('.sqPosts')).toContainText('第一队消息')
  await expect(page.locator('.sqRail .sqUnread')).toHaveCount(1)
  await page.locator('.sqRail').getByTitle('第二队').click()
  await expect(page.locator('.sqPosts')).toContainText('第二队消息')
  await expect(page.locator('.sqRail .sqUnread')).toHaveCount(0)
  await page.locator('.sqCenter .sqHeading button').filter({ hasText: '3/80' }).click()
  await expect(page.getByRole('dialog')).toContainText('花朵')
  await expect(button(page, '同意')).toHaveCount(0)
  await sendText(third, '弹窗中有新消息')
  await expect(page.locator('.sqRail .sqUnread')).toHaveCount(1, { timeout: 14000 })
  await expect(page.locator('.sqRail .sqRequests')).toHaveCount(0)
  await escape(page)
  await expect(page.locator('.sqRail .sqUnread')).toHaveCount(0, { timeout: 8500 })
  await page.getByTitle('小队首页').click()
  await page.getByTitle('刷新小队').click()
  await expect(page.locator('.sqNew,.sqRequests')).toHaveCount(0)
  await Promise.all([mate.close(), third.close()])
})

test('profiles use eight-digit IDs, member consent and pinned call file delivery with no cloud fallback', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(110000)
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await page.setViewportSize({ width: 1366, height: 768 })
  await Promise.all([
    club.register(page, 'first@example.test', '同名队友'),
    club.register(peer, 'second@example.test', '同名队友'),
  ])
  await create(page, '同名小队')
  await joinSquad(peer, await invite(page), '同名小队')
  await peer.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
  await sendText(peer, '从大厅添加')
  const sender = page.locator('.sqPosts .sqPostName')
  await expect(sender).toBeVisible({ timeout: 9500 })
  await sender.click()
  await expect(button(page, '加好友')).toBeEnabled()
  const theirs = await page.locator('.sqCardId code').innerText()
  expect(theirs).toMatch(/^[1-9][0-9]{7}$/)
  await button(page, '加好友').click()
  await expect(button(page, '等待对方同意')).toBeVisible()
  await escape(page)
  await button(page, '成员').click()
  await page.locator('.sqPerson').filter({ hasText: theirs }).locator('button').first().click()
  await expect(page.locator('.sqCardId code')).toHaveText(theirs)
  await expect(button(page, '等待对方同意')).toBeVisible()
  await audit(page, 'review-member-wide')
  await escape(page)
  await peer.locator('.sqCenter .sqHeading button').filter({ hasText: '2/80' }).click()
  await peer.locator('.sqRosterProfile').filter({ hasText: '我' }).click()
  await expect(peer.locator('.sqCardId code')).toHaveText(theirs)
  await expect(peer.locator('.member-friend')).toHaveCount(0)
  await escape(peer)
  await peer.locator('.sqRosterProfile').filter({ hasNotText: '我' }).click()
  await expect(peer.locator('.sqCardId code')).not.toHaveText(theirs)
  await expect(button(peer, '同意申请')).toBeEnabled()
  await audit(peer, 'review-member-compact')
  await button(peer, '同意申请').click()
  await expect(button(peer, '发私信')).toBeVisible()
  await escape(peer)
  await escape(peer)
  await sender.click()
  await button(page, '发私信').click()
  const input = page.locator('.friend-talk input[type=file]:not([accept])')
  const draft = page.getByLabel('私信内容')
  await draft.fill('保留这行草稿')
  let prepared = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/social/prepare')) prepared++
  })
  const file = {
    name: '小队地图.dat',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0x51),
  }
  await input.setInputFiles(file)
  await expect(page.getByRole('alert')).toContainText('5 MiB')
  await expect(button(page, '去通话传文件')).toHaveCount(0)
  await escape(page)
  await pairVoice(page, peer)
  await sender.click()
  await button(page, '发私信').click()
  await expect(draft).toHaveValue('保留这行草稿')
  await input.setInputFiles(file)
  await button(page, '去通话传文件').click({ timeout: 11000 })
  const confirm = page.getByRole('dialog', { name: '在通话中发送文件' })
  await expect(confirm).toContainText(file.name)
  await expect(confirm).toContainText('5,242,881 B')
  await expect(confirm).toContainText(theirs)
  await confirm.getByRole('button', { name: '取消' }).click()
  await expect(peer.locator('.sqTransfers')).toHaveCount(0)
  await expect(draft).toHaveValue('保留这行草稿')
  await button(page, '去通话传文件').click()
  await button(page, '确认发送').click()
  const waiting = button(peer, '1 个文件待接收')
  await expect(waiting).toBeVisible({ timeout: 12000 })
  await checkRail(page)
  await expect(page.locator('.party-wrap .roomname h2')).toHaveText('练习房')
  await page.locator('.recent-open').click()
  await expect(draft).toHaveValue('保留这行草稿')
  await escape(page)
  await expect(page.locator('.party-wrap .roomname h2')).toHaveText('练习房')
  await reachable(peer, '.sqTransfers')
  await audit(peer, 'review-file-offer')
  await checkHomeTools(peer, '同名小队', 'offer')
  await peer.getByTitle('离开房间').click()
  await expect(peer.locator('.exitFiles')).toContainText('离开会中断')
  await button(peer, '取消').click()
  await waiting.click()
  await expect(peer.locator('.file-history')).toContainText(file.name)
  await expect(button(peer, '保存文件')).toHaveCount(0)
  await button(peer, '拒绝').click()
  await expect(waiting).toHaveCount(0)
  await expect(button(page, '查看文件传输')).toContainText('对方已拒绝')
  await escape(peer)
  await button(page, '返回小队').click()
  await sender.click()
  await button(page, '发私信').click()
  await expect(draft).toHaveValue('保留这行草稿')
  await input.setInputFiles(file)
  await button(page, '去通话传文件').click()
  await button(page, '确认发送').click()
  await waiting.click()
  await button(peer, '接收').click()
  await escape(peer)
  const save = button(peer, '1 个文件待保存')
  await expect(save).toBeVisible({ timeout: 35000 })
  await checkHomeTools(peer, '同名小队', 'save')
  await peer.getByTitle('创建房间', { exact: true }).click()
  await expect(peer.locator('.exitFiles')).toContainText('1 个文件待保存')
  await expect(button(peer, '放弃文件并切换')).toBeVisible()
  await peer.getByLabel('房间名称').press('Enter')
  await reachable(peer, '.exitFiles .btn')
  await audit(peer, 'review-swap-unsaved')
  await button(peer, '取消').click()
  await expect(save).toBeVisible()
  await peer.getByTitle('离开房间').click()
  await expect(peer.locator('.exitFiles')).toContainText('1 个文件待保存，离开后会丢失')
  await expect(button(peer, '放弃文件并离开')).toBeVisible()
  await audit(peer, 'review-leave-unsaved')
  await button(peer, '查看并保存').click()
  await peer.locator('.file-history li').filter({ hasText: '待保存' }).getByTitle('清除记录').click()
  await expect(button(peer, '确认放弃')).toBeVisible()
  await peer.locator('.file-history').getByRole('button', { name: '取消', exact: true }).click()
  const downloaded = peer.waitForEvent('download')
  await button(peer, '保存文件').click()
  const result = await downloaded
  expect(result.suggestedFilename()).toBe(file.name)
  expect((await readFile(await result.path())).equals(file.buffer)).toBe(true)
  await escape(peer)
  await expect(peer.locator('.exitFiles')).toContainText('已请求下载')
  await button(peer, '取消').click()
  await expect(peer.locator('.sqTransfers')).toHaveCount(0)
  await button(page, '返回小队').click()
  await sender.click()
  await button(page, '发私信').click()
  await input.setInputFiles(file)
  await button(page, '去通话传文件').click()
  await peer.getByTitle('离开房间').click()
  await button(peer, '确认离开').click()
  await expect(button(page, '确认发送')).toBeDisabled({ timeout: 15000 })
  await expect(confirm.getByRole('alert')).toContainText('对方已离开')
  await escape(page)
  await expect(button(page, '去通话传文件')).toHaveCount(0)
  expect(prepared).toBe(0)
  await peer.close()
})

async function gameBridge(page: Page) {
  let opened = 0
  let closed = 0
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.route('**/lan/**', (route) =>
    route.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  await page.routeWebSocket(/\/game\?ip=/, (ws) => {
    opened++
    ws.onClose(() => closed++)
    ws.send('ready')
  })
  await page.goto('/#native=' + 'a'.repeat(64))
  return { opened: () => opened, closed: () => closed }
}

test('LAN toggles on the current call, follows it across squads and stops on confirmed room change or exit', async ({
  page,
  club,
}) => {
  test.setTimeout(90000)
  await club.attach(page)
  const bridges = await gameBridge(page)
  let opens = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/rooms/open')) opens++
  })
  await club.submitRegistration(page, 'travel@example.test', '流星')
  await create(page, '小河谷')
  await createRoom(page, '一号地图')
  const dock = page.locator('.sqDock')
  const heading = page.locator('.sqCenter .sqHeading')
  const toggle = page.locator('.room-link-toggle')
  await expect(dock).not.toContainText('小河谷')
  await expect(dock).not.toContainText('流星')
  await expect(heading.getByRole('button', { name: '开启联机' })).toBeEnabled()
  expect(bridges.opened()).toBe(0)
  await heading.getByRole('button', { name: '开启联机' }).click()
  await expect(toggle).toHaveText('关闭联机')
  expect(bridges.opened()).toBe(1)
  await dock.locator('.sqDockTitle').click()
  await expect(page.locator('.roomname h2')).toHaveText('一号地图')
  await expect(page.locator('.party-footer .room-link-toggle')).toHaveText('关闭联机')
  await checkRail(page)
  await button(page, '返回小队').click()
  await create(page, '高山湖')
  await expect(dock.locator('.sqDockTitle')).toHaveText('一号地图')
  await expect(heading.locator('.room-link-toggle')).toHaveCount(0)
  const inDock = dock.locator('.room-link-toggle')
  await expect(inDock).toHaveText('关闭联机')
  for (const [width, height] of [
    [760, 520],
    [960, 640],
    [1366, 768],
  ]) {
    await page.setViewportSize({ width, height })
    for (const language of ['en', 'zh-CN']) {
      await page.locator('header select').selectOption(language)
      await checkRail(page)
      await reachable(page, '.sqDock .off')
      await reachable(page, '.sqDock .room-link-toggle')
      await expect(inDock).toHaveText(language === 'en' ? 'Stop LAN' : '关闭联机')
      await audit(page, 'review-switch-' + width + '-' + language)
      await page.locator('.sqRail > button').first().click()
      await reachable(page, '.sqDock .off')
      await reachable(page, '.sqDock .room-link-toggle')
      await expect(page.locator('.clubTool')).toHaveCount(3)
      for (const tool of await page.locator('.clubTool').all())
        expect(
          await tool.evaluate((el) => {
            const b = el.getBoundingClientRect()
            return [0.1, 0.5, 0.9].every((y) =>
              el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height * y)),
            )
          }),
          language + ' home tool at ' + width,
        ).toBe(true)
      if (width === 760) await audit(page, 'review-home-' + language)
      await page.locator('.sqRail').getByTitle('高山湖').click()
      await expect(page.locator('.sqNav .sqHeading')).toContainText('高山湖')
    }
  }
  await page.setViewportSize(compact)
  await page.getByTitle('小队首页').click()
  await inDock.click()
  await expect(inDock).toHaveText('开启联机')
  await expect(dock.getByTitle('打开麦克风')).toBeEnabled()
  await expect(dock.locator('.sqDockTitle')).toHaveText('一号地图')
  await inDock.click()
  await expect(inDock).toHaveText('关闭联机')
  expect(bridges.opened()).toBe(2)
  await expect.poll(bridges.closed).toBe(1)
  expect(opens).toBe(1)
  await page.locator('.sqRail').getByTitle('高山湖').click()
  await prepareRoom(page, '高山语音')
  await expect(page.locator('.sqSwitch')).toContainText('一号地图')
  await expect(page.locator('.sqSwitch')).toContainText('高山语音')
  await expect(page.locator('.sqSwitch')).toContainText('语音、联机和共享会断开')
  await reachable(page, '.sqSwitch ~ .actions button.primary')
  await audit(page, 'review-confirm-call')
  await button(page, '取消').click()
  await expect(inDock).toHaveText('关闭联机')
  expect(opens).toBe(1)
  await prepareRoom(page, '高山语音')
  await button(page, '离开后再加入').click()
  await mutedInRoom(page, '高山语音')
  await expect(heading.locator('.room-link-toggle')).toHaveText('开启联机')
  expect(bridges.opened()).toBe(2)
  await expect.poll(bridges.closed).toBe(2)
  expect(opens).toBe(2)
  await checkHomeTools(page, '高山湖', 'voice')
  await button(page, '开启联机').click()
  await expect(toggle).toHaveText('关闭联机')
  expect(bridges.opened()).toBe(3)
  await dock.getByTitle('离开房间').click()
  await expect(page.getByRole('dialog')).toContainText('语音和游戏联机将同时断开')
  await button(page, '取消').click()
  await expect(toggle).toHaveText('关闭联机')
  await leaveRoom(page)
  await expect.poll(bridges.closed).toBe(3)
  await expect(toggle).toHaveCount(0)
  await checkHomeTools(page, '高山湖', 'idle')
  await page.getByTitle('小队首页').click()
  await expect(page.locator('.club-nav button').filter({ hasText: '正在组队' }).locator('small')).toHaveText(
    '0',
    { timeout: 10000 },
  )
})

test('a vanished destination does not disconnect the old call', async ({ page, club, browser }) => {
  test.setTimeout(50000)
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await Promise.all([
    club.register(page, 'old@example.test', '露水'),
    club.register(peer, 'target@example.test', '雨点'),
  ])
  await create(page, '远山')
  await joinSquad(peer, await invite(page), '远山')
  await createRoom(page, '露水房')
  await createRoom(peer, '雨点房')
  const target = page.locator('.sqChannel').filter({ hasText: '雨点房' })
  await expect(target).toHaveAttribute('title', '静音加入房间', { timeout: 14000 })
  await target.click()
  await expect(page.locator('.sqSwitch')).toContainText('露水房')
  await expect(page.locator('.sqSwitch')).toContainText('雨点房')
  await leaveRoom(peer)
  await expect(target).toHaveCount(0, { timeout: 14000 })
  await button(page, '离开后再加入').click()
  await expect(page.getByRole('alert')).toContainText('目标房间已关闭')
  await button(page, '取消').click()
  await mutedInRoom(page, '露水房')
  await page.locator('.sqDockTitle').click()
  await expect(page.locator('.roomname h2')).toHaveText('露水房')
  await peer.close()
})

test('two contacts with the same name keep distinct player IDs in both lists and the DM heading', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(75000)
  const first = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  const second = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await page.setViewportSize({ width: 1366, height: 768 })
  await Promise.all([
    club.register(page, 'captain-duo@example.test', '队长'),
    club.register(first, 'name-1@example.test', '青竹'),
    club.register(second, 'name-2@example.test', '青竹'),
  ])
  await create(page, '同名识别')
  const link = await invite(page)
  const ids: string[] = []
  for (const actor of [first, second]) {
    await joinSquad(actor, link, '同名识别')
    await actor.locator('.sqCenter .sqHeading button').filter({ hasText: '/80' }).click()
    await actor.locator('.sqRosterProfile').filter({ hasText: '我' }).click()
    const playerId = await actor.locator('.sqCardId code').innerText()
    expect(playerId).toMatch(/^[1-9][0-9]{7}$/)
    ids.push(playerId)
    await escape(actor)
    await actor.locator('.sqRosterProfile').filter({ hasText: '队长' }).click()
    await button(actor, '加好友').click()
    await expect(button(actor, '等待对方同意')).toBeVisible()
    await escape(actor)
    await escape(actor)
    await page.locator('.sqFriendsButton').click()
    await page.getByRole('button', { name: /好友申请/ }).click()
    await button(page, '同意').click()
    await expect(page.getByLabel('私信内容')).toBeVisible()
    await escape(page)
  }
  expect(new Set(ids).size).toBe(2)
  for (const id of ids)
    await expect(page.locator('.sqPeople .friendTag').filter({ hasText: id })).toBeVisible()
  await page.locator('.sqPerson').filter({ hasText: ids[1] }).locator('button.grow').click()
  await expect(page.locator('.friend-head .friendTag')).toHaveText(ids[1])
  await audit(page, 'review-same-wide')
  await escape(page)
  await page.setViewportSize(compact)
  await checkRail(page)
  await expect(page.locator('.recent-open')).toHaveCount(2)
  for (const id of ids) {
    await page
      .locator('.recent-open')
      .and(page.getByTitle(new RegExp(id)))
      .click()
    await expect(page.locator('.friend-head .friendTag')).toHaveText(id)
    await escape(page)
  }
  await page.locator('.sqFriendsButton').click()
  const names = page.locator('.friend-contacts .friendTag')
  await expect(names).toHaveCount(2)
  await audit(page, 'review-same-narrow')
  for (const id of ids) {
    await page.locator('.friend-contacts button').filter({ hasText: id }).click()
    await expect(page.locator('.friend-head .friendTag')).toHaveText(id)
  }
  await page.setViewportSize({ width: 600, height: 480 })
  await page.getByTitle('返回好友列表').click()
  for (const id of ids) {
    await page.locator('.friend-contacts button').filter({ hasText: id }).click()
    await expect(page.locator('.friend-head .friendTag')).toHaveText(id)
    await page.getByTitle('返回好友列表').click()
  }
  await Promise.all([first.close(), second.close()])
})

test('same-name callers sending identical filenames stay distinct during selection, receipt and saving', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(95000)
  const callers = await Promise.all([0, 1].map(() => browser.newPage({ locale: 'zh-CN', viewport: compact })))
  await page.setViewportSize(compact)
  await club.attach(page)
  await gameBridge(page)
  await Promise.all([
    club.submitRegistration(page, 'files-captain@example.test', '队长'),
    ...callers.map((actor, index) => club.register(actor, 'files-' + index + '@example.test', '青竹')),
  ])
  await page.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
  await create(page, '文件小队')
  const link = await invite(page)
  const tags: string[] = []
  for (const actor of callers) {
    await joinSquad(actor, link, '文件小队')
    await actor.locator('.sqCenter .sqHeading button').filter({ hasText: '/80' }).click()
    await actor.locator('.sqRosterProfile').filter({ hasText: '我' }).click()
    const playerId = await actor.locator('.sqCardId code').innerText()
    expect(playerId).toMatch(/^[1-9][0-9]{7}$/)
    tags.push(playerId)
    await escape(actor)
    await escape(actor)
  }
  await pairVoice(page, callers[0])
  expect(new Set(tags).size).toBe(2)
  await joinRoom(callers[1], '练习房')
  await page.locator('.sqDockTitle').click()
  for (const tag of tags) await expect(page.locator('.roster')).toContainText(tag, { timeout: 15000 })
  await button(page, '返回小队').click()
  await button(page, '开启联机').click()
  await expect(page.locator('.sqCenter .room-link-toggle')).toHaveText('关闭联机')
  const data = [Buffer.alloc(16384, 4), Buffer.alloc(16384, 7)]
  const file = (i: number) => ({
    name: '练习地图.dat',
    mimeType: 'application/octet-stream',
    buffer: data[i],
  })
  await Promise.all(
    callers.map(async (actor, i) => {
      await actor.getByTitle('进入通话界面').click()
      await button(actor, '发送文件').click()
      const picker = actor.getByLabel('接收队友')
      await picker.selectOption({
        index: await picker
          .locator('option')
          .filter({ hasText: '队长' })
          .evaluate((el) => (el as HTMLOptionElement).index),
      })
      await actor.getByLabel('选择文件').setInputFiles(file(i))
      await button(actor, '确认发送').click()
    }),
  )
  await expect(button(page, '2 个文件待接收')).toBeVisible({ timeout: 14000 })
  await page.getByTitle('小队首页').click()
  await expect(page.locator('.club-nav button').filter({ hasText: '正在组队' }).locator('small')).toHaveText(
    '1',
  )
  await expect(page.locator('.club-item.is-live')).toContainText('文件小队')
  for (const language of ['en', 'zh-CN']) {
    await page.locator('header select').selectOption(language)
    await checkRail(page)
    await expect(page.locator('.club-host')).toHaveCount(0)
    for (const selector of ['.sqTransfers', '.sqDock .off', '.sqDock .room-link-toggle'])
      await reachable(page, selector)
    await audit(page, 'review-busy-' + language)
  }
  await button(page, '2 个文件待接收').click()
  const row = (index: number) => page.locator('.file-history li').filter({ hasText: tags[index] })
  for (const i of [0, 1]) {
    await expect(row(i)).toHaveCount(1)
    await expect(row(i)).toContainText('练习地图.dat')
  }
  await audit(page, 'review-file-names')
  await row(0).getByRole('button', { name: '拒绝' }).click()
  await expect(button(callers[0], '查看文件传输')).toContainText('对方已拒绝')
  await row(1).getByRole('button', { name: '接收', exact: true }).click()
  await expect(row(1)).toContainText('待保存')
  await escape(page)
  await page.getByTitle('进入通话界面').click()
  for (const tag of tags) await expect(page.locator('.roster')).toContainText(tag)
  await button(page, '共享屏幕').click()
  for (const tag of tags) await expect(page.locator('.screen-peers')).toContainText(tag)
  await escape(page)
  await button(page, '发送文件').click()
  const picker = page.getByLabel('接收队友')
  for (const tag of tags) await expect(picker.locator('option').filter({ hasText: tag })).toHaveCount(1)
  await picker.selectOption({
    index: await picker
      .locator('option')
      .filter({ hasText: tags[0] })
      .evaluate((el) => (el as HTMLOptionElement).index),
  })
  await page.getByLabel('选择文件').setInputFiles(file(1))
  await button(page, '确认发送').click()
  await expect(button(page, '查看文件传输')).toContainText(tags[0])
  await button(callers[0], '查看文件传输').click()
  await button(callers[0], '拒绝').click()
  await button(callers[1], '返回小队').click()
  await leaveRoom(callers[1])
  await button(page, '查看文件传输').click()
  await expect(row(1)).toContainText('已离房的队友', { timeout: 13000 })
  const downloaded = page.waitForEvent('download')
  await row(1).getByRole('button', { name: '保存文件' }).click()
  const result = await downloaded
  expect((await readFile(await result.path())).equals(data[1])).toBe(true)
  await Promise.all(callers.map((actor) => actor.close()))
})

test('a full room keeps voice and LAN status when another player takes over, then accepts a replacement', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(70000)
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  const observer = await browser.newPage({ locale: 'zh-CN', viewport: compact })
  await page.setViewportSize(compact)
  await Promise.all(
    [page, peer, observer].map(async (actor, index) => {
      await club.attach(actor)
      await gameBridge(actor)
      await club.submitRegistration(
        actor,
        'handoff-' + index + '@example.test',
        ['流云', '秋水', '空山'][index],
      )
    }),
  )
  await create(page, '接棒小队')
  const link = await invite(page)
  for (const actor of [peer, observer]) {
    await joinSquad(actor, link, '接棒小队')
  }
  await createRoom(page, '双人练习', 2)
  await button(page, '开启联机').click()
  await joinRoom(peer, '双人练习')
  await button(peer, '开启联机').click()
  const channel = page.locator('.sqChannel').filter({ hasText: '双人练习' })
  for (const actor of [page, peer]) {
    await expect(actor.locator('.room-link [role=status]')).toHaveText('已连接', { timeout: 13000 })
    await expect(actor.locator('.sqDockTitle')).toHaveText('双人练习')
  }
  await checkHomeTools(page, '接棒小队', 'game')
  const seats = observer.locator('.sqChannel').filter({ hasText: '双人练习' })
  await expect(seats).toContainText('2/2', { timeout: 12000 })
  await expect(seats).toBeDisabled()
  await expect(seats).toHaveAttribute('title', '房间已满')
  await page.getByTitle('小队首页').click()
  // Hold the new entrance open long enough to force a list and a hall
  // read during the handoff, independent of the network and polling phase.
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const publishing = peer.waitForRequest('**/v1/rooms/publish', { timeout: 17000 })
  await peer.route('**/v1/rooms/publish', async (route) => {
    await gate
    await route.fallback()
  })
  try {
    await leaveRoom(page)
    await publishing
    await expect(peer.locator('.room-link-toggle')).toHaveText('关闭联机')
    const refresh = page.waitForResponse('**/v1/rooms/list')
    await page.getByTitle('刷新小队').click()
    const listing = await (await refresh).json()
    expect(listing.rooms[0].online).toBe(true)
    await expect(page.locator('.club-item.is-live')).toContainText('接棒小队')
    await page.locator('.sqRail').getByTitle('接棒小队').click()
    await expect(channel).toBeDisabled()
    await expect(channel).toContainText('连接中')
  } finally {
    resume()
  }
  await expect(channel).toBeEnabled({ timeout: 13000 })
  await expect(channel).toContainText('双人练习')
  await expect(channel).toContainText('1/2')
  await audit(page, 'review-handoff')
  await expect(seats).toContainText('1/2', { timeout: 8500 })
  await joinRoom(observer, '双人练习')
  await button(observer, '开启联机').click()
  await expect(peer.locator('.room-link [role=status]')).toHaveText('已连接', { timeout: 13000 })
  await expect(channel).toContainText('2/2', { timeout: 9000 })
  await leaveRoom(observer)
  await expect(channel).toContainText('1/2', { timeout: 9000 })
  await leaveRoom(peer)
  await expect(channel).toHaveCount(0, { timeout: 12000 })
  await peer.getByTitle('小队首页').click()
  await peer.getByTitle('刷新小队').click()
  await expect(peer.locator('.club-item.is-live')).toHaveCount(0, { timeout: 12000 })
  await expect(peer.locator('.club-item')).toContainText('随时可进')
  await Promise.all([peer.close(), observer.close()])
})

test('compact and wide players can reach room controls and switch views in both languages', async ({
  page,
  club,
}) => {
  test.setTimeout(68000)
  await page.setViewportSize(compact)
  await club.attach(page)
  await page.addInitScript(() =>
    localStorage.setItem(
      'weavora',
      JSON.stringify({ ...JSON.parse(localStorage.getItem('weavora') || '{}'), theme: 'light' }),
    ),
  )
  const bridges = await gameBridge(page)
  await club.submitRegistration(page, 'compact-lobby@example.test', '晨曦')
  await create(page, '北风小队')
  await createRoom(page, '周末游戏')
  for (const language of ['en', 'zh-CN']) {
    const en = language === 'en'
    await page.locator('header select').selectOption(language)
    const start = en ? 'Start LAN' : '开启联机',
      stop = en ? 'Stop LAN' : '关闭联机'
    await button(page, start).click()
    await expect(button(page, stop)).toBeEnabled()
    for (const [width, height] of [
      [760, 520],
      [860, 600],
      [910, 600],
      [911, 600],
      [960, 610],
      [960, 611],
      [960, 640],
      [1366, 520],
      [1366, 768],
    ]) {
      await page.setViewportSize({ width, height })
      await checkRail(page)
      await reachable(page, '.sqDockTitle')
      await reachable(page, '.sqDock .sqControls button.grow')
      await reachable(page, '.sqDock .off')
      await reachable(page, '.sqHeading .room-link-toggle')
      const levels = await page
        .locator('.sqHeading:visible')
        .evaluateAll((nodes) => nodes.map((n) => Math.round(n.getBoundingClientRect().bottom)))
      expect
        .soft(
          Math.max(...levels) - Math.min(...levels),
          language + ' header alignment at ' + width + 'x' + height,
        )
        .toBeLessThanOrEqual(1)
      if (width === 760 || width === 1366)
        await audit(page, 'review-alignment-' + language + '-' + width + 'x' + height)
    }
    await page.setViewportSize(compact)
    await page.locator('.sqDockTitle').click()
    await checkRail(page)
    await expect(page.locator('.roomname h2')).toHaveText('周末游戏')
    await reachable(page, '.party-footer .room-link-toggle')
    await audit(page, 'review-call-' + language)
    await button(page, stop).click()
    await expect(button(page, start)).toBeEnabled()
    await button(page, en ? 'Back to squad' : '返回小队').click()
    await expect(page.locator('.sqDockTitle')).toHaveText('周末游戏')
    await page.locator('.sqDock .off').click()
    await button(page, en ? 'Cancel' : '取消').click()
    await page.locator('.sqRail > button').first().click()
    await expect(page.locator('.clubSidebar .sqDockTitle')).toHaveText('周末游戏')
    await page.locator('.clubTool').first().click()
    await expect(page.getByRole('dialog', { name: en ? 'Friends' : '好友', exact: true })).toBeVisible()
    await escape(page)
    await page.locator('.sqRail').getByTitle('北风小队').click()
    await expect(page.locator('.sqNav .sqHeading')).toHaveText('北风小队')
  }
  expect(bridges.opened()).toBe(2)
  await leaveRoom(page)
})
