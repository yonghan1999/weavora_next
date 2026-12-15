// Linux integration check. Use an isolated Chromium profile and trust store.
// TLS, WebSockets, encrypted signaling, ICE, DTLS, Opus and data channels are
// real. Candidate aliases, desktop activation and both Wintun ends are simulated.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { preview } from 'vite'

const [rust, caddy] = process.argv.slice(2)
if (!rust || !caddy) throw Error('Run npm run build, then node server/check/https.mjs <rust binary> <caddy>')
const home = mkdtempSync(join(tmpdir(), 'weavora-tls-'))
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
}
// The ephemeral test authority resolves to loopback in this process only.
const domain = 'join.weavora.test'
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
  const port = server.address().port
  server.close()
  return port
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
    'subjectAltName=DNS:' + domain + '\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n',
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

function simulatedClient({ name, server, dual }) {
  localStorage.setItem('weavora', JSON.stringify({ name, server, muted: false, stunDisabled: true }))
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
      if (config.iceServers.length) throw Error('Unexpected external STUN')
      super(config)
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
async function client(name, server, dual, invite) {
  const p = await browser.newPage()
  p.setDefaultTimeout(10000)
  p.on('pageerror', (error) => console.error(error.message))
  p.on('websocket', (ws) => {
    if (ws.url().startsWith('wss:')) ws.on('framesent', (event) => frames.push(event.payload))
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
  await p.addInitScript(simulatedClient, { name, server, dual })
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
  return { p, game }
}

try {
  provisionTLS()
  const backend = await port()
  const serve = () => start(rust, '-listen', '127.0.0.1:' + backend, '-trusted-proxy', '127.0.0.1')
  const host = serve()
  const tls = await port()
  const authority = domain + ':' + tls
  const origin = 'https://' + authority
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
    ].join('\n') + '\n',
  )
  const proxy = start(caddy, 'run', '--config', 'Caddyfile', '--adapter', 'caddyfile')
  app = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } })
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    env,
    args: [
      '--host-resolver-rules=MAP ' + domain + ' 127.0.0.1',
      '--no-proxy-server',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  const web = await browser.newPage()
  await web.goto(origin + '/#broken')
  await expect(web.locator('#open')).toBeHidden()
  const a = await client('甲', 'wss://' + authority + '/ws', true)
  await button(a.p, '创建房间').click()
  const password = 'example-join-password'
  await a.p.getByPlaceholder('留空则无需密码').fill(password)
  await button(a.p, '创建并进入').click()
  await button(a.p, '邀请队友').click()
  const invitation = await a.p.getByLabel('邀请链接', { exact: true }).inputValue()
  await button(a.p, '关闭弹窗').click()
  const fragment = new URL(invitation).hash
  assert.equal(invitation, origin + '/' + fragment)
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
  await c.p.getByPlaceholder('粘贴邀请信息、短码或连接地址').fill(invitation)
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
  await expect(d.p.getByPlaceholder('邀请、短码或 地址:端口#短码')).toHaveValue('')
  const recovered = serve()
  await button(a.p, '邀请队友').click()
  await button(a.p, '自动邀请').click()
  const link = a.p.getByLabel('邀请链接', { exact: true })
  await expect(link).toHaveValue(invitation, { timeout: 15000 })
  await button(a.p, '撤销全部邀请').click()
  await expect(link).toHaveValue(/^https:\/\/.+\/#[\w-]{22}$/)
  assert.notEqual(await link.inputValue(), invitation)
  await button(a.p, '关闭弹窗').click()
  await d.p.getByPlaceholder('邀请、短码或 地址:端口#短码').fill(invitation)
  await button(d.p, '确认加入').click()
  await expect(d.p.getByRole('status')).toContainText('邀请可能已失效')
  for (const { p } of peers) await expect(p.locator('.roster .person')).toHaveCount(3)
  console.log(
    'PASS manual fallback while offline, republication after restart, revocation and stale-link rejection',
  )
  await stop(recovered)
  await stop(proxy)
  const logs = readFileSync(join(home, 'access.log'), 'utf8')
  assert.ok(logs.includes('/ws') && frames.length >= 5)
  for (const secret of [password, fragment.slice(1), 'WV1.', 'a=candidate:']) {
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
