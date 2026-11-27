/**
 * PDF/image page rendering, ported from Cockpit Harness
 * `electron/knowledge/pageimage.mjs`.
 *
 * pdfjs-dist legacy + @napi-rs/canvas is stable on Node without native
 * compilation. The result is returned as bytes; the store owns the cache.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

export interface PageImage {
  buffer: Buffer
  width: number
  height: number
  kind: 'pdf' | 'image'
  mime: string
  pages?: number
}

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff'])
const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
}
const MAX_BYTES = 3 * 1024 * 1024

let runtimePromise: Promise<{ canvas: any; pdfjs: any }> | null = null
function runtime(): Promise<{ canvas: any; pdfjs: any }> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const canvas: any = await import('@napi-rs/canvas')
      ;(globalThis as any).DOMMatrix = canvas.DOMMatrix
      if (typeof (globalThis as any).Path2D === 'undefined') (globalThis as any).Path2D = canvas.Path2D
      const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs')
      return { canvas, pdfjs }
    })()
  }
  return runtimePromise
}

const openDocs = new Map<string, any>()

async function openPdf(file: string): Promise<any> {
  const mtime = statSync(file).mtimeMs
  const key = `${file}@${mtime}`
  const cached = openDocs.get(key)
  if (cached) return cached
  const { pdfjs } = await runtime()
  const data = new Uint8Array(readFileSync(file))
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, isEvalSupported: false, disableFontFace: true }).promise
  openDocs.clear()
  openDocs.set(key, doc)
  return doc
}

/** Render one page (or return the original image) as PNG/JPEG bytes. */
export async function pageImage(file: string, pageNo = 1, options: { scale?: number } = {}): Promise<PageImage> {
  const ext = extname(file).toLowerCase()
  if (!existsSync(file)) {
    const error = new Error(`source file no longer exists: ${file}`) as Error & { code?: string }
    error.code = 'not-found'
    throw error
  }
  if (IMAGE_EXT.has(ext)) {
    return { buffer: readFileSync(file), width: 0, height: 0, kind: 'image', mime: MIME[ext] || 'image/png' }
  }
  if (ext !== '.pdf') {
    const error = new Error(`this format has no page image: ${ext || '(no extension)'}`) as Error & { code?: string }
    error.code = 'no-page-image'
    throw error
  }
  const { canvas } = await runtime()
  const doc = await openPdf(file)
  const page = await doc.getPage(Math.max(1, Math.min(Number(pageNo) || 1, doc.numPages)))
  const render = async (scale: number) => {
    const viewport = page.getViewport({ scale })
    const target = canvas.createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height))
    const context = target.getContext('2d')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, target.width, target.height)
    await page.render({ canvasContext: context, viewport, canvas: target }).promise
    return { buffer: target.toBuffer('image/png') as Buffer, width: target.width as number, height: target.height as number }
  }
  let output = await render(options.scale ?? 1.6)
  if (output.buffer.length > MAX_BYTES) output = await render(Math.max(1, (options.scale ?? 1.6) * 0.65))
  return { ...output, kind: 'pdf', mime: 'image/png', pages: doc.numPages }
}
