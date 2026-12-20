// Node 24+, isolated loopback test of the central /numbers protocol.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter, on, once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listener } from './listener.mjs'

if (process.argv.length !== 3) throw Error('Usage: node numbers.mjs /path/to/weavora-signald')
const url = 'ws://101.42.1.164/ws'
const alias = 'wss://join.weavora.test/ws'
const directory = await mkdtemp(join(tmpdir(), 'weavora-numbers-'))
const child = spawn(
  resolve(process.argv[2]),
  ['-listen', '127.0.0.1:0', '-registry', directory, '-public', url, '-alias', alias],
  { env: { ...process.env, WEAVORA_ACCOUNT_TEST: '1' } },
)
const exit = once(child, 'exit')
const sockets = new Set()
let endpoint, token
async function post(action, body) {
  const res = await fetch(endpoint.replace('ws:', 'http:').replace('/numbers', '/v1/account/' + action), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  })
  assert.equal(res.status, 200)
  return res.json()
}
let count = 0

async function publicKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey'])
  return Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url')
}

async function connect(first) {
  const ws = new WebSocket(endpoint)
  sockets.add(ws)
  count++
  const events = new EventEmitter()
  const queue = on(events, 'message')
  ws.onmessage = ({ data }) => events.emit('message', JSON.parse(data))
  ws.onclose = () => {
    sockets.delete(ws)
    events.emit('message', null)
  }
  const send = (frame) => ws.send(JSON.stringify(frame))
  await once(ws, 'open', { signal: AbortSignal.timeout(4000) })
  ws.send((await post('ticket', { service: 'numbers' })).ticket)
  send(first)
  return {
    send,
    close: () => ws.close(),
    async read(type, timeoutMs = 4000) {
      let timer
      try {
        const {
          value: [message],
        } = await Promise.race([
          queue.next(),
          new Promise((_, fail) => {
            timer = setTimeout(() => fail(Error('Timeout waiting for ' + (type || 'close'))), timeoutMs)
          }),
        ])
        if (type) assert.equal(message?.type, type)
        else assert.equal(message, null)
        return message
      } finally {
        clearTimeout(timer)
      }
    },
    async error(reason, timeoutMs) {
      assert.deepEqual(await this.read('error', timeoutMs), { type: 'error', reason })
      await this.read()
    },
  }
}

async function host(urlOverride = url) {
  const key = await publicKey()
  const socket = await connect({ type: 'publish', url: urlOverride, key })
  const { number } = await socket.read('published')
  assert.match(number, /^[1-9]\d{8}$/)
  return { ...socket, number, key, url: urlOverride }
}

async function visitor(owner) {
  const key = await publicKey()
  const socket = await connect({ type: 'request', number: owner.number, key })
  const pending = await socket.read('waiting')
  const { id } = pending
  assert.match(id, /^[0-9a-f]{32}$/)
  assert.deepEqual(pending, { type: 'waiting', key: owner.key, url: owner.url, id })
  assert.deepEqual(await owner.read('request'), { type: 'request', key, id })
  return { ...socket, id }
}

async function approve(addr, third) {
  const api = 'http://' + addr + '/v1/'
  const registered = await fetch(api + 'register', { method: 'POST', body: third })
  assert.equal(registered.status, 201)
  const { id, token } = await registered.json()
  const admin = (action) => execFileSync(resolve(process.argv[2]), ['-registry', directory, action, id])
  admin('approve')
  const heartbeat = await fetch(api + 'heartbeat', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(heartbeat.status, 204)
  return () => admin('revoke')
}

async function timers(addr) {
  const third = 'wss://timer.weavora.test/ws'
  const started = performance.now()
  const revoke = await approve(addr, third)
  const owner = await host(third)
  const requested = performance.now()
  const a = await visitor(owner)
  await a.error('timeout', 65_000)
  assert.ok(performance.now() - requested >= 59_900)
  assert.deepEqual(await owner.read('left'), { type: 'left', id: a.id })
  const b = await visitor(owner)
  await Promise.all([b.error('offline', 47_000), owner.error('offline', 47_000)])
  assert.ok(performance.now() - started >= 89_900)
  revoke()
  console.log('PASS real 60 second guest timeout and 90 second missed node heartbeat')
}

async function quick(addr) {
  const key = await publicKey()
  const lookup = (number) => ({ type: 'request', key, number })
  const publish = { type: 'publish', url, key }
  // Sharing an official hostname does not authorize another scheme or port.
  const third = 'ws://join.weavora.test/ws'
  await (await connect({ ...publish, url: third })).error('offline')
  await (await connect({ ...publish, url: 'wss://join.weavora.test:8443/ws' })).error('offline')
  await (await connect({ ...publish, key: 'not-a-key' })).error('invalid')
  await (await connect({ ...publish, password: 'forbidden' })).error('invalid')
  await (await connect(lookup('012345678'))).error('invalid')
  await (await connect(lookup('123456789'))).error('expired')

  const owner = await host()
  const other = await host(alias)
  assert.notEqual(owner.number, other.number)
  const a = await visitor(owner)
  const b = await visitor(owner)
  const c = await visitor(owner)
  const d = await visitor(owner)
  await (await connect(lookup(owner.number))).error('busy')
  c.close()
  assert.deepEqual(await owner.read('left'), { type: 'left', id: c.id })
  const e = await visitor(owner)
  const approval = { type: 'accept', id: a.id, data: 'A'.repeat(67) }
  other.send({ ...approval, data: 'B'.repeat(67) })
  owner.send(approval)
  owner.send({ ...approval, data: 'C'.repeat(67) })
  assert.deepEqual(await a.read('accept'), approval)
  await a.read()
  const denial = { type: 'reject', id: b.id }
  owner.send(denial)
  assert.deepEqual(await b.read('reject'), denial)
  await b.read()
  console.log('PASS number format, node trust, approval, refusal, cancellation and capacity')

  owner.close()
  await d.error('expired')
  await e.error('expired')
  await (await connect(lookup(owner.number))).error('expired')
  const f = await visitor(other)
  f.send({ type: 'accept', id: f.id, data: 'self-approval' })
  await f.error('invalid')
  assert.deepEqual(await other.read('left'), { type: 'left', id: f.id })
  const g = await visitor(other)
  other.send({ type: 'accept', id: g.id, data: 'x'.repeat(512) })
  await other.error('invalid')
  await g.error('expired')
  // A node can be revoked between the guest's lookup and the host's decision.
  const revoke = await approve(addr, third)
  const active = await host(third)
  const pending = await visitor(active)
  revoke()
  // A new application for exactly the same URL cannot inherit the old lease.
  const revokeReplacement = await approve(addr, third)
  active.send({ ...approval, id: pending.id })
  await active.error('offline')
  await pending.error('offline')
  revokeReplacement()
  await (await connect({ ...publish, url: third })).error('offline')
  console.log('PASS node revoked while awaiting host approval')

  while (count < 20) await (await connect(lookup(owner.number))).error('expired')
  await (await connect(lookup(owner.number))).error('busy')
  console.log('PASS revocation, host-only decisions, malformed envelopes and per-source request limit')
}

try {
  const addr = await listener(child)
  endpoint = 'ws://' + addr + '/numbers'
  const email = 'numbers@example.test'
  await post('code', { email, purpose: 'register' })
  const { code } = JSON.parse((await readFile(join(directory, 'test-mail.jsonl'), 'utf8')).trim())
  token = (await post('register', { email, code, password: crypto.randomUUID(), name: 'Numbers' })).token
  if (process.env.WEAVORA_NUMBER_TIMERS === '1') await timers(addr)
  else await quick(addr)
} finally {
  for (const ws of sockets) ws.close()
  child.kill('SIGTERM')
  await exit
  await rm(directory, { recursive: true, force: true })
}
