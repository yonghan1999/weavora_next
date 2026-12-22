import game from './locales/game'
import player from './locales/player'
import party from './locales/party'
import sound from './locales/sound'
import rooms from './locales/rooms'
import app from './locales/app'
import desktop from './locales/desktop'
import preferences from './locales/preferences'
import audio from './locales/audio'
import friends from './locales/friends'
import chat from './locales/chat'
import invites from './locales/invites'
import files from './locales/files'
import network from './locales/network'
import relay from './locales/relay'
import rtc from './locales/rtc'
import screen from './locales/screen'

export type Language = 'zh-CN' | 'en'
export type Preference = Language | 'auto'
const storageKey = 'weavora.language'
const english = new Map<string, string>(
  Object.entries({
    ...player,
    ...game,
    ...party,
    ...sound,
    ...rooms,
    ...app,
    ...desktop,
    ...preferences,
    ...audio,
    ...chat,
    ...invites,
    ...friends,
    ...files,
    ...network,
    ...relay,
    ...rtc,
    ...screen,
  }),
)
const subscribers = new Set<() => void>()
function read(): Preference {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved === 'en' || saved === 'zh-CN') return saved
  } catch {
    // A temporary profile may disable storage.
  }
  return 'auto'
}
let preference = read()
function resolve(): Language {
  if (preference !== 'auto') return preference
  if (typeof document === 'undefined') return 'zh-CN'
  return /^zh\b/i.test(navigator.language) ? 'zh-CN' : 'en'
}
let current = resolve()
export const locale = () => current
export const languagePreference = () => preference
export const languageSnapshot = () => preference + '/' + current
export function onLanguageChange(fn: () => void) {
  subscribers.add(fn)
  return () => {
    subscribers.delete(fn)
  }
}
function sync() {
  current = resolve()
  document.documentElement.lang = current
  document.title = t('织界 Lite')
  for (const fn of subscribers) fn()
}
export function setLanguage(value: Preference) {
  preference = value
  try {
    localStorage.setItem(storageKey, preference)
  } catch {
    // Keep the choice for this session.
  }
  sync()
}
// Only apply to application messages. User text, account names and filenames
// are always passed as values and never interpreted as translation keys.
export function t(key: string, values?: Record<string, string | number>): string {
  const pattern = current === 'en' ? (english.get(key) ?? key) : key
  return values
    ? pattern.replace(/\{(\w+)\}/g, (part, name) =>
        Object.hasOwn(values, name) ? String(values[name]) : part,
      )
    : pattern
}
if (typeof window !== 'undefined') {
  sync()
  window.addEventListener('languagechange', () => {
    if (preference === 'auto') sync()
  })
  window.addEventListener('storage', (event) => {
    if (event.key === storageKey || event.key === null) {
      preference = read()
      sync()
    }
  })
}
