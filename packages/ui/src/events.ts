/**
 * Server-sent change notifications for the browser face.
 *
 * The tool bundles write to the stores from the agent side, so a browser view
 * that only fetches on demand goes stale the moment a `cockpit_*` tool runs.
 * This hub is deliberately dumb: one event name, an opaque kind, and a
 * heartbeat. It carries no record payloads, so nothing private leaves the
 * configured data directory through this channel.
 */

import type { ServerResponse } from 'node:http'

export interface ChangeEvent {
  /** Which store changed: `wiki`, `knowledge`, `memory`, or `persona`. */
  kind: string
  /** The action that produced the change, for a client-side refresh decision. */
  action: string
  /** Epoch milliseconds of the change. */
  at: number
}

export class EventHub {
  private readonly clients = new Set<ServerResponse>()
  private timer: NodeJS.Timeout | undefined

  constructor(private readonly heartbeatMs: number) {}

  /** Attach one event stream; the caller must not write to the response again. */
  attach(res: ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': cockpit events\n\n')
    this.clients.add(res)
    res.on('close', () => {
      this.clients.delete(res)
      this.stopWhenIdle()
    })
    this.start()
  }

  /** Publish one change to every attached stream. */
  emit(kind: string, action: string): void {
    const payload: ChangeEvent = { kind, action, at: Date.now() }
    const frame = `event: change\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of this.clients) client.write(frame)
  }

  /** Close every stream and stop the heartbeat. */
  close(): void {
    for (const client of this.clients) client.end()
    this.clients.clear()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      for (const client of this.clients) client.write(': ping\n\n')
    }, this.heartbeatMs)
    this.timer.unref?.()
  }

  private stopWhenIdle(): void {
    if (this.clients.size > 0 || !this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
