import { createRoot } from 'react-dom/client'
import { Chat } from '../../src/chat/Chat'
import type { RoomLease } from '../../src/rooms/roomLease'
import { Room } from '../../src/rtc/rtc'
import '../../src/style.css'

// Render the production chat against two real, local-only RTC clients.
// Only the permanent membership and preference controls are supplied here.
export function mount(permanent: boolean) {
  const root = createRoot(document.getElementById('root')!)
  const track = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
  const options = { allowLocal: true, stun: [], server: '', lan: '', track }
  const noop = () => {}
  const room = new Room({ name: 'Ace [1]', avatar: '' }, options, render, noop, noop)
  const guest = new Room({ name: 'Rain Drop', avatar: '' }, options, noop, noop, noop)
  const lease = permanent
    ? ({
        center: 'wss://site.test/ws',
        userId: 'user',
        roomId: 'team',
        manager: false,
        details: { room: { name: 'Sunset', ownerId: 'owner' } },
      } as RoomLease)
    : undefined
  let enabled = true
  let alerts = true
  let message = ''
  function render() {
    root.render(
      <main>
        <div className="room">
          <aside />
          <Chat
            room={room}
            lease={lease}
            history={enabled}
            alerts={alerts}
            invite={noop}
            notice={(text) => {
              message = text
              render()
            }}
          />
        </div>
        {message && <output>{message}</output>}
      </main>,
    )
  }
  room.create('Temporary', 4)
  return {
    async join() {
      await guest.join(await room.offer())
      await room.accept(guest.state.answer)
    },
    silenced(silenced: boolean) {
      room['edit'](room.state.me, { silenced })
    },
    save(value: boolean) {
      enabled = value
      render()
    },
    alerts(value: boolean) {
      alerts = value
      render()
    },
    send(text: string) {
      guest.send(text)
    },
    async picture() {
      const canvas = document.createElement('canvas')
      const image = await new Promise<Blob>((resolve) => canvas.toBlob((data) => resolve(data!)))
      await guest.sendImage(new File([image], 'example.png', { type: 'image/png' }))
    },
    received() {
      return guest.state.messages
        .filter((m) => m.from === room.state.me)
        .map((m) => ({ text: m.text, image: !!m.image, recalled: !!m.recalled }))
    },
    recall() {
      guest.recall(guest.state.messages.at(-1)!.id)
    },
  }
}
