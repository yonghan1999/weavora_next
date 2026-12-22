import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'

/** @param {import('playwright').Page} page */
export async function emailService(page, name = 'Player') {
  const user = {
    id: randomBytes(16).toString('hex'),
    playerId: '18372645',
    name,
    email: 'player@example.test',
  }
  const token = randomBytes(32).toString('hex')
  const headers = { 'Access-Control-Allow-Origin': '*' }
  await page.route(/^https:\/\/[^/]+\/v1\/(account|social|rooms)\//, async (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice(4)
    const ok = (json) => route.fulfill({ headers, json })
    if (path === 'account/login') {
      assert.equal(req.postDataJSON().email, user.email)
      return ok({ user, token, expiresAt: Date.now() + 86400000 })
    }
    if (req.headers().authorization !== 'Bearer ' + token)
      return route.fulfill({ headers, status: 401, json: { error: 'unauthorized' } })
    switch (path) {
      case 'account/profile':
        user.name = req.postDataJSON().name
        return ok({ user })
      case 'account/me':
        return ok({ user })
      case 'account/ticket':
        return ok({ ticket: randomBytes(32).toString('hex') })
      case 'account/logout':
        return ok({ ok: true })
      case 'rooms/list':
        return ok({ rooms: [], pending: [] })
      case 'social/list':
        return ok({ friends: [], blocked: [], incoming: [], outgoing: [] })
      case 'social/inbox':
        return ok({ messages: [] })
      default:
        return route.abort()
    }
  })
  return user.email
}
