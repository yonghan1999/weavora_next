import { expect, type Page } from '@playwright/test'
export async function connectVoice(page: Page, name: string, join = false, en = false) {
  await expect(page.getByLabel(en ? 'Squad message' : '大厅消息')).toBeVisible()
  if (join) await page.locator('.sqChannel').filter({ hasText: name }).click()
  else {
    await page.getByTitle(en ? 'Create room' : '创建房间', { exact: true }).click()
    await page.getByLabel(en ? 'Room name' : '房间名称').fill(name)
    await page.getByRole('button', { name: en ? 'Create and join' : '创建并进入', exact: true }).click()
  }
  await page.getByTitle(en ? 'Show call' : '进入通话界面').click()
}
