import { expect, test, type Page } from '@playwright/test'

async function fixture(page: Page, permanent = false) {
  await page.route('**/chat-tests', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<body style="margin:0"><div id="root"></div></body>' }),
  )
  await page.goto('/chat-tests')
  return page.evaluateHandle(async (permanent) => {
    const { mount }: typeof import('../fixtures/chatFixture') = await import('/tests/fixtures/chatFixture.tsx')
    return mount(permanent)
  }, permanent)
}

async function paste(page: Page) {
  await page.locator('textarea').evaluate(async (el) => {
    const canvas = document.createElement('canvas')
    canvas.width = 1400
    canvas.height = 780
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#7460ee'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    const png = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!)))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([png], 'local.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  })
}

test('chat sends mentions, emoji, multiline text and confirmed pictures across WebRTC; recipients see recalls', async ({
  page,
}) => {
  const ui = await fixture(page)
  await expect(page.getByText('欢迎来到 Temporary')).toBeVisible()
  await ui.evaluate((api) => api.join())
  const input = page.getByPlaceholder('发消息给队友…')
  await expect(page.getByTitle('提到队友')).toBeEnabled()
  await input.fill('Go @Ra')
  await expect(page.getByRole('option', { name: 'Rain Drop' })).toBeVisible()
  await input.press('Enter')
  await expect(input).toHaveValue('Go @Rain Drop ')
  await input.press('Shift+Enter')
  await page.getByTitle('表情').click()
  await page.getByRole('button', { name: '🎮' }).click()
  await expect(input).toHaveValue('Go @Rain Drop \n🎮')
  await input.press('Enter')
  await expect
    .poll(() => ui.evaluate((api) => api.received()))
    .toEqual([{ text: 'Go @Rain Drop \n🎮', image: false, recalled: false }])
  await page.getByTitle('撤回消息').click()
  await expect.poll(() => ui.evaluate((api) => api.received()[0].recalled)).toBe(true)
  await input.fill('Draft')
  await paste(page)
  const dialog = page.getByRole('dialog', { name: '发送图片' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 640)
  expect(await ui.evaluate((api) => api.received())).toHaveLength(1)
  await dialog.getByText('取消').click()
  await expect(input).toHaveValue('Draft')
  await paste(page)
  await dialog.getByText('发送到房间').click()
  await expect.poll(() => ui.evaluate((api) => api.received().at(-1)?.image)).toBe(true)
  await expect(input).toHaveValue('Draft')
  await page.getByTitle('查看图片').click()
  await expect(page.getByRole('dialog', { name: '查看图片' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByTitle('撤回消息').click()
  await expect.poll(() => ui.evaluate((api) => api.received().at(-1)?.recalled)).toBe(true)
  await expect(page.locator('.chat-thumb')).toHaveCount(0)
  await expect(page.getByText('消息已撤回')).toHaveCount(2)
  await ui.evaluate((api) => api.silenced(true))
  await expect(page.getByPlaceholder('你已被禁言')).toBeDisabled()
  await expect(page.getByTitle('发送图片')).toBeDisabled()
  await expect(page.getByTitle('发送', { exact: true })).toBeDisabled()
  expect(await page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name))).not.toContain(
    'weavora-chat',
  )
})

test('mentions only match the full nickname, skip emails, respect sound preferences, and show unread counts', async ({
  page,
}) => {
  const ui = await fixture(page)
  await ui.evaluate((api) => api.join())
  await expect(page.getByTitle('提到队友')).toBeEnabled()
  await page.evaluate(() => {
    const create = AudioContext.prototype.createOscillator
    AudioContext.prototype.createOscillator = function () {
      document.body.dataset.chime = 'yes'
      return create.call(this)
    }
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true })
  })
  await ui.evaluate((api) => api.send('a@Ace [1] and @Ace [1]xyz'))
  await expect(page.locator('.msgtext')).toHaveCount(1)
  await expect(page.locator('.addressed')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveAttribute('data-chime', 'yes')
  await ui.evaluate((api) => api.alerts(false))
  await ui.evaluate((api) => api.send('@Ace [1] Go!'))
  await expect(page.locator('.addressed')).toHaveCount(1)
  await expect(page.locator('body')).not.toHaveAttribute('data-chime', 'yes')
  await page.evaluate(() =>
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }),
  )
  await ui.evaluate((api) => api.alerts(true))
  await ui.evaluate((api) => api.send('Hey @Ace [1]！'))
  await expect(page.locator('.unread')).toContainText('1 条新消息')
  await expect(page).toHaveTitle(/^@ \(1\) /)
  await expect(page.locator('body')).toHaveAttribute('data-chime', 'yes')
  await page.evaluate(() => {
    Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true })
    window.dispatchEvent(new Event('focus'))
  })
  await expect(page.locator('.unread')).toHaveCount(0)
  await expect(page.locator('.addressed')).toHaveCount(2)
  await expect(page.locator('.chat-tools').getByTitle('撤回消息')).toHaveCount(0)
  await ui.evaluate((api) => api.recall())
  await expect(page.locator('.addressed')).toHaveCount(1)
})

test('permanent rooms restore opted-in text only, hide manual invites, and clear with confirmation', async ({
  page,
}) => {
  const ui = await fixture(page, true)
  const input = page.getByPlaceholder('发消息给队友…')
  const history = () =>
    page.evaluate(async () => {
      const { roomHistory }: typeof import('../../src/chat/chatHistory') = await import('/src/chat/chatHistory.ts')
      return (await roomHistory(['wss://site.test/ws', 'user', 'team'])).map((m) => m.text)
    })
  const chat = page.getByRole('log', { name: '聊天记录' })
  await expect(chat).toBeVisible()
  await expect(chat.getByTitle('清除本机聊天记录')).toBeVisible()
  await expect(chat).not.toContainText(/房间号|邀请新队友|邀请第一位队友/)
  await ui.evaluate((api) => api.join())
  await expect(chat).toContainText('Rain Drop 加入了房间')
  await ui.evaluate((api) => api.save(false))
  await expect(chat).toContainText('当前未开启本机聊天记录。')
  await input.fill('private')
  await input.press('Enter')
  await ui.evaluate((api) => api.save(true))
  await expect(chat).toContainText('本机只保留最近 200 条文字，图片不保存。')
  await input.fill('remember me')
  await input.press('Enter')
  await expect.poll(history).toEqual(['remember me'])
  await input.fill('oops')
  await input.press('Enter')
  await expect.poll(history).toEqual(['remember me', 'oops'])
  await ui.evaluate((api) => api.save(false))
  await page.getByTitle('撤回消息').last().click()
  await expect.poll(history).toEqual(['remember me'])
  await ui.evaluate((api) => api.save(true))
  await paste(page)
  await page.getByText('发送到房间').click()
  await expect(page.locator('.chat-thumb')).toHaveCount(1)
  await expect.poll(history).toEqual(['remember me'])
  await fixture(page, true)
  await expect(page.locator('.chat-boundary')).toBeVisible()
  await expect(page.locator('.msgtext')).toHaveText(['remember me'])
  await expect(page.getByTitle('撤回消息')).toHaveCount(0)
  await input.fill('current')
  await input.press('Enter')
  await expect.poll(history).toEqual(['remember me', 'current'])
  await page.getByTitle('清除本机聊天记录').click()
  await page.getByText('取消').click()
  await expect(page.locator('.msgtext')).toHaveCount(2)
  await page.getByTitle('清除本机聊天记录').click()
  await page.getByText('确认清除').click()
  await expect(page.locator('.msgtext')).toHaveCount(0)
  await input.fill('after clear')
  await input.press('Enter')
  await expect.poll(history).toEqual(['after clear'])
})

test('local records drop media and metadata, cap size and isolate site, account and room on the same device', async ({
  page,
}) => {
  await fixture(page)
  const result = await page.evaluate(async () => {
    const { roomHistory, clearAccountHistory }: typeof import('../../src/chat/chatHistory') =
      await import('/src/chat/chatHistory.ts')
    const sample = {
      id: 'x'.repeat(22),
      from: 'a'.repeat(22),
      time: Date.now(),
      name: 'Rain',
      text: 'One',
      avatar: 'private',
    }
    const other = ['other', 'second', 'otherRoom'].map((value, i): [string, string, string] => [
      i === 0 ? value : 'site',
      i === 1 ? value : 'user',
      i === 2 ? value : 'room',
    ])
    const scope: [string, string, string] = ['site', 'user', 'room']
    for (const s of other) await roomHistory(s, [sample])
    const rows = await roomHistory(scope, [
      ...Array.from({ length: 210 }, (_, i) => ({
        ...sample,
        id: String(i).padStart(22, '0'),
        text: String(i),
      })),
      { ...sample, image: 'secret' },
      { ...sample, from: '' },
      { ...sample, text: 'X'.repeat(2001) },
      { ...sample, time: NaN },
    ])
    const last = rows.at(-1)!
    await roomHistory(scope, [{ ...last, recalled: true }])
    const count = (await roomHistory(scope)).length
    await clearAccountHistory('site', 'user')
    const counts = await Promise.all([scope, ...other].map(async (s) => (await roomHistory(s)).length))
    return [rows.length, rows[0].text, last.text, last.avatar, count, counts]
  })
  expect(result).toEqual([200, '10', '209', '', 199, [0, 1, 1, 0]])
})

test('English compact chat wraps long text and supports mention selection at the caret', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 500 })
  await page.addInitScript(() => localStorage.setItem('weavora.language', 'en'))
  const ui = await fixture(page, true)
  await ui.evaluate((api) => api.join())
  const chat = page.getByRole('log', { name: 'Chat history' })
  await expect(chat).toBeVisible()
  await expect(chat).toContainText('Rain Drop joined the room')
  const input = page.getByPlaceholder('Message teammates…')
  await input.fill('hey 👍')
  await input.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(4, 4))
  await page.getByTitle('Mention a teammate').click()
  await page.getByRole('option').click()
  await expect(input).toHaveValue('hey @Rain Drop 👍')
  await input.fill('x'.repeat(2000))
  await expect(page.locator('.chat-limit')).toHaveText('2000/2000')
  await page.getByTitle('Send', { exact: true }).click()
  await expect(chat.locator('.msgtext')).toHaveText('x'.repeat(2000))
  expect(
    await page
      .locator('.chat,.messages,.message,.composer')
      .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
  ).toBe(true)
  await page.getByTitle('Clear local chat history').click()
  await expect(page.getByText('Clear history', { exact: true })).toBeInViewport({ ratio: 1 })
})

test('an invalid picture is never sent and a remote recall also closes the open preview', async ({
  page,
}) => {
  const ui = await fixture(page, true)
  await ui.evaluate((api) => api.join())
  await expect(page.getByTitle('提到队友')).toBeEnabled()
  await page.locator('.composer input[type="file"]').setInputFiles({
    name: 'bad-image.png',
    mimeType: 'image/png',
    buffer: Buffer.from('unreadable image'),
  })
  await expect(page.locator('output')).toContainText('无法生成聊天图片')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await ui.evaluate((api) => api.received())).toEqual([])
  await ui.evaluate((api) => api.picture())
  await page.getByTitle('查看图片').click()
  const dialog = page.getByRole('dialog', { name: '查看图片' })
  await expect(dialog).toBeVisible()
  await ui.evaluate((api) => api.recall())
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.chat-thumb')).toHaveCount(0)
  await expect(page.getByText('消息已撤回')).toBeVisible()
  expect(
    await page.evaluate(async () => {
      const { roomHistory }: typeof import('../../src/chat/chatHistory') = await import('/src/chat/chatHistory.ts')
      return roomHistory(['wss://site.test/ws', 'user', 'team'])
    }),
  ).toEqual([])
})

test('the caret is ready for typing immediately after inserting a mention in a draft', async ({ page }) => {
  const ui = await fixture(page)
  await ui.evaluate((api) => api.join())
  await expect(page.getByTitle('提到队友')).toBeEnabled()
  const input = page.locator('textarea')
  await input.fill('Meet  tonight')
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(5, 5))
  await page.keyboard.insertText('@Ra')
  await expect(page.getByRole('option', { name: 'Rain Drop' })).toBeVisible()
  // Model the next keystroke arriving before a new animation frame.
  const after = await input.evaluate(async (field: HTMLTextAreaElement) => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await Promise.resolve()
    return { text: field.value, caret: field.selectionStart }
  })
  expect(after).toEqual({ text: 'Meet @Rain Drop  tonight', caret: 'Meet @Rain Drop '.length })
  await input.press('Shift+Enter')
  await page.getByTitle('表情').click()
  await page.getByRole('button', { name: '🎮' }).click()
  await expect(input).toHaveValue('Meet @Rain Drop \n🎮 tonight')
})
