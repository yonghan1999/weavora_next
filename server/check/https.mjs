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
const alias = 'ws://101.42.1.164:18080/ws'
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
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    await done
    clearTimeout(timer)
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
      { timeout: 30000, message: 'Expected Caddy and the signal service at ' + url },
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
    if (url.pathname.startsWith('/v1/')) {
      const center = url.origin.replace(/^http/, 'ws') + '/ws'
      if (localCenters[center]) url.host = new URL(localCenters[center]).host
    }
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
      if (ice.candidate.includes('2606:4700:4700::1111')) this.v6 = true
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
  const activation = !!invite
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
  const testIP = preferredCenter === alias
  if (testIP) {
    await p.getByTitle('设置', { exact: true }).click()
    await p.locator('.app-version').click({ clickCount: 5 })
    await button(p, '进入开发模式').click()
    await p.getByLabel('测试服务器 IP 和端口').fill(new URL(alias).host)
    await button(p, '切换到测试服务器').click()
    await button(p, '确认切换').click()
    const login = fixtures.shift()
    await p.getByPlaceholder('name@example.com').fill(login.user.email)
    await p.getByLabel('密码', { exact: true }).fill('isolated-password')
    await button(p, '登录').click()
  } else {
    await p.getByPlaceholder('name@example.com').fill('player' + ++serial + '@example.test')
    await p.getByLabel('密码', { exact: true }).fill('isolated-password')
    await button(p, '登录').click()
  }
  if (!activation) await button(p, '临时组队').click()
  else await expect(button(p, '确认加入')).toBeEnabled()
  assert.deepEqual(connections, [])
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
    const { server, signalMode, center } = JSON.parse(localStorage.getItem('weavora') || '{}')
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
  const field = h.getByLabel('邀请', { exact: true })
  const shared = await field.inputValue()
  const full = unpackInvite(shared)
  const code = new URL(full).hash.slice(1)
  assert.match(code, /^[\w-]{22}$/)
  assert.deepEqual(host.directory, [])
  assert.deepEqual(host.connections, [signal, host.numbers])
  await expect(h.getByLabel('邀请链接', { exact: true })).toHaveCount(0)
  assert.equal(full, expectedNode + '#' + code)
  async function decide(allow, secret) {
    const before = guest.connections.length
    await applyNumber(g, number, secret)
    await expect(g.getByTestId('number-check')).toHaveText(/^\d{3}\s?\d{3}$/)
    const check = await g.getByTestId('number-check').innerText()
    await expect(h.getByTestId('number-check')).toHaveText(check)
    if (expectedNode === alias) await expect(g.locator('.invite-origin')).toHaveCount(0)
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
  const oldLink = await a.getByLabel('邀请', { exact: true }).inputValue()
  await button(a, '关闭弹窗').click()
  await button(a, '离开房间').click()
  await button(a, '确认离开').click()
  await expect(button(a, '创建房间')).toBeVisible()

  await expect(b.locator('.roster .person')).toHaveCount(1)
  await button(b, '邀请队友').click()
  await expect(numberField(b)).toHaveValue(/^[1-9]\d\d \d{3} \d{3}$/)
  const current = await numberField(b).inputValue()
  const newLink = await b.getByLabel('邀请', { exact: true }).inputValue()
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
  return [initial, new URL(unpackInvite(oldLink)).hash.slice(1), new URL(unpackInvite(newLink)).hash.slice(1)]
}

async function joinDirect(host, signal) {
  await button(host.p, '邀请队友').click()
  const direct = await host.p.getByLabel('邀请', { exact: true }).inputValue()
  const extra = await client('完整邀请访客', '', false, undefined, 'auto', alias)
  await extra.p.locator('.paste input').fill(direct)
  await button(extra.p, '加入').click()
  if (signal.startsWith('ws:'))
    await expect(extra.p.getByRole('dialog')).not.toContainText(new URL(alias).host)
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

let serial = 0,
  fixtures
try {
  provisionTLS()
  const backend = await port()
  const serve = () => start(rust, '-listen', '127.0.0.1:' + backend, '-trusted-proxy', '127.0.0.1')
  const host = serve()
  const tls = await port()
  const authority = domain + ':' + tls
  const origin = 'https://' + authority
  const registry = await port()
  env.WEAVORA_IP_TEST_CENTER = alias
  const serveCenter = () =>
    start(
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
  const central = serveCenter()
  await expect
    .poll(() =>
      fetch('http://127.0.0.1:' + registry + '/healthz')
        .then((r) => r.status)
        .catch(() => 0),
    )
    .toBe(204)
  fixtures = JSON.parse(run('python3', resolve('server/check/tls_accounts.py'), resolve(rust)))
  writeFileSync(
    join(home, 'Caddyfile'),
    [
      '{',
      ' admin off',
      ' skip_install_trust',
      ' persist_config off',
      ' servers {\n protocols h1 h2\n }',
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
      ' @blocked not path /healthz /ws /numbers /v1/nodes /v1/ip-test/*',
      ' respond @blocked 404',
      ' reverse_proxy 127.0.0.1:' + registry + ' {\n header_up Host ' + new URL(alias).host + '\n }',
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
  // Static certificates only. Disable local CA installation explicitly so
  // Caddy cannot try to modify the host trust store or wait for sudo.
  const config = JSON.parse(run(resolve(caddy), 'adapt', '--config', 'Caddyfile', '--adapter', 'caddyfile'))
  config.apps.pki = { certificate_authorities: { local: { install_trust: false } } }
  writeFileSync(join(home, 'proxy.json'), JSON.stringify(config))
  const proxy = start(caddy, 'run', '--config', 'proxy.json')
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
  const a = await client('甲', '', true)
  await button(a.p, '创建房间').click()
  await a.p.getByPlaceholder('留空则无需密码').fill(password)
  await button(a.p, '创建并进入').click()
  await button(a.p, '邀请队友').click()
  const shared = await a.p.getByLabel('邀请', { exact: true }).inputValue()
  const decoded = new URL(unpackInvite(shared))
  await a.p.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value) => {
          window.copiedShare = value
        },
      },
    })
  })
  await button(a.p, '复制邀请').click()
  const webLink = await a.p.evaluate(() => window.copiedShare)
  assert.equal(webLink, 'https://' + new URL(official).host + '/' + decoded.hash)
  assert.equal(decoded.hostname, new URL(official).hostname)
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
  const b = await client('乙', '', false, webLink)
  const c = await client('丙', '', true)
  await c.p.getByPlaceholder('粘贴完整邀请').fill(shared)
  await button(c.p, '加入').click()
  for (const { p } of [b, c]) {
    await expect(p.getByRole('dialog')).not.toContainText(new URL(official).host)
    await expect(p.locator('#join-info')).toHaveValue(shared)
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
  const d = await client('丁', '', false, webLink)
  await stop(central)
  for (const { p } of peers) {
    if (await p.getByTitle('打开麦克风').count()) await p.getByTitle('打开麦克风').click()
    await button(p, '开始连接').click()
    await expect(button(p, '断开连接')).toBeVisible()
    await expect.poll(() => p.evaluate(() => window.audioCounts()), { timeout: 10000 }).toHaveLength(2)
  }
  const before = await Promise.all(peers.map(({ p }) => p.evaluate(() => window.audioCounts())))
  for (const [i, { p }] of peers.entries()) {
    const field = p.getByPlaceholder('发消息给队友…')
    await field.fill('offline-' + i)
    await field.press('Enter')
    await expect(p.locator('.roster .person').filter({ hasText: '联机中' })).toHaveCount(3)
    await expect(p.getByTitle('复制游戏地址')).toHaveText(/10\.\d+\.\d+\.\d+/)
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
  await button(d.p, '确认加入').click()
  await button(d.p, '改用手动邀请').click()
  await expect(d.p.getByPlaceholder('房主发来的邀请')).toHaveValue('')
  const recovered = serveCenter()
  await waitForProxy('https://' + management)
  await button(a.p, '邀请队友').click()
  // Generating the manual offer resizes the dialog while the service
  // reconnects. Use the keyboard so the tab cannot move under the pointer.
  const automatic = button(a.p, '自动邀请')
  await automatic.press('Enter')
  await expect(automatic).toHaveAttribute('aria-pressed', 'true')
  const link = a.p.getByLabel('邀请', { exact: true })
  await expect(link).toHaveValue(shared, { timeout: 15000 })
  await button(a.p, '撤销全部邀请').click()
  await expect(link).toHaveValue(/^WVI\./)
  await expect(link).not.toHaveValue(shared)
  await button(a.p, '关闭弹窗').click()
  await d.p.getByPlaceholder('房主发来的邀请').fill(shared)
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
  console.log(
    'PASS first-run HTTPS email login, WSS signaling, approval, denial, password and revoked number',
  )
  const transferred = await transferNumber()
  console.log('PASS WSS host transfer, number replacement, stale number rejection and former host reapproval')
  fixtures = JSON.parse(run('python3', resolve('server/check/tls_accounts.py'), resolve(rust), alias))
  const ipHost = await client('IP 房主', '', false, undefined, 'auto', alias)
  const ipGuest = await client('IP 队友', '', true, undefined, 'auto', alias)
  const ipCode = await publicRoom(ipHost, ipGuest, alias, false)
  const directWS = await joinDirect(ipHost, localCenters[alias] + '/ws')
  await ipHost.p.close()
  await ipGuest.p.close()
  console.log(
    'PASS explicit IP center, isolated password login, WS signaling, approval and complete invitation',
  )
  const node = 'wss://' + authority + '/ws'
  const token = await registerNode(node)
  // An approved external registry entry still cannot receive a session.
  const pinned = await client('固定主站', node, true, undefined, 'node')
  await pinned.p.locator('.paste input').fill(node + fragment)
  await button(pinned.p, '加入').click()
  await expect(button(pinned.p, '确认加入')).toBeDisabled()
  assert.deepEqual(pinned.connections, [])
  await button(pinned.p, '关闭弹窗').click()
  await button(pinned.p, '返回我的房间').click()
  await button(pinned.p, '创建小队').click()
  await pinned.p.getByLabel('小队名称').fill('星河小队')
  await button(pinned.p, '创建并进入').click()
  // Use the production client and proxy on both sides. Preview must not
  // join the squad, request a microphone or open a signaling connection.
  await pinned.p.locator('.sqInvite').click()
  await button(pinned.p, '生成邀请码').click()
  const squadLink = await pinned.p.getByLabel('房间邀请码').inputValue()
  assert.match(squadLink, /^WVR\.[\w-]+$/)
  const squadToken = new URL(Buffer.from(squadLink.slice(4), 'base64url').toString()).hash.slice(
    '#room='.length,
  )
  assert.ok(/^[a-f0-9]{32}$/.test(squadToken))
  await pinned.p.keyboard.press('Escape')
  const entrant = await client('入队成员', undefined, true)
  await button(entrant.p, '返回我的房间').click()
  await entrant.p.setViewportSize({ width: 760, height: 520 })
  let applications = 0
  entrant.p.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/v1/rooms/join')) applications++
  })
  await entrant.p.getByTitle('通过邀请加入').click()
  await entrant.p.getByLabel('房间号或邀请').fill(squadLink)
  await expect(entrant.p.locator('.sqPreview b')).toHaveText('星河小队')
  assert.equal(applications, 0)
  await button(entrant.p, '确认加入').click()
  await expect(entrant.p.getByLabel('大厅消息')).toBeVisible()
  assert.equal(applications, 1)
  await expect(pinned.p.locator('.sqReview')).toHaveCount(0)
  await expect(entrant.p.locator('.sqReview')).toHaveCount(0)
  assert.equal(await entrant.p.evaluate(() => window.microphones), 0)
  assert.deepEqual(entrant.connections, [])
  console.log('PASS HTTPS squad preview, explicit acceptance, direct quiet entry without approval')
  // Exercise a multi-part attachment over the real proxy and the production
  // bundle before opening a call. No file bytes should reach signaling.
  const filename = 'isolated-chat-attachment.dat'
  const contents = Buffer.alloc(66 * 1024 + 17, 137)
  await pinned.p.locator('.chatComposer input[type=file]:not([accept])').setInputFiles({
    name: filename,
    mimeType: 'application/octet-stream',
    buffer: contents,
  })
  await pinned.p.getByLabel('大厅消息').press('Enter')
  const [file] = await Promise.all([
    entrant.p.waitForEvent('download'),
    entrant.p.getByTitle('下载文件').click(),
  ])
  assert.equal(file.suggestedFilename(), filename)
  assert.ok(readFileSync(await file.path()).equals(contents))
  assert.equal(await pinned.p.evaluate(() => window.microphones), 0)
  assert.deepEqual(pinned.connections, [])
  assert.equal(await entrant.p.evaluate(() => window.microphones), 0)
  assert.deepEqual(entrant.connections, [])
  await entrant.p.close()
  console.log('PASS HTTPS hall attachment round trip without voice or signaling')
  await pinned.p.getByTitle('创建房间',{exact:true}).click()
  await button(pinned.p, '创建并进入').click()
  await pinned.p.getByTitle('进入通话界面').click()
  await button(pinned.p, '管理房间').click()
  await button(pinned.p, '房间设置').click()
  const gift = run('python3', '-I', resolve('server/room_gift.py'), 'registry').toString().trim()
  await button(pinned.p, '极光海').click()
  await expect(button(pinned.p, '保存修改')).toBeDisabled()
  await pinned.p.getByLabel('主题兑换码').fill(gift)
  await button(pinned.p, '为本房间兑换').click()
  await expect(button(pinned.p, '保存修改')).toBeEnabled()
  await pinned.p.getByLabel('房间公告').fill('周六一起开黑')
  await button(pinned.p, '保存修改').click()
  await expect(pinned.p.locator('.room')).toHaveAttribute('data-room-theme', 'aurora')
  await expect(pinned.p.locator('.party-announcement')).toContainText('周六一起开黑')
  console.log('PASS owner gift issuance, redemption and live room appearance')
  await pinned.p.close()
  await stop(host)
  await stop(recovered)
  await stop(proxy)
  const logs = ['access.log', 'center.log', 'management.log']
    .map((name) => readFileSync(join(home, name), 'utf8'))
    .join('')
  assert.ok(
    logs.includes('/ws') &&
      logs.includes('/numbers') &&
      logs.includes('/account/ticket') &&
      frames.length >= 5,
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
    'isolated-password',
    gift.replaceAll('-', ''),
    squadToken,
    filename,
    contents.subarray(0, 48).toString('base64'),
    directWS,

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
