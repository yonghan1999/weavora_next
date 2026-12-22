import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { war3Query } from '../../src/game/adapters/war3/protocol'

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
const address = (ip: string) => Buffer.from(ip.split('.').map(Number))

// Real WebRTC between players. Only the desktop and virtual adapters are simulated.
async function desktop(page: Page, name: string, alreadyRunning = false) {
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
    if (alreadyRunning) ws.send('activity:war3:on')
  })
  await page.goto('/#native=' + 'a'.repeat(64))
  await signIntoLobby(page, name)
  return {
    frames,
    send: (packet: Buffer) => adapter.send(packet),
    war3: (state: 'on' | 'off') => adapter.send('activity:war3:' + state),
  }
}

async function createRoom(host: Page, ...guests: Page[]) {
  await click(host, '创建房间')
  await click(host, '创建并进入')
  for (const peer of guests) {
    await click(host, '邀请队友')
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
    await peer.getByPlaceholder('粘贴完整邀请').fill(invite)
    await click(peer, '加入')
    await click(peer, '确认加入')
    const answer = await peer.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
    await host.getByPlaceholder('在这里粘贴应答').fill(answer)
    await click(host, '确认连接')
    await expect(peer.getByRole('button', { name: '开始连接', exact: true })).toBeVisible()
  }
}

async function connect(page: Page) {
  await click(page, '开始连接')
  const button = page.getByTitle('复制游戏地址')
  await expect(button).toBeVisible()
  return address(await button.innerText())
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

test('WAR3 starts after a long idle link, survives closing player info and stops with the game', async ({
  page,
  browser,
}) => {
  const peer = await browser.newPage()
  try {
    await page.clock.install()
    const player = await desktop(page, '晴朗')
    const server = await desktop(peer, '雨滴')
    await createRoom(page, peer)
    const remote = await connect(peer)
    const local = await connect(page)
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).toContainText('联机中')
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 4000))
    await page.clock.fastForward(90_000)
    expect(server.frames).toHaveLength(0)
    expect(player.frames).toHaveLength(0)

    // No player selection or manual search. Repeated native heartbeats must not start extra loops.
    player.war3('on')
    await expect.poll(() => server.frames.length).toBe(1)
    expectSearch(server.frames[0], local, remote)
    player.war3('on')
    await page.locator('.person').filter({ hasText: '雨滴' }).click()
    await expect(page.getByRole('dialog').getByRole('button', { name: remote.join('.') })).toBeVisible()
    await expect(page.getByRole('button', { name: '辅助搜房' })).toHaveCount(0)
    await click(page, '关闭弹窗')
    await page.clock.runFor(3500)
    await expect.poll(() => server.frames.length).toBe(2)
    expectSearch(server.frames[1], local, remote)

    // Neither a different version nor a matching announcement may be swallowed or modified.
    const other = announcement(remote, local, 26)
    server.send(other)
    await expect.poll(() => player.frames[0]).toEqual(Buffer.concat([remote, other]))
    await page.clock.runFor(3000)
    await expect.poll(() => server.frames.length).toBe(3)
    const match = announcement(remote, local, 27)
    server.send(match)
    await expect.poll(() => player.frames[1]).toEqual(Buffer.concat([remote, match]))

    player.war3('off')
    // A different version still works. Its frame also orders the stop before time advances.
    const unrelated = announcement(local, remote, 26)
    player.send(unrelated)
    await expect.poll(() => server.frames[3]).toEqual(Buffer.concat([local, unrelated]))
    await page.clock.runFor(20_000)
    expect(server.frames).toHaveLength(4)
    player.war3('on')
    await expect.poll(() => server.frames.length).toBe(5)
    expectSearch(server.frames[4], local, remote)

    // The old 60-second timeout must never end an active session.
    await page.clock.fastForward(65_000)
    await page.clock.runFor(9000)
    await expect.poll(() => server.frames.length).toBeGreaterThan(5)
    await click(page, '断开连接')
    await expect(page.getByRole('button', { name: '开始连接' })).toBeVisible()
    const stopped = server.frames.length
    await page.clock.runFor(12_000)
    expect(server.frames).toHaveLength(stopped)
  } finally {
    await peer.close()
  }
})

test('a native LAN broadcast works without an executable hint and never starts a search on the receiver', async ({
  page,
  browser,
}) => {
  const peer = await browser.newPage()
  try {
    await page.clock.install()
    const player = await desktop(page, '晴朗')
    const server = await desktop(peer, '雨滴')
    await createRoom(page, peer)
    const remote = await connect(peer)
    const local = await connect(page)
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).toContainText('联机中')
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 4000))

    const broadcast = Buffer.from(war3Query(local.join('.'), remote.join('.'))!)
    broadcast.fill(255, 16, 20)
    broadcast.writeUInt16BE(0, 10)
    broadcast.writeUInt16BE(0, 26)
    broadcast.writeUInt16BE(checksum(broadcast.subarray(0, 20)), 10)
    broadcast.writeUInt16BE(udpChecksum(broadcast) || 0xffff, 26)
    player.send(broadcast)
    await expect.poll(() => server.frames[0]).toEqual(Buffer.concat([local, broadcast]))
    await page.clock.runFor(750)
    expect(server.frames).toHaveLength(1)
    await page.clock.runFor(750)
    await expect.poll(() => server.frames.length).toBe(2)
    expectSearch(server.frames[1], local, remote)
    await page.clock.fastForward(20_000)
    await page.clock.runFor(9000)
    expect(server.frames).toHaveLength(2)
    expect(player.frames).toHaveLength(0)
  } finally {
    await peer.close()
  }
})

test('WAR3 follows multiple teammates as each enables or disables the game link', async ({
  page,
  browser,
}) => {
  const first = await browser.newPage()
  const second = await browser.newPage()
  try {
    await page.clock.install()
    const player = await desktop(page, '晴朗')
    const a = await desktop(first, '雨滴')
    const b = await desktop(second, '山风')
    await createRoom(page, first, second)
    const local = await connect(page)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 4000))
    player.war3('on')
    await page.clock.runFor(4000)
    const remoteA = await connect(first)
    const remoteB = await connect(second)
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).toContainText('联机中')
    await expect(page.locator('.person').filter({ hasText: '山风' })).toContainText('联机中')
    await page.clock.runFor(2000)
    await expect.poll(() => [a.frames.length, b.frames.length]).toEqual([1, 1])
    expectSearch(a.frames[0], local, remoteA)
    expectSearch(b.frames[0], local, remoteB)

    // A's room announcement should not hide a different teammate's next game.
    const lobbyA = announcement(remoteA, local, 27)
    a.send(lobbyA)
    await expect.poll(() => player.frames[0]).toEqual(Buffer.concat([remoteA, lobbyA]))
    await page.clock.runFor(3000)
    await expect.poll(() => b.frames.length).toBe(2)
    expect(a.frames).toHaveLength(1)
    expectSearch(b.frames[1], local, remoteB)

    // B takes over in the game without changing the Weavora room owner.
    const lobbyB = announcement(remoteB, local, 27)
    b.send(lobbyB)
    await expect.poll(() => player.frames[1]).toEqual(Buffer.concat([remoteB, lobbyB]))
    await click(first, '断开连接')
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).not.toContainText('联机中')
    await page.clock.runFor(7000)
    expect(b.frames).toHaveLength(2)
    await page.clock.runFor(1500)
    await expect.poll(() => b.frames.length).toBe(3)
    expectSearch(b.frames[2], local, remoteB)
    expect(a.frames).toHaveLength(1)
    expect(player.frames).toHaveLength(2)
  } finally {
    await Promise.all([first.close(), second.close()])
  }
})

test('WAR3 already running before authorization: show fresh evidence, resume after disbanding and reconnect', async ({
  page,
  browser,
}) => {
  const peer = await browser.newPage()
  try {
    await page.clock.install()
    const player = await desktop(page, '晴朗', true)
    const server = await desktop(peer, '雨滴')
    await createRoom(page, peer)
    const remote = await connect(peer)
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).toContainText('联机中')
    expect(server.frames).toHaveLength(0)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 4000))
    const local = await connect(page)
    await page.clock.runFor(500)
    await expect.poll(() => server.frames.length).toBe(1)
    expectSearch(server.frames[0], local, remote)
    await page.locator('.person').filter({ hasText: '雨滴' }).click()
    const hint = page.locator('.game-probe .discovery-hint')
    await expect(hint).toContainText('正在查找《冰封王座》房间')

    const lobby = announcement(remote, local, 27)
    server.send(lobby)
    await expect.poll(() => player.frames[0]).toEqual(Buffer.concat([remote, lobby]))
    await page.clock.runFor(1500)
    await expect(hint).toContainText('织界收到了这位队友的游戏公告')
    const close = Buffer.from(lobby.subarray(0, 36))
    close.writeUInt16BE(close.length, 2)
    close.writeUInt16BE(close.length - 20, 24)
    close.set([0xf7, 0x33, 8, 0, 1, 0, 0, 0], 28)
    close.writeUInt16BE(0, 10)
    close.writeUInt16BE(0, 26)
    close.writeUInt16BE(checksum(close.subarray(0, 20)), 10)
    close.writeUInt16BE(udpChecksum(close) || 0xffff, 26)
    server.send(close)
    await expect.poll(() => player.frames[1]).toEqual(Buffer.concat([remote, close]))
    await page.clock.runFor(1500)
    await expect.poll(() => server.frames.length).toBe(2)
    expectSearch(server.frames[1], local, remote)
    await expect(hint).toContainText('正在查找《冰封王座》房间')

    server.send(lobby)
    await expect.poll(() => player.frames[2]).toEqual(Buffer.concat([remote, lobby]))
    await page.clock.runFor(1500)
    await expect(hint).toContainText('织界收到了这位队友的游戏公告')
    await click(peer, '断开连接')
    await expect(hint).toHaveCount(0)
    await page.clock.runFor(500)
    await connect(peer)
    await expect(page.locator('.person').filter({ hasText: '雨滴' })).toContainText('联机中')
    await page.clock.runFor(1500)
    await expect.poll(() => server.frames.length).toBe(3)
    expectSearch(server.frames[2], local, remote)
    await expect(hint).toContainText('正在查找《冰封王座》房间')

    const incompatible = Buffer.from(war3Query(local.join('.'), remote.join('.'))!)
    incompatible[36] = 26
    incompatible.writeUInt16BE(0, 26)
    incompatible.writeUInt16BE(udpChecksum(incompatible) || 0xffff, 26)
    player.send(incompatible)
    await expect.poll(() => server.frames[3]).toEqual(Buffer.concat([local, incompatible]))
    await page.clock.runFor(1500)
    await expect(hint).toContainText('请核对本机游戏补丁')
    await page.clock.runFor(15_000)
    await expect(hint).toHaveCount(0)
    expect(server.frames).toHaveLength(4)
  } finally {
    await peer.close()
  }
})
