// Node 24+, Linux local process. No DNS lookups or Internet connections.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listener } from './listener.mjs'

if (process.argv.length !== 3) throw Error('Usage: node registry.mjs /path/to/weavora-signald')
const binary = resolve(process.argv[2])
const dir = await mkdtemp(join(tmpdir(), 'wv-registry-'))
const official = 'wss://101.42.1.164/ws'
const other = 'wss://node.weavora.test:8443/ws'
const args = ['-registry', dir, '-public', official]
const cli = (...op) => execFileSync(binary, ['-registry', dir, ...op], { encoding: 'utf8', timeout: 5000 })
let server, base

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

async function checkNodes(online = false) {
  const response = await request('nodes', 200, { headers: { Origin: 'http://127.0.0.1:38261' } })
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const nodes = [{ url: official, name: new URL(official).host, official: true }]
  if (online) nodes.push({ url: other, name: new URL(other).host, official: false })
  assert.deepEqual(await response.json(), { nodes })
}

try {
  await start([])
  await request('nodes', 404)
  await apply(other, 404)
  await stop()
  await chmod(dir, 0o755)
  assert.equal(spawnSync(binary, args, { timeout: 3000 }).status, 1)
  await chmod(dir, 0o700)
  await start()
  await checkNodes()
  assert.equal((await stat(join(dir, 'admin.sock'))).mode & 0o777, 0o600)
  assert.equal(spawnSync(binary, args, { timeout: 3000 }).status, 1)
  await apply(official, 400)
  await apply('wss://127.0.0.1/ws', 400)
  await apply('ws://other.example/ws', 400)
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

  await chmod(join(dir, 'nodes.json'), 0o644)
  assert.equal(spawnSync(binary, args, { timeout: 3000 }).status, 1)
  await chmod(join(dir, 'nodes.json'), 0o600)
  await start()
  cli('approve', id)
  assert.match(cli('list'), new RegExp(id + ' offline'))
  await checkNodes()
  await beat(token, 204)
  await checkNodes(true)
  await apply(other, 409)
  assert.match(cli('list'), new RegExp(id + ' online'))
  await stop()
  await start()
  await checkNodes()
  await beat(token, 204)
  await checkNodes(true)
  cli('revoke', id)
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
} finally {
  await stop()
  await rm(dir, { recursive: true, force: true })
}
