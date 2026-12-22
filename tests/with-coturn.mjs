// Run from the repository root after building the center. The optional
// WEAVORA_TEST_COTURN_BIN selects a locally installed coturn executable.
//     node tests/with-coturn.mjs tests/rtc/rtc-club.spec.ts tests/rtc/rtc-turn.spec.ts
// Omit test selectors to run the full Playwright suite with TURN enabled.
// WEAVORA_TEST_TURN_TRANSPORT selects udp (default), tcp or tls. The TLS
// profile uses Linux openssl and certutil, with a fresh temporary NSS DB.
//     WEAVORA_TEST_TURN_TRANSPORT=tls node tests/with-coturn.mjs -g center-issued
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:net'
import { connect } from 'node:tls'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The general browser fixture skips account tests when the Rust binary
// is absent. A dedicated TURN run must exercise real credential issuance.
const signalBinary = process.env.WEAVORA_SIGNAL_BIN || resolve('server/target/debug/weavora-signald')
await access(signalBinary, constants.X_OK)
const host = '127.0.0.1'
const transport = process.env.WEAVORA_TEST_TURN_TRANSPORT || 'udp'
if (!['udp', 'tcp', 'tls'].includes(transport)) throw Error('Unknown local TURN transport')
const udp = transport === 'udp'
const tls = transport === 'tls'
const socket = udp ? createSocket('udp4') : createServer()
if (udp) socket.bind(0, host)
else socket.listen(0, host)
await once(socket, 'listening')
const port = socket.address().port
socket.close()
await once(socket, 'close')

const dir = await mkdtemp(join(tmpdir(), 'weavora-turn-'))
const config = join(dir, 'local.conf')
const secret = randomBytes(32).toString('hex')
async function localBrowserCertificate() {
  // A new root and browser home for this child process only. Never touch
  // the machine-wide trust store or weaken Chromium's certificate checks.
  const home = join(dir, 'home')
  const database = join(home, '.pki', 'nssdb')
  await mkdir(database, { recursive: true })
  const env = {
    HOME: home,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CONFIG_HOME: join(home, '.config'),
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright'),
  }
  const run = (bin, args) =>
    execFileSync(bin, args, { cwd: dir, stdio: 'ignore', env: { ...process.env, ...env } })
  const req = ['req', '-newkey', 'rsa:2048', '-nodes', '-sha256']
  run('openssl', [
    ...req,
    '-x509',
    '-days',
    '1',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-subj',
    '/CN=Temporary Weavora Test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ])
  run('openssl', [...req, '-keyout', 'relay.key', '-out', 'relay.csr', '-subj', '/CN=127.0.0.1'])
  await writeFile(
    join(dir, 'relay.ext'),
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '',
    ].join('\n'),
  )
  run('openssl', [
    'x509',
    '-req',
    '-days',
    '1',
    '-sha256',
    '-in',
    'relay.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'relay.pem',
    '-extfile',
    'relay.ext',
  ])
  run('certutil', ['-N', '-d', 'sql:' + database, '--empty-password'])
  run('certutil', [
    '-A',
    '-d',
    'sql:' + database,
    '-n',
    'Temporary Weavora Test CA',
    '-t',
    'C,,',
    '-i',
    'ca.pem',
  ])
  return env
}

let child
let runner
let aborted = false
const abort = () => {
  aborted = true
  runner?.kill()
  child?.kill()
}
process.once('SIGINT', abort)
process.once('SIGTERM', abort)
try {
  const browser = tls ? await localBrowserCertificate() : {}
  await writeFile(
    config,
    [
      'listening-ip=' + host,
      'relay-ip=' + host,
      (tls ? 'tls-listening-port=' : 'listening-port=') + port,
      'allowed-peer-ip=' + host,
      'denied-peer-ip=0.0.0.0-255.255.255.255',
      'allow-loopback-peers',
      'no-multicast-peers',
      'no-tcp-relay',
      // Only the browser-to-coturn hop changes. Relayed ICE candidates
      // still use UDP between the two allocations, both on loopback.
      udp ? 'no-tcp' : 'no-udp',
      ...(tls
        ? [
            'no-tcp',
            'cert=' + join(dir, 'relay.pem'),
            'pkey=' + join(dir, 'relay.key'),
            'no-tlsv1',
            'no-tlsv1_1',
          ]
        : ['no-tls']),
      'no-dtls',
      'no-cli',
      'realm=rtc.invalid',
      'relay-threads=1',
      'use-auth-secret',
      'static-auth-secret=' + secret,
      // The lifetime test observes at least one genuine allocation refresh.
      'max-allocate-lifetime=30',
      'pidfile=' + join(dir, 'local.pid'),
      'userdb=' + join(dir, 'local.db'),
      'log-file=stdout',
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  child = spawn(process.env.WEAVORA_TEST_COTURN_BIN || 'turnserver', ['-c', config], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.WEAVORA_TEST_COTURN_LIB || process.env.LD_LIBRARY_PATH,
    },
  })
  await once(child, 'spawn')
  await delay(1000)
  if (aborted || child.exitCode !== null || child.signalCode !== null)
    throw Error('Local coturn could not start')
  if (tls) {
    const proof = connect({ host, port, ca: await readFile(join(dir, 'ca.pem')) })
    proof.setTimeout(5000, () => proof.destroy(Error('Local TLS check timed out')))
    try {
      await once(proof, 'secureConnect')
    } finally {
      proof.destroy()
    }
  }
  runner = spawn(
    process.execPath,
    [resolve('node_modules/@playwright/test/cli.js'), 'test', ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        ...browser,
        WEAVORA_SIGNAL_BIN: signalBinary,
        WEAVORA_TEST_TURN_PORT: String(port),
        WEAVORA_TEST_TURN_SECRET: secret,
        WEAVORA_TEST_TURN_REFRESH: '1',
      },
    },
  )
  const [code] = await once(runner, 'exit')
  if (aborted || child.exitCode !== null || child.signalCode !== null)
    throw Error('Local coturn stopped before the tests finished')
  process.exitCode = code ?? 1
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, 'exit')
    child.kill()
    await stopped
  }
  await rm(dir, { recursive: true, force: true })
}
