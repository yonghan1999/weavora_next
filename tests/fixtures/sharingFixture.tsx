import { createRoot } from 'react-dom/client'
import { ChatHeader } from '../../src/media/ScreenPanel'
import { FileButton } from '../../src/files/FilePanel'
import type { RoomEngine } from '../../src/contract'
import '../../src/style.css'

// Keep supplementary channel setup under test control. RTC and file transfer
// protocol behavior are covered separately with real data channels.
export function mount() {
  const root = createRoot(document.getElementById('root')!)
  const calls: string[] = []
  let ready = false
  let complete: (success: boolean) => void
  const room = {
    state: {
      me: 'self',
      members: [
        { id: 'guest', path: 'relay', ip: '10.20.30.2', status: 'connected', name: 'Rain', avatar: '' },
      ],
      transfers: [],
    },
    canShare: () => ready,
    ensureSharing: (id: string) => {
      calls.push('connect:' + id)
      return new Promise<void>((resolve, reject) => {
        complete = (success) => {
          ready = success
          if (success) resolve()
          else reject(Error('通道不可用'))
        }
      })
    },
    screens: {
      start: async (ids: string[]) => {
        calls.push('screen:' + ids.join(',') + ':' + navigator.userActivation.isActive)
      },
    },
    files: {
      sendMany: (id: string, files: File[]) => calls.push('file:' + id + ':' + files[0].name),
    },
  } as unknown as RoomEngine
  function notice(text: string) {
    calls.push('notice:' + text)
  }
  function render() {
    root.render(
      <main>
        <div className="chat">
          <ChatHeader room={room} notice={notice} />
          <FileButton room={room} notice={notice} />
        </div>
      </main>,
    )
  }
  render()
  return {
    calls: () => calls,
    complete: (success: boolean) => complete(success),
    expire: () => {
      ready = false
      render()
    },
  }
}
