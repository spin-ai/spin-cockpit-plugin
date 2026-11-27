/**
 * Tiny HTTP helpers shared by the plugin web faces: JSON responses, bounded
 * body reads, and one error type that carries its status.
 *
 * Node-only: imported by host halves (`webServer` routes), never by a client
 * bundle.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** A request the route table understands no further than its status. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function send(res: ServerResponse, value: unknown, status = 200): void {
  const body = JSON.stringify(value === undefined ? null : value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

export function fail(res: ServerResponse, error: unknown): void {
  const status = error instanceof HttpError ? error.status : 500
  const message = error instanceof HttpError ? error.message : String((error as Error)?.message || error)
  send(res, { error: message }, status)
}

/** Read a JSON request body, refusing oversize payloads before buffering them whole. */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] || '')
  if (!type.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'expected application/json')
  }
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, `body exceeds ${maxBytes} bytes`)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.byteLength
    if (size > maxBytes) throw new HttpError(413, `body exceeds ${maxBytes} bytes`)
    chunks.push(buffer)
  }
  if (size === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HttpError(400, 'body is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

/** Require a non-empty string member, trimming surrounding whitespace. */
export function text(body: Record<string, unknown>, name: string): string {
  const value = body[name]
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${name} is required`)
  return value.trim()
}

/** Read an optional string member; `undefined` when absent or blank. */
export function optional(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** Read a boolean member with a default when absent. */
export function flag(body: Record<string, unknown>, name: string, fallback: boolean): boolean {
  const value = body[name]
  return typeof value === 'boolean' ? value : fallback
}

/** Read one of a fixed set, rejecting anything else. */
export function choice<T extends string>(body: Record<string, unknown>, name: string, allowed: readonly T[]): T {
  const value = body[name]
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new HttpError(400, `${name} must be one of ${allowed.join(', ')}`)
  }
  return value as T
}
