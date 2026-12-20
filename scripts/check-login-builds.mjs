// Run against both Vite output directories before embedding the Windows UI.
// No login details or live endpoints are used, even if the test build points to a real server.
import { chromium, expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { resolve, sep } from 'node:path'
import { isIP } from 'node:net'

const [domainDir, testDir, center] = process.argv.slice(2)
if (!domainDir || !testDir || !center)
  throw Error('Usage: node scripts/check-login-builds.mjs <domain-dir> <test-dir> <ws-test-center>')
const site = new URL(center)
assert.equal(center, 'ws://' + site.host + '/ws')
assert.ok(isIP(site.hostname.replace(/^\[|\]$/g, '')), 'Expected a numeric test center')
const desktop = 'http://127.0.0.1:38261'
const requests = []
const errors = []
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })

async function open(dir, host, locale) {
  const root = resolve(dir)
  const page = await browser.newPage({ locale, serviceWorkers: 'block' })
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.name))
  await page.routeWebSocket(/.*/, (ws) => {
    requests.push('WebSocket')
    return ws.close()
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    const file = resolve(root, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
    if (url.origin !== desktop || !file.startsWith(root + sep)) {
      requests.push(route.request().resourceType())
      return route.abort()
    }
    if (url.pathname.startsWith('/desktop/')) return route.fulfill({ status: 204 })
    return route.fulfill({ path: file })
  })
  await page.goto(desktop + '/#native=' + randomBytes(32).toString('hex'))
  await expect(page.locator('.auth-login input[type=password]')).toBeVisible()
  await expect(page.locator('input[autocomplete="one-time-code"]')).toHaveCount(0)
  const zh = locale === 'zh-CN'
  const hidden = async () => {
    await expect(page.locator('.dev-host,.sqDev,.login-server,.account-host,.report-trigger')).toHaveCount(0)
    assert.ok(
      await page.evaluate(
        (hosts) => hosts.every((value) => !document.body.innerHTML.includes(value)),
        [host, site.host, 'api.weavora.nullptr.work'],
      ),
    )
  }
  await hidden()
  await page.getByTitle(zh ? '设置' : 'Settings', { exact: true }).click()
  const version = page.locator('.app-version')
  await version.click({ clickCount: 4 })
  await hidden()
  await expect(page.locator('.dev-unlock')).toHaveCount(0)
  await version.click()
  await hidden()
  await page.getByRole('button', { name: zh ? '进入开发模式' : 'Enter developer mode', exact: true }).click()
  await expect(page.locator('.dev-host')).toHaveText(host)
  if (host === site.host) await expect(page.locator('.sqDev input')).toHaveValue(site.host)
  await page.keyboard.press('Escape')
  await hidden()
  return page
}

async function form(page, state) {
  const controls = page.locator('.auth-' + state)
  await expect(controls).toBeVisible()
  if (state !== 'login') await expect(controls.locator('input[autocomplete="one-time-code"]')).toHaveCount(1)
  return controls.evaluate(async (el) => {
    await document.fonts.ready
    const label = (node) => node.textContent
    return {
      text: label(el),
      overflow: document.documentElement.scrollWidth > innerWidth,
      controls: Array.from(el.querySelectorAll('input,button,label,h1,summary')).map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect()
        return [
          node.tagName,
          node.type,
          label(node),
          node.placeholder,
          node.getAttribute('aria-label'),
          node.disabled,
          node.checked,
          x,
          y,
          width,
          height,
        ]
      }),
    }
  })
}

let count = 0
try {
  for (const [locale, register, reset, back] of [
    ['zh-CN', '注册账号', '忘记密码？', '返回登录'],
    ['en', 'Create account', 'Forgot password?', 'Back to sign in'],
  ]) {
    const pages = await Promise.all([
      open(domainDir, 'api.weavora.nullptr.work', locale),
      open(testDir, site.host, locale),
    ])
    const click = (name) =>
      Promise.all(pages.map((p) => p.getByRole('button', { name, exact: true }).click()))
    for (const [width, height] of [
      [760, 520],
      [861, 600],
      [960, 640],
      [1394, 922],
    ]) {
      await Promise.all(pages.map((p) => p.setViewportSize({ width, height })))
      for (const [state, action] of [
        ['login', ''],
        ['register', register],
        ['reset', reset],
      ]) {
        if (action) await click(action)
        const [domain, ip] = await Promise.all(pages.map((p) => form(p, state)))
        const label = locale + ' ' + width + 'x' + height + ' ' + state
        assert.deepEqual(ip, domain, label + ' controls or layout differ')
        for (const page of pages)
          assert.equal(
            await page.evaluate(
              (hosts) => hosts.some((host) => document.body.innerHTML.includes(host)),
              [site.host, 'api.weavora.nullptr.work'],
            ),
            false,
            label + ' exposes a server address',
          )
        assert.equal(ip.overflow, false, label + ' horizontal overflow')
        count++
        if (action) await click(back)
      }
    }
    await Promise.all(pages.map((p) => p.close()))
  }
  assert.deepEqual(requests, [], 'Unexpected network activity')
  assert.deepEqual(errors, [], 'Page errors')
  console.log('PASS', count, 'offline comparisons of compiled login, registration and password reset screens')
} finally {
  await browser.close()
}
