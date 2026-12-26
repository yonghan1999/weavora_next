import type { Discovery } from '../game/adapters/adapter'
import type { GameState } from '../game/linkStatus'
import { t } from '../i18n'

type Bridge = {
  close(): void
  discovery(id: string): Discovery
  receive(id: string, data: Uint8Array): void
}
type Controls = {
  current(): boolean
  connected: boolean
  open(
    ready: (ok: boolean, error?: string, reasonKey?: string) => void,
    progress: (stage: 'authorizing' | 'connecting') => void,
  ): Bridge
  state(value: GameState | undefined): void
  flag(enabled: boolean): void
  notice(message: string): void
  clearNotice(): void
}

export class GameSession {
  private link?: Bridge

  receive(id: string, data: Uint8Array) {
    this.link?.receive(id, data)
  }

  discovery(id: string) {
    return this.link?.discovery(id) ?? 'idle'
  }

  close() {
    const link = this.link
    this.link = undefined
    link?.close()
  }

  // Only an explicit action may open a desktop bridge. A callback belongs
  // to both the originating call and one attempt within that call.
  toggle(controls: Controls) {
    if (!controls.current()) return
    if (this.link) {
      this.close()
      controls.state(controls.connected ? 'disconnected' : undefined)
      controls.flag(false)
      return
    }
    controls.clearNotice()
    controls.state('connecting')
    try {
      const link = controls.open(
        (ok, error, reasonKey) => {
          if (!controls.current() || this.link !== link) return
          controls.state(ok ? undefined : { failure: reasonKey ?? '游戏联机已断开，请重试' })
          if (!ok) this.link = undefined
          controls.flag(ok)
          if (error) controls.notice(error)
        },
        (stage) => {
          if (controls.current() && this.link === link) controls.state(stage)
        },
      )
      this.link = link
    } catch {
      controls.state({ failure: '游戏联机已断开，请重试' })
      controls.notice(t('游戏联机已断开，请重试'))
    }
  }
}
