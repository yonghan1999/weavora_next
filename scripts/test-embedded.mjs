import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const url = readFileSync(0, 'utf8')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const errors = []
async function connect(name, legacy = false) {
  const p = await browser.newPage({ viewport: { width: 960, height: 640 } })
  p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text())
  })
  p.on('response', (r) => {
    if (!r.ok()) errors.push(r.status() + ' ' + new URL(r.url()).pathname)
  })
  // A fresh profile and the old discover:true default both start in WAN mode.
  const lanRequests = []
  p.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/lan/')) lanRequests.push(path)
  })
  if (legacy) await p.addInitScript(() => localStorage.setItem('weavora', JSON.stringify({ discover: true })))
  await p.goto(url)
  await p.getByPlaceholder('输入你的昵称').fill(name)
  await p.getByRole('button', { name: '进入大厅' }).click()
  await p.getByRole('heading', { name: '跨网联机', exact: true }).waitFor()
  // The first WebView receives the queued protocol launch through the real
  // authenticated Go bridge, after the fresh profile has chosen a nickname.
  if (!legacy) {
    await p.getByText('join.example:8443', { exact: true }).waitFor()
    assert.equal(await p.getByRole('button', { name: '确认加入' }).isEnabled(), true)
    await p.getByTitle('关闭弹窗').click()
  }
  const lanHeading = p.getByRole('heading', { name: '局域网房间', exact: true })
  assert.equal(await lanHeading.count(), 0)
  await p.getByTitle('网络诊断与公网 IP').click()
  await p.getByText('高级网络设置', { exact: true }).click()
  await p.getByRole('button', { name: '仅本地直连', exact: true }).click()
  assert.deepEqual(lanRequests, [])
  // Keep the real LAN listener and ICE stack, without public STUN queries.
  const ready = p.waitForResponse((r) => r.url().endsWith('/lan/state'))
  await p.getByRole('button', { name: '完成', exact: true }).click()
  await lanHeading.waitFor()
  const lan = await (await ready).json()
  assert.match(lan.local, /^ws:\/\/127\.0\.0\.1:/)
  const settings = await p.evaluate(() => JSON.parse(localStorage.getItem('weavora')))
  assert.equal(settings.lanMode, true)
  assert.equal(settings.server, '')
  assert.equal(settings.stun, '')
  assert.equal(settings.stunDisabled, true)
  return { p, lan }
}
try {
  const { p: host, lan } = await connect('主机')
  const { p: guest } = await connect('来宾', true)
  await host.getByRole('button', { name: '创建房间' }).click()
  await host.getByRole('button', { name: '创建并进入' }).click()
  await host.getByRole('button', { name: '邀请队友' }).click()
  // The LAN listener is available without advertising the room. Its private
  // address must not become the default invitation for unknown networks.
  const manual = await host.getByLabel('邀请', { exact: true }).inputValue()
  assert.ok(manual.startsWith('WV1.'))
  await host.getByRole('button', { name: '局域网直连' }).click()
  // Never contact a non-loopback address during the test.
  if (lan.addresses.length) {
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue()
    assert.equal(invite.split('#')[1]?.length, 22)
    await host.getByTitle('关闭弹窗').click()
    await guest.getByPlaceholder('粘贴邀请信息、短码或连接地址').fill(lan.local + '#' + invite.split('#')[1])
    await guest.getByRole('button', { name: '加入', exact: true }).click()
    await guest.getByRole('button', { name: '确认加入' }).click()
    await guest.getByText('欢迎来到 主机的房间').waitFor()
    await guest.getByTitle('打开麦克风').click()
    await host.locator('.roster .speaking').waitFor()
    await guest.getByPlaceholder('发消息给队友…').fill('已连通')
    await guest.getByTitle('发送').click()
    await host.getByText('已连通').waitFor()
  } else {
    await host.getByRole('button', { name: '手动交换' }).click()
    await host.getByLabel('邀请', { exact: true }).waitFor()
    await host.getByTitle('关闭弹窗').click()
    await host.getByTitle('打开麦克风').click()
    await host.locator('.roster .speaking').waitFor()
  }
  assert.deepEqual(errors, [])
} finally {
  if (errors.length) console.error(errors)
  await browser.close()
}
