// Linux loopback lifecycle check. Run separately from the quick protocol tests.
// A raw upgraded socket lets us withhold automatic pong replies.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { listener } from './listener.mjs'
import { get } from 'node:http'
import { resolve } from 'node:path'

const [binary] = process.argv.slice(2)
if (!binary) throw Error('Usage: node check/lifecycle.mjs /path/to/weavora-signald')
const host = '127.0.0.1'
const server = spawn(resolve(binary), ['-listen', host + ':0'], {
  env: { ...process.env, WEAVORA_PROTOCOL_TEST: '1' },
})
const exit = once(server, 'exit')
const sockets = new Set()
let port
let count = 0

function upgrade(expected = 101) {
  return new Promise((done, fail) => {
    const req = get({
      host,
      port,
      path: '/ws',
      agent: false,
      localAddress: '127.0.0.' + (1 + (count++ % 16)),
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      },
    })
    req.setTimeout(5000, () => req.destroy(new Error('upgrade timed out')))
    req.on('error', fail)
    req.on('response', (res) => {
      res.resume()
      if (res.statusCode !== expected) fail(Error('HTTP ' + res.statusCode))
      else done()
    })
    req.on('upgrade', (res, socket) => {
      sockets.add(socket)
      socket.setTimeout(55000, () => socket.destroy(Error('idle socket not closed')))
      socket.on('close', () => sockets.delete(socket))
      if (res.statusCode !== expected) fail(Error('HTTP ' + res.statusCode))
      else done(socket)
    })
  })
}

try {
  port = Number((await listener(server)).split(':')[1])
  const started = Date.now()
  const silent = await upgrade()
  const closed = once(silent, 'close')
  const frames = []
  silent.on('data', (data) => frames.push(data))
  const create = Buffer.from(JSON.stringify({ type: 'create' }))
  const mask = randomBytes(4)
  for (let i = 0; i < create.length; i++) create[i] ^= mask[i % 4]
  silent.write(Buffer.concat([Buffer.from([0x81, create.length | 0x80]), mask, create]))

  for (let remaining = 511; remaining > 0; remaining -= 32) {
    const batch = await Promise.all(Array.from({ length: Math.min(remaining, 32) }, () => upgrade()))
    for (const socket of batch) socket.resume()
  }
  assert.equal(sockets.size, 512)
  await upgrade(429)
  console.log('PASS 512 WebSockets accepted, next refused')
  await Promise.all(
    Array.from(sockets)
      .filter((s) => s !== silent)
      .map((s) => once(s, 'close')),
  )
  assert.equal(sockets.size, 1)
  ;(await upgrade()).destroy()
  console.log('PASS silent registrations expire and capacity recovers')
  await closed
  const elapsed = Date.now() - started
  const received = Buffer.concat(frames)
  assert.ok(received.includes('"type":"created"'))
  assert.ok(received.includes(Buffer.from([0x89, 0])))
  assert.ok(elapsed >= 44000 && elapsed <= 55000)
  console.log('PASS unanswered heartbeat expires after ' + Math.round(elapsed / 1000) + 's')
} finally {
  for (const socket of sockets) socket.destroy()
  server.kill()
  await exit
}
