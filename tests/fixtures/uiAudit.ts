import { expect, type Page } from '@playwright/test'
import axe from 'axe-core'

export async function audit(page: Page, name: string) {
  // Check the settled UI, not an intermediate opacity during dialog entry.
  // Keep this test-only library out of the client and the offline guide.
  await page.evaluate(async () => {
    await document.fonts.ready
    const transitions = document
      .getAnimations()
      .filter((a) => Number(a.effect?.getComputedTiming().endTime) <= 1000)
    await Promise.allSettled(transitions.map((a) => a.finished))
  })
  if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(axe.source)
  const violations = await page.evaluate(async () => {
    if (!('axe' in window)) throw Error('The accessibility checker did not start')
    const engine = window.axe as typeof axe
    const { violations } = await engine.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      iframes: false,
      resultTypes: ['violations'],
    })
    return violations.flatMap((v) =>
      v.nodes.map((n) => ({ rule: v.id, target: n.target, reason: n.failureSummary })),
    )
  })
  expect.soft(violations, name + ' accessibility').toEqual([])
  const issues = await page.evaluate(() => {
    const root = document.querySelector('dialog[open]') || document.querySelector('main')!
    const problems: string[] = []
    for (const el of [
      root,
      ...root.querySelectorAll(
        'article,nav,section,aside,footer,header,button,.row,.club-main,.club-rooms,.onboard,.room,.guest-start,.field,.hero,.prefs,.dialogbar',
      ),
    ]) {
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3)
        problems.push([el.tagName, el.className, el.clientWidth, el.scrollWidth].join(' '))
    }
    return problems
  })
  if (process.env.WEAVORA_VISUAL_DIR)
    await page.screenshot({
      path: process.env.WEAVORA_VISUAL_DIR + '/' + name + '.png',
      animations: 'disabled',
      mask: [
        page.locator('#club-invite, .file-address, .friend-own code, .sqCardId code, .friend-head code'),
      ],
      maskColor: '#464d61',
    })
  expect.soft(issues, name).toEqual([])
}
