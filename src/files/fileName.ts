export const chatFileLimit = 5 * 1024 * 1024

// Refuse ambiguous names on both ends. Never reinterpret a path as a basename
// or change a file's extension after the recipient has seen the offer.
export function validFile(name: unknown, size: unknown) {
  if (typeof name !== 'string' || name.length > 255 || typeof size !== 'number') return false
  const normalized = name.normalize('NFKC')
  return (
    Number.isSafeInteger(size) &&
    size >= 0 &&
    !!normalized &&
    !/[\p{C}\p{Zl}\p{Zp}<>:"/\\|?*]|^\s|[.\s]$/u.test(normalized) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|clock\$|com\d|lpt\d)\s*(\.|$)/i.test(normalized)
  )
}
