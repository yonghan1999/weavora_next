import type { GameAdapter } from '../adapter'
import { localSearch, war3Announcement, war3Query } from './protocol'

const interval = 3000
const slowInterval = 8000
const activePeriod = 60_000

export const war3: GameAdapter = {
  id: 'war3',
  identifyLocal: localSearch,
  connect(localIp, peer, now) {
    const query = war3Query(localIp, peer.ip)
    if (!query) return
    let next = now
    let activeUntil = now + activePeriod
    let lastSearch = -Infinity
    let quietUntil = 0
    return {
      poll(now) {
        if (now < next) return
        next = now + (now < activeUntil ? interval : slowInterval)
        return query
      },
      localActivity(now) {
        // Give natural discovery the first chance on entering the lobby.
        // Repeated broadcasts must not postpone a missing reply forever.
        activeUntil = now + activePeriod
        if (now >= quietUntil && now - lastSearch >= interval)
          next = Math.max(now + 1000, Math.min(next, now + interval))
        lastSearch = now
      },
      received(packet, now) {
        if (war3Announcement(packet, query)) {
          quietUntil = next = now + slowInterval
          activeUntil = now + activePeriod
        }
      },
    }
  },
}
