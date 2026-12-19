import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
const address = (ip: string) => Buffer.from(ip.split('.').map(Number))

// Real WebRTC between the two players. Only the desktop and virtual adapters are simulated.
async function desktop(page: Page, name: string) {
  await page.addInitScript((name) => {
    localStorage.setItem('weavora', JSON.stringify({ name, lanMode: true, stun: '' }))
  }, name)
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.route('**/lan/**', (route) =>
    route.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  const frames: Buffer[] = []
  let adapter: WebSocketRoute
  await page.routeWebSocket(/\/game\?ip=/, (ws) => {
    adapter = ws
    ws.onMessage((msg) => frames.push(Buffer.from(msg)))
    ws.send('ready')
  })
  await page.goto('/#native=' + 'a'.repeat(64))
  return { frames, send: (packet: Buffer) => adapter.send(packet) }
}

function checksum(bytes: Buffer) {
  let sum = 0
  for (const [i, byte] of bytes.entries()) sum += i % 2 ? byte : byte << 8
  while (sum > 0xffff) sum = (sum >>> 16) + (sum & 0xffff)
  return ~sum & 0xffff
}

function udpChecksum(packet: Buffer) {
  const pseudo = Buffer.concat([packet.subarray(12, 20), Buffer.from([0, 17]), packet.subarray(24, 26)])
  return checksum(Buffer.concat([pseudo, packet.subarray(20)]))
}

function expectSearch(frame: Buffer, from: Buffer, to: Buffer) {
  // The native adapter receives the authenticated sender address before the IPv4 packet.
  expect(frame.subarray(0, 4)).toEqual(from)
  const packet = frame.subarray(4)
  expect(packet).toHaveLength(44)
  expect(packet[0]).toBe(0x45)
  expect(packet.readUInt16BE(2)).toBe(packet.length)
  expect(packet[9]).toBe(17)
  expect(packet.subarray(12, 20)).toEqual(Buffer.concat([from, to]))
  expect(checksum(packet.subarray(0, 20))).toBe(0)
  expect(packet.readUInt16BE(20)).toBe(6112)
  expect(packet.readUInt16BE(22)).toBe(6112)
  expect(packet.readUInt16BE(24)).toBe(24)
  expect(packet.readUInt16BE(26)).not.toBe(0)
  expect(udpChecksum(packet)).toBe(0)
  expect(packet.subarray(28).toString('hex')).toBe('f72f1000505833571b00000000000000')
}

function announcement(from: Buffer, to: Buffer, version: number) {
  // Synthetic W3GS_GAMEINFO with an encoded test map, two slots and a TCP listener on 6112.
  const info = Buffer.concat([
    Buffer.from('f730000050583357000000000100000002000000', 'hex'),
    Buffer.from('Test room\0\0'),
    Buffer.from(
      '0103090101014101814101010101014dcb6171735d55657319752f7733790149076f737501010101' +
        '01010101010101010101010101010101010101010100',
      'hex',
    ),
    Buffer.from('020000000100000001000000010000000a000000e017', 'hex'),
  ])
  info.writeUInt16LE(info.length, 2)
  info.writeUInt32LE(version, 8)
  const packet = Buffer.concat([Buffer.alloc(28), info])
  packet[0] = 0x45
  packet.writeUInt16BE(packet.length, 2)
  packet[8] = 64
  packet[9] = 17
  from.copy(packet, 12)
  to.copy(packet, 16)
  packet.writeUInt16BE(checksum(packet.subarray(0, 20)), 10)
  packet.writeUInt16BE(6112, 20)
  packet.writeUInt16BE(6112, 22)
  packet.writeUInt16BE(packet.length - 20, 24)
  packet.writeUInt16BE(udpChecksum(packet) || 0xffff, 26)
  return packet
}

test('WAR3 discovery targets the selected teammate and preserves replies on the game link', async ({
  page,
  browser,
}) => {
  const peer = await browser.newPage()
  try {
    await page.clock.install()
    const player = await desktop(page, '晴朗')
    const server = await desktop(peer, '雨滴')
    await click(page, '创建房间')
    await click(page, '创建并进入')
    await click(page, '邀请队友')
    const invite = await page.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
    await peer.getByPlaceholder('粘贴完整邀请').fill(invite)
    await click(peer, '加入')
    await click(peer, '确认加入')
    const answer = await peer.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
    await page.getByPlaceholder('在这里粘贴应答').fill(answer)
    await click(page, '确认连接')

    const teammate = page.locator('.person').filter({ hasText: '雨滴' })
    const search = page.getByRole('button', { name: '辅助搜房', exact: true })
    const found = page.getByText('已收到游戏房间公告', { exact: false })
    await teammate.click()
    await expect(search).toHaveCount(0)
    await click(page, '关闭弹窗')
    for (const tab of [peer, page]) {
      await click(tab, '游戏联机')
      await click(tab, '授权并开启联机')
      await expect(tab.getByTitle('复制游戏地址')).toBeVisible()
    }
    const local = address(await page.getByTitle('复制游戏地址').innerText())
    const remote = address(await peer.getByTitle('复制游戏地址').innerText())
    await teammate.click()
    await expect(search).toBeVisible()
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 4000))
    expect(server.frames).toHaveLength(0)
    expect(player.frames).toHaveLength(0)

    await search.click()
    await expect.poll(() => server.frames.length).toBe(1)
    expectSearch(server.frames[0], local, remote)
    await page.clock.runFor(3000)
    await expect.poll(() => server.frames.length).toBe(2)
    expectSearch(server.frames[1], local, remote)
    await click(page, '关闭弹窗')
    await page.clock.fastForward(4000)
    await teammate.click()
    await expect(search).toBeVisible()
    expect(server.frames).toHaveLength(2)
    await search.click()
    await expect.poll(() => server.frames.length).toBe(3)

    // A different game version must still be delivered to Windows without reporting a match.
    const other = announcement(remote, local, 26)
    server.send(other)
    await expect.poll(() => player.frames[0]).toEqual(Buffer.concat([remote, other]))
    await expect(found).toHaveCount(0)
    const match = announcement(remote, local, 27)
    server.send(match)
    await expect.poll(() => player.frames[1]).toEqual(Buffer.concat([remote, match]))
    await expect(found).toBeVisible()

    await page.clock.fastForward(60_000)
    await page.clock.fastForward(4000)
    await expect(search).toBeVisible()
    expect(server.frames).toHaveLength(3)
    await search.click()
    await expect.poll(() => server.frames.length).toBe(4)
    await page.clock.fastForward(60_000)
    await expect(page.getByText(/未收到公告/)).toBeVisible()
    await search.click()
    await expect.poll(() => server.frames.length).toBe(5)
    await click(peer, '关闭联机')
    await expect(page.getByText('游戏联机　未开启')).toBeVisible()
    await expect(search).toHaveCount(0)
    await page.clock.fastForward(4000)
    expect(server.frames).toHaveLength(5)
  } finally {
    await peer.close()
  }
})
