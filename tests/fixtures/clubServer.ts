import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test as base, type Page, type Route } from '@playwright/test'
import { listener } from '../../server/check/listener.mjs'
import { simulateInternet } from './internetFixture'
import { testTurnUrl } from './turnConfig'

const center = 'wss://join.example.org/ws'
export const testPassword = 'Only for the loopback fixture 42!'

type Club = {
  center: string
  signal: string
  ticket: (service: string) => Promise<string>
  attach(page: Page, testIp?: string): Promise<void>
  restart(offline: () => Promise<void>): Promise<void>
  register(page: Page, email: string, name: string, remember?: boolean): Promise<void>
  submitRegistration(page: Page, email: string, name: string, remember?: boolean): Promise<void>
  code(email: string, purpose?: string): Promise<string>
}

export const test = base.extend<{ club: Club; guestTurn: boolean }>({
  guestTurn: [false, { option: true }],
  club: async ({ guestTurn }, use) => {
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
      if (guestTurn) env.WEAVORA_GUEST_TURN = '1'
    }
    const start = (address: string) =>
      spawn(binary, ['-listen', address, '-registry', registry, '-public', center], {
        cwd: home,
        env: { ...env, WEAVORA_ACCOUNT_TEST: '1' },
      })
    let child = start('127.0.0.1:0')
    const pending = new Set<Promise<void>>()
    let stopping = false
    async function stop() {
      // Sign-in starts the room and friend list requests concurrently.
      // Finish in-flight loopback fetches before shutting down the test center.
      stopping = true
      await Promise.allSettled(pending)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
    }
    try {
      const addr = await listener(child)
      const signal = 'ws://' + addr + '/ws'
      async function restart(offline: () => Promise<void>) {
        await stop()
        await offline()
        child = start(addr)
        if ((await listener(child)) !== addr) throw Error('Could not restore the local test center')
        stopping = false
      }
      const aliases = new Map<string, string>()
      const pages = new WeakSet<Page>()
      async function attach(page: Page, testIp?: string) {
        if (pages.has(page)) return
        pages.add(page)
        await page.addInitScript((center) => {
          if (!localStorage.getItem('weavora'))
            localStorage.setItem('weavora', JSON.stringify({ center, stun: '' }))
        }, testIp ?? center)
        await simulateInternet([page], signal, testIp ?? center, aliases)
        const origin = new URL(testIp ?? center).origin.replace(/^ws/, 'http')
        const prefix = testIp ? '/v1/ip-test/' : '/v1/'
        await page.route(origin + prefix + '**', (route) => {
          if (stopping || child.exitCode !== null || child.signalCode !== null)
            return route.abort('connectionrefused')
          const task = forward(route)
          pending.add(task)
          return task.finally(() => pending.delete(task))
        })
        async function forward(route: Route) {
          const request = route.request()
          const headers = request.headers()
          const path = new URL(request.url()).pathname.replace(prefix, '/v1/')
          // The loopback mail fixture only accepts loopback WS entrances.
          // Translate the test IP for the lease.
          let body = request.postData() ?? undefined
          // The local mailbox uses the regular schema. Keep the action and
          // remember flag intact. Only adapt the isolated credential field.
          if (testIp && ['/v1/account/register', '/v1/account/login', '/v1/account/reset'].includes(path)) {
            const { testCredential, ...data } = request.postDataJSON()
            expect(data).not.toHaveProperty('password')
            expect(testCredential).toMatch(/^[a-f0-9]{64}$/)
            body = JSON.stringify({ ...data, password: testCredential })
          }
          if (testIp && path === '/v1/rooms/publish') {
            const data = request.postDataJSON()
            expect(data.invite.startsWith(testIp + '#')).toBe(true)
            body = JSON.stringify({ ...data, invite: signal + data.invite.slice(testIp.length) })
          }
          const response = await fetch('http://' + addr + path, {
            method: request.method(),
            body,
            headers: {
              'Content-Type': 'application/json',
              ...(headers.authorization && { Authorization: headers.authorization }),
            },
            redirect: 'error',
          })
          let payload = Buffer.from(await response.arrayBuffer())
          if (testIp && (path === '/v1/rooms/claim' || path === '/v1/rooms/follow') && response.ok) {
            const data = JSON.parse(payload.toString())
            if (data.invite?.startsWith(signal + '#')) {
              data.invite = testIp + data.invite.slice(signal.length)
              payload = Buffer.from(JSON.stringify(data))
            }
          }
          await route.fulfill({
            status: response.status,
            body: payload,
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store',
            },
          })
        }
      }
      async function code(email: string, purpose = 'register') {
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
      async function submitRegistration(page: Page, email: string, name: string, remember = false) {
        await page.getByRole('button', { name: '注册账号', exact: true }).click()
        await page.getByLabel('邮箱', { exact: true }).fill(email)
        await page.getByLabel('密码', { exact: true }).fill(testPassword)
        await page.getByLabel('确认密码', { exact: true }).fill(testPassword)
        await page.getByRole('button', { name: '获取验证码' }).click()
        await expect(page.getByRole('button', { name: /秒后重发/ })).toBeVisible()
        await page.getByLabel('邮箱验证码').fill(await code(email))
        await page.getByLabel('昵称（可选）').fill(name)
        if (remember) await page.getByRole('checkbox', { name: /保持登录/ }).check()
        await page.getByRole('button', { name: '注册并登录' }).click()
      }
      async function register(page: Page, email: string, name: string, remember = false) {
        await attach(page)
        await page.goto('/')
        await submitRegistration(page, email, name, remember)
        await expect(page.getByRole('button', { name: '好友', exact: true })).toBeVisible()
      }
      // Network-only scenarios still use the real email and ticket endpoints.
      const post = async (action: string, body: object, token?: string) => {
        const response = await fetch('http://' + addr + '/v1/account/' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
          body: JSON.stringify(body),
        })
        if (!response.ok) throw Error('Account fixture: ' + action + ' ' + response.status)
        return response.json()
      }
      let login: Promise<string> | undefined
      async function authenticate() {
        const email = 'network@example.test'
        await post('code', { email, purpose: 'register' })
        return (
          await post('register', { email, code: await code(email), password: testPassword, name: 'Network' })
        ).token
      }
      async function ticket(service: string) {
        return (await post('ticket', { service }, await (login ??= authenticate()))).ticket
      }
      await use({ center, signal, attach, register, submitRegistration, code, restart, ticket })
    } finally {
      await stop()
      await rm(home, { recursive: true, force: true })
    }
  },
})
