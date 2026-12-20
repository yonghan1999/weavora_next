import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { test as base } from '@playwright/test'

// The same browser suite can exercise the standalone Go or Rust service.
// Read whole lines, since a single eprintln! can span several stderr chunks.
export const test = base.extend<{ signald: { url: string; stop(): Promise<void> } }>({
  signald: async ({}, use, info) => {
    mkdirSync(info.outputDir, { recursive: true })
    const binary =
      process.env.WEAVORA_SIGNAL_BIN ||
      info.outputPath(process.platform === 'win32' ? 'signald.exe' : 'signald')
    if (!process.env.WEAVORA_SIGNAL_BIN) execFileSync('go', ['build', '-o', binary, './cmd/signald'])
    const server = spawn(binary, ['-listen', '127.0.0.1:0'], {
      env: { ...process.env, WEAVORA_PROTOCOL_TEST: '1' },
    })
    const stop = async () => {
      if (!server.pid || server.exitCode !== null || server.signalCode !== null || server.killed) return
      const exited = once(server, 'exit')
      server.kill()
      await exited
    }
    const logs = createInterface({ input: server.stderr })
    try {
      const url = await new Promise<string>((resolve, reject) => {
        server.once('error', reject)
        server.once('exit', () => reject(Error('Signaling server exited before listening')))
        logs.on('line', (line) => {
          const address = line.match(/127\.0\.0\.1:\d+/)?.[0]
          if (address) resolve('ws://' + address + '/ws')
        })
      })
      await use({ url, stop })
    } finally {
      logs.close()
      await stop()
    }
  },
})
