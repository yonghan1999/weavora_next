import { emailService } from './emailService.mjs'
import type { Page } from '@playwright/test'

// Keep room, media and desktop tests offline. Only the account HTTP service
// is mocked; the page must still sign in through the normal email form.
// account.spec.ts and ip-test-mode.spec.ts exercise the real loopback center.
export async function signIntoLobby(page: Page, name = 'Player', quick = true, remember = false) {
  const email = await emailService(page, name)
  await page.getByPlaceholder('name@example.com').fill(email)
  await page.getByLabel(/^(密码|Password)$/).fill('fixture email sign-in')
  if (remember) await page.getByRole('checkbox', { name: /保持登录|Stay signed in/ }).check()
  await page.getByRole('button', { name: /^(登录|Sign in)$/ }).click()
  if (quick) await quickLobby(page)
}

export async function quickLobby(page: Page) {
  await page.getByRole('button', { name: /^(临时组队|Quick game)$/ }).click()
}
