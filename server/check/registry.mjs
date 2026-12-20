// Node 24+, Linux local process. No DNS lookups or Internet connections.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listener } from './listener.mjs'

if (process.argv.length !== 3) throw Error('Usage: node registry.mjs /path/to/weavora-signald')
const binary = resolve(process.argv[2])
const dir = await mkdtemp(join(tmpdir(), 'wv-registry-'))
const official = 'ws://101.42.1.164/ws'
const alias = 'wss://join.weavora.test/ws'
const other = 'ws://node.weavora.test:8080/ws'
const secure = 'wss://[2606:4700:4700::1111]:8443/ws'
const primary = ['-registry', dir, '-public', official]
const args = [...primary, '-alias', alias]
const cli = (...op) => execFileSync(binary, ['-registry', dir, ...op], { encoding: 'utf8', timeout: 5000 })
let server, base

function rejected(options, reason) {
  const result = spawnSync(binary, ['-listen', '127.0.0.1:0', ...options], { timeout: 3000 })
  assert.equal(result.status, 1, options.join(' '))
  if (reason) assert.match(result.stderr.toString(), reason)
}

async function start(options = args) {
  server = spawn(binary, ['-listen', '127.0.0.1:0', ...options])
  base = 'http://' + (await listener(server)) + '/v1/'
}
async function stop() {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const done = once(server, 'exit')
    server.kill()
    await done
  }
}

async function request(path, status, options = {}) {
  const response = await fetch(base + path, { signal: AbortSignal.timeout(3000), ...options })
  assert.equal(response.status, status, path)
  return response
}
const apply = (url, status = 201) => request('register', status, { method: 'POST', body: url })
const beat = (token, status) =>
  request('heartbeat', status, { method: 'POST', headers: { Authorization: 'Bearer ' + token } })

async function checkNodes(online = [], centers = [official, alias]) {
  const response = await request('nodes', 200, { headers: { Origin: 'http://127.0.0.1:38261' } })
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const nodes = [...centers, ...online].map((url, i) => ({
    url,
    name: new URL(url).host,
    official: i < centers.length,
  }))
  assert.deepEqual(await response.json(), { nodes })
}

try {
  await start([])
  assert.equal((await fetch(new URL('/ws', base))).status, 403)
  await request('nodes', 404)
  await apply(other, 404)
  await stop()
  rejected(['-registry', dir, '-alias', alias])
  rejected([...primary, '-alias', official])
  rejected([...primary, '-alias', 'ws://127.0.0.1/ws'])
  rejected([...primary, '-alias', 'wss://join.weavora.test:443/ws'])
  rejected([...args, '-alias', secure])
  await start(['-registry', dir, '-public', alias])
  await checkNodes([], [alias])
  await stop()
  await chmod(dir, 0o755)
  rejected(args)
  await chmod(dir, 0o700)
  await start()
  await checkNodes()
  assert.equal((await stat(join(dir, 'admin.sock'))).mode & 0o777, 0o600)
  rejected(args)
  await apply(official, 400)
  await apply(alias, 400)
  await apply('ws://127.0.0.1/ws', 400)
  await apply('x'.repeat(301), 400)
  await request('register', 403, { method: 'POST', body: other, headers: { Origin: 'https://example.org' } })
  const response = await apply(other)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  const { id, token } = await response.json()
  assert.match(id, /^[a-f0-9]{16}$/)
  assert.match(token, /^[a-f0-9]{64}$/)
  assert.equal((await stat(join(dir, 'nodes.json'))).mode & 0o777, 0o600)
  const stored = await readFile(join(dir, 'nodes.json'), 'utf8')
  assert.ok(!stored.includes(token))
  assert.equal(JSON.parse(stored)[0].token_sha256.length, 32)
  await apply(other, 429)
  await beat('0'.repeat(64), 403)
  await beat(token, 202)
  await checkNodes()
  assert.match(cli('list'), new RegExp(id + ' pending'))
  assert.ok(!cli('list').includes(token))
  await request('approve', 404, { method: 'POST', body: id })
  console.log('PASS opt-in directory, address validation, quota, private control and pending approval')
  await stop()

  rejected([...primary, '-alias', other], /conflicts with an existing registration/)
  await chmod(join(dir, 'nodes.json'), 0o644)
  rejected(args)
  await chmod(join(dir, 'nodes.json'), 0o600)
  await start()
  cli('approve', id)
  assert.match(cli('list'), new RegExp(id + ' offline'))
  await checkNodes()
  await beat(token, 204)
  await checkNodes([other])
  await apply(other, 409)
  assert.match(cli('list'), new RegExp(id + ' online'))
  await stop()
  rejected([...primary, '-alias', other], /conflicts with an existing registration/)
  await start()
  await checkNodes()
  await beat(token, 204)
  await checkNodes([other])
  const ipv6 = await (await apply(secure)).json()
  cli('approve', ipv6.id)
  await beat(ipv6.token, 204)
  await checkNodes([other, secure])
  cli('revoke', id)
  await checkNodes([secure])
  cli('revoke', ipv6.id)
  await checkNodes()
  await beat(token, 403)
  const pending = await (await apply(other)).json()
  cli('reject', pending.id)
  await beat(pending.token, 403)
  await stop()
  await start()
  await beat(token, 403)
  await beat(pending.token, 403)
  await checkNodes()
  console.log('PASS persistence, heartbeat after restart, duplicate, removal and rejection')
  await stop()

  // Seed approved registrations so the capacity test fits within the HTTP quota.
  const full = Array.from({ length: 63 }, (_, i) => ({
    id: i.toString(16).padStart(16, '0'),
    url: `ws://node-${i}.weavora.test/ws`,
    token_sha256: Array(32).fill(i),
    approved: true,
    applied: Math.floor(Date.now() / 1000),
  }))
  await writeFile(join(dir, 'nodes.json'), JSON.stringify(full), { mode: 0o600 })
  await start()
  const extra = await (await apply(other)).json()
  rejected(['-registry', dir, 'approve', extra.id], /public pool full/)
  assert.match(cli('list'), new RegExp(extra.id + ' pending'))
  await stop()
  await start(primary)
  cli('approve', extra.id)
  await stop()
  rejected(args, /directory limit of 65/)
  console.log('PASS optional official alias, WS/WSS coexistence and 65-entry directory limit')
} finally {
  await stop()
  await rm(dir, { recursive: true, force: true })
}
