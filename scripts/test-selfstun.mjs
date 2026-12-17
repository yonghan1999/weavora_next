// Called by TestBrowserGathering. Use two separate Chromium network
// processes and the Go listener. No production servers or interface addresses.
import { chromium } from 'playwright'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const url = readFileSync(0, 'utf8')
assert.match(url, /^stun:\[::1\]:\d+$/)
const listener = Number(url.split(':').at(-1))
const browsers = []
const peers = []
try {
  let previous
  for (let i = 0; i < 2; i++) {
    const browser = await chromium.launch({
      executablePath: process.env.CHROMIUM,
      args: [
        '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE [::1]',
      ],
    })
    browsers.push(browser)
    const page = await browser.newPage()
    peers.push(page)
    await page.route('http://127.0.0.1/', (r) =>
      r.fulfill({ body: '<!doctype html>', contentType: 'text/html' }),
    )
    await page.goto('http://127.0.0.1/')
    previous = await page.evaluate(
      async ({ url, previous, listener }) => {
        const pc = (window.pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' }))
        const channel = (window.channel = pc.createDataChannel('probe', { negotiated: true, id: 0 }))
        channel.onmessage = ({ data }) => {
          window.received = data
        }
        if (previous) await pc.setRemoteDescription(previous)
        pc.setConfiguration({ ...pc.getConfiguration(), iceServers: [{ urls: url }] })
        const ready = new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('No reflected IPv6 socket')), 4000)
          pc.onicecandidate = ({ candidate: c }) => {
            if (
              c?.candidate.includes(' ::1 ') &&
              c.type === 'srflx' &&
              c.protocol === 'udp' &&
              c.port !== listener
            ) {
              clearTimeout(timer)
              resolve()
            }
          }
        })
        await pc.setLocalDescription()
        await ready
        const { type, sdp } = pc.localDescription
        // Allow only the browser's reflected address through. Even native
        // loopback host candidates or mDNS names must not rescue the test.
        const lines = sdp
          .split('\r\n')
          .filter(
            (line) =>
              !line.startsWith('a=candidate:') || (line.includes(' ::1 ') && line.includes(' typ srflx')),
          )
          .map((line) => line.replace(/\s+(?:raddr|rport)\s+\S+/g, ''))
        return { type, sdp: lines.join('\r\n') }
      },
      { url, previous, listener },
    )
    assert.equal(previous.sdp.split('\r\n').filter((line) => line.startsWith('a=candidate:')).length, 1)
    assert.doesNotMatch(previous.sdp, /\.local\b/)
  }
  await peers[0].evaluate((answer) => pc.setRemoteDescription(answer), previous)
  for (const page of peers)
    await page.waitForFunction(() => channel.readyState === 'open', undefined, { timeout: 5000 })
  for (const [index, page] of peers.entries()) await page.evaluate((i) => channel.send(String(i)), index)
  for (const [index, page] of peers.entries()) {
    await page.waitForFunction((i) => window.received === String(1 - i), index, { timeout: 2000 })
    const result = await page.evaluate(async (listener) => {
      const stats = await pc.getStats()
      const pair = [...stats.values()].find(
        (s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded',
      )
      const remote = stats.get(pair?.remoteCandidateId)
      return (
        remote?.candidateType === 'srflx' &&
        remote.address === '::1' &&
        remote.port > 0 &&
        remote.port !== listener
      )
    }, listener)
    assert.equal(result, true, 'expected a working IPv6 pair on the reflected browser port')
  }
} finally {
  await Promise.all(browsers.map((browser) => browser.close()))
}
