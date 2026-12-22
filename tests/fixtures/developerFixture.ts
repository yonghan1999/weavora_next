import { expect, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

export async function expectPrivateUi(page: Page, ...hosts: string[]) {
  await expect(
    page.locator('.dev-host,.sqDev,.login-server,.club-host,.account-host,.report-trigger'),
  ).toHaveCount(0)
  const leaks = await page.evaluate((hosts) => {
    const content = [document.body.textContent ?? '']
    for (const el of document.querySelectorAll(
      'input,textarea,[title],[aria-label],[placeholder],select,option',
    )) {
      for (const attr of ['title', 'aria-label', 'placeholder', 'value'])
        content.push(el.getAttribute(attr) ?? '')
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        el instanceof HTMLSelectElement
      )
        content.push(el.value)
    }
    return content.filter((value) => hosts.some((host) => value.includes(host))).length
  }, hosts)
  expect(leaks).toBe(0)
}

export async function enterTools(page: Page, signedIn = false) {
  await page.getByTitle('设置', { exact: true }).click()
  if (signedIn) await button(page, '通用设置').click()
  await page.locator('.app-version').click({ clickCount: 5 })
  await expect(page.locator('.sqDev')).toHaveCount(0)
  await button(page, '进入开发模式').click()
  await expect(page.locator('.sqDev')).toBeVisible()
}

export async function expectLoginSite(page: Page, host: string) {
  await expect(page.locator('.account-login')).toBeVisible()
  await expectPrivateUi(page, host)
  await enterTools(page)
  await expect(page.locator('.dev-host')).toHaveText(host)
  await page.keyboard.press('Escape')
  await expectPrivateUi(page, host)
}

export async function selectPrivateSite(page: Page, host: string) {
  await enterTools(page)
  await page.getByLabel('连接方式', { exact: true }).selectOption('secure')
  await page.getByLabel('主站域名或 IP').fill(host)
  await button(page, '切换到私人服务器').click()
  await expect(page.locator('.dev-confirm')).toContainText(host)
  await button(page, '确认切换').click()
  await expectPrivateUi(page, host)
}
