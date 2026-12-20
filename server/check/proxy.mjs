// Linux integration check: Caddy terminates TLS, signald sees each source IP.
// The temporary CA is trusted only by these test requests.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { listener } from './listener.mjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const [binary] = process.argv.slice(2)
if (!binary) throw Error('Usage: node check/proxy.mjs /path/to/weavora-signald')
const loopback = '127.0.0.1'
const dir = await mkdtemp(join(tmpdir(), 'weavora-caddy-'))
const probe = createServer().listen(0, loopback)
await once(probe, 'listening')
const port = probe.address().port
await new Promise((done) => probe.close(done))
const signal = spawn(resolve(binary), [
  '-listen',
  loopback + ':0',
  '-trusted-proxy',
  loopback,
  '-registry',
  join(dir, 'registry'),
  '-public',
  'wss://join.weavora.test/ws',
])
let caddy
let ca

function request(path, localAddress = loopback) {
  const headers = { Host: 'localhost:' + port }
  if (path === '/ws') {
    Object.assign(headers, {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
      // Changing this field on every request must not affect Caddy's client IP.
      'X-Forwarded-For': '192.0.2.' + (1 + Math.floor(Math.random() * 253)),
    })
  }
  return new Promise((done, fail) => {
    const req = get({
      hostname: loopback,
      port,
      localAddress,
      headers,
      path,
      servername: 'localhost',
      ca,
      agent: false,
      signal: AbortSignal.timeout(5000),
    })
    req.on('error', fail)
    req.on('response', (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => (body += chunk))
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, body }))
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      done({ status: res.statusCode })
    })
  })
}

try {
  const address = await listener(signal)
  const config = await readFile(new URL('../Caddyfile', import.meta.url), 'utf8')
  await writeFile(
    join(dir, 'Caddyfile'),
    config
      .replace('127.0.0.1:8765', address)
      .replace('admin off', 'admin off\n\tskip_install_trust\n\tauto_https disable_redirects')
      .replace('reverse_proxy', 'bind 127.0.0.1\n\treverse_proxy'),
  )
  const binaryPath = process.env.CADDY || 'caddy'
  const options = {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir,
      XDG_DATA_HOME: dir,
      XDG_CONFIG_HOME: dir,
      WEAVORA_DOMAIN: 'localhost:' + port,
    },
  }
  const adapted = JSON.parse(
    execFileSync(binaryPath, ['adapt', '--config', 'Caddyfile', '--adapter', 'caddyfile'], options),
  )
  adapted.apps.pki = { certificate_authorities: { local: { install_trust: false } } }
  await writeFile(join(dir, 'proxy.json'), JSON.stringify(adapted))
  caddy = spawn(binaryPath, ['run', '--config', 'proxy.json'], {
    ...options,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  await once(caddy, 'spawn')
  for (let i = 0; i < 100 && caddy.exitCode === null; i++) {
    ca = await readFile(join(dir, 'caddy/pki/authorities/local/root.crt')).catch(() => undefined)
    if (ca && (await request('/healthz').catch(() => null))?.status === 204) break
    await sleep(50)
  }
  assert.ok(ca)
  assert.equal((await request('/healthz')).status, 204)
  const page = await request('/')
  assert.equal(page.status, 200)
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.match(page.body, /weavora:\/\/join/)
  assert.equal((await request('/missing')).status, 404)
  console.log('PASS HTTPS invitation, health and headers with isolated local CA')
  for (let n = 0; n < 60; n++) assert.equal((await request('/ws')).status, 101)
  assert.equal((await request('/ws')).status, 429)
  assert.equal((await request('/ws', '127.0.0.2')).status, 101)
  console.log('PASS WSS upgrade, Caddy address replacement and per-client quotas')
} finally {
  for (const child of [signal, caddy]) {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'exit')
      child.kill()
      await stopped
    }
  }
  await rm(dir, { recursive: true, force: true })
}
