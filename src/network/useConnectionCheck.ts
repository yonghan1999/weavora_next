import { useEffect, useRef, useState } from 'react'
import { connectionSummaryKey, diagnose, servers } from './stun'

// A manual check is specific to this network. Changing adapters or enabling
// an accelerator may fire only a connection change, without going offline.
export function useConnectionCheck(stun: string) {
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)
  const nodes = servers(stun)
  useEffect(() => {
    const network = (navigator as Navigator & { connection?: EventTarget }).connection
    function clear() {
      request.current?.abort()
      request.current = null
      setBusy(false)
      setResult('')
    }
    clear()
    window.addEventListener('offline', clear)
    window.addEventListener('online', clear)
    network?.addEventListener('change', clear)
    return () => {
      request.current?.abort()
      window.removeEventListener('offline', clear)
      window.removeEventListener('online', clear)
      network?.removeEventListener('change', clear)
    }
  }, [stun])
  async function check() {
    if (request.current || !nodes.length) return
    const probe = (request.current = new AbortController())
    setBusy(true)
    setResult('')
    try {
      const list = await diagnose(nodes, probe.signal)
      // Retain only the message key; switching languages never repeats a probe.
      if (!probe.signal.aborted) setResult(connectionSummaryKey(list))
    } catch {
      if (!probe.signal.aborted) setResult('检测失败，请检查网络后重试。')
    } finally {
      if (!probe.signal.aborted) {
        request.current = null
        setBusy(false)
      }
    }
  }
  return { enabled: !!nodes.length, result, busy, check }
}
