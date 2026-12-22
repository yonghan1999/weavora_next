import type { GameAdapter } from '../adapter'
import { lobbyUpdate, localSearch, war3Query } from './protocol'

const interval = 3000
const slowInterval = 8000
const activePeriod = 60_000
const recentSearch = 15_000

export const war3: GameAdapter = {
  id: 'war3',
  identifyLocal: localSearch,
  connect(localIp, peer, now) {
    const query = war3Query(localIp, peer.ip)
    if (!query) return
    let next = now
    let activeUntil = now + activePeriod
    let lastSearch = -Infinity
    let lastSent = -Infinity
    let searchingUntil = 0
    let announcement: { counter: number; until: number } | undefined
    let deferred = false
    function resume(now: number) {
      announcement = undefined
      deferred = false
      activeUntil = now + activePeriod
      next = Math.max(now, lastSent + interval)
    }
    return {
      poll(now) {
        if (announcement && now >= announcement.until) announcement = undefined
        if (now < next) return
        lastSent = now
        searchingUntil = now + recentSearch
        deferred = false
        next = now + (now < activeUntil ? interval : slowInterval)
        return query
      },
      localActivity(now) {
        activeUntil = now + activePeriod
        // Give native discovery one head start. A fresh broadcast arriving
        // before a delayed tray timer must never push a due query back.
        if (!deferred && now - lastSearch >= interval) {
          if (lastSearch === -Infinity && lastSent === -Infinity) next = now + 1000
          else next = Math.min(next, Math.max(now + 1000, lastSent + interval))
        }
        lastSearch = now
      },
      received(packet, now) {
        const update = lobbyUpdate(packet, query)
        if (!update) return
        if (update.kind === 'close') {
          if (announcement?.counter === update.counter) resume(now)
          return
        }
        announcement = { counter: update.counter, until: now + slowInterval }
        // Seeing a broadcast at the bridge doesn't mean a game listening
        // on another interface got it. Bound the quiet period per query.
        if (!deferred) next = announcement.until
        deferred = true
        activeUntil = now + activePeriod
      },
      routeChanged(now) {
        searchingUntil = 0
        resume(now)
      },
      discovery(now) {
        if (announcement && now < announcement.until) return 'announcement'
        return now < searchingUntil ? 'searching' : 'idle'
      },
    }
  },
}
