import type { Page } from '@playwright/test'

// Only signed descriptions see a public alias. Native WebRTC only gets the
// original local candidates, and all WebSockets use the loopback fixture.
export async function simulateInternet(
  pages: Page[],
  signal: string,
  onlineNode: string,
  originals = new Map<string, string>(),
) {
  for (const page of pages) {
    await page.exposeFunction('candidateForTest', (alias: string, native?: string) => {
      if (native) originals.set(alias, native)
      const line = originals.get(alias)
      if (!line) throw Error('Unknown test candidate')
      return line
    })
    await page.addInitScript(
      ({ signal, node }) => {
        const { candidateForTest } = window as unknown as {
          candidateForTest(alias: string, native?: string): Promise<string>
        }
        window.WebSocket = class extends WebSocket {
          constructor(url: string | URL) {
            if (String(url) !== node) throw Error('Unexpected signaling endpoint')
            super(signal)
          }
        }
        window.RTCPeerConnection = class extends RTCPeerConnection {
          get localDescription() {
            const native = super.localDescription
            if (!native) return null
            const sdp = native.sdp.replace(/^a=candidate:.*$/gm, (line) => {
              const fields = line.split(/\s+/)
              if (fields[2].toLowerCase() !== 'udp' || fields[7] !== 'host') return line
              fields[4] = '8.8.8.8'
              const alias = fields.join(' ')
              void candidateForTest(alias, line)
              return alias
            })
            return new RTCSessionDescription({ type: native.type, sdp })
          }
          async setRemoteDescription(description: RTCSessionDescriptionInit) {
            const lines = await Promise.all(
              description
                .sdp!.split('\r\n')
                .map((line) => (line.startsWith('a=candidate:') ? candidateForTest(line) : line)),
            )
            await super.setRemoteDescription({ type: description.type, sdp: lines.join('\r\n') })
          }
          async addIceCandidate() {
            throw Error('No additional candidates in this IPv4 fixture')
          }
        }
      },
      { signal, node: onlineNode },
    )
  }
}
