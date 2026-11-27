/**
 * File format classification and text decoding, ported from Cockpit Harness
 * `electron/file-kinds.mjs`.
 *
 * Callers own the I/O; these functions only decide whether bytes are safe to
 * treat as text and which native preview kind a path belongs to.
 */

export const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'ico', 'bmp', 'avif', 'tif', 'tiff'])
export const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov'])
export const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac'])
export const OFFICE_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx', 'pptm', 'odt', 'ods', 'odp'])
export const TEXT_EXT = new Set([
  'md', 'markdown', 'txt', 'text', 'log', 'csv', 'json', 'yaml', 'yml', 'ini', 'toml', 'sql',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'sh', 'zsh',
  'html', 'htm', 'css', 'xml', 'svg',
])
export const PREVIEW_NATIVE_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT, ...AUDIO_EXT, 'pdf'])

export interface DecodedText {
  text: string
  encoding?: string
}

/**
 * Decode text with a BOM check, strict UTF-8, then GB18030. Returns `null` when
 * none of them produce a clean string.
 */
export function decodeText(buf: Uint8Array): DecodedText | null {
  const strip = (value: string) => value.replace(/^\uFEFF/, '')
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: strip(Buffer.from(buf).toString('utf16le')), encoding: 'utf-16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff && buf.length % 2 === 0) {
    const swapped = Buffer.from(buf)
    swapped.swap16()
    return { text: strip(swapped.toString('utf16le')), encoding: 'utf-16be' }
  }
  try {
    return { text: strip(new TextDecoder('utf-8', { fatal: true }).decode(buf)) }
  } catch { /* not UTF-8 */ }
  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(buf)
    if (text && !(text.match(/\uFFFD/g) || []).length) return { text, encoding: 'gb18030' }
  } catch { /* not GB18030 */ }
  return null
}

/** NUL bytes plus a high control-character ratio mean the bytes are binary. */
export function looksBinary(buf: Uint8Array, text: string | null | undefined): boolean {
  if (buf.subarray(0, 8192).includes(0)) return true
  if (!text) return false
  const ctrl = (text.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || []).length
  return ctrl >= 2 && ctrl / Math.max(1, text.length) > 0.02
}

export type FileKind =
  | { kind: 'native'; ext: string; size: number }
  | { kind: 'image'; ext: string; size: number }
  | { kind: 'office'; ext: string; size: number }
  | { kind: 'text'; ext: string; size: number; text: string; encoding?: string }
  | { kind: 'binary'; ext: string; size: number; reason: string }
  | { kind: 'too-large'; ext: string; size: number; maxBytes: number }

/**
 * Classify one file for reading. Native preview kinds (image/video/audio/pdf)
 * are reported before the text-size limit, matching Cockpit.
 */
export function classifyFile(input: {
  ext: string
  size: number
  buf?: Uint8Array
  maxBytes?: number
}): FileKind {
  const ext = String(input.ext || '').toLowerCase().replace(/^\./, '')
  const size = Number(input.size) || 0
  const maxBytes = Number(input.maxBytes) || 2 * 1024 * 1024
  if (IMAGE_EXT.has(ext)) return { kind: 'image', ext, size }
  if (VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext) || ext === 'pdf') return { kind: 'native', ext, size }
  if (OFFICE_EXT.has(ext)) return { kind: 'office', ext, size }
  if (size > maxBytes) return { kind: 'too-large', ext, size, maxBytes }
  const buf = input.buf
  if (!buf) return { kind: 'binary', ext, size, reason: 'no-bytes' }
  const decoded = decodeText(buf)
  if (!decoded || looksBinary(buf, decoded.text)) {
    return { kind: 'binary', ext, size, reason: decoded ? 'control-chars' : 'non-utf8' }
  }
  return { kind: 'text', ext, size, text: decoded.text, ...(decoded.encoding ? { encoding: decoded.encoding } : {}) }
}

/** True when a document parser should handle this extension. */
export function isDocumentExt(ext: string): boolean {
  const name = String(ext || '').toLowerCase().replace(/^\./, '')
  return OFFICE_EXT.has(name) || name === 'pdf' || name === 'epub' || TEXT_EXT.has(name)
}
