import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, test } from '@playwright/test'

test('an inconclusive lobby check offers another network in either language', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: 'Player' }))
    // Finish the check without a public address or a call to an external service.
    class EmptyProbe {
      onicecandidate?: (event: { candidate: null }) => void
      createDataChannel() {}
      close() {}
      async setLocalDescription() {
        this.onicecandidate?.({ candidate: null })
      }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: EmptyProbe })
  })
  await page.goto('/')
  await signIntoLobby(page, 'Player')
  await page.getByRole('button', { name: '检测连接', exact: true }).click()
  const result = page.locator('.internet [aria-live]')
  await expect(result).toContainText('确认能上网，或换个网络再试')
  await expect(result).not.toContainText(/热点|STUN|IPv[46]/)
  await page.locator('header select').selectOption('en')
  await expect(result).toContainText('Check that you’re online or try another network')
  await expect(result).not.toContainText(/hotspot|STUN|IPv[46]|\p{Script=Han}/iu)
})

for (const language of ['zh-CN', 'en'] as const) {
  test(
    'failed invites avoid assuming a network type and offer plain-language recovery, ' + language,
    async ({ page }) => {
      await page.goto('/mark.svg')
      const issues = await page.evaluate(async (language) => {
        const { setLanguage } = await import('/src/i18n.ts')
        const { Link } = await import('/src/rtc/rtcLink.ts')
        const { explainFailure } = await import('/src/rtc/rtcFailure.ts')
        setLanguage(language)
        const link = new Link([], true)
        try {
          const failure = () => explainFailure(link, false, false)
          link.remoteCandidates.families = ['IPv4']
          const missing = failure()
          link.localCandidates.families = ['IPv6']
          const different = failure()
          link.localCandidates.families = ['IPv4']
          const shared = failure()
          link.localCandidates.multiplePorts = true
          const multiple = failure()
          link.remoteCandidates.multiplePorts = true
          return { missing, different, shared, multiple, both: failure() }
        } finally {
          link.close()
        }
      }, language)
      const english = language === 'en'
      for (const { advice } of Object.values(issues)) {
        expect(advice).toContain(english ? 'new invite' : '新邀请')
        expect(advice).not.toMatch(/热点|hotspot|协议|protocol|不匹配|incompatible|IPv[46]|\bNAT\b|STUN/i)
      }
      expect(issues.missing.advice).toContain(english ? 'Teammate' : '队友')
      for (const issue of Object.values(issues)) {
        expect(issue.candidates).toBe(english ? 'The connection did not finish.' : '连接没有完成。')
        expect(JSON.stringify(issue)).not.toMatch(/IPv[46]|STUN|TURN|NAT|映射端口|直连|中转/)
      }
      expect(issues.multiple.advice).toContain(english ? 'Teammate' : '队友')
      expect(issues.both.advice).toContain(english ? 'Either player' : '一方')
    },
  )
}
