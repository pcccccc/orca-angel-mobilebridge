// Worker-side live frame pump for the in-window Device Preview sidebar panel.
// Streams MJPEG frames from a remote Bridge preview session (with automatic PNG snapshot fallback),
// pushes frames directly to subscribed panels via `orca.panels.post` (<= 220 KB per chunk,
// budgeted cleanly inside Orca's 200 posts / 10s limit so `orca.plugin.request` is NEVER exhausted
// by frame traffic), and disconnects automatically when no panel is visible.
import { request as httpRequest, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AppleOsFamily, Platform } from '../types'
import { JpegScaler, readJpegSize, type PreviewQuality } from './jpeg-scaler'

export type { PreviewQuality }

export type PreviewTarget = {
  previewUrl: string
  hasMjpeg: boolean
  deviceName: string
  host: string
  platform: Platform
  osFamily?: AppleOsFamily
  udid: string
  workspaceId: string
  orientation?: PreviewOrientation
}

export type PreviewOrientation = 'portrait' | 'landscape_left' | 'landscape_right'
export type PreviewAppearance = 'light' | 'dark'

export type PreviewPanelState = {
  active: boolean
  udid?: string
  deviceName?: string
  host?: string
  platform?: Platform
  osFamily?: AppleOsFamily
  isFoldable?: boolean
  mode?: 'mjpeg' | 'snapshot'
  orientation?: PreviewOrientation
  hingeAngle?: number
  appearance?: PreviewAppearance
  quality?: PreviewQuality
  previewUrl?: string
  error?: string
}

export type PreviewFrameResponse = {
  ok: boolean
  seq?: number
  mime?: 'image/jpeg' | 'image/png'
  mode?: 'mjpeg' | 'snapshot'
  duoInner?: boolean
  chunk?: string
  totalLength?: number
  error?: string
}

export type PreviewFrameChunk = {
  seq: number
  idx: number
  total: number
  mime: 'image/jpeg' | 'image/png'
  mode: 'mjpeg' | 'snapshot'
  duoInner?: boolean
  chunk: string
}

export type PreviewStreamPumpOptions = {
  onChunk?: (panelId: string, chunk: PreviewFrameChunk) => void
  onState?: (panelId: string, state: PreviewPanelState) => void
  onExpired?: (target: PreviewTarget) => void
}

type CachedFrame = {
  seq: number
  b64: string
  mime: 'image/jpeg' | 'image/png'
  mode: 'mjpeg' | 'snapshot'
  duoInner?: boolean
}

type Subscriber = {
  expiresAt: number
  lastPushedSeq: number
}

// Orca's `panels.post` contract: max 256 KiB per message, 200 messages per 10 seconds.
// Smooth 55ms pacing (~18.2 fps for 1-chunk frames) prevents burning the 10s quota in a burst
// and freezing for seconds on screens with continuous animations.
const POST_CHUNK_CHARS = 220_000
const POST_WINDOW_MS = 10_000
const MAX_POSTS_PER_WINDOW = 190
const MIN_PUSH_INTERVAL_MS = 55
const SUBSCRIBER_TTL_MS = 12_000
const SNAPSHOT_INTERVAL_MS = 400

const DEFAULT_CHUNK_CHARS = 220_000
const MIN_CHUNK_CHARS = 64_000
const MAX_CHUNK_CHARS = 2_000_000
const FRAME_RING_SIZE = 4
const IDLE_STOP_MS = 6_000
const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])

export class PreviewStreamPump {
  private readonly onChunk?: (panelId: string, chunk: PreviewFrameChunk) => void
  private readonly onState?: (panelId: string, state: PreviewPanelState) => void
  private readonly onExpired?: (target: PreviewTarget) => void

  private target: PreviewTarget | null = null
  private streamReq: ClientRequest | null = null
  private mode: 'mjpeg' | 'snapshot' = 'mjpeg'
  private orientation: PreviewOrientation = 'portrait'
  private hingeAngle = 180
  private appearance: PreviewAppearance = 'light'
  private seq = 0
  private frames = new Map<number, CachedFrame>()
  private lastError: string | undefined
  private waiters = new Set<() => void>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private sharpenTimer: ReturnType<typeof setTimeout> | undefined
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined
  private snapshotInFlight = false
  private lastSnapAt = 0
  private streamStartedAt = 0
  private lastFrameAt = 0
  private lastPushAt = 0

  private subscribers = new Map<string, Subscriber>()
  private postTimestamps: number[] = []
  private lastRawFrame: Buffer | null = null
  private readonly scaler = new JpegScaler()

  constructor(options: PreviewStreamPumpOptions = {}) {
    this.onChunk = options.onChunk
    this.onState = options.onState
    this.onExpired = options.onExpired
  }

  setTarget(target: PreviewTarget | null): PreviewPanelState {
    const sameDevice = Boolean(target && this.target && target.udid === this.target.udid && target.host === this.target.host)
    this.stopStream()
    this.target = target
    this.seq = 0
    this.frames.clear()
    this.lastRawFrame = null
    this.lastError = undefined
    this.mode = target?.hasMjpeg ? 'mjpeg' : 'snapshot'
    if (target?.orientation) {
      this.orientation = target.orientation
    } else if (!sameDevice) {
      this.orientation = 'portrait'
    }
    if (!sameDevice) {
      this.hingeAngle = 180
      this.appearance = 'light'
    }
    for (const sub of this.subscribers.values()) sub.lastPushedSeq = 0
    if (target) {
      if (target.hasMjpeg) this.scaler.warmup()
      if (this.hasLiveSubscribers()) this.ensureUpstream()
    }
    return this.state()
  }

  state(): PreviewPanelState {
    if (!this.target) return { active: false, ...(this.lastError ? { error: this.lastError } : {}) }
    const isFoldable = this.target.platform === 'ios' && /\bduo\b|\bfold\b/i.test(this.target.deviceName)
    return {
      active: true,
      udid: this.target.udid,
      deviceName: this.target.deviceName,
      host: this.target.host,
      platform: this.target.platform,
      ...(this.target.osFamily ? { osFamily: this.target.osFamily } : {}),
      ...(isFoldable ? { isFoldable: true, hingeAngle: this.hingeAngle } : {}),
      mode: this.mode,
      orientation: this.orientation,
      appearance: this.appearance,
      quality: this.scaler.quality(),
      previewUrl: this.target.previewUrl,
      ...(this.lastError ? { error: this.lastError } : {})
    }
  }

  /** Registers/renews a panel's push subscription so frames arrive via `orca.panels.post` with zero polling requests. */
  subscribe(panelId: string, active: boolean, reset = false): PreviewPanelState {
    const id = panelId || 'default'
    if (!active) {
      this.subscribers.delete(id)
      if (!this.hasLiveSubscribers()) this.stopStream()
      return this.state()
    }
    const existing = this.subscribers.get(id)
    if (reset || !existing) this.lastPushAt = 0
    this.subscribers.set(id, {
      expiresAt: Date.now() + SUBSCRIBER_TTL_MS,
      lastPushedSeq: reset || !existing ? 0 : existing.lastPushedSeq
    })
    if (this.target) {
      if (
        reset &&
        this.streamReq &&
        this.lastFrameAt < this.streamStartedAt &&
        Date.now() - this.streamStartedAt > 2_000
      ) {
        const stale = this.streamReq
        this.streamReq = null
        stale.destroy()
      }
      if (!this.streamReq && !this.snapshotTimer && this.target.hasMjpeg) {
        this.mode = 'mjpeg'
      }
      this.ensureUpstream()
      // Defer push by one tick so the `preview.subscribe` RPC response lands before pushed frame chunks.
      const t = setTimeout(() => {
        if (this.hasLiveSubscribers()) this.flushPush()
      }, 10)
      ;(t as { unref?: () => void }).unref?.()
    }
    return this.state()
  }

  private pruneSubscribers(now = Date.now()): void {
    for (const [id, sub] of this.subscribers) {
      if (sub.expiresAt <= now) this.subscribers.delete(id)
    }
  }

  private hasLiveSubscribers(): boolean {
    this.pruneSubscribers()
    return this.subscribers.size > 0
  }

  private ensureUpstream(): void {
    if (!this.target) return
    this.bumpIdle()
    if (this.mode === 'mjpeg') {
      this.startMjpegStream()
    } else {
      this.startSnapshotLoop()
    }
  }

  private pushFrame(
    b64: string,
    mime: 'image/jpeg' | 'image/png',
    mode: 'mjpeg' | 'snapshot',
    duoInner?: boolean
  ): void {
    this.seq++
    this.lastFrameAt = Date.now()
    this.frames.set(this.seq, { seq: this.seq, b64, mime, mode, ...(duoInner ? { duoInner: true } : {}) })
    while (this.frames.size > FRAME_RING_SIZE) {
      const oldest = this.frames.keys().next().value
      if (oldest !== undefined) this.frames.delete(oldest)
      else break
    }
    this.notifyWaiters()
    this.flushPush()
  }

  private flushPush(): void {
    if (!this.onChunk) return
    const now = Date.now()
    this.pruneSubscribers(now)
    if (this.subscribers.size === 0) {
      this.stopStream()
      return
    }
    const latest = this.frames.get(this.seq)
    if (!latest) return

    // Collect subscribers that haven't received this latest frame yet.
    const recipients: [string, Subscriber][] = []
    for (const entry of this.subscribers.entries()) {
      if (entry[1].lastPushedSeq < latest.seq) recipients.push(entry)
    }
    if (recipients.length === 0) return

    // Prune post timestamps outside the 10-second sliding window.
    const cutoff = now - POST_WINDOW_MS
    while (this.postTimestamps.length > 0 && this.postTimestamps[0]! <= cutoff) {
      this.postTimestamps.shift()
    }

    const totalChunks = Math.max(1, Math.ceil(latest.b64.length / POST_CHUNK_CHARS))
    const needed = totalChunks * recipients.length
    if (needed > MAX_POSTS_PER_WINDOW) return

    // Pace continuous streams evenly across the 10s window so animated apps never burst-and-freeze.
    const minGap = MIN_PUSH_INTERVAL_MS * needed
    const sinceLast = this.lastPushAt > 0 ? now - this.lastPushAt : minGap
    if (sinceLast < minGap) {
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined
          this.flushPush()
        }, Math.max(10, minGap - sinceLast))
        ;(this.flushTimer as { unref?: () => void }).unref?.()
      }
      return
    }

    if (this.postTimestamps.length + needed > MAX_POSTS_PER_WINDOW) {
      // Wait until just enough old posts expire from the 10s window, then send whatever frame is newest.
      if (!this.flushTimer) {
        const overflow = this.postTimestamps.length + needed - MAX_POSTS_PER_WINDOW
        const expireIdx = Math.min(overflow - 1, this.postTimestamps.length - 1)
        const waitMs = Math.max(30, this.postTimestamps[expireIdx]! + POST_WINDOW_MS + 40 - now)
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined
          this.flushPush()
        }, waitMs)
        ;(this.flushTimer as { unref?: () => void }).unref?.()
      }
      return
    }

    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }

    this.lastPushAt = now
    for (const [panelId, sub] of recipients) {
      for (let idx = 0; idx < totalChunks; idx++) {
        const start = idx * POST_CHUNK_CHARS
        this.onChunk(panelId, {
          seq: latest.seq,
          idx,
          total: totalChunks,
          mime: latest.mime,
          mode: latest.mode,
          ...(latest.duoInner ? { duoInner: true } : {}),
          chunk: latest.b64.slice(start, start + POST_CHUNK_CHARS)
        })
        this.postTimestamps.push(now)
      }
      sub.lastPushedSeq = latest.seq
    }
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (!this.hasLiveSubscribers()) {
        this.stopStream()
      } else {
        this.bumpIdle()
      }
    }, IDLE_STOP_MS)
    ;(this.idleTimer as { unref?: () => void }).unref?.()
  }

  private notifyWaiters(): void {
    const list = [...this.waiters]
    this.waiters.clear()
    for (const wake of list) wake()
  }

  private notifySubscribersState(): void {
    if (!this.onState) return
    const st = this.state()
    for (const panelId of this.subscribers.keys()) {
      this.onState(panelId, st)
    }
  }

  private startMjpegStream(): void {
    if (this.streamReq || !this.target || !this.target.hasMjpeg) return
    this.streamStartedAt = Date.now()
    const sep = this.target.previewUrl.includes('?') ? '&' : '?'
    const streamUrl = `${this.target.previewUrl}/stream${sep}q=${encodeURIComponent(this.scaler.quality())}`
    const requestFn = streamUrl.startsWith('https://') ? httpsRequest : httpRequest
    const req = requestFn(streamUrl, (res) => {
      if (res.statusCode === 404 || res.statusCode === 410) {
        res.resume()
        this.handleExpiredSession()
        return
      }
      if ((res.statusCode ?? 500) >= 400) {
        res.resume()
        this.streamReq = null
        this.mode = 'snapshot'
        this.notifyWaiters()
        if (this.hasLiveSubscribers()) this.startSnapshotLoop()
        return
      }
      this.mode = 'mjpeg'
      this.lastError = undefined
      let buf: Buffer = Buffer.alloc(0)
      res.on('data', (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        if (buf.length > 8 * 1024 * 1024) buf = buf.subarray(-2 * 1024 * 1024)
        let latestJpeg: Buffer | null = null
        let latestRemoteScaled = false
        let latestDuoHeader: boolean | undefined
        while (true) {
          const start = buf.indexOf(SOI)
          if (start < 0) {
            if (buf.length > 256) buf = buf.subarray(-256)
            break
          }
          const end = buf.indexOf(EOI, start + 2)
          if (end < 0) {
            const keepFrom = Math.max(0, start - 256)
            if (keepFrom > 0) buf = buf.subarray(keepFrom)
            break
          }
          const hdr = start > 0 ? buf.subarray(Math.max(0, start - 256), start).toString('latin1') : ''
          latestRemoteScaled = /x-scaled:\s*1/i.test(hdr)
          const duoMatch = /x-duo-inner:\s*([01])/i.exec(hdr)
          latestDuoHeader = duoMatch ? duoMatch[1] === '1' : undefined
          latestJpeg = buf.subarray(start, end + 2)
          buf = buf.subarray(end + 2)
        }
        if (latestJpeg && latestJpeg.length > 100) {
          const copy = Buffer.from(latestJpeg)
          // Deduplicate byte-identical idle frames so static screens spend 0 posts of the 200/10s quota.
          if (this.lastRawFrame && this.lastRawFrame.length === copy.length && this.lastRawFrame.equals(copy)) {
            return
          }
          this.lastRawFrame = copy
          const isFoldable = Boolean(this.target && this.target.platform === 'ios' && /\bduo\b|\bfold\b/i.test(this.target.deviceName))
          const dim = isFoldable && latestDuoHeader === undefined ? readJpegSize(copy) : null
          // iPhone Duo outer display is 1398x2034 (portrait upright); inner display is 2007x2853 (mounted 90deg CCW).
          const duoInner = latestDuoHeader !== undefined
            ? latestDuoHeader
            : Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
          if (isFoldable && (latestDuoHeader !== undefined || dim)) {
            if (!duoInner && this.hingeAngle > 15) this.hingeAngle = 0
            else if (duoInner && this.hingeAngle <= 15) this.hingeAngle = 180
          }
          if (this.sharpenTimer) {
            clearTimeout(this.sharpenTimer)
            this.sharpenTimer = undefined
          }
          // If the remote Bridge already scaled this frame, push directly with zero local re-encoding.
          if (latestRemoteScaled) {
            this.pushFrame(copy.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
            return
          }
          const wasScaled = this.scaler.shouldScale(copy)
          this.scaler.submit(copy, (ready) => {
            this.pushFrame(ready.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
          })
          // Legacy Bridge fallback: push untouched full-res frame 320ms after motion settles in 'auto' mode.
          if (wasScaled && this.scaler.quality() === 'auto') {
            this.sharpenTimer = setTimeout(() => {
              this.sharpenTimer = undefined
              if (this.lastRawFrame === copy && this.hasLiveSubscribers()) {
                this.pushFrame(copy.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
              }
            }, 320)
            ;(this.sharpenTimer as { unref?: () => void }).unref?.()
          }
        }
      })
      res.on('end', () => {
        if (this.streamReq === req) this.streamReq = null
        this.notifyWaiters()
        if (this.hasLiveSubscribers() && this.target) {
          // Reconnect gently if upstream MJPEG closed while panel is still open.
          const t = setTimeout(() => {
            if (this.hasLiveSubscribers() && this.target) this.ensureUpstream()
          }, 500)
          ;(t as { unref?: () => void }).unref?.()
        }
      })
    })
    this.streamReq = req
    req.on('socket', (sock) => {
      sock.setKeepAlive(true, 15_000)
    })
    req.on('error', (err) => {
      if (this.streamReq === req) this.streamReq = null
      this.lastError = err.message
      this.mode = 'snapshot'
      this.notifyWaiters()
      this.notifySubscribersState()
      if (this.hasLiveSubscribers()) this.startSnapshotLoop()
    })
    req.end()
  }

  private startSnapshotLoop(): void {
    if (this.snapshotTimer || !this.target) return
    const tick = async () => {
      this.snapshotTimer = undefined
      if (!this.target || this.mode !== 'snapshot' || !this.hasLiveSubscribers()) return
      if (!this.snapshotInFlight) {
        this.snapshotInFlight = true
        try {
          await this.fetchSnapshotFrame()
        } catch (e) {
          this.lastError = (e as Error).message
          this.notifySubscribersState()
        } finally {
          this.snapshotInFlight = false
        }
      }
      if (this.target && this.mode === 'snapshot' && this.hasLiveSubscribers()) {
        this.snapshotTimer = setTimeout(() => void tick(), SNAPSHOT_INTERVAL_MS)
        ;(this.snapshotTimer as { unref?: () => void }).unref?.()
      }
    }
    void tick()
  }

  private async fetchSnapshotFrame(): Promise<void> {
    if (!this.target) return
    const since = Date.now() - this.lastSnapAt
    if (since < 280) {
      await new Promise((r) => setTimeout(r, 280 - since))
    }
    this.lastSnapAt = Date.now()
    const res = await fetch(`${this.target.previewUrl}/frame.png?t=${Date.now()}`, {
      signal: AbortSignal.timeout(8_000)
    })
    if (res.status === 404 || res.status === 410) {
      this.handleExpiredSession()
      return
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || `Snapshot failed (HTTP ${res.status})`)
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    this.lastError = undefined
    this.pushFrame(bytes.toString('base64'), 'image/png', 'snapshot')
  }

  /** Pull fallback kept for direct callers / tests; live panel uses push via `subscribe`. */
  async nextFrame(
    params: { afterSeq?: number; seq?: number; offset?: number; maxChunk?: number } = {}
  ): Promise<PreviewFrameResponse> {
    if (!this.target) return { ok: false, error: 'No active preview session' }
    this.bumpIdle()

    const chunkSize = Math.max(
      MIN_CHUNK_CHARS,
      Math.min(MAX_CHUNK_CHARS, Number(params.maxChunk) || DEFAULT_CHUNK_CHARS)
    )

    if (params.seq && params.offset && params.offset > 0) {
      const cached = this.frames.get(params.seq)
      if (!cached) {
        return { ok: false, error: 'Frame expired' }
      }
      return {
        ok: true,
        seq: cached.seq,
        mime: cached.mime,
        mode: cached.mode,
        ...(cached.duoInner ? { duoInner: true } : {}),
        chunk: cached.b64.slice(params.offset, params.offset + chunkSize),
        totalLength: cached.b64.length
      }
    }

    const afterSeq = params.afterSeq ?? 0
    if (this.mode === 'mjpeg') {
      this.startMjpegStream()
      if (this.seq <= afterSeq) {
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            this.waiters.delete(wake)
            resolveWait()
          }, 1_000)
          ;(timer as { unref?: () => void }).unref?.()
          const wake = () => {
            clearTimeout(timer)
            resolveWait()
          }
          this.waiters.add(wake)
        })
      }
    }

    if (this.mode === 'snapshot') {
      try {
        await this.fetchSnapshotFrame()
      } catch (e) {
        this.lastError = (e as Error).message
        return { ok: false, error: this.lastError }
      }
    }

    const latest = this.frames.get(this.seq)
    if (!latest || latest.seq <= afterSeq) {
      return { ok: true, seq: 0 }
    }

    return {
      ok: true,
      seq: latest.seq,
      mime: latest.mime,
      mode: latest.mode,
      ...(latest.duoInner ? { duoInner: true } : {}),
      chunk: latest.b64.slice(0, chunkSize),
      totalLength: latest.b64.length
    }
  }

  async sendInput(payload: Record<string, unknown>): Promise<{ ok: boolean; code?: string; error?: string }> {
    if (!this.target) return { ok: false, error: 'No active preview session' }
    this.bumpIdle()
    if (payload.action === 'quality') {
      const preset = payload.preset ?? payload.quality
      if (preset !== 'auto' && preset !== 'fast' && preset !== 'hd' && preset !== 'full') {
        return { ok: false, error: 'Invalid quality preset' }
      }
      if (this.sharpenTimer) {
        clearTimeout(this.sharpenTimer)
        this.sharpenTimer = undefined
      }
      this.scaler.setQuality(preset)
      if (this.streamReq && this.mode === 'mjpeg' && this.target.hasMjpeg) {
        // Re-open upstream stream with the new `?q=` preset so the remote Bridge switches encoding immediately.
        const oldReq = this.streamReq
        this.streamReq = null
        this.lastRawFrame = null
        oldReq.destroy()
        if (this.hasLiveSubscribers()) this.startMjpegStream()
      } else if (this.lastRawFrame) {
        const raw = this.lastRawFrame
        const isFoldable = Boolean(this.target && this.target.platform === 'ios' && /\bduo\b|\bfold\b/i.test(this.target.deviceName))
        const dim = isFoldable ? readJpegSize(raw) : null
        const duoInner = Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
        if (preset === 'auto' || preset === 'full') {
          this.pushFrame(raw.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
        } else {
          this.scaler.submit(raw, (ready) => {
            this.pushFrame(ready.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
          })
        }
      }
      return { ok: true }
    }
    try {
      const res = await fetch(`${this.target.previewUrl}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000)
      })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string }
      if (!res.ok || data.ok === false) {
        return {
          ok: false,
          ...(data.code ? { code: data.code } : {}),
          error: data.error || `Input failed (HTTP ${res.status})`
        }
      }
      if (payload.action === 'unblock') {
        this.stopStream()
        this.mode = this.target.hasMjpeg ? 'mjpeg' : 'snapshot'
        if (this.hasLiveSubscribers()) this.ensureUpstream()
      }
      if (
        payload.action === 'rotate' &&
        (payload.orientation === 'portrait' ||
          payload.orientation === 'landscape_left' ||
          payload.orientation === 'landscape_right')
      ) {
        this.orientation = payload.orientation
      }
      if (payload.action === 'fold' && Number.isFinite(Number(payload.angle))) {
        this.hingeAngle = Math.round(Math.max(0, Math.min(180, Number(payload.angle))))
      }
      if (payload.action === 'appearance' && (payload.style === 'light' || payload.style === 'dark')) {
        this.appearance = payload.style
      }
      return { ok: true }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  }

  private handleExpiredSession(): void {
    const expired = this.target
    this.stopStream()
    this.target = null
    this.frames.clear()
    this.seq = 0
    this.lastError = 'Preview session expired — reconnecting…'
    if (expired && this.onExpired) {
      this.onExpired(expired)
    } else {
      this.notifySubscribersState()
    }
  }

  stopStream(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (this.sharpenTimer) {
      clearTimeout(this.sharpenTimer)
      this.sharpenTimer = undefined
    }
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer)
      this.snapshotTimer = undefined
    }
    if (this.streamReq) {
      const req = this.streamReq
      this.streamReq = null
      req.destroy()
    }
    this.scaler.stop()
    this.lastRawFrame = null
    this.notifyWaiters()
  }

  close(): void {
    this.stopStream()
    this.scaler.close()
    this.subscribers.clear()
    this.postTimestamps = []
    this.target = null
    this.frames.clear()
    this.seq = 0
  }
}
