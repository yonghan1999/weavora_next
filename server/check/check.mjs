// Node 24+, no packages. Run with a local executable path, never a URL.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter, once, on } from 'node:events'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

if (process.argv.length !== 3) throw Error('Usage: node check.mjs /path/to/signald')
const loopback = '127.0.0.1'
const probe = createServer().listen(0, loopback)
await once(probe, 'listening')
const addr = loopback + ':' + probe.address().port
await new Promise((done) => probe.close(done))
const child = spawn(resolve(process.argv[2]), ['-listen', addr], {
  env: { ...process.env, WEAVORA_PROTOCOL_TEST: '1' },
  stdio: 'inherit',
})
const exit = once(child, 'exit')
const clients = new Set()
let opened = 0

async function timed(promise, label) {
  let timer
  try {
    const timeout = new Promise((_, fail) => {
      timer = setTimeout(() => fail(Error('Timeout: ' + label)), 4000)
    })
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function start() {
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const response = await fetch('http://' + addr + '/healthz', {
      signal: AbortSignal.timeout(1000),
      redirect: 'error',
    }).catch(() => null)
    if (!response) {
      await sleep(25)
      continue
    }
    assert.equal(response.status, 204)
    return
  }
  throw Error('Server failed to start')
}

async function connect(accept = true) {
  const ws = new WebSocket('ws://' + addr + '/ws')
  clients.add(ws)
  const events = new EventEmitter()
  const incoming = on(events, 'in')
  ws.onmessage = (e) => events.emit('in', e.data)
  ws.onclose = () => {
    clients.delete(ws)
    events.emit('in', null)
  }
  const ok = await timed(
    new Promise((done) => {
      ws.onopen = () => done(true)
      ws.onerror = () => done(false)
    }),
    'upgrade',
  )
  assert.equal(ok, accept, 'WebSocket admission #' + (opened + 1))
  if (!accept) return
  opened++
  return {
    send: (data) => ws.send(JSON.stringify(data)),
    raw: (data) => ws.send(data),
    close: () => ws.close(),
    async read(type) {
      const {
        value: [line],
      } = await timed(incoming.next(), type ?? 'server close')
      if (!type) {
        assert.ok(line === null, 'Expected server close')
        return
      }
      assert.equal(typeof line, 'string', 'Expected message: ' + type)
      const message = JSON.parse(line)
      assert.equal(message.type, type)
      if (type === 'error') assert.ok(message.message)
      return message
    },
  }
}

async function request(input, expected = 'error') {
  const socket = await connect()
  socket.send(input)
  const reply = await socket.read(expected)
  if (expected === 'error') await socket.read()
  return [socket, reply]
}

const room = 'ABCD1234EFGH'
const join = { type: 'join', room }
const create = { type: 'create', room }
const signal = (data, id) => ({ type: 'signal', data, id })
async function guest(host) {
  const [socket, joined] = await request(join, 'joined')
  assert.equal(joined.room, room)
  assert.ok(joined.id && !joined.owner)
  assert.equal((await host.read('peer')).id, joined.id)
  return Object.assign(socket, { id: joined.id })
}

async function check() {
  await start()
  const [host, created] = await request(create, 'created')
  assert.ok(created.room === room && created.owner?.length >= 22)
  await request({ ...create, owner: 'wrong' })
  const [other, auto] = await request({ type: 'create' }, 'created')
  assert.match(auto.room, /^[A-Z0-9]{6,12}$/)
  assert.notEqual(auto.room, room)
  const a = await guest(host),
    b = await guest(host)
  assert.notEqual(a.id, b.id)
  a.send(signal('incorrect', b.id))
  a.send({ ...signal('valid', a.id), owner: 'ignored' })
  const fromA = await host.read('signal')
  assert.ok(fromA.data === 'valid' && fromA.id === a.id && !fromA.owner)
  other.send(signal('crossroom', a.id))
  other.send({ type: 'invalid' })
  await other.read()
  host.send(signal('reply', a.id))
  const reply = await a.read('signal')
  assert.ok(reply.data === 'reply' && reply.id === a.id)
  host.send(signal('second', b.id))
  assert.equal((await b.read('signal')).data, 'second')
  b.close()
  assert.equal((await host.read('left')).id, b.id)
  console.log('PASS health, room creation, peer identity, isolated bidirectional signaling, departure')

  const resume = { ...create, owner: created.owner }
  const [replacement, resumed] = await request(resume, 'created')
  assert.ok(resumed.owner === created.owner)
  await host.read()
  await a.read()
  const previousGuest = await guest(replacement)
  replacement.close()
  await previousGuest.read() // host detach is complete before checking reservation
  await request(join)
  await request(create)
  const [owner, recovered] = await request(resume, 'created')
  assert.ok(recovered.owner === created.owner)
  console.log('PASS owner replacement, disconnect cleanup, room reservation, recovery')

  await request({ type: 'create', room: '../foo' })
  await request({ type: 'join', room: 'NONEXISTENT' })
  await request({ type: 'chat', room })
  for (const invalid of [
    new Uint8Array([1]),
    '{',
    JSON.stringify({ ...create, data: 'X'.repeat(128 << 10) }),
  ]) {
    const socket = await connect()
    socket.raw(invalid)
    await socket.read()
  }
  console.log('PASS invalid requests, binary, malformed JSON, oversized frame')

  const peers = []
  for (let i = 0; i < 16; i++) peers.push(await guest(owner))
  await request(join)
  for (const invalid of [
    signal(''),
    signal('unsafe!'),
    signal('valid', 'x'.repeat(65)),
    signal('a'.repeat(100001)),
  ]) {
    const socket = peers.pop()
    socket.send(invalid)
    await socket.read()
    assert.equal((await owner.read('left')).id, socket.id)
  }
  for (const sizes of [Array(100).fill(1), [100000, 100000, 100000, 100000, 100000, 24288]]) {
    const socket = peers.pop()
    for (const n of sizes) {
      const data = 'x'.repeat(n)
      socket.send(signal(data))
      const r = await owner.read('signal')
      assert.ok(r.id === socket.id && r.data === data)
    }
    socket.send(signal('x'))
    await socket.read()
    assert.equal((await owner.read('left')).id, socket.id)
  }
  console.log('PASS 16-guest cap, signal format, message count, data size and byte limits')
  while (opened < 60) await connect()
  await connect(false)
  assert.equal((await fetch('http://' + addr + '/healthz')).status, 204)
  console.log('PASS per-IP cap at 60 upgrades, continued health')
}

try {
  await check()
} finally {
  for (const ws of clients) ws.close()
  child.kill('SIGTERM')
  const force = setTimeout(() => child.kill('SIGKILL'), 2000)
  try {
    await exit
  } finally {
    clearTimeout(force)
  }
}
