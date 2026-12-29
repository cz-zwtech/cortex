/**
 * One link: a single open WebSocket between two nodes, whichever side dialed.
 *
 * Frames are JSON text:
 *   hello    { node, addresses, intent, roles }  sent on open and whenever it changes
 *   have     { origins: [{ origin, maxSeq }] }    what this side holds, sent once the link is ready
 *   records  { records: MeshRecord[] }           records the other side lacks
 *   route    RouteFrame                           a routed message or ack (router.ts)
 *
 * A link is ready when both ends are validated (a role announced, or relay or
 * gateway intent declared). Until then nothing but hellos cross. Once ready,
 * each side streams whatever the other lacks, tracked per origin from the
 * other's `have` and from every record either side has sent; that is the
 * whole sync, so a reconnect after any outage is the same exchange.
 */
import type WebSocket from 'ws'

import { isBusy, storageErrorCode, isRecord, sendableTo, type MeshLog, type MeshRecord } from './log.js'
import { isValidated, type Intent } from './nodes.js'
import { isRouteFrame, type RouteFrame } from './router.js'

/** `instance` is minted at each daemon start: a second link from one node under a new instance is that node after a restart. */
export type Hello = { node: string; addresses: string[]; intent: Intent; roles: string[]; instance?: string }
type Frame =
  | ({ t: 'hello'; v: 1 } & Hello)
  | { t: 'have'; origins: { origin: string; maxSeq: number }[] }
  | { t: 'records'; records: MeshRecord[] }
  | RouteFrame

const BATCH = 500
/** How long a frame the log was too busy to store waits before it is tried again. */
export const BUSY_RETRY_MS = 250

/** What taking each frame writes, for the busy log line. */
const OPERATION: Record<string, string> = { hello: 'hello (node table)', have: 'have', records: 'records (MeshLog.adopt)', route: 'route (router.receive)' }

const isHello = (f: Record<string, unknown>): boolean =>
  typeof f.node === 'string' && f.node.length > 0 &&
  Array.isArray(f.addresses) && f.addresses.every((a) => typeof a === 'string') &&
  (f.intent === 'node' || f.intent === 'relay' || f.intent === 'gateway') &&
  Array.isArray(f.roles) && f.roles.every((r) => typeof r === 'string')

export type LinkEvents = {
  self: () => Hello
  onHello: (link: Link) => void
  onRecords: (link: Link, adopted: number) => void
  onRoute: (link: Link, frame: RouteFrame) => void
  onClose: (link: Link) => void
}

export class Link {
  peer?: Hello
  lastPongAt = Date.now()
  openedAt = Date.now()
  /** The code and reason the other end closed this link with, when it did. */
  closedBy?: { code: number; reason: string }
  #peerHas = new Map<string, number>()
  #haveSent = false
  #haveReceived = false
  #closed = false
  #held: string[] | undefined
  /** Frames waiting behind one the log was too busy to take, in arrival order. */
  #busy: string[] | undefined

  constructor(
    readonly ws: WebSocket,
    readonly direction: 'out' | 'in',
    private log: MeshLog,
    private ev: LinkEvents,
    readonly url?: string,
  ) {
    ws.on('message', (data) => this.#receive(String(data)))
    ws.on('pong', () => (this.lastPongAt = Date.now()))
    ws.on('close', (code, reason) => {
      this.closedBy ??= { code, reason: String(reason) }
      this.#close()
    })
    ws.on('error', () => this.#close())
    this.sendHello()
  }

  get node(): string | undefined {
    return this.peer?.node
  }

  get ready(): boolean {
    const me = this.ev.self()
    return !this.#closed && !!this.peer && isValidated(me.intent, me.roles) && isValidated(this.peer.intent, this.peer.roles)
  }

  get live(): boolean {
    return !this.#closed && this.ws.readyState === this.ws.OPEN
  }

  sendHello(): void {
    this.#send({ t: 'hello', v: 1, ...this.ev.self() })
    this.#maybeHave()
  }

  /** Send everything the other side lacks. Cheap when it lacks nothing. */
  flush(): void {
    if (!this.ready || !this.#haveReceived) return
    for (const { origin, maxSeq } of this.log.origins()) {
      let since = this.#peerHas.get(origin) ?? 0
      while (since < maxSeq) {
        const batch = this.log.since(origin, since, BATCH)
        if (!batch.length) break
        // A kind kept from this peer's intent is skipped, and the cursor still passes it.
        const allowed = batch.filter((r) => sendableTo(r.kind, this.peer?.intent))
        if (allowed.length) this.#send({ t: 'records', records: allowed })
        since = batch[batch.length - 1]!.seq
        this.#peerHas.set(origin, since)
      }
    }
  }

  /** Send a routed frame; false unless the link is ready. */
  sendRoute(frame: RouteFrame): boolean {
    if (!this.ready || !this.live) return false
    this.#send(frame)
    return true
  }

  /** Ping now; resolves whether a pong came back within `ms`. */
  probe(ms: number): Promise<boolean> {
    const at = Date.now()
    try {
      this.ws.ping()
    } catch {
      return Promise.resolve(false)
    }
    return new Promise((ok) => setTimeout(() => ok(this.live && this.lastPongAt >= at), ms))
  }

  close(code = 1000, reason = ''): void {
    try {
      this.ws.close(code, reason)
    } catch {
      /* already gone */
    }
    this.#close()
  }

  #send(f: Frame): void {
    if (this.live) this.ws.send(JSON.stringify(f))
  }

  #maybeHave(): void {
    if (this.ready && !this.#haveSent) {
      this.#haveSent = true
      this.#send({ t: 'have', origins: this.log.origins() })
    }
  }

  /**
   * Take nothing from this link but hellos until release: frames wait. For a link whose node may
   * be a second live instance of one id, whose records would collide with the first's.
   */
  hold(): void {
    this.#held ??= []
  }

  /** Take the frames held since hold, in order. */
  release(): void {
    const held = this.#held ?? []
    this.#held = undefined
    for (const text of held) this.#receive(text)
  }

  /**
   * A busy log never ends the process (a throw here escapes the socket's message handler). The
   * frame and every later one wait, in order, and are taken again once the lock clears. Nothing
   * was stored, and nothing later may be: the sender's cursor has passed these records, and a
   * later one stored first would raise this side's maxSeq past the gap, so no `have` would ask
   * for them again.
   */
  #receive(text: string): void {
    if (this.#closed) return
    if (this.#busy) {
      this.#busy.push(text)
      return
    }
    try {
      this.#take(text)
    } catch (err) {
      const code = storageErrorCode(err)
      if (!code) throw err
      const op = OPERATION[(JSON.parse(text) as { t?: string }).t ?? ''] ?? 'an unknown frame'
      console.error(`cortex-mesh: log ${isBusy(err) ? 'busy' : `error ${code}`} in ${op}; the frame from ${this.peer?.node ?? 'a peer'} waits ${BUSY_RETRY_MS} ms to be taken again: ${(err as Error).message}`)
      this.#busy = [text]
      // Backpressure while the store fails: the peer holds its own frames rather than this queue growing for hours.
      this.#pauseSocket(true)
      setTimeout(() => this.#retryBusy(), BUSY_RETRY_MS).unref()
    }
  }

  #retryBusy(): void {
    const waiting = this.#busy ?? []
    this.#busy = undefined
    for (const [i, text] of waiting.entries()) {
      this.#receive(text)
      const again = this.#busy as string[] | undefined
      if (again) {
        again.push(...waiting.slice(i + 1))
        return
      }
    }
    this.#pauseSocket(false)
  }

  /** True while frames wait on a failing store and the socket is paused: no pongs are read meanwhile. */
  get holding(): boolean {
    return this.#busy !== undefined
  }

  #pauseSocket(on: boolean): void {
    const ws = this.ws as unknown as { pause?: () => void; resume?: () => void }
    try {
      if (on) ws.pause?.()
      else {
        ws.resume?.()
        // Pongs went unread while paused: start the dead-link clock afresh.
        this.lastPongAt = Date.now()
      }
    } catch {
      /* closing */
    }
  }

  #take(text: string): void {
    // Frames already buffered when the link closed are dropped: at shutdown the log behind them is closed too.
    if (this.#closed) return
    let f: Record<string, unknown>
    try {
      f = JSON.parse(text) as Record<string, unknown>
    } catch {
      return
    }
    if (this.#held && f.t !== 'hello') {
      this.#held.push(text)
      return
    }
    if (f.t === 'hello') {
      if (!isHello(f)) return this.close(4002, 'bad hello')
      const { node, addresses, intent, roles, instance } = f as unknown as Hello
      this.peer = { node, addresses, intent, roles, ...(typeof instance === 'string' && instance ? { instance } : {}) }
      this.ev.onHello(this)
      if (this.#closed) return
      this.#maybeHave()
      this.flush()
      return
    }
    if (!this.ready) return // nothing but hellos crosses until both ends are validated
    if (f.t === 'have' && Array.isArray(f.origins)) {
      for (const o of f.origins as { origin: unknown; maxSeq: unknown }[]) {
        if (typeof o.origin === 'string' && Number.isInteger(o.maxSeq)) this.#peerHas.set(o.origin, o.maxSeq as number)
      }
      this.#haveReceived = true
      this.flush()
      return
    }
    if (f.t === 'route') {
      if (!isRouteFrame(f)) return this.close(4004, 'bad route frame')
      this.ev.onRoute(this, f)
      return
    }
    if (f.t === 'records' && Array.isArray(f.records)) {
      const records = f.records as unknown[]
      if (!records.every(isRecord)) return this.close(4003, 'bad records')
      for (const r of records) this.#peerHas.set(r.origin, Math.max(this.#peerHas.get(r.origin) ?? 0, r.seq))
      // Nor is such a kind kept here if a peer sends it anyway.
      const intent = this.ev.self().intent
      this.ev.onRecords(this, this.log.adopt(records.filter((r) => sendableTo(r.kind, intent))))
    }
  }

  #close(): void {
    if (this.#closed) return
    this.#closed = true
    this.ev.onClose(this)
  }
}
