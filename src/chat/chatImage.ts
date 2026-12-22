import { t } from '../i18n'

// Only call images have to fit a single authenticated relay control frame.
// The hall and DMs carry a tiny thumbnail and fetch the large JPEG on demand.
const profiles = {
  call: { maxUrl: 34_000, sides: [640, 480, 360, 256, 160] },
  preview: { maxUrl: 2423, sides: [128, 96, 64, 48, 32] },
  post: { maxUrl: 690_000, sides: [1600, 1280, 960, 640] },
}
type ImageUse = keyof typeof profiles
const header = 'data:image/jpeg;base64,'

export async function chatImage(file: File, budget: number | 'preview' | 'post' = profiles.call.maxUrl) {
  const mode = typeof budget === 'number' ? 'call' : budget
  const { maxUrl, sides } = profiles[mode]
  const limit = typeof budget === 'number' ? Math.min(maxUrl, budget) : maxUrl
  if (!/^image\/(?:png|jpeg|webp)$/.test(file.type) || !file.size || file.size > 16 * 1024 ** 2)
    throw Error(t('聊天图片支持 16 MiB 以内的 PNG、JPEG 和 WebP，原图可通过文件发送。'))
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file)
    if (bitmap.width * bitmap.height > 32_000_000) throw Error()
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { alpha: false })!
    for (const side of sides) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height))
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      for (const quality of [0.83, 0.62, 0.46]) {
        const encoded = canvas.toDataURL('image/jpeg', quality)
        if (encoded.length > limit + 2048 || !encoded.startsWith(header)) continue
        // Canvas may embed a default ICC profile even after a fresh draw.
        // Send just the JFIF header, coding tables and pixels.
        let raw = atob(encoded.slice(header.length))
        const start = raw.indexOf('\xff\xe2')
        if (start >= 2 && start < 24 && raw.startsWith('ICC_PROFILE\0', start + 4)) {
          const length = raw.charCodeAt(start + 2) * 256 + raw.charCodeAt(start + 3)
          raw = raw.slice(0, start) + raw.slice(start + 2 + length)
        }
        const image = header + btoa(raw)
        if (image.length <= limit && validImage(image, mode)) return image
      }
    }
  } catch {
    // Don't surface browser decoder details or local paths.
  } finally {
    bitmap?.close()
  }
  throw Error(t('无法生成聊天图片，请改用发送文件。'))
}

// Inspect baseline JPEG dimensions *before* exposing any received image
// to the renderer. Deny arbitrary URLs, SVG, metadata and oversized frames.
export function validImage(value: unknown, mode: ImageUse = 'call'): value is string {
  const { maxUrl, sides } = profiles[mode]
  if (typeof value !== 'string' || value.length > maxUrl || !value.startsWith(header)) return false
  try {
    const raw = atob(value.slice(header.length))
    const word = (offset: number) => raw.charCodeAt(offset) * 256 + raw.charCodeAt(offset + 1)
    if (word(0) !== 0xffd8 || word(raw.length - 2) !== 0xffd9) return false
    let frame = false
    for (let i = 2; i + 4 < raw.length;) {
      const marker = word(i)
      const length = word(i + 2)
      if (length < 2 || i + 2 + length > raw.length) return false
      if (marker === 0xffc0) {
        if (frame || length !== 17 || raw.charCodeAt(i + 4) !== 8) return false
        const h = word(i + 5),
          w = word(i + 7)
        if (!w || !h || Math.max(h, w) > sides[0]) return false
        frame = true
      } else if (marker === 0xffda) {
        return frame && length === 12 && !/\xff[^\x00\xd0-\xd7]/.test(raw.slice(i + 2 + length, -2))
      } else if (marker === 0xffe0) {
        if (i !== 2 || length !== 16 || !raw.startsWith('JFIF\0', i + 4)) return false
      } else if (![0xffdb, 0xffc4, 0xffdd].includes(marker)) return false
      i += 2 + length
    }
  } catch {
    // Malformed base64.
  }
  return false
}
