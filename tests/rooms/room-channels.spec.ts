import { expect, test, type Page } from '@playwright/test'
import { signIntoLobby } from '../fixtures/emailFixture'
import { audit } from '../fixtures/uiAudit'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function setup(page: Page, theme: string, remember = true) {
  await page.addInitScript((theme) => {
    localStorage.weavora = JSON.stringify({ theme, lanMode: true, stun: '' })
  }, theme)
  await page.goto('/')
  await signIntoLobby(page, '清泉', false, remember)
  await expect(page.locator('.club-empty')).toBeVisible()
}

test('room filters use actual membership and attendance, and only stars survive a reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await setup(page, 'light')
  const names = ['森林冒险队', '周五夜排', '周末赛车', '公会副本 · 这是一支名字特别长的小队，今晚集合']
  const rooms = names.map((name, i) => ({
    id: String(i).repeat(32),
    name,
    role: i === 2 ? 'owner' : 'member',
    ownerId: 'a'.repeat(32),
    max: 12,
    online: i === 1,
    memberCount: 8,
    pendingCount: i === 2 ? 2 : 0,
    epoch: null,
    hostId: null,
    updatedAt: i,
  }))
  await page.route('**/v1/rooms/list', (r) =>
    r.fulfill({ json: { rooms, pending: [] }, headers: { 'Access-Control-Allow-Origin': '*' } }),
  )
  await page.getByTitle('刷新小队').click()
  const cards = page.locator('.club-item')
  await expect(cards).toHaveCount(4)
  await expect(cards.first()).toContainText(names[1])
  await page.getByTitle('星标 森林冒险队').click()
  await expect(cards.first()).toContainText(names[0])
  await audit(page, 'rooms-compact-light')
  await page.locator('header select').selectOption('en')
  await audit(page, 'rooms-compact-en')
  await page.locator('header select').selectOption('zh-CN')
  const filter = (name: string) => page.locator('.club-nav button').filter({ hasText: name }).click()
  await filter('正在组队')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(names[1])
  await filter('待我审核')
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText(names[2])
  await page.route('**/v1/rooms/get', (r) =>
    r.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        room: rooms[2],
        members: [],
        pending: [
          { id: 'd'.repeat(32), playerId: '12345678', name: '白露' },
          { id: 'c'.repeat(32), playerId: '12345679', name: '飞鸟' },
        ],
        banned: [],
      },
    }),
  )
  await cards.getByText('查看申请', { exact: false }).click()
  await expect(page.getByRole('dialog')).toContainText('入房申请')
  await expect(button(page, '同意')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await page.getByRole('searchbox').fill('森林')
  await expect(cards).toHaveCount(0)
  await page.reload()
  await expect(cards).toHaveCount(4)
  await expect(cards.first()).toContainText(names[0])
  await filter('星标小队')
  await expect(cards).toHaveCount(1)
  await page.getByTitle('取消星标 森林冒险队').click()
  await expect(cards).toHaveCount(0)
  await button(page, '查看全部小队').click()
  await expect(cards).toHaveCount(4)
})

test('temporary accounts keep room stars in memory only', async ({ page }) => {
  await setup(page, 'iris', false)
  const room = {
    id: '1'.repeat(32),
    name: '草原小队',
    role: 'member',
    ownerId: '2'.repeat(32),
    max: 8,
    online: false,
    memberCount: 2,
    epoch: null,
    hostId: null,
    updatedAt: 1,
  }
  await page.route('**/v1/rooms/list', (r) =>
    r.fulfill({ json: { rooms: [room], pending: [] }, headers: { 'Access-Control-Allow-Origin': '*' } }),
  )
  await page.getByTitle('刷新小队').click()
  await page.getByTitle('星标 草原小队').click()
  await button(page, '临时组队').click()
  await page.locator('.back-rooms').click()
  await page.locator('.club-nav button').filter({ hasText: '星标小队' }).click()
  await expect(page.getByTitle('取消星标 草原小队')).toBeVisible()
  await expect(page.getByText('星标仅在本次登录期间保留。')).toBeVisible()
  expect(
    await page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('weavora.stars.'))),
  ).toBe(false)
})

test('switching room views keeps messages, drafts, per-player volume and call controls', async ({ page }) => {
  await setup(page, 'blue')
  await button(page, '临时组队').click()
  await page.evaluate(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      const [me] = this.state.members
      const players = ['晴朗', '山风', '雨滴', '飞鸟', '超长名字展示时也不应该把按钮挤出窗口'].map(
        (name, i) => ({
          ...me,
          name,
          id: 'peer' + i,
          muted: !!(i % 2),
          game: i === 2,
        }),
      )
      this['update']({ members: [me, ...players], max: 8 })
      window.addEventListener('new-message', () => this['message']('@清泉 集合！', 'peer0'))
    }
  })
  await button(page, '创建房间').click()
  await button(page, '创建并进入').click()
  const field = page.locator('.composer textarea')
  await field.fill('草稿')
  await button(page, '语音大厅').click()
  await expect(field).toBeHidden()
  await expect(page.locator('.voice-seat')).toHaveCount(6)
  await expect(page.locator('.roster')).toContainText('联机中')
  await expect(page.locator('.roster')).not.toContainText(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)
  await expect(button(page, '共享屏幕')).toBeVisible()
  await button(page, '开场音效').click()
  await expect(page.getByRole('dialog').locator('.sound-themes')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByLabel('晴朗 的音量').press('ArrowLeft')
  await page.getByTitle('查看 晴朗 的资料').click()
  await expect(page.getByLabel('成员音量')).toHaveValue('99')
  await page.keyboard.press('Escape')
  await page.evaluate(() => window.dispatchEvent(new Event('new-message')))
  await expect(page.locator('.room-channels .pill')).toHaveText('@1')
  await audit(page, 'voice-grid-blue')
  await page.setViewportSize({ width: 760, height: 520 })
  await audit(page, 'voice-grid-compact')
  await page.locator('header select').selectOption('en')
  await audit(page, 'voice-grid-compact-en')
  await page.locator('header select').selectOption('zh-CN')
  await page.getByRole('button', { name: /房间聊天.*@1/ }).click()
  await expect(field).toHaveValue('草稿')
  await expect(page.locator('.message').last()).toContainText('集合！')
  await expect(page.locator('.room-channels .pill')).toHaveCount(0)
  await expect(button(page, '打开麦克风')).toBeVisible()
})
