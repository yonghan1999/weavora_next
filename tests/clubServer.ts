import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test as base, type Page } from '@playwright/test'
import { listener } from '../server/check/listener.mjs'
import { simulateInternet } from './internetFixture'
import { testTurnUrl } from './turnConfig'

const center = 'wss://join.example.org/ws'
type Club = {
  attach(page: Page): Promise<void>
  restart(offline: () => Promise<void>): Promise<void>
  login(page: Page, email: string, name: string, remember?: boolean): Promise<void>
  code(email: string, purpose?: string): Promise<string>
}

export const test = base.extend<{ club: Club }>({
  club: async ({}, use) => {
    const binary = resolve(process.env.WEAVORA_SIGNAL_BIN || 'server/target/debug/weavora-signald')
    test.skip(!existsSync(binary), 'Build the central server with cargo first')
    const home = await mkdtemp(join(tmpdir(), 'weavora-club-'))
    const registry = join(home, 'registry')
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('WEAVORA_') && key !== 'CREDENTIALS_DIRECTORY',
      ),
    )
    const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && process.env.WEAVORA_TEST_TURN_SECRET) {
      env.WEAVORA_TURN_URLS = testTurnUrl(port)
      env.WEAVORA_TURN_SECRET = process.env.WEAVORA_TEST_TURN_SECRET
    }
    const start = (address: string) =>
      spawn(binary, ['-listen', address, '-registry', registry, '-public', center], {
        cwd: home,
        env: { ...env, WEAVORA_ACCOUNT_TEST: '1' },
      })
    let child = start('127.0.0.1:0')
    async function stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
    }
    try {
      const addr = await listener(child)
      async function restart(offline: () => Promise<void>) {
        await stop()
        await offline()
        child = start(addr)
        if ((await listener(child)) !== addr) throw Error('Could not restore the local test center')
      }
      const aliases = new Map<string, string>()
      const pages = new WeakSet<Page>()
      async function attach(page: Page) {
        if (pages.has(page)) return
        pages.add(page)
        await page.addInitScript((center) => {
          if (!localStorage.getItem('weavora'))
            localStorage.setItem('weavora', JSON.stringify({ center, stun: '' }))
        }, center)
        await simulateInternet([page], 'ws://' + addr + '/ws', center, aliases)
        await page.route('https://join.example.org/v1/**', async (route) => {
          if (child.exitCode !== null || child.signalCode !== null) return route.abort('connectionrefused')
          const request = route.request()
          const headers = request.headers()
          const url = new URL(request.url())
          const response = await fetch('http://' + addr + url.pathname, {
            method: request.method(),
            body: request.postData() ?? undefined,
            headers: {
              'Content-Type': 'application/json',
              ...(headers.authorization && { Authorization: headers.authorization }),
            },
            redirect: 'error',
          })
          await route.fulfill({
            status: response.status,
            body: Buffer.from(await response.arrayBuffer()),
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store',
            },
          })
        })
      }
      async function code(email: string, purpose = 'login') {
        let otp = ''
        await expect
          .poll(async () => {
            const log = await readFile(join(registry, 'test-mail.jsonl'), 'utf8').catch(() => '')
            for (const line of log.trim().split('\n')) {
              if (!line) continue
              const msg = JSON.parse(line)
              if (msg.email === email && msg.purpose === purpose) otp = msg.code
            }
            return otp.length === 6
          })
          .toBe(true)
        return otp
      }
      async function login(page: Page, email: string, name: string, remember = false) {
        await attach(page)
        await page.goto('/')
        await page.getByRole('button', { name: '邮箱登录', exact: true }).first().click()
        await page.getByLabel('邮箱地址').fill(email)
        await page.getByRole('button', { name: '获取验证码' }).click()
        await expect(page.getByRole('button', { name: /秒后重发/ })).toBeVisible()
        await page.getByLabel('邮箱验证码').fill(await code(email))
        await page.getByLabel('首次使用的昵称').fill(name)
        if (remember) await page.getByRole('checkbox', { name: /保持登录/ }).check()
        await page.getByRole('button', { name: '登录并进入大厅' }).click()
        await expect(page.getByRole('button', { name: '好友', exact: true })).toBeVisible()
      }
      await use({ attach, login, code, restart })
    } finally {
      await stop()
      await rm(home, { recursive: true, force: true })
    }
  },
})
