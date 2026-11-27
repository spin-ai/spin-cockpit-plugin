/**
 * Transport helpers for `/cockpit-api`.
 *
 * Reads are `GET`, human review actions are `POST`, and the change stream is
 * one `EventSource` on the same path prefix. Nothing here mutates state without
 * an explicit user click, so the panel cannot race the agent.
 */

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/cockpit-api/${path}`, { credentials: 'same-origin', ...init })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    // 404 from this prefix means the host never mounted the bundle: the profile
    // changed after the process started, so the route table predates it.
    const message = response.status === 404
      ? '宿主还没加载 Cockpit 插件——改过 profile 后需要重启 dsh（dsh --profile <name>）。'
      : String((body as { error?: string })?.error || `HTTP ${response.status}`)
    throw new ApiError(response.status, message)
  }
  return body as T
}

/** Read one route. */
export function read<T>(path: string, signal?: AbortSignal): Promise<T> {
  return call<T>(path, signal ? { signal } : {})
}

/** Run one human review action. */
export function write<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  return call<T>(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export interface ChangeEvent {
  kind: string
  action: string
  at: number
}

/**
 * Subscribe to `/cockpit-api/events`.
 * @param onChange - called for every server change event.
 * @returns the disposer; also reports connection state through `onState`.
 */
export function subscribe(onChange: (event: ChangeEvent) => void, onState?: (online: boolean) => void): () => void {
  const source = new EventSource('/cockpit-api/events')
  source.addEventListener('change', (message) => {
    try {
      onChange(JSON.parse((message as MessageEvent).data) as ChangeEvent)
    } catch { /* a malformed frame must not break the view */ }
  })
  source.addEventListener('open', () => onState?.(true))
  source.addEventListener('error', () => onState?.(false))
  return () => source.close()
}

/** Compose a query string, dropping empty values. */
export function qs(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}
