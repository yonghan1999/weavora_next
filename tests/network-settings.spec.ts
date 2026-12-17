import { expect, test } from '@playwright/test'

const cn = ['stun:stun.miwifi.com:3478', 'stun:stun.hitv.com:3478', 'stun:stun.chat.bilibili.com:3478']

// External services stay offline in this UI test. The separate stun-local
// suite exercises actual Chromium ICE and UDP with a loopback STUN endpoint.
test('the IP panel separates direct, mapped, and web addresses and preserves custom nodes', async ({
  page,
}) => {
  const probed: string[] = []
  await page.exposeFunction('recordProbe', (url: string) => probed.push(url))
  await page.addInitScript(() => {
    class Fixture {
      url: string
      localDescription?: { sdp: string }
      onicecandidate?: (e: unknown) => void
      constructor(options: RTCConfiguration) {
        this.url = String(options.iceServers?.[0].urls)
      }
      createDataChannel() {}
      close() {}
      async setLocalDescription() {
        await (window as any).recordProbe(this.url)
        this.onicecandidate?.({ candidate: { type: 'host', address: '2400:3200::1' } })
        this.onicecandidate?.({ candidate: { type: 'host', address: 'test.local' } })
        this.onicecandidate?.({ candidate: { type: 'srflx', address: '100.64.0.4' } })
        this.localDescription = {
          sdp: 'a=candidate:1 1 udp 1234 8.8.4.4 50000 typ srflx raddr 192.168.0.2 rport 50000',
        }
        this.onicecandidate?.({ candidate: null })
      }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: Fixture })
  })
  let web = 0
  await page.route(/^https:\/\/api6?\.ipify\.org\//, (route) => {
    web++
    const v6 = route.request().url().includes('api6.')
    return route.fulfill({ body: v6 ? '::1' : '1.1.1.1\n', headers: { 'Access-Control-Allow-Origin': '*' } })
  })
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('匿名登录').click()
  await page.getByPlaceholder('输入你的昵称').fill('雨音')
  await button('进入大厅').click()
  await expect(page.getByRole('heading', { name: '在线联机' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '附近的房间' })).toHaveCount(0)
  expect(probed).toEqual([])
  await button('检测连接').click()
  await expect(page.locator('.internet')).toContainText('已找到可用的连接方式')
  await expect(page.locator('.internet')).not.toContainText('8.8.4.4')
  expect(probed.sort()).toEqual([...cn].sort())
  probed.length = 0
  await page.getByTitle('网络设置').click()
  expect(probed).toEqual([])
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByText(/已启用默认 STUN 节点/)).toBeHidden()
  await expect(page.getByLabel('中心服务器')).toBeHidden()
  expect(await dialog.innerText()).not.toMatch(/STUN|UDP|WebRTC|IPv[46]|公网|信令|节点/)
  await expect(button('在线联机')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!).stun)).toBe(cn.join('\n'))
  await dialog.getByRole('button', { name: '检测连接' }).click()
  await expect(dialog).toContainText('已找到可用的连接方式')
  await expect(page.getByText('8.8.4.4', { exact: true })).toBeHidden()
  await expect(page.getByText('2400:3200::1')).toBeHidden()
  await page.getByText('检测详情', { exact: true }).click()
  await expect(page.getByText(/已启用默认 STUN 节点/)).toBeVisible()
  await expect(page.getByText('8.8.4.4', { exact: true })).toHaveCount(1)
  await expect(page.getByText('2400:3200::1')).toBeVisible()
  await expect(page.locator('dialog')).not.toContainText('100.64.0.4')
  expect(probed.sort()).toEqual([...cn].sort())
  expect(web).toBe(0)
  await button('通过 ipify 查询网页出口 IP').click()
  await expect(page.getByText('1.1.1.1', { exact: true })).toBeVisible()
  await expect(page.locator('.ip-line')).toHaveCount(3)
  await page.getByText('高级网络设置', { exact: true }).click()
  const field = page.getByLabel('STUN 节点 · 每行一个')
  await field.fill('stun:custom.example:3478')
  await expect(page.getByText('8.8.4.4')).toHaveCount(0)
  await button('添加国内节点').click()
  await button('添加国内节点').click()
  await button('添加国际节点').click()
  const list = [
    'stun:custom.example:3478',
    ...cn,
    'stun:stun.cloudflare.com:3478',
    'stun:stun.l.google.com:19302',
  ].join('\n')
  await expect(field).toHaveValue(list)
  await button('完成').click()
  const prefs = await page.evaluate(() => localStorage.getItem('weavora')!)
  expect(JSON.parse(prefs).stun).toBe(list)
  expect(prefs).not.toMatch(/8\.8\.4\.4|1\.1\.1\.1|2400:3200/)
  await page.reload()
  await page.getByTitle('网络设置').click()
  await expect(field).toBeHidden()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(field).toHaveValue(list)
  await button('同一网络').click()
  await expect(button('同一网络')).toHaveAttribute('aria-pressed', 'true')
  await button('完成').click()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!).stun)).toBe('')
  await page.reload()
  await expect(page.getByRole('heading', { name: '附近的房间' })).toBeVisible()
  await page.getByTitle('网络设置').click()
  await page.getByText('检测详情', { exact: true }).click()
  await expect(page.getByText(/STUN 未启用/)).toBeVisible()
  await page.locator('dialog').getByRole('button', { name: '在线联机', exact: true }).click()
  await button('完成').click()
  await expect(page.locator('.internet')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!).stun)).toBe(cn.join('\n'))
})

test('failed checks keep technical details private and reset when the network changes', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: '玩家' }))
    Object.defineProperty(window, 'RTCPeerConnection', { value: undefined })
  })
  await page.goto('/')
  await page.getByTitle('网络设置').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '检测连接' }).click()
  await expect(dialog.getByText(/重启织界再试/)).toBeVisible()
  expect(await dialog.innerText()).not.toMatch(/WebRTC|STUN|UDP/)
  await dialog.getByText('检测详情', { exact: true }).click()
  await expect(dialog.locator('.node-results')).toContainText('WebRTC 不可用')
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  await expect(dialog.locator('.node-results')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '检测连接' })).toBeVisible()
})

test('saved STUN settings distinguish an explicit opt-out from missing or damaged data', async ({ page }) => {
  await page.goto('/mark.svg')
  const profiles = await page.evaluate(async () => {
    const path = '/src/shared.tsx'
    const { readSettings }: typeof import('../src/shared') = await import(path)
    return [undefined, '', 'stun:custom.example:3478', null, 'invalid'].map((stun) => {
      localStorage.setItem(
        'weavora',
        JSON.stringify({ stun, unknown: true, name: '队友', strongNoise: true }),
      )
      const settings = readSettings()
      return [settings.stun, settings.name, settings.strongNoise, 'unknown' in settings]
    })
  })
  const defaults = cn.join('\n')
  expect(profiles).toEqual(
    [defaults, '', 'stun:custom.example:3478', defaults, defaults].map((stun) => [stun, '队友', true, false]),
  )
})

test('new profiles use all default nodes and can change them in the room', async ({ page }) => {
  // Record the actual offer configuration, but keep the browser on local ICE.
  // Independent loopback UDP tests cover real public and private mappings.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort())
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:)/, () => {})
  const offers: string[][] = []
  await page.exposeFunction('recordServers', (urls: string[]) => offers.push(urls))
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: '玩家' }))
    const Original = RTCPeerConnection
    window.RTCPeerConnection = class extends Original {
      constructor(config: RTCConfiguration = {}) {
        if (config.bundlePolicy === 'max-bundle')
          void (window as any).recordServers(config.iceServers?.flatMap((node) => node.urls))
        super({ ...config, iceServers: [] })
      }
    }
  })
  await page.goto('/')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('创建房间')
  await expect(page.getByText(/小米/)).toBeHidden()
  await page.getByText('连接与隐私').click()
  await expect(page.getByText(/小米/)).toBeVisible()
  await click('创建并进入')
  await click('邀请队友')
  await expect(page.getByText('自动邀请')).toBeVisible()
  await expect(page.getByText(/附近邀请|一键直连/)).toHaveCount(0)
  await click('手动交换')
  const invite = page.getByLabel('邀请', { exact: true })
  const original = await invite.inputValue()
  expect(original).toMatch(/^WV1\./)
  expect(offers).toEqual([cn])
  await click('检查网络')
  await page.getByText('高级网络设置', { exact: true }).click()
  await click('关闭 STUN')
  await click('完成')
  const local = await invite.inputValue()
  expect(local).not.toEqual(original)
  expect(offers.at(-1)).toEqual([])
  await expect(page.getByText(/联机辅助已关闭/)).toBeVisible()
  await expect(page.getByText(/把邀请发给一位队友/)).toBeVisible()
  const answer = page.getByPlaceholder('在这里粘贴应答')
  await answer.fill('上一次的应答')
  await click('开启辅助并重新生成')
  await expect(invite).toHaveValue(/^WV1\./)
  expect(await invite.inputValue()).not.toEqual(local)
  expect(offers).toEqual([cn, [], cn])
  await expect(answer).toHaveValue('')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
    stun: cn.join('\n'),
  })
})

test('IP classification rejects local, documentation and malformed addresses', async ({ page }) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/stun.ts'
    const { publicIP, validateServers, diagnose }: typeof import('../src/stun') = await import(path)
    const notPublic = [
      '127.0.0.1',
      '169.254.4.5',
      '172.16.2.1',
      '10.1.2.3',
      '100.127.1.2',
      '203.0.113.9',
      '::ffff:192.168.1.1',
      '::1',
      'fe80::1',
      'fd12::1',
      '2001:db8::1',
      'bad.local',
      '2001:4860::1%eth0',
      '12345',
    ]
    const controller = new AbortController()
    controller.abort()
    const [entry] = await diagnose(['stun:localhost:3478'], controller.signal)
    const invalid = ['stun:test.com:0', 'stun:test.com:65536', 'turn:example.com', 'stun:me@host:3478']
    return {
      rejected: notPublic.every((v) => !publicIP(v)),
      valid: publicIP('::ffff:1.1.1.1'),
      status: entry.status,
      invalid: invalid.every((value) => {
        try {
          validateServers(value)
          return false
        } catch {
          return true
        }
      }),
    }
  })
  expect(result).toEqual({ rejected: true, valid: '1.1.1.1', status: 'aborted', invalid: true })
})

test('private invitation addresses are distinguished from public signaling and manual offers', async ({
  page,
}) => {
  await page.goto('/')
  await page.getByRole('button', { name: '匿名登录', exact: true }).click()
  await page.getByPlaceholder('输入你的昵称').fill('晴空')
  await page.getByRole('button', { name: '进入大厅' }).click()
  const invite = 'ws://192.168.1.12:4567/ws#abcdefghijklmnopqrstuv'
  await page.getByPlaceholder('粘贴完整邀请').fill(invite)
  await page.getByRole('button', { name: '加入', exact: true }).click()
  await expect(page.getByText(/这份邀请只能在同一网络下使用/)).toBeVisible()
  const confirm = page.getByRole('button', { name: '确认加入' })
  await expect(confirm).toBeDisabled()
  const field = page.getByPlaceholder('房主发来的邀请')
  await field.fill('wss://signal.example.org/ws#abcdefghijklmnopqrstuv')
  await expect(confirm).toBeEnabled()
  await expect(page.getByText(/邀请服务只帮你们进房/)).toBeVisible()
  await field.fill('WV1.some-opaque-invite')
  await expect(page.getByText(/这份邀请只能在同一网络下使用|邀请服务只帮你们进房/)).toHaveCount(0)
  const cases = await page.evaluate(async () => {
    const path = '/src/stun.ts'
    const { endpointScope, hasPublicCandidate }: typeof import('../src/stun') = await import(path)
    const scopes = [
      'ws://127.0.0.1:8888',
      'ws://10.1.1.2:9999/ws#code',
      'ws://100.64.1.1:1234/ws',
      'ws://[fd42::1]:3187/ws',
      'ws://[2400:3200::1]:1381/ws',
    ].map(endpointScope)
    const local =
      'a=candidate:1 1 udp 123 device.local 9111 typ host\r\na=candidate:2 1 udp 456 192.168.1.7 9999 typ host'
    return {
      scopes,
      privateOnly: hasPublicCandidate(local),
      both: hasPublicCandidate(local + '\r\na=candidate:3 1 udp 321 2400:3200::1 9113 typ host'),
    }
  })
  expect(cases).toEqual({
    scopes: ['local', 'private', 'private', 'private', 'public'],
    privateOnly: false,
    both: true,
  })
})

test('internet signaling preserves public UDP candidates and ICE credentials only', async ({ page }) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/stun.ts'
    const { internetSDP, hasPublicCandidate }: typeof import('../src/stun') = await import(path)
    const local = [
      'o=- 15 1 IN IP4 127.0.0.1',
      'c=IN IP6 fe80::123',
      'a=rtcp:9 IN IP4 192.168.0.1',
      'a=ice-ufrag:xyz',
      'a=ice-pwd:preserve',
      'a=fingerprint:sha-256 2A:3B',
      'a=candidate:1 1 udp 123 device.local 9111 typ host',
      'a=candidate:2 1 udp 456 192.168.1.7 9999 typ host',
      'a=candidate:3 1 tcp 321 8.8.8.8 9 typ host tcptype active',
      'a=candidate:4 1 udp 321 100.65.0.2 5555 typ srflx raddr 172.20.0.1 rport 8765',
    ].join('\r\n')
    const mixed =
      local +
      '\r\na=candidate:5 1 udp 321 1.1.1.1 8111 typ srflx raddr 10.0.2.1 rport 9999 generation 0\r\na=candidate:6 1 udp 321 2400:3200::1 9113 typ host\r\n'
    return {
      local: hasPublicCandidate(local),
      sdp: internetSDP(mixed),
      mapped: hasPublicCandidate(internetSDP(mixed), true),
    }
  })
  expect(result.local).toBe(false)
  expect(result.mapped).toBe(true)
  expect(result.sdp).toEqual(
    [
      'o=- 15 1 IN IP4 0.0.0.0',
      'c=IN IP6 ::',
      'a=rtcp:9 IN IP4 0.0.0.0',
      'a=ice-ufrag:xyz',
      'a=ice-pwd:preserve',
      'a=fingerprint:sha-256 2A:3B',
      'a=candidate:5 1 udp 321 1.1.1.1 8111 typ srflx generation 0',
      'a=candidate:6 1 udp 321 2400:3200::1 9113 typ host',
      '',
    ].join('\r\n'),
  )
})

test('internet mode refuses private listener invites and fails promptly without public candidates', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc.ts'
    const { Room }: typeof import('../src/rtc') = await import(path)
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const room = (name: string, allowLocal = false) =>
      new Room(
        { name, avatar: '' },
        { allowLocal, stun: [], server: '', lan: 'ws://127.0.0.1:1111/ws', track },
        () => {},
        () => {},
        () => {},
      )
    const host = room('Host'),
      guest = room('Guest'),
      privateHost = room('Private address'),
      lanOnly = room('Local', true)
    try {
      host.create('test', 2)
      await lanOnly.join('wss://signal.example.org/ws#abcdefghijklmnopqrstuv').catch(() => {})
      await privateHost.join('ws://192.168.2.1:1234/ws#abcdefghijklmnopqrstuv').catch(() => {})
      await guest.join(await host.offer()).catch(() => {})
      return {
        privateError: privateHost.state.error,
        localError: lanOnly.state.error,
        phase: guest.state.phase,
        answer: guest.state.answer,
        error: guest.state.error,
        lanCode: host.state.lanCode,
      }
    } finally {
      for (const peer of [host, guest, privateHost, lanOnly]) peer.leave()
      await audio.close()
    }
  })
  expect(result.localError).toContain('切回在线联机')
  expect(result.privateError).toContain('这份邀请只能在同一网络下使用')
  expect(result.phase).toEqual('closed')
  expect(result.error).toContain('没能找到可用的连接方式')
  expect(result.answer).toBe('')
  expect(result.lanCode).toBe('')
})

test('LAN invitations offer only private network addresses on dual-stack desktops', async ({ page }) => {
  const local = 'ws://127.0.0.1:3456/ws'
  const privateAddress = 'ws://192.168.1.12:3456/ws'
  const addresses = ['ws://[2400:3200::1]:3456/ws', privateAddress]
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: '主机', lanMode: true, stun: '' }))
  })
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.route('**/lan/**', (route) =>
    route.fulfill({ json: { local, addresses, rooms: [], warning: '' } }),
  )
  await page.routeWebSocket(local, (ws) => {
    ws.onMessage((message) => {
      const { room } = JSON.parse(String(message))
      ws.send(JSON.stringify({ type: 'created', room, owner: 'owner' }))
    })
  })
  await page.goto('/#native=' + 'a'.repeat(64))
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('创建房间')
  await expect(page.getByText('让同一网络的玩家看到房间')).toBeVisible()
  await click('创建并进入')
  await click('邀请队友')
  await click('附近邀请')
  await expect(page.getByLabel('连接地址').locator('option')).toHaveText([privateAddress])
  await expect(page.getByLabel('邀请', { exact: true })).toHaveValue(
    /^ws:\/\/192\.168\.1\.12:3456\/ws#[\w-]{22}$/,
  )
})

test('automatic internet invitations use the configured WSS address and never fall back to LAN', async ({
  page,
}) => {
  const url = 'wss://signal.example.org/ws'
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: '甲', stun: '' }))
  })
  let disconnect: (() => Promise<void>) | undefined
  await page.routeWebSocket(url, (ws) => {
    ws.onMessage((message) => {
      const { type, room } = JSON.parse(String(message))
      if (type === 'create' && !disconnect) {
        ws.send(JSON.stringify({ type: 'created', room, owner: 'owner' }))
        disconnect = () => ws.close()
      }
    })
  })
  await page.goto('/')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('网络设置')
  await page.getByText('高级网络设置', { exact: true }).click()
  await page.getByLabel('建房邀请服务').selectOption('custom')
  const server = page.getByLabel('自定义邀请地址', { exact: true })
  await server.fill('wss://10.1.0.2/ws')
  await click('完成')
  await expect(page.getByRole('status')).toContainText('公网邀请地址')
  for (const invalid of [url + '?', url + '#', 'wss://signal.example.org:0/ws']) {
    await server.fill(invalid)
    await click('完成')
    await expect(page.getByRole('status')).toContainText('服务地址格式无效')
  }
  await server.fill(url)
  await click('完成')
  await click('创建房间')
  await expect(page.getByText('让同一网络的玩家看到房间')).toHaveCount(0)
  await click('创建并进入')
  await click('邀请队友')
  const invite = page.getByLabel('邀请', { exact: true })
  await expect(invite).toHaveValue(/^wss:\/\/signal\.example\.org\/ws#[\w-]{22}$/)
  // Changing UI language must not rotate the credential or expose the
  // invite on another channel. Check both automatic and manual sharing.
  async function checkEnglishInvite(tab: string) {
    const before = await invite.inputValue()
    const language = (next: 'zh-CN' | 'en') =>
      page.evaluate(async (value) => {
        const path = '/src/i18n.ts'
        const { setLanguage }: typeof import('../src/i18n') = await import(path)
        setLanguage(value)
      }, next)
    await language('en')
    const dialog = page.getByRole('dialog', { name: 'Invite players' })
    await expect(dialog.getByRole('button', { name: tab })).toHaveAttribute('aria-pressed', 'true')
    await expect(dialog.getByLabel('Invite', { exact: true })).toHaveValue(before)
    await expect(dialog.getByRole('button', { name: 'Copy invite' })).toBeVisible()
    await expect(dialog.getByText(/They may see your IP/)).toBeVisible()
    await expect(dialog).not.toContainText(/[\p{Script=Han}]/u)
    for (const [width, height] of [
      [760, 520],
      [960, 640],
    ]) {
      await page.setViewportSize({ width, height })
      await expect(dialog.getByRole('button', { name: 'Revoke all invites' })).toBeInViewport({ ratio: 1 })
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    await language('zh-CN')
    await expect(invite).toHaveValue(before)
  }
  await checkEnglishInvite('Auto invite')
  await disconnect!()
  await expect(invite).toHaveCount(0)
  await expect(page.getByText('附近邀请')).toHaveCount(0)
  await click('手动交换')
  await expect(invite).toHaveValue(/^WV1\./)
  await checkEnglishInvite('Manual exchange')
})

test('manual timeouts show a persistent private diagnosis and a new invite action on both sides', async ({
  page,
  context,
}) => {
  // The genuine NAT tests cover routing. Keep synthetic public addresses
  // out of the native ICE agent here to simulate an unreachable endpoint.
  const guest = await context.newPage()
  for (const client of [page, guest]) {
    await client.clock.install()
    await client.addInitScript(() => {
      localStorage.setItem('weavora', JSON.stringify({ name: '测试', stun: '', signalMode: 'off' }))
      window.RTCPeerConnection = class extends RTCPeerConnection {
        get localDescription() {
          const desc = super.localDescription
          if (!desc) return null
          const sdp = desc.sdp.replace(
            /^a=candidate:.*$/gm,
            'a=candidate:1 1 udp 1234 8.8.4.4 51111 typ srflx\r\na=candidate:2 1 udp 1233 8.8.4.4 52222 typ srflx',
          )
          return new RTCSessionDescription({ type: desc.type, sdp })
        }
        async setRemoteDescription(desc: RTCSessionDescriptionInit) {
          const sdp = desc
            .sdp!.split('\r\n')
            .filter((line) => !line.startsWith('a=candidate:'))
            .join('\r\n')
          if (sdp.includes('8.8.4.4')) throw Error('Unexpected public transport')
          return super.setRemoteDescription({ type: desc.type, sdp })
        }
      }
    })
    await client.goto('/')
  }
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click()
  await click('创建房间')
  await click('创建并进入')
  await click('邀请队友')
  const offer = page.getByLabel('邀请', { exact: true })
  const invite = await offer.inputValue({ timeout: 7000 })
  await guest.getByPlaceholder('粘贴完整邀请').fill(invite)
  await guest.getByRole('button', { name: '加入', exact: true }).click()
  await guest.getByRole('button', { name: '确认加入' }).click()
  const answer = await guest.getByLabel('应答', { exact: true }).inputValue({ timeout: 7000 })
  await expect(guest.getByText(/应答窗口剩余/)).toBeVisible()
  await page.getByPlaceholder('在这里粘贴应答').fill(answer)
  await click('确认连接')
  await expect(page.getByText('正在连接队友…')).toBeVisible()
  await page.clock.fastForward(30_000)
  await guest.clock.fastForward(95_000)
  for (const client of [page, guest]) {
    const dialog = client.getByRole('dialog')
    const detail = dialog.getByText(/多个映射端口/)
    await expect(detail).toBeHidden()
    await dialog.getByText('连接详情').click()
    await expect(detail).toBeVisible()
    await expect(dialog).not.toContainText(/8\.8\.4\.4|51111|52222|WV1\./)
  }
  await click('重新邀请')
  await expect(offer).toHaveValue(/^WV1\./)
  expect(await offer.inputValue()).not.toBe(invite)
  await guest.getByRole('button', { name: '粘贴新邀请' }).click()
  await expect(guest.getByPlaceholder('房主发来的邀请')).toHaveValue('')
})

test('English connection settings fit the lobby and compact desktop window', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: 'Gamer' }))
    localStorage.setItem('weavora.language', 'en')
    Object.defineProperty(window, 'RTCPeerConnection', { value: undefined })
  })
  const tools = page.locator('.internet')
  const network = page.locator('.network-options')
  for (const [width, height] of [
    [760, 520],
    [960, 640],
  ]) {
    await page.setViewportSize({ width, height })
    await page.goto('/')
    await expect(tools.getByRole('button', { name: 'Voice settings' })).toBeVisible()
    await expect(tools).not.toContainText(/[\p{Script=Han}]/u)
    await tools.getByRole('button', { name: 'Network settings' }).click()
    await network.getByRole('button', { name: 'Test connection' }).click()
    await network.getByText('Test details', { exact: true }).click()
    await expect(network.locator('.node-results')).toContainText('WebRTC unavailable')
    await expect(network).not.toContainText(/[\p{Script=Han}]/u)
    await network.getByText('Advanced settings', { exact: true }).click()
    await network.getByLabel('Main server', { exact: true }).fill('ws://game.example.org/ws')
    await expect(network.getByText(/This connection is unencrypted/)).toBeVisible()
    await network.getByRole('combobox').selectOption('custom')
    await expect(network.getByLabel('Custom invite address', { exact: true })).toBeVisible()
    const overflow = await page
      .locator('.internet, .network-options')
      .evaluateAll((sections) =>
        sections.flatMap((el) =>
          [el, ...el.querySelectorAll('button, .row, summary, label')]
            .filter((item) => item.clientWidth && item.scrollWidth > item.clientWidth + 1)
            .map((item) => item.textContent?.trim().slice(0, 50)),
        ),
      )
    expect(overflow).toEqual([])
    await network.getByRole('button', { name: 'Local network' }).click()
    await expect(network.getByRole('button', { name: 'Local network' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(network).not.toContainText(/[\p{Script=Han}]/u)
  }
})
