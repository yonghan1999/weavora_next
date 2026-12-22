import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { Preferences } from '../../src/ui/Preferences'
import { readSettings, type Settings } from '../../src/shared'
import { useSoundThemes } from '../../src/media/soundThemes'
import '../../src/style.css'
import '../../src/light.css'

export function mount() {
  const root = createRoot(document.getElementById('root')!)
  let settings = readSettings()
  const client = {}
  const rooms = [{}, {}, {}]
  let signedIn = false
  let active = -1
  let opened = false
  let error = ''
  function Fixture() {
    useSoundThemes(signedIn ? client : undefined, rooms[active], settings)
    return (
      <main className={settings.theme}>
        {opened && (
          <Preferences
            settings={settings}
            initial={4}
            patch={patch}
            close={() => {
              opened = false
              render()
            }}
            notice={(message) => {
              error = message
            }}
          />
        )}
      </main>
    )
  }
  function render() {
    flushSync(() => root.render(<Fixture />))
  }
  function patch(changes: Partial<Settings>) {
    settings = { ...settings, ...changes }
    localStorage.setItem('weavora', JSON.stringify(settings))
    render()
  }
  render()
  return {
    patch,
    error: () => error,
    open: () => {
      opened = true
      render()
    },
    visit: (room = -1) => {
      signedIn = true
      active = room
      render()
    },
  }
}
