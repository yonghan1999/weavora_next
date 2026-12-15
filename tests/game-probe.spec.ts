import { expect, test, type Page } from '@playwright/test'

const token = 'a'.repeat(64)
const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()

// Exercise real roster changes over WebRTC, with only the Windows APIs stubbed.
// The Go probe tests exercise UDP sockets separately.
async function desktop(page: Page, name: string) {
  await page.addInitScript((name) => {
    localStorage.setItem('weavora', JSON.stringify({ name, lanMode: true, stunDisabled: true }))
  }, name)
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.route('**/lan/**', (route) =>
    route.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  await page.routeWebSocket(/\/game\?ip=/, (ws) => ws.send('ready'))
  await page.goto('/#native=' + token)
}

test('only enabled peers can test game UDP; show measured loss and clear results on disconnect', async ({
  browser,
}) => {
  const host = await browser.newPage()
  const guest = await browser.newPage()
  try {
    await desktop(host, '晴朗')
    await desktop(guest, '雨滴')
    const requests: unknown[] = []
    await host.route('**/game/test', (route) => {
      const req = route.request()
      requests.push([req.method(), req.headers().authorization, req.postDataJSON()])
      const first = requests.length === 1
      return route.fulfill({ json: { sent: 10, received: first ? 9 : 0, averageMs: first ? 27.4 : 0 } })
    })
    await click(host, '创建房间')
    await click(host, '创建并进入')
    await click(host, '邀请队友')
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
    await guest.getByPlaceholder('粘贴邀请信息、短码或连接地址').fill(invite)
    await click(guest, '加入')
    await click(guest, '确认加入')
    const answer = await guest.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
    await host.getByPlaceholder('在这里粘贴应答').fill(answer)
    await click(host, '确认连接')
    const peer = host.locator('.person').filter({ hasText: '雨滴' })
    await peer.click()
    await expect(host.getByText('游戏联机　未开启')).toBeVisible()
    await expect(host.getByText('测试联机')).toHaveCount(0)
    await click(host, '关闭弹窗')

    for (const page of [guest, host]) {
      await click(page, '游戏联机')
      await click(page, '授权并开启联机')
      await expect(page.getByTitle('复制虚拟 IP')).toBeVisible()
    }
    await peer.click()
    await expect(host.getByText('测试联机')).toBeVisible()
    expect(requests).toEqual([])
    await click(host, '测试联机')
    await expect(host.locator('.game-probe')).toContainText('双向可达 · 9/10 次回复')
    await expect(host.locator('.game-probe')).toContainText('27.4 ms')
    await expect(host.locator('.game-probe')).toContainText('丢包　10%')
    expect(requests).toEqual([
      [
        'POST',
        'Bearer ' + token,
        {
          local: await host.getByTitle('复制虚拟 IP').innerText(),
          peer: await guest.getByTitle('复制虚拟 IP').innerText(),
        },
      ],
    ])
    await click(host, '重新测试')
    await expect(host.locator('.game-probe')).toContainText('未收到回包')
    await expect(host.locator('.game-probe')).toContainText('丢包　100%')
    await click(guest, '关闭联机')
    await expect(host.locator('.game-probe')).toHaveCount(0)
    await expect(host.getByText('游戏联机　未开启')).toBeVisible()
  } finally {
    await host.close()
    await guest.close()
  }
})
