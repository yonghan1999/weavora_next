import { once } from 'node:events'
import { createInterface } from 'node:readline'

// Rust's eprintln! may emit a line as several chunks, especially with musl.
export async function listener(child) {
  const lines = createInterface({ input: child.stderr })
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) })
    const address = line.match(/127\.0\.0\.1:\d+/)?.[0]
    if (!address) throw Error('Expected a loopback signal listener')
    return address
  } finally {
    lines.close()
  }
}
