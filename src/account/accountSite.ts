import { isIpTestCenter, OFFICIAL, publicNode } from '../network/directory'

// Only an explicit development build or a confirmed developer action can
// select HTTP. Never grant that capability to an invite or a guest setting.
export function ipTestServer(input: string): string | undefined {
  const match = /^(?:(?:http|ws):\/\/)?(\[[a-f\d:]+\]|[\d.]+)(?::([1-9]\d{0,4}))?(?:\/ws|\/)?$/i.exec(
    input.trim(),
  )
  if (!match) return
  const port = match[2] && match[2] !== '80' ? ':' + match[2] : ''
  const center = 'ws://' + match[1].toLowerCase() + port + '/ws'
  if (isIpTestCenter(center)) return center
}

const packaged = import.meta.env.VITE_WEAVORA_TEST_CENTER as string | undefined
if (packaged && !isIpTestCenter(packaged)) throw Error('Invalid VITE_WEAVORA_TEST_CENTER')
const bundledTestCenter = packaged || ''
// Prefill the developer form without granting the regular app access to HTTP.
export const testHostPreset = packaged ? new URL(packaged).host : '101.42.1.164:18080'
// Keep a test binary and the regular build independent on a shared desktop.
const siteKey = 'weavora.developer.loginSite.v1.' + (bundledTestCenter || 'default')

function validSite(site: string) {
  return isIpTestCenter(site) || (site.startsWith('wss:') && publicNode(site))
}

function savedChoice() {
  try {
    const choice = localStorage.getItem(siteKey)
    if (choice && validSite(choice)) return choice
  } catch {
    // A locked browser profile can still use the selected site in memory.
  }
  return ''
}
let selected = savedChoice() || bundledTestCenter

export function loginHome(guest: string) {
  return selected || (publicNode(guest) && guest.startsWith('wss:') ? guest : OFFICIAL)
}

export function selectedTestSite(site: string) {
  return !!selected && site === selected && isIpTestCenter(site)
}

export function selectLoginSite(site: string) {
  if (!validSite(site)) return false
  selected = site
  try {
    localStorage.setItem(siteKey, site)
    return true
  } catch {
    return false
  }
}
