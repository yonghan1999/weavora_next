import { signIntoLobby } from '../fixtures/emailFixture'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function lobby(page: Page, name: string, url = '/') {
  await page.addInitScript((name) => {
    localStorage.setItem('weavora', JSON.stringify({ name, lanMode: true, stun: '' }))
  }, name)
  await page.goto(url)
  await signIntoLobby(page, name)
}

async function join(host: Page, guest: Page) {
  await Promise.all([lobby(host, '晴朗'), lobby(guest, '雨滴')])
  await connect(host, guest)
}

async function connect(host: Page, guest: Page) {
  await button(host, '创建房间').click()
  await button(host, '创建并进入').click()
  await button(host, '邀请队友').click()
  const invite = await host.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
  await guest.getByPlaceholder('粘贴完整邀请').fill(invite)
  await button(guest, '加入').click()
  await button(guest, '确认加入').click()
  const answer = await guest.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
  await host.getByPlaceholder('在这里粘贴应答').fill(answer)
  await button(host, '确认连接').click()
  await expect(host.locator('.roster')).toContainText('雨滴')
  await expect(guest.locator('.roster')).toContainText('晴朗')
}

async function offer(sender: Page, peer: string, name: string, buffer: Buffer) {
  await button(sender, '发送文件').click()
  await expect(sender.getByRole('dialog')).toContainText('文件传输')
  await expect(sender.getByLabel('接收队友').locator('option:checked')).toContainText(peer)
  await expect(button(sender, '确认发送')).toBeDisabled()
  await sender.getByLabel('选择文件').setInputFiles({ name, mimeType: 'application/octet-stream', buffer })
  await button(sender, '确认发送').click()
  await expect(button(sender, '查看文件传输')).toContainText('等待对方接收')
}

test('a teammate can chat, accept and explicitly save an intact file, then refuse the return offer', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  const downloads: string[] = []
  for (const page of [host, guest]) page.on('download', (d) => downloads.push(d.suggestedFilename()))
  try {
    await join(host, guest)
    await guest.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
    const filename = '小队存档 01.bin'
    const payload = randomBytes(96 * 1024 + 37) // Several chunks plus a partial final chunk.
    await offer(host, '雨滴', filename, payload)
    await expect(button(guest, '查看文件传输')).toContainText('等待你接收')
    const chat = guest.getByPlaceholder('发消息给队友…')
    await chat.fill('收到邀请了')
    await chat.press('Enter')
    await expect(host.getByText('收到邀请了')).toBeVisible()
    await button(guest, '查看文件传输').click()
    const dialog = guest.getByRole('dialog')
    await expect(dialog).toContainText(filename)
    await expect(dialog).toContainText('晴朗')
    await expect(button(guest, '保存文件')).toHaveCount(0)
    await button(guest, '接收').click()
    await expect(button(guest, '保存文件')).toBeEnabled()
    await expect(button(host, '查看文件传输')).toContainText('已送达')
    await expect(button(host, '查看文件传输')).toHaveCount(0, { timeout: 7000 })
    await expect(button(guest, '查看文件传输')).toContainText('待保存')
    expect(downloads).toEqual([])
    const saved = guest.waitForEvent('download')
    await button(guest, '保存文件').click()
    const download = await saved
    expect(download.suggestedFilename()).toBe(filename)
    expect((await readFile(await download.path())).equals(payload)).toBe(true)
    await expect(button(guest, '查看文件传输')).toContainText('已请求下载')
    await expect(button(guest, '查看文件传输')).toHaveCount(0, { timeout: 7000 })
    await expect(button(guest, '保存文件')).toBeEnabled()
    await button(guest, '关闭弹窗').click()
    await button(guest, '发送文件').click()
    await expect(button(guest, '保存文件')).toBeEnabled()
    await expect(dialog).toContainText('若下载已取消，可再次保存')
    const again = guest.waitForEvent('download')
    await button(guest, '保存文件').click()
    expect((await readFile(await (await again).path())).equals(payload)).toBe(true)
    await button(guest, '清除记录').click()
    await button(guest, '关闭弹窗').click()
    await expect(button(guest, '查看文件传输')).toHaveCount(0)

    await offer(guest, '晴朗', '旧存档.bin', payload)
    await expect(button(host, '查看文件传输')).toContainText('等待你接收')
    await button(host, '查看文件传输').click()
    await button(host, '拒绝').click()
    await expect(button(guest, '查看文件传输')).toContainText('对方已拒绝')
    await expect(button(host, '保存文件')).toHaveCount(0)
    expect(downloads).toEqual([filename, filename])
  } finally {
    await guest.close()
  }
})

test('hiding the host to the tray keeps the same voice stream, screen share and room open', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    const actions: string[] = []
    await host.route('**/desktop/**', (r) => {
      const path = new URL(r.request().url()).pathname
      if (path !== '/desktop/settings' && path !== '/desktop/invite') actions.push(path)
      return r.fulfill({ status: 204 })
    })
    await host.route('**/lan/**', (r) =>
      r.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
    )
    await Promise.all([lobby(host, '晴朗', '/#native=' + 'a'.repeat(64)), lobby(guest, '雨滴')])
    // Observe the original microphone receiver, not a replacement call.
    const voice = await guest.evaluateHandle(() => {
      let mic: RTCRtpReceiver | undefined
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(options?: RTCConfiguration) {
          super(options)
          this.addEventListener('track', ({ track, receiver }) => {
            if (track.kind === 'audio') mic ??= receiver
          })
        }
      }
      return async () => {
        if (mic?.track.readyState !== 'live') return 0
        const stats = await mic.getStats()
        return [...stats.values()].find((s) => s.type === 'inbound-rtp')?.packetsReceived ?? 0
      }
    })
    const packets = () => voice.evaluate((count) => count())
    await connect(host, guest)
    await button(host, '打开麦克风').click()
    await expect.poll(packets).toBeGreaterThan(0)
    await button(host, '共享屏幕').click()
    await button(host, '选择共享内容').click()
    await button(guest, '观看屏幕').click()
    const frames = () => guest.locator('video').evaluate((el: HTMLVideoElement) => el.currentTime)
    await expect.poll(frames).toBeGreaterThan(0)
    await button(host, '收起到系统托盘').click()
    await expect.poll(() => actions).toEqual(['/desktop/hide'])
    const audio = await packets()
    const video = await frames()
    await expect.poll(packets).toBeGreaterThan(audio + 5)
    await expect.poll(frames).toBeGreaterThan(video)
    await expect(button(host, '关闭麦克风')).toBeVisible()
    await expect(button(host, '停止共享')).toBeVisible()
    await expect(guest.locator('.person').filter({ hasText: '晴朗' }).getByLabel('房主')).toBeVisible()
    await button(guest, '退出观看').click()
    const chat = guest.getByPlaceholder('发消息给队友…')
    await chat.fill('还在吗？')
    await chat.press('Enter')
    await expect(host.getByText('还在吗？')).toBeVisible()
    expect(actions).toEqual(['/desktop/hide'])
  } finally {
    await guest.close()
  }
})

test('screen controls allow opt-in, preview, resize, leaving and stopping in a compact window', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    for (const p of [host, guest]) await p.setViewportSize({ width: 760, height: 520 })
    await button(host, '共享屏幕').click()
    const quality = host.getByLabel('共享画质')
    await expect(quality).toHaveValue('720p15')
    await expect(quality.locator('option')).toHaveCount(4)
    await quality.selectOption('1080p30')
    const choice = host.getByRole('checkbox', { name: '雨滴' })
    await expect(choice).toBeChecked()
    await choice.uncheck()
    await expect(button(host, '选择共享内容')).toBeDisabled()
    await choice.check()
    await button(host, '选择共享内容').click()
    await expect(button(host, '停止共享')).toBeVisible()
    await expect(button(guest, '观看屏幕')).toBeVisible()
    await expect(guest.locator('video')).toHaveCount(0)
    await button(guest, '观看屏幕').click()
    const video = guest.locator('video')
    await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).videoWidth)).toBeGreaterThan(0)
    await host.getByTitle('预览共享画面').click()
    await expect(host.getByRole('dialog')).toContainText('正在观看')
    await expect(host.locator('video')).toBeVisible()
    await expect(quality).toHaveValue('1080p30')
    await quality.selectOption('480p15')
    await expect(quality).toHaveValue('480p15')
    await expect(quality).toBeEnabled()
    await expect(host.getByRole('dialog')).toContainText('正在观看')
    await expect
      .poll(() => video.evaluate((el) => (el as HTMLVideoElement).videoHeight))
      .toBeLessThanOrEqual(480)
    await button(host, '关闭弹窗').click()
    await button(guest, '放大').click()
    await expect(button(guest, '还原')).toBeInViewport()
    await button(guest, '退出观看').click()
    await expect(host.getByTitle('预览共享画面')).toContainText('0 人观看')
    await button(guest, '观看屏幕').click()
    await expect(host.getByTitle('预览共享画面')).toContainText('1 人观看')
    await button(host, '停止共享').click()
    await expect(video).toHaveCount(0)
    await expect(button(guest, '观看屏幕')).toHaveCount(0)
    await expect(button(host, '共享屏幕')).toBeVisible()
  } finally {
    await guest.close()
  }
})

test('destination selection needs consent, preserves the old contents on cancellation, then commits once verified', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    // Keep real Chromium filesystem writes and replace only the native picker.
    const target = await guest.evaluateHandle(async () => {
      const root = await navigator.storage.getDirectory()
      const file = await root.getFileHandle('chosen.bin', { create: true })
      const writer = await file.createWritable()
      await writer.write('old')
      await writer.close()
      const names: string[] = []
      Object.assign(window, {
        showSaveFilePicker: async ({ suggestedName }: { suggestedName: string }) => {
          if (!navigator.userActivation.isActive) throw Error('Missing user activation')
          names.push(suggestedName)
          if (names.length === 1) throw new DOMException('Cancelled', 'AbortError')
          return file
        },
      })
      return { names, file }
    })
    const read = () => target.evaluate(async ({ file }) => (await file.getFile()).text())
    const payload = Buffer.from('save!'.repeat(170000))
    await offer(host, '雨滴', 'save.bin', payload)
    await button(guest, '查看文件传输').click()
    await button(guest, '接收').click()
    await expect(button(guest, '接收')).toBeEnabled()
    expect(await target.evaluate((o) => o.names)).toEqual(['save.bin'])
    await expect(button(host, '查看文件传输')).toContainText('等待对方接收')
    await button(guest, '接收').click()
    await expect(guest.locator('progress')).toBeVisible()
    await button(guest, '取消传输').click()
    await expect(button(host, '查看文件传输')).toContainText('已取消')
    expect(await read()).toBe('old')
    await button(guest, '关闭弹窗').click()
    await offer(host, '雨滴', 'save.bin', payload)
    await button(guest, '查看文件传输').click()
    await button(guest, '接收').click()
    await expect(button(guest, '查看文件传输')).toContainText('已保存')
    await expect(button(host, '查看文件传输')).toContainText('已送达')
    await expect(button(guest, '查看文件传输')).toHaveCount(0, { timeout: 7000 })
    await expect(guest.getByRole('dialog')).toContainText('已保存')
    await expect(button(guest, '保存文件')).toHaveCount(0)
    expect((await read()) === payload.toString()).toBe(true)
    expect(await target.evaluate((o) => o.names)).toHaveLength(3)
  } finally {
    await guest.close()
  }
})

test('a cancelled offer cannot reopen after a late picker, and a failed write is never reported delivered', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    const picker = await guest.evaluateHandle(() => {
      let release = () => {}
      let opened = 0,
        aborted = 0,
        committed = 0
      let first = true
      Object.assign(window, {
        showSaveFilePicker: async () => {
          if (first) {
            first = false
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return {
            createWritable: async () => {
              opened++
              return {
                write: async () => {
                  throw new DOMException('disk full', 'QuotaExceededError')
                },
                abort: async () => {
                  aborted++
                },
                close: async () => {
                  committed++
                },
              }
            },
          }
        },
      })
      return { resume: () => release(), counts: () => [opened, aborted, committed] }
    })
    await offer(host, '雨滴', 'one.bin', Buffer.from('x'))
    await button(guest, '查看文件传输').click()
    await button(guest, '接收').click()
    await expect(guest.getByRole('dialog')).toContainText('正在选择保存位置')
    await button(host, '查看文件传输').click()
    await button(host, '取消传输').click()
    await expect(guest.getByRole('dialog')).toContainText('已取消')
    await picker.evaluate((p) => p.resume())
    await button(guest, '关闭弹窗').click()
    await button(host, '关闭弹窗').click()
    expect(await picker.evaluate((p) => p.counts())).toEqual([0, 0, 0])
    await offer(host, '雨滴', 'two.bin', Buffer.from('more data'))
    await button(guest, '查看文件传输').click()
    await button(guest, '接收').click()
    await expect(guest.getByRole('alert')).toContainText('磁盘空间')
    await expect(button(host, '查看文件传输')).toContainText('传输失败')
    expect(await picker.evaluate((p) => p.counts())).toEqual([1, 1, 0])
  } finally {
    await guest.close()
  }
})

test('screen viewer can fullscreen, pop out, dock and close without leaving the room', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    await guest.setViewportSize({ width: 760, height: 520 })
    await button(host, '共享屏幕').click()
    await expect(host.getByRole('checkbox', { name: '共享系统声音' })).not.toBeChecked()
    await button(host, '选择共享内容').click()
    await button(guest, '观看屏幕').click()
    const video = guest.locator('video')
    const full = (p: Page) =>
      p.evaluate(() => document.fullscreenElement?.classList.contains('screen-view') ?? false)
    await button(guest, '全屏').click()
    await expect.poll(() => full(guest)).toBe(true)
    await guest.keyboard.press('Escape')
    await expect.poll(() => full(guest)).toBe(false)
    await expect(video).toBeVisible()
    async function open() {
      const creating = guest.waitForEvent('popup')
      await button(guest, '独立窗口').click()
      const popup = await creating
      await popup.setViewportSize({ width: 1280, height: 800 })
      await expect(popup).toHaveURL(/\/screen\.html$/)
      await expect
        .poll(() => popup.locator('video').evaluate((v: HTMLVideoElement) => v.videoWidth))
        .toBeGreaterThan(0)
      await expect(video).toHaveCount(0)
      await expect(guest.getByRole('dialog')).toHaveCount(0)
      expect(await popup.locator('video').evaluate((v) => v.clientWidth)).toBeGreaterThan(760)
      return popup
    }
    const popup = await open()
    await popup.locator('video').dblclick()
    await expect.poll(() => full(popup)).toBe(true)
    await popup.keyboard.press('Escape')
    await expect.poll(() => full(popup)).toBe(false)
    await button(popup, '返回主窗口').click()
    await expect.poll(() => popup.isClosed()).toBe(true)
    await expect(video).toBeVisible()
    await expect(host.getByTitle('预览共享画面')).toContainText('1 人观看')
    await (await open()).close()
    await expect(host.getByTitle('预览共享画面')).toContainText('0 人观看')
    await expect(guest.locator('.roster')).toContainText('晴朗')
    await button(guest, '观看屏幕').click()
    const again = await open()
    await button(host, '停止共享').click()
    await expect.poll(() => again.isClosed()).toBe(true)
    await expect(guest.locator('.roster')).toContainText('晴朗')
  } finally {
    await guest.close()
  }
})

test('dropping files opens a draft and the receiver approves each file separately', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    await guest.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
    await host.locator('.messages').evaluate((el) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File([new Uint8Array(1_500_000)], 'first.bin'))
      dataTransfer.items.add(new File(['2'], 'second.bin'))
      dataTransfer.items.add(new File(['3'], 'unused.bin'))
      for (const name of ['dragover', 'drop'])
        el.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer }))
    })
    await expect(host.getByRole('dialog')).toContainText('已选 3 个文件')
    await button(host, '移除 unused.bin').click()
    await expect(button(guest, '查看文件传输')).toHaveCount(0)
    await button(host, '确认发送').click()
    await button(guest, '查看文件传输').click()
    await expect(guest.getByRole('dialog')).toContainText('first.bin')
    await expect(guest.getByRole('dialog')).not.toContainText('second.bin')
    await button(guest, '接收').click()
    await expect(guest.locator('.file-rate')).toContainText('/s')
    await button(guest, '暂停').click()
    await expect(button(host, '查看文件传输')).toContainText('对方已暂停')
    await button(guest, '继续').click()
    await expect(button(guest, '保存文件')).toBeVisible({ timeout: 10000 })
    await expect(guest.getByRole('dialog')).toContainText('second.bin')
    await button(guest, '拒绝').click()
    await expect(button(host, '查看文件传输')).toContainText('对方已拒绝')
    await expect(button(guest, '保存文件')).toHaveCount(1)
    await expect(button(host, '查看文件传输')).toHaveCount(0, { timeout: 7000 })
    await expect(button(guest, '查看文件传输')).toContainText('first.bin')
    await expect(button(guest, '查看文件传输')).toContainText('待保存')
  } finally {
    await guest.close()
  }
})

test('English sharing tools fit a compact window and preserve teammate names', async ({
  browser,
  page: host,
}) => {
  const guest = await browser.newPage()
  try {
    await join(host, guest)
    for (const p of [host, guest]) {
      await p.setViewportSize({ width: 760, height: 520 })
      await p.evaluate(async () => {
        const path = '/src/i18n.ts'
        const { setLanguage } = await import(path)
        setLanguage('en')
      })
    }
    await button(host, 'Share screen').click()
    await expect(host.getByRole('checkbox', { name: '雨滴' })).toBeChecked()
    const sound = host.getByRole('checkbox', { name: 'Share system audio' })
    await expect(sound).not.toBeChecked()
    await sound.check()
    const modal = host.getByRole('dialog')
    await expect(modal).toContainText('Notifications and calls')
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await sound.uncheck()
    await button(host, 'Choose what to share').click()
    await button(guest, 'Watch').click()
    await expect(guest.getByRole('dialog')).toContainText('Watching · 晴朗')
    for (const name of ['Enlarge', 'Fullscreen', 'Pop out', 'Stop watching'])
      await expect(button(guest, name)).toBeInViewport()
    await button(guest, 'Stop watching').click()
    await button(guest, 'Send files').click()
    await guest.getByLabel('Choose files', { exact: true }).setInputFiles([
      { name: '游戏存档.zip', mimeType: 'application/zip', buffer: Buffer.from('test') },
      { name: 'data.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('data') },
    ])
    const files = guest.getByRole('dialog')
    await expect(files).toContainText('Selected files · 2')
    await expect(files).toContainText('游戏存档.zip')
    expect(await files.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await guest.keyboard.press('Escape')
    await expect(button(host, 'View file transfers')).toHaveCount(0)
  } finally {
    await guest.close()
  }
})

test('sharing on a teammate route prepares only on demand and closing cancels a pending file', async ({
  page,
}) => {
  await page.route('**/sharing-tests', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }),
  )
  await page.goto('/sharing-tests')
  const ui = await page.evaluateHandle(async () => {
    const path = '/tests/fixtures/sharingFixture.tsx'
    const { mount }: typeof import('../fixtures/sharingFixture') = await import(path)
    return mount()
  })
  await button(page, '共享屏幕').click()
  const guest = page.getByRole('checkbox', { name: 'Rain' })
  await expect(guest).not.toBeChecked()
  expect(await ui.evaluate((h) => h.calls())).toEqual([])
  await guest.check()
  await expect(button(page, '正在准备共享…')).toBeDisabled()
  await ui.evaluate((h) => h.complete(false))
  await expect(page.getByRole('alert')).toContainText('通道不可用')
  await expect(guest).not.toBeChecked()
  await guest.check()
  await ui.evaluate((h) => h.complete(true))
  await expect(button(page, '选择共享内容')).toBeEnabled()
  await ui.evaluate((h) => h.expire())
  await button(page, '重新连接队友').click()
  await ui.evaluate((h) => h.complete(true))
  expect(await ui.evaluate((h) => h.calls())).toEqual(Array(3).fill('connect:guest'))
  await button(page, '选择共享内容').click()
  expect(await ui.evaluate((h) => h.calls().at(-1))).toBe('screen:guest:true')
  await ui.evaluate((h) => h.expire())
  async function send(name: string) {
    await button(page, '发送文件').click()
    await page
      .getByLabel('选择文件')
      .setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from('data') })
    await button(page, '确认发送').click()
    await expect(button(page, '正在连接队友…')).toBeDisabled()
  }
  await send('cancel.txt')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await ui.evaluate((h) => h.complete(true))
  await ui.evaluate((h) => h.expire())
  await send('confirmed.txt')
  await ui.evaluate((h) => h.complete(false))
  await expect(page.getByRole('alert')).toContainText('通道不可用')
  await button(page, '确认发送').click()
  await ui.evaluate((h) => h.complete(true))
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await ui.evaluate((h) => h.calls().filter((v) => v.startsWith('file:')))).toEqual([
    'file:guest:confirmed.txt',
  ])
})
