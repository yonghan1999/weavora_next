import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const url = readFileSync(0, 'utf8')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
const errors = []
async function connect(name, expectLaunch = false) {
  const p = await browser.newPage({ locale: 'zh-CN', viewport: { width: 960, height: 640 } })
  p.setDefaultTimeout(6000)
  p.on('pageerror', (e) => errors.push(e.message))
  p.on('console', (e) => {
    if (e.type() === 'error') errors.push(e.text())
  })
  p.on('response', (r) => {
    if (!r.ok()) errors.push(r.status() + ' ' + new URL(r.url()).pathname)
  })
  // A fresh profile starts in WAN mode and never starts LAN discovery.
  const lanRequests = []
  p.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/lan/')) lanRequests.push(path)
  })
  const response = await p.goto(url)
  await p.getByRole('button', { name: '匿名登录', exact: true }).click()
  await p.getByPlaceholder('输入你的昵称').fill(name)
  if (!expectLaunch) {
    await p.getByTitle('组队指南').click()
    const guide = p.getByRole('dialog', { name: '组队指南' })
    await guide.getByRole('button', { name: '传大文件' }).click()
    assert.match(await guide.getByRole('article').innerText(), /软件不设文件大小上限/)
    await p.keyboard.press('Escape')
    assert.equal(await p.getByPlaceholder('输入你的昵称').inputValue(), name)
  }
  await p.getByRole('button', { name: '进入大厅' }).click()
  await p.getByRole('heading', { name: '在线联机', exact: true }).waitFor()
  // The first WebView receives the queued protocol launch through the real
  // authenticated Go bridge, after the fresh profile has chosen a nickname.
  if (expectLaunch) {
    await p.getByText('join.example:8443', { exact: true }).waitFor()
    assert.equal(await p.getByRole('button', { name: '确认加入' }).isEnabled(), true)
    await p.getByTitle('关闭弹窗').click()
  }
  const lanHeading = p.getByRole('heading', { name: '附近的房间', exact: true })
  assert.equal(await lanHeading.count(), 0)
  await p.getByTitle('网络设置').click()
  await p.getByText('高级网络设置', { exact: true }).click()
  if (expectLaunch) {
    // Only the explicitly opted-in IP test API and node directory allow
    // plain HTTP. Normal account traffic must continue to require HTTPS.
    const policy = response.headers()['content-security-policy']
    assert.deepEqual(
      policy.split(' ').filter((part) => part.startsWith('http:')),
      ['http://*:*/v1/nodes', 'http://*:*/v1/ip-test/'],
    )
    for (const target of ['https://app.weavora.test:9443/v1/', 'http://101.42.1.164:18080/v1/ip-test/']) {
      const seen = []
      await p.route(target + '**', (route) => {
        assert.ok(!route.request().headers().authorization)
        assert.ok(!route.request().headers().cookie)
        seen.push(route.request().url().slice(target.length))
        return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { ok: true } })
      })
      await p.evaluate(async (base) => {
        for (const path of ['account/code', 'rooms/list', 'social/list']) {
          const res = await fetch(base + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'omit',
            body: '{}',
          })
          if (!(await res.json()).ok) throw Error('Account route missing')
        }
      }, target)
      assert.deepEqual(seen, ['account/code', 'rooms/list', 'social/list'])
    }
    // Exercise the production connect-src rules. Intercept all directory
    // requests before they leave the browser, including the default center.
    const calls = []
    await p.route('**/v1/nodes', (route) => {
      const endpoint = new URL(route.request().url())
      calls.push(endpoint.href)
      return route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        json: { nodes: [{ official: true, url: endpoint.origin.replace(/^http/, 'ws') + '/ws' }] },
      })
    })
    const center = p.getByLabel('中心服务器')
    assert.equal(await center.inputValue(), 'wss://api.weavora.nullptr.work/ws')
    for (const origin of [
      'https://api.weavora.nullptr.work',
      'http://101.42.1.164:18080',
      'https://101.42.1.164',
      'http://center.example.org:8080',
      'https://center.example.org:8443',
    ]) {
      await center.fill(origin)
      await p.getByRole('button', { name: '刷新公共节点' }).click()
      await p.getByText('目录内共 1 个节点').waitFor()
      assert.equal(calls.at(-1), origin + '/v1/nodes')
    }
    await p.getByRole('button', { name: '恢复默认中心' }).click()
    assert.equal(await center.inputValue(), 'wss://api.weavora.nullptr.work/ws')
  }
  await p.getByRole('button', { name: '同一网络', exact: true }).click()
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
  return { p, lan }
}
try {
  const { p: host, lan } = await connect('主机', true)
  const { p: guest } = await connect('来宾')
  await host.getByRole('button', { name: '创建房间' }).click()
  await host.getByRole('button', { name: '创建并进入' }).click()
  await host.getByRole('button', { name: '邀请队友' }).click()
  // The LAN listener is available without advertising the room. Its private
  // address must not become the default invitation for unknown networks.
  const manual = await host.getByLabel('邀请', { exact: true }).inputValue()
  assert.ok(manual.startsWith('WV1.'))
  // Never contact a non-loopback address during the test.
  const direct = host.getByRole('button', { name: '附近邀请' })
  if (await direct.count()) {
    await direct.click()
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue()
    assert.equal(invite.split('#')[1]?.length, 22)
    await host.getByTitle('关闭弹窗').click()
    await guest.getByPlaceholder('粘贴完整邀请').fill(lan.local + '#' + invite.split('#')[1])
    await guest.getByRole('button', { name: '加入', exact: true }).click()
    await guest.getByRole('button', { name: '确认加入' }).click()
    await guest.getByText('欢迎来到 主机的房间').waitFor()
    await guest.getByTitle('打开麦克风').click()
    await host.locator('.roster .speaking').waitFor()
    await guest.getByPlaceholder('发消息给队友…').fill('已连通')
    await guest.getByTitle('发送', { exact: true }).click()
    await host.getByText('已连通').waitFor()

    // Exercise capture and explicit Blob downloads under the packaged CSP.
    const click = (p, name) => p.getByRole('button', { name, exact: true }).click()
    await click(host, '共享屏幕')
    await click(host, '选择共享内容')
    await click(guest, '观看屏幕')
    await guest.waitForFunction(() => document.querySelector('video')?.videoWidth > 0)
    await click(host, '停止共享')
    await guest.locator('video').waitFor({ state: 'detached' })
    await click(guest, '发送文件')
    const buffer = Buffer.from('存档')
    await guest
      .getByLabel('选择文件')
      .setInputFiles({ name: 'save.dat', mimeType: 'application/octet-stream', buffer })
    await click(guest, '确认发送')
    // Exercise the private-disk fallback for runtimes without a system picker.
    await host.evaluate(() => Reflect.deleteProperty(window, 'showSaveFilePicker'))
    await click(host, '查看文件传输')
    await click(host, '接收')
    const saved = host.waitForEvent('download')
    await click(host, '保存文件')
    assert.deepEqual(readFileSync(await (await saved).path()), buffer)
  } else {
    await host.getByTitle('关闭弹窗').click()
    await host.getByTitle('打开麦克风').click()
    await host.locator('.roster .speaking').waitFor()
  }
  assert.deepEqual(errors, [])
} finally {
  if (errors.length) console.error(errors)
  await browser.close()
}
