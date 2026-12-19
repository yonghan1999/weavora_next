// Linux integration check. Use an isolated Chromium profile and trust store.
// HTTP, TLS, WebSockets, encrypted signaling, ICE, DTLS, Opus and data channels
// are real. Candidate aliases, desktop activation and both Wintun ends are simulated.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { preview } from 'vite'

const [rust, caddy] = process.argv.slice(2)
if (!rust || !caddy) throw Error('Run npm run build, then node server/check/https.mjs <rust binary> <caddy>')
const home = mkdtempSync(join(tmpdir(), 'weavora-tls-'))
const env = {
  // Exercise the normal public path with no outbound mail server. Never
  // inherit a real delivery account or the simulated mailbox switch.
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith('WEAVORA_') && name !== 'CREDENTIALS_DIRECTORY',
    ),
  ),
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
}
// The ephemeral test authority resolves to loopback in this process only.
const domain = 'join.weavora.test'
const official = 'wss://api.weavora.nullptr.work/ws'
const alias = 'ws://101.42.1.164/ws'
const reserved = new Set()
const center = '127.0.0.1:' + (await port())
const securePort = await port()
const management = '127.0.0.1:' + securePort
const localCenters = { [official]: 'wss://' + domain + ':' + securePort, [alias]: 'ws://' + center }
env.NO_PROXY = env.no_proxy = [domain, 'localhost', '127.0.0.1'].join(',')
const processes = []
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: home, env, stdio: 'pipe' })
function start(binary, ...args) {
  const child = spawn(resolve(binary), args, { cwd: home, env, stdio: ['ignore', 'ignore', 'pipe'] })
  processes.push(child)
  // Caddy logs expected 502s while the test deliberately stops signaling.
  let tail = ''
  child.stderr.on('data', (chunk) => {
    tail = (tail + chunk).slice(-2000)
  })
  child.on('exit', (code) => {
    if (code) console.error(tail)
  })
  return child
}
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit')
    child.kill()
    await done
  }
}
async function port() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const available = server.address().port
  server.close()
  if (reserved.has(available)) return port()
  reserved.add(available)
  return available
}

// Starting Chromium is not a guarantee that Caddy has bound the HTTPS
// listeners or that its upstreams are ready. Check each verified route.
async function waitForProxy(url) {
  const ca = readFileSync(join(home, 'ca.crt'))
  await expect
    .poll(
      () =>
        new Promise((resolve) => {
          const req = request(
            url + '/healthz',
            {
              ca,
              lookup: (_host, options, done) => {
                if (options.all) done(null, [{ address: '127.0.0.1', family: 4 }])
                else done(null, '127.0.0.1', 4)
              },
            },
            (res) => {
              res.resume()
              resolve(res.statusCode)
            },
          )
          req.on('error', (err) => resolve(err.code || err.message))
          req.setTimeout(1200, () => req.destroy(Error('Health check timed out')))
          req.end()
        }),
      { timeout: 12000, message: 'Expected Caddy and the signal service at ' + url },
    )
    .toBe(204)
}

function provisionTLS() {
  run(
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=Weavora temporary test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
  )
  run(
    'openssl',
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-subj',
    '/CN=' + domain,
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
  )
  writeFileSync(
    join(home, 'ext'),
    'subjectAltName=DNS:' +
      domain +
      ',IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
  )
  run(
    'openssl',
    'x509',
    '-req',
    '-days',
    '1',
    '-in',
    'server.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-extfile',
    'ext',
    '-out',
    'server.crt',
  )
  // Both NSS locations are used by current Linux Chromium distributions.
  for (const db of ['.pki/nssdb', '.local/share/pki/nssdb']) {
    mkdirSync(join(home, db), { recursive: true })
    run('certutil', '-N', '--empty-password', '-d', 'sql:' + db)
    run('certutil', '-A', '-t', 'C,,', '-n', 'temporary-ca', '-i', 'ca.crt', '-d', 'sql:' + db)
  }
}

function simulatedClient({ name, server, dual, signalMode, preferredCenter, localCenters, domain }) {
  // Map only exact public endpoints to the two isolated listeners. Keep the
  // scheme intact so default clients must use TLS for every center request.
  const endpoints = new Map()
  for (const [url, localOrigin] of Object.entries(localCenters)) {
    const host = new URL(localOrigin).host
    endpoints.set(url, host)
    endpoints.set(new URL('/numbers', url).href, host)
    endpoints.set(new URL('/v1/nodes', url.replace(/^ws/, 'http')).href, host)
  }
  function local(value) {
    const url = new URL(value, location.href)
    if (endpoints.has(url.href)) url.host = endpoints.get(url.href)
    if (
      ['ws:', 'wss:', 'https:', 'http:'].includes(url.protocol) &&
      !['127.0.0.1', domain].includes(url.hostname)
    )
      throw Error('Non-test destination')
    return url.href
  }
  const originalFetch = window.fetch.bind(window)
  window.fetch = (input, init) =>
    originalFetch(input instanceof Request ? new Request(local(input.url), input) : local(input), init)
  window.WebSocket = class extends WebSocket {
    constructor(url, ...args) {
      super(local(url), ...args)
    }
  }
  if (server !== undefined)
    localStorage.setItem(
      'weavora',
      JSON.stringify({ name, server, signalMode, center: preferredCenter, muted: false, stun: '' }),
    )
  const pcs = []
  window.microphones = 0
  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
  navigator.mediaDevices.getUserMedia = (...args) => {
    window.microphones++
    return capture(...args)
  }
  // Record the original local candidates by port. Only verified test entries
  // reach the native ICE stack; public-looking aliases exist in signed SDP only.
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config) {
      if (server !== undefined && config.iceServers.length) throw Error('Unexpected external STUN')
      // A brand-new profile has STUN enabled. Never send a packet to its real servers.
      super({ ...config, iceServers: [] })
      pcs.push(this)
    }
    get localDescription() {
      const native = super.localDescription
      if (!native) return null
      const sdp = native.sdp.replace(/^a=candidate:.*$/gm, (line) => {
        const fields = line.split(/\s+/)
        if (fields[2].toLowerCase() !== 'udp' || fields[7] !== 'host') return line
        return (dual ? ['1.1.1.1', '2606:4700:4700::1111'] : ['1.1.1.1'])
          .map((address) => {
            fields[4] = address
            const alias = fields.join(' ')
            void window.remember(alias, line)
            return alias
          })
          .join('\r\n')
      })
      return new RTCSessionDescription({ type: native.type, sdp })
    }
    async setRemoteDescription({ type, sdp }) {
      this.v6 = sdp.includes('2606:4700:4700::1111')
      const original = await window.restore(sdp)
      return super.setRemoteDescription({ type, sdp: original })
    }
    async addIceCandidate(ice) {
      const line = await window.restore('a=' + ice.candidate)
      return super.addIceCandidate({ ...ice, candidate: line.slice(2) })
    }
  }
  window.v6Count = () => pcs.filter((pc) => pc.connectionState === 'connected' && pc.v6).length
  window.audioCounts = async () => {
    const counts = []
    for (const pc of pcs)
      if (pc.connectionState === 'connected') {
        const stats = await pc.getStats()
        for (const r of stats.values())
          if (r.type === 'inbound-rtp' && stats.get(r.codecId)?.mimeType.toLowerCase() === 'audio/opus')
            counts.push(r.packetsReceived)
      }
    return counts
  }
}

const candidates = new Map()
const frames = []
const button = (p, name) => p.getByRole('button', { name, exact: true })
let browser, app
async function client(name, server, dual, invite, signalMode, preferredCenter) {
  const p = await browser.newPage({ locale: 'zh-CN' })
  const connections = []
  const transport = localCenters[preferredCenter ?? official]
  const directory = []
  p.setDefaultTimeout(10000)
  p.on('pageerror', (error) => console.error(error.message))
  p.on('response', (res) => {
    if (new URL(res.url()).pathname === '/v1/nodes') directory.push([res.url(), res.status()])
  })
  p.on('websocket', (ws) => {
    if (!['/ws', '/numbers'].includes(new URL(ws.url()).pathname)) return
    connections.push(ws.url())
    ws.on('framesent', (event) => frames.push(event.payload))
    ws.on('framereceived', (event) => frames.push(event.payload))
  })
  await p.exposeFunction('remember', (alias, line) => {
    candidates.set(alias, line)
  })
  await p.exposeFunction('restore', (sdp) =>
    sdp.replace(/^a=candidate:.*$/gm, (line) => {
      assert.ok(candidates.has(line), 'Unexpected candidate')
      return candidates.get(line)
    }),
  )
  await p.addInitScript(simulatedClient, {
    name,
    server,
    dual,
    signalMode,
    preferredCenter,
    localCenters,
    domain,
  })
  await p.route('**/desktop/*', async (route) => {
    if (invite && route.request().url().endsWith('/desktop/invite')) {
      const json = invite
      invite = undefined
      return route.fulfill({ json })
    }
    await route.fulfill({ status: 204 })
  })
  const game = { packets: [] }
  await p.routeWebSocket(/\/game\?ip=/, (ws) => {
    game.socket = ws
    ws.onMessage((packet) => game.packets.push(Buffer.from(packet)))
    ws.send('ready')
  })
  await p.goto(app.resolvedUrls.local[0] + '#native=' + 'c'.repeat(64))
  if (server === undefined) {
    await button(p, '匿名登录').click()
    await p.getByPlaceholder('输入你的昵称').fill(name)
    await button(p, '进入大厅').click()
    assert.deepEqual(connections, [])
  }
  return { p, game, connections, directory, numbers: transport + '/numbers', transport }
}

// Use the reverse proxy and a verified HTTPS connection for both operator
// requests. Approval itself must work only through the registry's local CLI.
async function registerNode(node) {
  function post(path, expected, body, token) {
    return new Promise((resolve, reject) => {
      const req = request(
        'https://' + management + '/v1/' + path,
        {
          method: 'POST',
          ca: readFileSync(join(home, 'ca.crt')),
          headers: token ? { authorization: 'Bearer ' + token } : { 'content-type': 'text/plain' },
        },
        (res) => {
          let text = ''
          res.setEncoding('utf8').on('data', (chunk) => {
            text += chunk
          })
          res.on('error', reject)
          res.on('end', () => {
            if (res.statusCode !== expected) reject(Error(path + ' returned ' + res.statusCode))
            else resolve(text)
          })
        },
      )
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(Error(path + ' timeout')))
      req.end(body)
    })
  }
  const { id, token } = JSON.parse(await post('register', 201, node))
  await post('heartbeat', 202, '', token)
  run(resolve(rust), '-registry', 'registry', 'approve', id)
  await post('heartbeat', 204, '', token)
  return token
}

const settings = (p) =>
  p.evaluate(() => {
    const { server, signalMode, center } = JSON.parse(localStorage.getItem('weavora'))
    return { server, signalMode, center }
  })
const password = 'example-join-password'
const numberField = (p) => p.getByLabel('九位房间号', { exact: true })
async function applyNumber(g, value, secret) {
  await g.locator('.paste input').fill(value)
  await button(g, '加入').click()
  await g.getByPlaceholder('有密码时填写').fill(secret)
  await button(g, '确认加入').click()
}

function unpackInvite(text) {
  assert.match(text, /^WVI\.[\w-]+$/)
  const invite = Buffer.from(text.slice(4), 'base64url').toString()
  assert.match(invite, /^wss?:\/\/[^/]+\/ws#[\w-]{22}$/)
  return invite
}

async function publicRoom(host, guest, expectedNode, testDenials) {
  const h = host.p,
    g = guest.p
  const initial = await Promise.all([settings(h), settings(g)])
  const signal = localCenters[expectedNode] ? localCenters[expectedNode] + '/ws' : expectedNode
  const numbers = guest.numbers
  await button(h, '创建房间').click()
  await h.getByPlaceholder('留空则无需密码').fill(password)
  await button(h, '创建并进入').click()
  await button(h, '邀请队友').click()
  await expect(numberField(h)).toHaveValue(/^[1-9]\d\d \d{3} \d{3}$/)
  const number = await numberField(h).inputValue()
  const link = expectedNode === official
  const field = h.getByLabel(link ? '邀请链接' : '邀请', { exact: true })
  const shared = await field.inputValue()
  const full = link ? shared : unpackInvite(shared)
  const code = new URL(full).hash.slice(1)
  assert.match(code, /^[\w-]{22}$/)
  assert.deepEqual(host.directory, [[host.transport.replace(/^ws/, 'http') + '/v1/nodes', 200]])
  assert.deepEqual(host.connections, [signal, host.numbers])
  await expect(h.getByLabel(link ? '邀请' : '邀请链接', { exact: true })).toHaveCount(0)
  const prefix = link ? 'https://api.weavora.nullptr.work/' : expectedNode
  assert.equal(full, prefix + '#' + code)
  async function decide(allow, secret) {
    const before = guest.connections.length
    await applyNumber(g, number, secret)
    await expect(g.getByTestId('number-check')).toHaveText(/^\d{3}\s?\d{3}$/)
    const check = await g.getByTestId('number-check').innerText()
    await expect(h.getByTestId('number-check')).toHaveText(check)
    await expect(g.locator('.invite-origin b')).toHaveText(new URL(expectedNode).host)
    if (expectedNode === alias) await expect(g.locator('.invite-origin')).toContainText('未加密')
    const confirm = button(g, '已核对，连接房间')
    await expect(confirm).toBeDisabled()
    await button(h, allow ? '同意加入' : '拒绝加入').click()
    if (!allow) {
      await expect(g.getByRole('alert')).toContainText('拒绝')
      assert.deepEqual(guest.connections.slice(before), [numbers])
      await button(g, '取消加入').click()
      return
    }
    // Even an approved request does not contact the node until the guest
    // confirms the verification digits, avoiding disclosure to a mistyped room.
    await expect(confirm).toBeEnabled()
    await expect(g.getByTestId('number-check')).toHaveText(check)
    assert.deepEqual(guest.connections.slice(before), [numbers])
    await confirm.click()
    if (secret !== password) {
      await expect(g.getByRole('status')).toContainText('房间密码错误', { timeout: 20000 })
    } else {
      await expect(button(g, '离开房间')).toBeVisible({ timeout: 20000 })
    }
    assert.deepEqual(guest.connections.slice(before), [numbers, signal])
  }
  if (testDenials) {
    // A request can arrive while the host is still viewing the invitation.
    // Cancelling it must dismiss just the approval prompt on that device.
    await applyNumber(g, number, password)
    await expect(h.getByTestId('number-check')).toBeVisible()
    await button(g, '取消加入').click()
    await expect(h.getByTestId('number-check')).toHaveCount(0)
    await expect(numberField(h)).toHaveValue(number)
    assert.deepEqual(guest.connections, [numbers])
  }
  await button(h, '关闭弹窗').click()
  if (testDenials) {
    await decide(false, password)
    await decide(true, 'incorrect-passphrase')
    await expect(h.locator('.roster .person')).toHaveCount(1)
  }
  await decide(true, password)
  for (const p of [h, g]) await expect(p.locator('.roster .person')).toHaveCount(2)
  await expect(g.getByTitle('打开麦克风')).toBeVisible()
  assert.equal(await g.evaluate(() => window.microphones), 0)
  assert.ok(!guest.game.socket)
  assert.deepEqual(await Promise.all([settings(h), settings(g)]), initial)
  await button(h, '邀请队友').click()
  await button(h, '撤销全部邀请').click()
  await expect(numberField(h)).not.toHaveValue(number)
  await expect(numberField(h)).toHaveValue(/^[1-9]\d\d \d{3} \d{3}$/)
  await button(h, '关闭弹窗').click()
  await expect(g.locator('.roster .person')).toHaveCount(2)
  if (testDenials) {
    await button(g, '离开房间').click()
    await button(g, '确认离开').click()
    await applyNumber(g, number.replaceAll(' ', ''), password)
    await expect(g.getByRole('alert')).toContainText('失效')
    assert.equal(guest.connections.at(-1), numbers)
    await expect(h.getByTestId('number-check')).toHaveCount(0)
  }
  return code
}

async function transferNumber() {
  const first = await client('离开的房主', undefined, false)
  const next = await client('接任的队友', undefined, true)
  const a = first.p,
    b = next.p
  const initial = await publicRoom(first, next, official, false)
  const before = await settings(b)
  await button(a, '邀请队友').click()
  const old = await numberField(a).inputValue()
  const oldLink = await a.getByLabel('邀请链接', { exact: true }).inputValue()
  await button(a, '关闭弹窗').click()
  await button(a, '离开房间').click()
  await button(a, '确认离开').click()
  await expect(button(a, '创建房间')).toBeVisible()

  await expect(b.locator('.roster .person')).toHaveCount(1)
  await button(b, '邀请队友').click()
  await expect(numberField(b)).toHaveValue(/^[1-9]\d\d \d{3} \d{3}$/)
  const current = await numberField(b).inputValue()
  const newLink = await b.getByLabel('邀请链接', { exact: true }).inputValue()
  assert.ok(current !== old && newLink !== oldLink)
  assert.deepEqual(next.connections.slice(-2), [next.transport + '/ws', next.numbers])
  await button(b, '关闭弹窗').click()

  // Rejoining as an ordinary guest requires a fresh approval even for the
  // previous host. Its retired number cannot reach the new owner.
  await applyNumber(a, old, password)
  await expect(a.getByRole('alert')).toContainText('失效')
  await expect(b.getByTestId('number-check')).toHaveCount(0)
  await button(a, '取消加入').click()
  await applyNumber(a, current, password)
  await expect(a.getByTestId('number-check')).toHaveText(/^\d{3}\s?\d{3}$/)
  await expect(b.getByTestId('number-check')).toHaveText(await a.getByTestId('number-check').innerText())
  const confirm = button(a, '已核对，连接房间')
  await expect(confirm).toBeDisabled()
  await button(b, '同意加入').click()
  await confirm.click()
  for (const p of [a, b]) await expect(p.locator('.roster .person')).toHaveCount(2, { timeout: 20000 })
  await expect(button(a, '邀请队友')).toHaveCount(0)
  await expect(button(b, '邀请队友')).toBeVisible()
  assert.equal(await b.evaluate(() => window.microphones), 0)
  assert.deepEqual(await settings(b), before)
  await a.close()
  await b.close()
  return [initial, new URL(oldLink).hash.slice(1), new URL(newLink).hash.slice(1)]
}

async function joinDirect(host, signal) {
  await button(host.p, '邀请队友').click()
  const direct = await host.p.getByLabel('邀请', { exact: true }).inputValue()
  const extra = await client('完整邀请访客', official, false, undefined, 'node')
  await extra.p.locator('.paste input').fill(direct)
  await button(extra.p, '加入').click()
  if (signal.startsWith('ws:')) await expect(extra.p.locator('.invite-origin')).toContainText('未加密')
  await extra.p.getByPlaceholder('有密码时填写').fill(password)
  await button(extra.p, '确认加入').click()
  await expect(button(extra.p, '离开房间')).toBeVisible({ timeout: 20000 })
  await expect(extra.p.getByTitle('打开麦克风')).toBeVisible()
  assert.equal(await extra.p.evaluate(() => window.microphones), 0)
  assert.deepEqual(extra.connections, [signal])
  assert.deepEqual(extra.directory, [])
  await extra.p.close()
  return new URL(unpackInvite(direct)).hash.slice(1)
}

try {
  provisionTLS()
  const backend = await port()
  const serve = () => start(rust, '-listen', '127.0.0.1:' + backend, '-trusted-proxy', '127.0.0.1')
  const host = serve()
  const tls = await port()
  const authority = domain + ':' + tls
  const origin = 'https://' + authority
  const registry = await port()
  const central = start(
    rust,
    '-listen',
    '127.0.0.1:' + registry,
    '-trusted-proxy',
    '127.0.0.1',
    '-registry',
    'registry',
    '-public',
    official,
    '-alias',
    alias,
  )
  writeFileSync(
    join(home, 'Caddyfile'),
    [
      '{',
      ' admin off',
      ' auto_https off',
      '}',
      origin + ' {',
      ' bind 127.0.0.1',
      ' tls server.crt server.key',
      ' log {',
      '  output file access.log',
      ' }',
      ' reverse_proxy 127.0.0.1:' + backend,
      '}',
      'http://' + center + ' {',
      ' bind 127.0.0.1',
      ' log {',
      '  output file center.log',
      ' }',
      ' @blocked not path /healthz /ws /numbers /v1/nodes',
      ' respond @blocked 404',
      ' reverse_proxy 127.0.0.1:' + registry,
      '}',
      'https://' + management + ', https://' + new URL(localCenters[official]).host + ' {',
      ' bind 127.0.0.1',
      ' tls server.crt server.key',
      ' log {',
      '  output file management.log',
      ' }',
      ' reverse_proxy 127.0.0.1:' + registry,
      '}',
    ].join('\n') + '\n',
  )
  const proxy = start(caddy, 'run', '--config', 'Caddyfile', '--adapter', 'caddyfile')
  await Promise.all([waitForProxy(origin), waitForProxy('https://' + management)])
  app = await preview({ preview: { host: '127.0.0.1', port: 38261, strictPort: true, open: false } })
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    env,
    args: [
      '--host-resolver-rules=MAP ' +
        domain +
        ' 127.0.0.1, ' +
        [official, alias].map((url) => 'MAP ' + new URL(url).hostname + ' ~NOTFOUND').join(', '),
      '--disable-background-networking',
      '--no-proxy-server',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  const web = await browser.newPage({ locale: 'zh-CN' })
  await web.goto(origin + '/#broken')
  await expect(web.locator('#open')).toBeHidden()
  for (const path of [
    '/',
    '/v1/register',
    '/v1/heartbeat',
    '/v1/account/code',
    '/v1/account/login',
    '/v1/account/register',
    '/v1/account/reset',
    '/v1/rooms/list',
    '/v1/social/list',
  ]) {
    const res = await fetch('http://' + center + path, {
      method: path === '/' ? 'GET' : 'POST',
      redirect: 'error',
    })
    assert.equal(res.status, 404)
  }
  // Real origin, preflight, certificates, proxy headers and response body.
  // Keep account requests away from the WebSocket-only node.
  const account = await browser.newPage({ locale: 'en-US' })
  const trustedService = 'https://' + new URL(localCenters[official]).host
  await account.addInitScript((service) => {
    localStorage.weavora = JSON.stringify({ center: service.replace(/^https:/, 'wss:') + '/ws', stun: '' })
  }, trustedService)
  await account.goto(app.resolvedUrls.local[0])
  const email = account.getByLabel('Email', { exact: true })
  await email.fill('loopback-mail@example.test')
  await account.getByLabel('Password', { exact: true }).fill('example-login-password')
  const login = account.waitForResponse(
    (response) =>
      response.url() === trustedService + '/v1/account/login' && response.request().method() === 'POST',
  )
  await button(account, 'Sign in').click()
  const rejected = await login
  assert.equal(rejected.status(), 400)
  assert.equal((await rejected.json()).error, 'invalid_credentials')
  await button(account, 'Create account').click()
  await email.fill('loopback-mail@example.test')
  const sent = account.waitForResponse(trustedService + '/v1/account/code')
  await button(account, 'Send code').click()
  assert.equal((await sent).status(), 503)
  await expect(account.getByRole('alert')).toContainText('send email')
  const statuses = await account.evaluate(async (service) => {
    const result = []
    for (const path of ['account/me', 'rooms/list', 'social/list']) {
      const response = await fetch(service + '/v1/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'b'.repeat(64) },
        credentials: 'omit',
        redirect: 'error',
        body: '{}',
      })
      result.push([response.status, (await response.json()).error, response.headers.get('Cache-Control')])
    }
    return result
  }, trustedService)
  assert.deepEqual(
    statuses,
    Array.from({ length: 3 }, () => [401, 'unauthorized', 'no-store']),
  )
  await account.close()
  console.log(
    'PASS verified HTTPS password rejection, mail-unavailable status and authenticated desktop CORS preflight',
  )
  const a = await client('甲', 'wss://' + authority + '/ws', true, undefined, 'custom')
  await button(a.p, '创建房间').click()
  await a.p.getByPlaceholder('留空则无需密码').fill(password)
  await button(a.p, '创建并进入').click()
  await button(a.p, '邀请队友').click()
  const shared = await a.p.getByLabel('邀请', { exact: true }).inputValue()
  const decoded = new URL(unpackInvite(shared))
  assert.equal(decoded.origin, 'wss://' + authority)
  await button(a.p, '关闭弹窗').click()
  // Test the HTTPS landing page separately. Non-default ports are shared
  // as in-app codes, but existing browser activations still have a URL.
  const fragment = decoded.hash
  const invitation = origin + '/' + fragment
  await web.goto(invitation)
  await web.bringToFront()
  await expect(web.locator('#open')).toHaveAttribute(
    'href',
    'weavora://join?origin=' + encodeURIComponent(origin) + fragment,
  )
  await web.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin })
  await web.locator('#copy').click()
  assert.equal(await web.evaluate(() => navigator.clipboard.readText()), invitation)
  console.log('PASS local CA, HTTPS landing, protocol target and clipboard fallback')
  const b = await client('乙', '', false, invitation)
  const c = await client('丙', '', true)
  await c.p.getByPlaceholder('粘贴完整邀请').fill(shared)
  await button(c.p, '加入').click()
  for (const { p } of [b, c]) {
    await expect(p.locator('.invite-origin b')).toHaveText(authority)
    await p.getByPlaceholder('有密码时填写').fill(password)
    await button(p, '确认加入').click()
    await expect(button(p, '离开房间')).toBeVisible({ timeout: 20000 })
    await expect(p.getByTitle('打开麦克风')).toBeVisible()
    assert.equal(await p.evaluate(() => window.microphones), 0)
    assert.equal(await p.evaluate(() => JSON.parse(localStorage.getItem('weavora')).server), '')
  }
  const peers = [a, b, c]
  for (const { p, game } of peers) {
    await expect(p.locator('.roster .person')).toHaveCount(3)
    await expect(p.locator('.roster')).not.toContainText('连接中')
    assert.ok(!game.socket)
    await expect.poll(() => p.evaluate(() => window.v6Count())).toBe(p === b.p ? 0 : 1)
  }
  console.log('PASS three clients via WSS, one link, password, opt-in microphone and game access')
  await stop(host)
  for (const { p } of peers) {
    if (await p.getByTitle('打开麦克风').count()) await p.getByTitle('打开麦克风').click()
    await button(p, '游戏联机').click()
    await button(p, '授权并开启联机').click()
    await expect(button(p, '关闭联机')).toBeVisible()
    await expect.poll(() => p.evaluate(() => window.audioCounts()), { timeout: 10000 }).toHaveLength(2)
  }
  const before = await Promise.all(peers.map(({ p }) => p.evaluate(() => window.audioCounts())))
  for (const [i, { p }] of peers.entries()) {
    const field = p.getByPlaceholder('发消息给队友…')
    await field.fill('offline-' + i)
    await field.press('Enter')
    await expect(p.locator('.roster')).toContainText(/10\.\d+\.\d+\.\d+/)
  }
  for (const [i, { p, game }] of peers.entries()) {
    for (let n = 0; n < 3; n++) await expect(p.locator('.messages')).toContainText('offline-' + n)
    const packet = Buffer.alloc(32, i + 1)
    packet.set([255, 255, 255, 255], 16)
    game.socket.send(packet)
  }
  for (const [i, { p, game }] of peers.entries()) {
    await expect
      .poll(() => game.packets.map((v) => v[4]).sort())
      .toEqual([1, 2, 3].filter((v) => v !== i + 1))
    await expect
      .poll(async () => {
        const now = await p.evaluate(() => window.audioCounts())
        return now.length === 2 && now.every((value, n) => value > before[i][n])
      })
      .toBeTruthy()
  }
  const d = await client('丁', '', false, invitation)
  await button(d.p, '确认加入').click()
  await button(d.p, '改用手动邀请').click()
  await expect(d.p.getByPlaceholder('房主发来的邀请')).toHaveValue('')
  const recovered = serve()
  await waitForProxy(origin)
  await button(a.p, '邀请队友').click()
  // Generating the manual offer resizes the dialog while the service
  // reconnects. Use the keyboard so the tab cannot move under the pointer.
  const automatic = button(a.p, '自动邀请')
  await automatic.press('Enter')
  await expect(automatic).toHaveAttribute('aria-pressed', 'true')
  const link = a.p.getByLabel('邀请', { exact: true })
  await expect(link).toHaveValue(shared, { timeout: 15000 })
  await button(a.p, '撤销全部邀请').click()
  await expect(link).toHaveValue(/^WVI\.[\w-]+$/)
  await expect(link).not.toHaveValue(shared)
  await button(a.p, '关闭弹窗').click()
  await d.p.getByPlaceholder('房主发来的邀请').fill(invitation)
  await button(d.p, '确认加入').click()
  await expect(d.p.getByRole('status')).toContainText('邀请可能已失效')
  for (const { p } of peers) await expect(p.locator('.roster .person')).toHaveCount(3)
  console.log(
    'PASS manual fallback while offline, republication after restart, revocation and stale-link rejection',
  )
  for (const peer of [...peers, d]) await peer.p.close()
  const fresh = await client('首装房主', undefined, false)
  const friend = await client('首装队友', undefined, true)
  const officialCode = await publicRoom(fresh, friend, official, true)
  await fresh.p.close()
  await friend.p.close()
  console.log('PASS first-run HTTPS directory, WSS signaling, approval, denial, password and revoked number')
  const transferred = await transferNumber()
  console.log('PASS WSS host transfer, number replacement, stale number rejection and former host reapproval')
  const ipHost = await client('IP 房主', '', false, undefined, 'auto', alias)
  const ipGuest = await client('IP 队友', '', true, undefined, 'auto', alias)
  const ipCode = await publicRoom(ipHost, ipGuest, alias, false)
  const directWS = await joinDirect(ipHost, localCenters[alias] + '/ws')
  await ipHost.p.close()
  await ipGuest.p.close()
  console.log('PASS explicit IP center, HTTP directory, WS signaling, approval and complete invitation')
  const node = 'wss://' + authority + '/ws'
  const token = await registerNode(node)
  // A host on the TLS default and a guest on the WS alias use one registry.
  const selected = await client('手选房主', node, true, undefined, 'node')
  const other = await client('跨节点访客', alias, false, undefined, 'node', alias)
  const nodeCode = await publicRoom(selected, other, node, false)
  await stop(central)
  const message = other.p.getByPlaceholder('发消息给队友…')
  await message.fill('registry-offline')
  await message.press('Enter')
  await expect(selected.p.locator('.messages')).toContainText('registry-offline')
  // New guests can still paste a complete invitation for a running community
  // node while the center is down, even if their saved microphone was on.
  const directWSS = await joinDirect(selected, node)
  console.log('PASS complete WSS invitation with registry offline and microphone kept off')
  await selected.p.close()
  await other.p.close()
  console.log('PASS WSS center, WS guest, approved community node and chat after registry outage')
  await stop(recovered)
  await stop(proxy)
  const logs = ['access.log', 'center.log', 'management.log']
    .map((name) => readFileSync(join(home, name), 'utf8'))
    .join('')
  assert.ok(
    logs.includes('/ws') && logs.includes('/numbers') && logs.includes('/v1/nodes') && frames.length >= 5,
  )
  for (const secret of [
    password,
    'incorrect-passphrase',
    'loopback-mail@example.test',
    'example-login-password',
    'b'.repeat(64),
    fragment.slice(1),
    officialCode,
    ...transferred,
    ipCode,
    nodeCode,
    directWS,
    directWSS,
    token,
    'WV1.',
    'a=candidate:',
  ]) {
    assert.ok(!logs.includes(secret))
    assert.ok(!frames.join('').includes(secret))
  }
  console.log(
    'PASS mesh chat, advancing Opus counters, game packets after signaling shutdown and credential redaction',
  )
} finally {
  await browser?.close()
  await app?.close()
  for (const p of processes) await stop(p)
  rmSync(home, { recursive: true, force: true })
}
