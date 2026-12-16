import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function lobby(page: Page, name: string) {
  await page.addInitScript((name) => {
    localStorage.setItem('weavora', JSON.stringify({ name, lanMode: true, stun: '' }))
  }, name)
  await page.goto('/')
}

async function join(host: Page, guest: Page) {
  await Promise.all([lobby(host, '晴朗'), lobby(guest, '雨滴')])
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
    expect(downloads).toEqual([])
    const saved = guest.waitForEvent('download')
    await button(guest, '保存文件').click()
    const download = await saved
    expect(download.suggestedFilename()).toBe(filename)
    expect((await readFile(await download.path())).equals(payload)).toBe(true)
    await button(guest, '清除记录').click()
    await expect(button(guest, '查看文件传输')).toHaveCount(0)

    await offer(guest, '晴朗', '旧存档.bin', payload)
    await expect(button(host, '查看文件传输')).toContainText('等待你接收')
    await button(host, '查看文件传输').click()
    await button(host, '拒绝').click()
    await expect(button(guest, '查看文件传输')).toContainText('对方已拒绝')
    await expect(button(host, '保存文件')).toHaveCount(0)
    expect(downloads).toEqual([filename])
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
