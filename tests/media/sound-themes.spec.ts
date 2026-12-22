import { expect, test, type Page } from '@playwright/test'
import { audit } from '../fixtures/uiAudit'
import { signIntoLobby } from '../fixtures/emailFixture'

test('the app plays the chosen local cue on email sign-in and successful room entry', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.weavora = JSON.stringify({ lanMode: true, stun: '', soundTheme: 'mist' })
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.buffer) {
        const played: number[] = JSON.parse(sessionStorage.sounds || '[]')
        played.push(this.buffer.duration)
        sessionStorage.sounds = JSON.stringify(played)
        if (Math.abs(this.buffer.duration - 0.65) < 0.001)
          sessionStorage.signedInAt = String(performance.now())
      }
      start.apply(this, args)
    }
  })
  await page.goto('/')
  const heard = (length: number) =>
    page.evaluate((duration) => {
      const sounds: number[] = JSON.parse(sessionStorage.sounds || '[]')
      return sounds.filter((n) => Math.abs(n - duration) < 0.001).length
    }, length)
  await signIntoLobby(page, 'Rin')
  await expect.poll(() => heard(0.65)).toBe(1)
  await page.getByTitle('设置', { exact: true }).click()
  await page.getByRole('button', { name: '开场音效' }).click()
  await expect(page.getByRole('radio', { name: /薄雾/ })).toBeChecked()
  await page.getByRole('radio', { name: /街机/ }).check()
  await page.getByRole('button', { name: '完成' }).click()
  expect(await page.evaluate(() => JSON.parse(localStorage.weavora).soundTheme)).toBe('arcade')
  // Wait for the first cue and its anti-spam interval to elapse.
  await page.waitForFunction(() => performance.now() - Number(sessionStorage.signedInAt) > 1250)
  await page.getByRole('button', { name: '创建房间', exact: true }).click()
  expect(await heard(0.276)).toBe(0)
  await page.getByRole('button', { name: '创建并进入' }).click()
  await expect.poll(() => heard(0.276)).toBe(1)
})

async function fixture(page: Page) {
  await page.route('**/sound-tests', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="zh-CN"><title>Sounds</title><body style="margin:0"><div id="root"></div></body></html>',
    }),
  )
  await page.goto('/sound-tests')
  return page.evaluateHandle(async () => {
    const { mount } = await import('/tests/fixtures/soundFixture.tsx')
    const played: number[] = []
    const outputs: string[] = []
    const contexts = new Set<BaseAudioContext>()
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function () {
      played.push(this.buffer!.duration)
      contexts.add(this.context)
      start.call(this)
    }
    Object.assign(AudioContext.prototype, {
      async setSinkId(id: string) {
        outputs.push(id)
        if (id === 'unavailable') throw Error()
      },
    })
    let captures = 0
    navigator.mediaDevices.getUserMedia = async () => {
      captures++
      throw new Error('Unexpected capture')
    }
    return {
      ...mount(),
      played,
      outputs,
      captures: () => captures,
      openContexts: () => [...contexts].filter((c) => c.state !== 'closed').length,
    }
  })
}

test('sound options are keyboard accessible in compact and light layouts', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  const ui = await fixture(page)
  await ui.evaluate((u) => u.open())
  const selected = page.getByRole('radio', { checked: true })
  await selected.press('ArrowRight')
  await expect(selected).toHaveValue('arcade')
  await audit(page, 'sound-compact')
  await page.setViewportSize({ width: 960, height: 640 })
  await ui.evaluate((u) => u.patch({ theme: 'light' }))
  await audit(page, 'sound-light')
  await page.setViewportSize({ width: 760, height: 520 })
  await page.evaluate(async () => {
    const { setLanguage } = await import('/src/i18n.ts')
    setLanguage('en')
  })
  await ui.evaluate((u) => u.patch({ theme: 'blue' }))
  await expect(page.locator('.sound-themes')).not.toContainText(/[\p{Script=Han}]/u)
  await expect(page.getByRole('button', { name: 'Preview room entry sound' })).toBeVisible()
  await audit(page, 'sound-english')
})

test('sound themes are local, independently previewable and saved with device preferences', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  const ui = await fixture(page)
  await ui.evaluate((u) => u.open())
  await expect(page.getByRole('radio', { name: /星光/ })).toBeChecked()
  await page.getByRole('radio', { name: /街机/ }).check()
  await page.getByRole('switch', { name: '登录成功时播放' }).uncheck()
  await page.getByRole('switch', { name: '进入房间时播放' }).uncheck()
  const volume = page.getByRole('slider', { name: '音效音量' })
  await volume.press('End')
  await page.getByRole('button', { name: '试听登录音效' }).click()
  await page.getByRole('button', { name: '试听入房音效' }).click()
  await expect.poll(() => ui.evaluate((u) => u.played.length)).toBe(2)
  const [login, entry] = await ui.evaluate((u) => u.played)
  expect(login).toBeGreaterThan(entry)
  expect(login).toBeLessThan(1)
  await volume.press('Home')
  await expect(page.getByRole('button', { name: '试听入房音效' })).toBeDisabled()
  await expect.poll(() => ui.evaluate((u) => u.openContexts())).toBe(0)
  expect(await ui.evaluate((u) => u.captures())).toBe(0)
  await page.reload()
  const read = () => page.evaluate(async () => (await import('/src/shared.tsx')).readSettings())
  expect(await read()).toMatchObject({
    soundTheme: 'arcade',
    soundVolume: 0,
    loginSound: false,
    entrySound: false,
  })
  await page.evaluate(() =>
    localStorage.setItem(
      'weavora',
      JSON.stringify({
        soundTheme: 'constructor',
        soundVolume: 101,
        loginSound: 1,
        entrySound: 'yes',
      }),
    ),
  )
  expect(await read()).toMatchObject({
    soundTheme: 'glow',
    soundVolume: 35,
    loginSound: true,
    entrySound: true,
  })
})

test('sound events never replay on reconnect, unmute or visibility changes', async ({ page }) => {
  const ui = await fixture(page)
  const count = () => ui.evaluate((u) => u.played.length)
  expect(await count()).toBe(0)
  await ui.evaluate((u) => {
    let time = 1000
    Object.defineProperty(performance, 'now', { configurable: true, value: () => time })
    u.patch({ output: 'headphones' })
    u.visit()
    u.visit()
    time += 2000
  })
  await expect.poll(count).toBe(1)
  await ui.evaluate((u) => u.visit(0))
  await expect.poll(count).toBe(2)
  await ui.evaluate((u) => {
    Object.defineProperty(performance, 'now', { configurable: true, value: () => 12000 })
    u.visit()
    u.visit(0)
    u.patch({ deaf: true })
    u.visit(1)
    u.patch({ deaf: false })
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    u.visit(2)
    Reflect.deleteProperty(document, 'hidden')
    u.visit(2)
  })
  expect(await count()).toBe(2)
  expect(await ui.evaluate((u) => u.outputs)).toEqual(['headphones', 'headphones'])
  expect(await ui.evaluate((u) => u.captures())).toBe(0)
})

test('unavailable headphones fail silently on sign-in and give feedback on explicit preview', async ({
  page,
}) => {
  const ui = await fixture(page)
  await ui.evaluate((u) => {
    u.patch({ output: 'unavailable' })
    u.visit()
    u.open()
  })
  expect(await ui.evaluate((u) => u.error())).toBe('')
  await page.getByRole('button', { name: '试听登录音效' }).click()
  await expect.poll(() => ui.evaluate((u) => u.error())).toContain('无法试听')
  expect(await ui.evaluate((u) => u.played)).toEqual([])
})

test('all six generated sound cues are distinct, short, bounded and fade to silence', async ({ page }) => {
  await page.goto('/mark.svg')
  const clips = await page.evaluate(async () => {
    const { score, soundThemes } = await import('/src/media/soundThemes.ts')
    const ids = Object.keys(soundThemes) as (keyof typeof soundThemes)[]
    return ids.flatMap((id) =>
      (['login', 'entry'] as const).map((cue) => {
        const samples = score(id, cue, 48000)
        return {
          peak: samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0),
          first: samples[0],
          last: samples.at(-1)!,
          duration: samples.length / 48000,
        }
      }),
    )
  })
  expect(new Set(clips.map((c) => c.duration)).size).toBe(6)
  for (const clip of clips) {
    expect(clip.peak).toBeGreaterThan(0.07)
    expect(clip.peak).toBeLessThan(0.25)
    expect(clip.first).toBe(0)
    expect(Math.abs(clip.last)).toBeLessThan(0.0001)
    expect(clip.duration).toBeLessThan(0.8)
  }
})
