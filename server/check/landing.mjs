// Load only the embedded Rust response in Chromium. No public DNS, invitations,
// installed protocol handlers or clipboard permission needed for this check.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { listener } from './listener.mjs'

const binary = process.argv[2]
if (!binary) throw Error('Expected signal binary path')
const server = spawn(resolve(binary), ['-listen', '127.0.0.1:0'], { stdio: ['ignore', 'ignore', 'pipe'] })
let browser
try {
  const local = await listener(server)
  const response = await fetch('http://' + local + '/')
  assert.equal(response.status, 200)
  const csp = response.headers.get('content-security-policy')
  assert.match(csp, /default-src 'none'/)
  assert.match(csp, /script-src 'sha256-/)
  assert.doesNotMatch(csp, /unsafe-inline/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.text()
  const headers = Object.fromEntries(response.headers)
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 700 } })
  const violations = []
  const requests = []
  await page.route('**/*', (route) => {
    const r = route.request()
    requests.push({ url: r.url(), type: r.resourceType() })
    return r.resourceType() === 'document' ? route.fulfill({ headers, body }) : route.abort()
  })
  page.on('pageerror', () => violations.push('script error'))
  await page.addInitScript(() => {
    window.opened = []
    window.copied = ''
    window.violations = 0
    document.addEventListener('securitypolicyviolation', () => window.violations++)
    document.addEventListener(
      'click',
      (e) => {
        if (e.target.id === 'open') {
          e.preventDefault()
          window.opened.push(e.target.href)
        }
      },
      true,
    )
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          window.copied = text
        },
      },
    })
  })
  const origin = 'https://join.example.org:9443'
  const code = '0123456789abcdef0123456789abcdef'
  const permanent = origin + '/#room=' + code
  await page.goto(permanent)
  const open = page.locator('#open')
  await expect(open).toBeVisible()
  await expect(page.locator('#title')).toHaveText('Join a friend’s squad')
  const intro = page.locator('#intro')
  await expect(intro).toContainText('Check the server address below')
  await expect(intro).toContainText('“Confirm and join” to join immediately')
  await expect(intro).not.toContainText('request access')
  await expect(intro).toContainText('people you trust')
  await expect(page.locator('strong')).toHaveText('join.example.org:9443')
  assert.equal(new URL(page.url()).hash, '')
  assert.equal(await page.evaluate(() => window.opened.length), 0)
  assert.ok(!(await page.locator('body').innerText()).includes(code))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('#language').click()
  await expect(page.locator('#title')).toHaveText('加入好友的小队')
  await expect(intro).toContainText('核对下方的主站地址')
  await expect(intro).toContainText('可信好友')
  await expect(intro).toContainText('点「确认加入」即可直接入队')
  await expect(intro).not.toContainText('申请')
  await expect(page.locator('strong')).toHaveText('join.example.org:9443')
  assert.equal(await page.evaluate(() => window.opened.length), 0)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await expect(open).toHaveText('打开织界查看邀请')
  await open.click()
  const protocol = 'weavora://join?origin=' + encodeURIComponent(origin)
  assert.deepEqual(await page.evaluate(() => window.opened), [protocol + '#room=' + code])
  await page.locator('#copy').click()
  assert.equal(await page.evaluate(() => window.copied), permanent)
  const temporary = '#abcdefghijklmnopqrstuv'
  await page.goto(origin + '/' + temporary)
  // A fragment-only navigation keeps the previous language selection.
  await expect(intro).toContainText('核对下方的邀请来源')
  await expect(intro).toContainText('队友可能看到你的 IP 地址')
  await page.locator('#language').click()
  await expect(intro).toContainText('Check the invite source below')
  await expect(intro).toContainText('Teammates may see your IP address')
  await expect(page.locator('strong')).toHaveText('join.example.org:9443')
  await expect(open).toHaveAttribute('href', protocol + temporary)
  await expect.poll(() => page.evaluate(() => window.opened.at(-1))).toBe(protocol + temporary)
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: null }))
  await page.locator('#copy').click()
  await expect(page.locator('input')).toHaveValue(origin + '/' + temporary)
  await page.goto(origin + '/#broken')
  await expect(open).toBeHidden()
  await expect(page.locator('input')).toHaveValue('')
  for (const invalid of [
    'http://join.example.org/#room=' + code,
    'https://127.0.0.1/#room=' + code,
    'https://192.168.1.1/#room=' + code,
    'https://[::1]/#room=' + code,
    'https://[2001:db8::1]/#room=' + code,
    'https://host.home.arpa/#room=' + code,
    'https://host.local/#room=' + code,
    origin + '/bad#room=' + code,
    origin + '/?x#room=' + code,
    permanent + '0',
    permanent + '#fail',
    origin + '/#room=' + code.toUpperCase(),
  ]) {
    await page.goto(invalid)
    await expect(open).toBeHidden()
    assert.equal(await open.getAttribute('href'), null)
  }
  for (const host of ['8.8.8.8:8443', '[2606:4700:4700::1111]']) {
    await page.goto('https://' + host + '/#room=' + code)
    await expect(open).toBeVisible()
    assert.equal(await page.evaluate(() => window.violations), 0)
  }
  assert.deepEqual(violations, [])
  assert.ok(requests.every((r) => r.type === 'document' && !r.url.includes('#') && !r.url.includes(code)))
  console.log(
    'PASS bilingual landing, permanent and temporary invitations, private origins, CSP, clipboard and fragment privacy',
  )
} finally {
  await browser?.close()
  if (server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit')
    server.kill()
    await stopped
  }
}
