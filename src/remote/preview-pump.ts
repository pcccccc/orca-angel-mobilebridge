// Worker-side live frame pump for the in-window Device Preview sidebar panel.
// Streams MJPEG frames from a remote Bridge preview session (with automatic PNG snapshot fallback),
// pushes frames directly to subscribed panels via `orca.panels.post` (<= 220 KB per chunk,
// budgeted cleanly inside Orca's 200 posts / 10s limit so `orca.plugin.request` is NEVER exhausted
// by frame traffic), and disconnects automatically when no panel is visible.
import { request as httpRequest, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AppleOsFamily, Platform } from '../types'
import { H264PacketDecoder } from './h264'
import { JpegScaler, readJpegSize, type PreviewQuality } from './jpeg-scaler'

export type { PreviewQuality }

export type PreviewTarget = {
  previewUrl: string
  hasMjpeg: boolean
  hasH264?: boolean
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
export type PreviewStreamMode = 'h264' | 'mjpeg' | 'snapshot'

export type PreviewPanelState = {
  active: boolean
  udid?: string
  deviceName?: string
  host?: string
  platform?: Platform
  osFamily?: AppleOsFamily
  isFoldable?: boolean
  mode?: PreviewStreamMode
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
  mode?: PreviewStreamMode
  duoInner?: boolean
  chunk?: string
  totalLength?: number
  error?: string
}

export type BatchedMjpegFrame = {
  seq: number
  chunk: string
  mime: 'image/jpeg' | 'image/png'
  dtMs: number
  duoInner?: boolean
}

export type BatchedH264Unit = {
  seq: number
  data: string
  key: boolean
  tsMs: number
  duoInner?: boolean
}

export type PreviewFrameChunk = {
  seq: number
  idx: number
  total: number
  mime: 'image/jpeg' | 'image/png' | 'video/h264'
  mode: PreviewStreamMode
  udid?: string
  duoInner?: boolean
  chunk: string
  /** Micro-batched MJPEG frames delivered inside a single `panels.post` message (unlocks 30-60 fps). */
  batch?: BatchedMjpegFrame[]
  /** Micro-batched Annex-B H.264 Access Units for Chromium WebCodecs `VideoDecoder`. */
  h264Batch?: BatchedH264Unit[]
}

export type PreviewStreamPumpOptions = {
  onChunk?: (panelId: string, chunk: PreviewFrameChunk) => void
  onState?: (panelId: string, state: PreviewPanelState) => void
  onExpired?: (target: PreviewTarget) => void
  /** Base backoff in ms before retrying MJPEG while in snapshot fallback (defaults to 2000ms). */
  mjpegRetryBaseMs?: number
}

type CachedFrame = {
  seq: number
  at: number
  b64: string
  mime: 'image/jpeg' | 'image/png'
  mode: 'mjpeg' | 'snapshot'
  duoInner?: boolean
}

type CachedH264Unit = {
  seq: number
  b64: string
  key: boolean
  tsMs: number
  duoInner?: boolean
}

type Subscriber = {
  expiresAt: number
  lastPushedSeq: number
  webCodecs: boolean
}

// Orca's `panels.post` contract: max 256 KiB per message, 200 messages per 10 seconds.
// Pacing posts at 54ms (~18.5 posts/s) while micro-batching 2-4 frames per post unlocks 35-60 fps
// smoothly while staying strictly inside the 200/10s quota and 256 KiB per-message limit.
const POST_CHUNK_CHARS = 220_000
const BATCH_BUDGET_CHARS = 210_000
const MAX_MJPEG_BATCH = 4
const MAX_H264_BATCH = 6
const MAX_H264_GOP_UNITS = 120
const POST_WINDOW_MS = 10_000
const MAX_POSTS_PER_WINDOW = 190
const MIN_PUSH_INTERVAL_MS = 54
const SUBSCRIBER_TTL_MS = 12_000
const SNAPSHOT_INTERVAL_MS = 400

const DEFAULT_CHUNK_CHARS = 220_000
const MIN_CHUNK_CHARS = 64_000
const MAX_CHUNK_CHARS = 2_000_000
const FRAME_RING_SIZE = 8
const IDLE_STOP_MS = 6_000
const DEFAULT_MJPEG_RETRY_BASE_MS = 2_000
const MAX_MJPEG_RETRY_MS = 15_000
const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])

/** Reads width/height from a PNG IHDR header without decoding pixels. */
function readPngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

export class PreviewStreamPump {
  private readonly onChunk?: (panelId: string, chunk: PreviewFrameChunk) => void
  private readonly onState?: (panelId: string, state: PreviewPanelState) => void
  private readonly onExpired?: (target: PreviewTarget) => void
  private readonly mjpegRetryBaseMs: number

  private target: PreviewTarget | null = null
  private streamReq: ClientRequest | null = null
  private mode: PreviewStreamMode = 'mjpeg'
  private h264Disabled = false
  private h264EmittedCount = 0
  private orientation: PreviewOrientation = 'portrait'
  private hingeAngle = 180
  private foldPendingUntil = 0
  private appearance: PreviewAppearance = 'light'
  private seq = 0
  private frames = new Map<number, CachedFrame>()
  private h264Gop: CachedH264Unit[] = []
  private lastError: string | undefined
  private waiters = new Set<() => void>()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private flushTimer: ReturnType<typeof setTimeout> | undefined
  private sharpenTimer: ReturnType<typeof setTimeout> | undefined
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined
  private mjpegRetryTimer: ReturnType<typeof setTimeout> | undefined
  private h264PosterTimer: ReturnType<typeof setTimeout> | undefined
  private mjpegRetryCount = 0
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
    this.mjpegRetryBaseMs = Math.max(20, options.mjpegRetryBaseMs ?? DEFAULT_MJPEG_RETRY_BASE_MS)
  }

  private prefersH264(): boolean {
    if (!this.target?.hasH264 || this.h264Disabled) return false
    if (this.subscribers.size === 0) return false
    for (const sub of this.subscribers.values()) {
      if (!sub.webCodecs) return false
    }
    return true
  }

  setTarget(target: PreviewTarget | null): PreviewPanelState {
    const sameDevice = Boolean(target && this.target && target.udid === this.target.udid && target.host === this.target.host)
    this.stopStream()
    this.target = target
    this.seq = 0
    this.frames.clear()
    this.h264Gop = []
    this.h264Disabled = false
    this.h264EmittedCount = 0
    this.mjpegRetryCount = 0
    this.lastRawFrame = null
    this.lastError = undefined
    this.mode = target ? (this.prefersH264() ? 'h264' : target.hasMjpeg ? 'mjpeg' : 'snapshot') : 'mjpeg'
    if (target?.orientation) {
      this.orientation = target.orientation
    } else if (!sameDevice) {
      this.orientation = 'portrait'
    }
    if (!sameDevice) {
      this.hingeAngle = 180
      this.foldPendingUntil = 0
      this.appearance = 'light'
    }
    for (const sub of this.subscribers.values()) sub.lastPushedSeq = 0
    if (target) {
      if (target.hasMjpeg && this.mode !== 'h264') this.scaler.warmup()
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
  subscribe(
    panelId: string,
    active: boolean,
    reset = false,
    opts?: { webCodecs?: boolean; h264Fallback?: boolean }
  ): PreviewPanelState {
    const id = panelId || 'default'
    if (!active) {
      this.subscribers.delete(id)
      if (!this.hasLiveSubscribers()) this.stopStream()
      return this.state()
    }
    const existing = this.subscribers.get(id)
    const webCodecs = opts?.webCodecs !== undefined ? Boolean(opts.webCodecs) : (existing?.webCodecs ?? false)
    if (reset || !existing) this.lastPushAt = 0
    this.subscribers.set(id, {
      expiresAt: Date.now() + SUBSCRIBER_TTL_MS,
      lastPushedSeq: reset || !existing ? 0 : existing.lastPushedSeq,
      webCodecs
    })
    if (opts?.h264Fallback && !this.h264Disabled) {
      this.fallbackFromH264()
    }
    if (this.target) {
      const wantH264 = this.prefersH264()
      if (wantH264 && this.mode !== 'h264') {
        this.stopStream()
        this.h264Gop = []
        this.h264EmittedCount = 0
        this.mode = 'h264'
        for (const sub of this.subscribers.values()) sub.lastPushedSeq = 0
        this.notifySubscribersState()
      } else if (!wantH264 && this.mode === 'h264') {
        this.fallbackFromH264()
      }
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
      if (reset && this.mode === 'snapshot' && (this.prefersH264() || this.target.hasMjpeg)) {
        if (this.snapshotTimer) {
          clearTimeout(this.snapshotTimer)
          this.snapshotTimer = undefined
        }
        if (this.mjpegRetryTimer) {
          clearTimeout(this.mjpegRetryTimer)
          this.mjpegRetryTimer = undefined
        }
        this.mjpegRetryCount = 0
        this.lastRawFrame = null
        this.mode = this.prefersH264() ? 'h264' : 'mjpeg'
      }
      if (!this.streamReq && !this.snapshotTimer) {
        if (this.prefersH264()) this.mode = 'h264'
        else if (this.target.hasMjpeg) this.mode = 'mjpeg'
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

  private fallbackFromH264(): void {
    this.h264Disabled = true
    this.h264Gop = []
    if (this.mode === 'h264') {
      this.stopStream()
      this.mode = this.target?.hasMjpeg ? 'mjpeg' : 'snapshot'
      for (const sub of this.subscribers.values()) sub.lastPushedSeq = 0
      this.notifySubscribersState()
      if (this.target && this.hasLiveSubscribers()) this.ensureUpstream()
    }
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
    if (this.mode === 'h264') {
      this.startH264Stream()
    } else if (this.mode === 'mjpeg') {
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
    const now = Date.now()
    this.seq++
    this.lastFrameAt = now
    this.frames.set(this.seq, { seq: this.seq, at: now, b64, mime, mode, ...(duoInner ? { duoInner: true } : {}) })
    while (this.frames.size > FRAME_RING_SIZE) {
      const oldest = this.frames.keys().next().value
      if (oldest !== undefined) this.frames.delete(oldest)
      else break
    }
    this.notifyWaiters()
    this.flushPush()
  }

  private pushH264Unit(data: Buffer, key: boolean, tsMs: number, duoInner?: boolean): void {
    const now = Date.now()
    this.seq++
    this.lastFrameAt = now
    this.h264EmittedCount++
    const unit: CachedH264Unit = {
      seq: this.seq,
      b64: data.toString('base64'),
      key,
      tsMs,
      ...(duoInner ? { duoInner: true } : {})
    }
    if (key) {
      this.h264Gop = [unit]
    } else {
      if (this.h264Gop.length === 0) return
      this.h264Gop.push(unit)
      if (this.h264Gop.length > MAX_H264_GOP_UNITS) {
        // Keep GOP bounded; subscribers that lag past this will resync cleanly at the next IDR keyframe.
        this.h264Gop.splice(1, this.h264Gop.length - MAX_H264_GOP_UNITS)
      }
    }
    this.flushPush()
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      this.flushPush()
    }, Math.max(8, delayMs))
    ;(this.flushTimer as { unref?: () => void }).unref?.()
  }

  private flushH264Push(now: number): void {
    if (!this.onChunk || this.h264Gop.length === 0) return
    const latestSeq = this.h264Gop[this.h264Gop.length - 1]!.seq
    const recipients: [string, Subscriber][] = []
    for (const entry of this.subscribers.entries()) {
      if (entry[1].lastPushedSeq < latestSeq) recipients.push(entry)
    }
    if (recipients.length === 0) return

    const cutoff = now - POST_WINDOW_MS
    while (this.postTimestamps.length > 0 && this.postTimestamps[0]! <= cutoff) {
      this.postTimestamps.shift()
    }

    const needed = recipients.length
    const minGap = MIN_PUSH_INTERVAL_MS * needed
    const sinceLast = this.lastPushAt > 0 ? now - this.lastPushAt : minGap
    if (sinceLast < minGap) {
      this.scheduleFlush(minGap - sinceLast)
      return
    }
    if (this.postTimestamps.length + needed > MAX_POSTS_PER_WINDOW) {
      const overflow = this.postTimestamps.length + needed - MAX_POSTS_PER_WINDOW
      const expireIdx = Math.min(overflow - 1, this.postTimestamps.length - 1)
      this.scheduleFlush(this.postTimestamps[expireIdx]! + POST_WINDOW_MS + 40 - now)
      return
    }

    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }

    let hasMorePending = false
    this.lastPushAt = now
    for (const [panelId, sub] of recipients) {
      const gopFirst = this.h264Gop[0]!
      let startIdx = 0
      if (sub.lastPushedSeq >= gopFirst.seq) {
        const found = this.h264Gop.findIndex((u) => u.seq > sub.lastPushedSeq)
        if (found < 0) continue
        startIdx = found
      }
      const firstUnit = this.h264Gop[startIdx]!
      // Handle rare oversized IDR keyframes (> 220 KB base64) via chunked fallback.
      if (firstUnit.b64.length > POST_CHUNK_CHARS) {
        const totalChunks = Math.ceil(firstUnit.b64.length / POST_CHUNK_CHARS)
        if (this.postTimestamps.length + totalChunks > MAX_POSTS_PER_WINDOW) {
          hasMorePending = true
          continue
        }
        for (let idx = 0; idx < totalChunks; idx++) {
          const start = idx * POST_CHUNK_CHARS
          this.onChunk(panelId, {
            seq: firstUnit.seq,
            idx,
            total: totalChunks,
            mime: 'video/h264',
            mode: 'h264',
            ...(this.target?.udid ? { udid: this.target.udid } : {}),
            ...(firstUnit.duoInner ? { duoInner: true } : {}),
            chunk: firstUnit.b64.slice(start, start + POST_CHUNK_CHARS)
          })
          this.postTimestamps.push(now)
        }
        sub.lastPushedSeq = firstUnit.seq
        if (startIdx + 1 < this.h264Gop.length) hasMorePending = true
        continue
      }

      const batch: BatchedH264Unit[] = []
      let usedChars = 0
      let i = startIdx
      while (i < this.h264Gop.length && batch.length < MAX_H264_BATCH) {
        const u = this.h264Gop[i]!
        if (batch.length > 0 && usedChars + u.b64.length > BATCH_BUDGET_CHARS) break
        batch.push({
          seq: u.seq,
          data: u.b64,
          key: u.key,
          tsMs: u.tsMs,
          ...(u.duoInner ? { duoInner: true } : {})
        })
        usedChars += u.b64.length
        i++
      }
      if (batch.length === 0) continue
      const last = batch[batch.length - 1]!
      this.onChunk(panelId, {
        seq: last.seq,
        idx: 0,
        total: 1,
        mime: 'video/h264',
        mode: 'h264',
        ...(this.target?.udid ? { udid: this.target.udid } : {}),
        ...(last.duoInner ? { duoInner: true } : {}),
        chunk: '',
        h264Batch: batch
      })
      this.postTimestamps.push(now)
      sub.lastPushedSeq = last.seq
      if (i < this.h264Gop.length) hasMorePending = true
    }
    if (hasMorePending) this.scheduleFlush(MIN_PUSH_INTERVAL_MS)
  }

  private flushPush(): void {
    if (!this.onChunk) return
    const now = Date.now()
    this.pruneSubscribers(now)
    if (this.subscribers.size === 0) {
      this.stopStream()
      return
    }
    if (this.mode === 'h264') {
      this.flushH264Push(now)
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

    // Pace continuous streams evenly across the 10s window while allowing 0ms immediate wake after idle.
    const minGap = MIN_PUSH_INTERVAL_MS * needed
    const sinceLast = this.lastPushAt > 0 ? now - this.lastPushAt : minGap
    if (sinceLast < minGap) {
      this.scheduleFlush(minGap - sinceLast)
      return
    }

    if (this.postTimestamps.length + needed > MAX_POSTS_PER_WINDOW) {
      const overflow = this.postTimestamps.length + needed - MAX_POSTS_PER_WINDOW
      const expireIdx = Math.min(overflow - 1, this.postTimestamps.length - 1)
      this.scheduleFlush(this.postTimestamps[expireIdx]! + POST_WINDOW_MS + 40 - now)
      return
    }

    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }

    this.lastPushAt = now
    const orderedFrames = [...this.frames.values()]
    for (const [panelId, sub] of recipients) {
      if (totalChunks > 1) {
        for (let idx = 0; idx < totalChunks; idx++) {
          const start = idx * POST_CHUNK_CHARS
          this.onChunk(panelId, {
            seq: latest.seq,
            idx,
            total: totalChunks,
            mime: latest.mime,
            mode: latest.mode,
            ...(this.target?.udid ? { udid: this.target.udid } : {}),
            ...(latest.duoInner ? { duoInner: true } : {}),
            chunk: latest.b64.slice(start, start + POST_CHUNK_CHARS)
          })
          this.postTimestamps.push(now)
        }
        sub.lastPushedSeq = latest.seq
        continue
      }

      // Pack up to MAX_MJPEG_BATCH newest unseen frames within BATCH_BUDGET_CHARS into one post.
      const unseen = orderedFrames.filter((f) => f.seq > sub.lastPushedSeq)
      const picked: CachedFrame[] = []
      let usedChars = 0
      for (let i = unseen.length - 1; i >= 0 && picked.length < MAX_MJPEG_BATCH; i--) {
        const f = unseen[i]!
        if (picked.length > 0 && usedChars + f.b64.length > BATCH_BUDGET_CHARS) break
        picked.push(f)
        usedChars += f.b64.length
      }
      picked.reverse()

      if (picked.length <= 1) {
        const single = picked[0] ?? latest
        this.onChunk(panelId, {
          seq: single.seq,
          idx: 0,
          total: 1,
          mime: single.mime,
          mode: single.mode,
          ...(this.target?.udid ? { udid: this.target.udid } : {}),
          ...(single.duoInner ? { duoInner: true } : {}),
          chunk: single.b64
        })
      } else {
        const batch: BatchedMjpegFrame[] = picked.map((f, idx) => ({
          seq: f.seq,
          chunk: f.b64,
          mime: f.mime,
          dtMs: idx === 0 ? 0 : Math.max(8, Math.min(60, f.at - picked[idx - 1]!.at)),
          ...(f.duoInner ? { duoInner: true } : {})
        }))
        const last = picked[picked.length - 1]!
        this.onChunk(panelId, {
          seq: last.seq,
          idx: 0,
          total: 1,
          mime: last.mime,
          mode: last.mode,
          ...(this.target?.udid ? { udid: this.target.udid } : {}),
          ...(last.duoInner ? { duoInner: true } : {}),
          chunk: '',
          batch
        })
      }
      this.postTimestamps.push(now)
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

  private pushH264PosterSnapshot(expectedTarget: PreviewTarget): void {
    if (!this.onChunk || this.target !== expectedTarget || this.mode !== 'h264' || this.h264EmittedCount > 0) return
    void fetch(`${expectedTarget.previewUrl}/frame.png?t=${Date.now()}`, {
      signal: AbortSignal.timeout(8_000)
    })
      .then(async (res) => {
        if (!res.ok || this.target !== expectedTarget || this.mode !== 'h264' || this.h264EmittedCount > 0) return
        const bytes = Buffer.from(await res.arrayBuffer())
        if (bytes.length <= 100 || this.target !== expectedTarget || this.mode !== 'h264' || this.h264EmittedCount > 0) return
        const b64 = bytes.toString('base64')
        const now = Date.now()
        this.seq++
        const posterSeq = this.seq
        this.frames.set(posterSeq, { seq: posterSeq, at: now, b64, mime: 'image/png', mode: 'snapshot' })
        const totalChunks = Math.max(1, Math.ceil(b64.length / POST_CHUNK_CHARS))
        this.pruneSubscribers(now)
        for (const panelId of this.subscribers.keys()) {
          for (let idx = 0; idx < totalChunks; idx++) {
            const start = idx * POST_CHUNK_CHARS
            this.onChunk?.(panelId, {
              seq: posterSeq,
              idx,
              total: totalChunks,
              mime: 'image/png',
              mode: 'h264',
              udid: expectedTarget.udid,
              chunk: b64.slice(start, start + POST_CHUNK_CHARS)
            })
            this.postTimestamps.push(now)
          }
        }
      })
      .catch(() => undefined)
  }

  private startH264Stream(): void {
    if (this.streamReq || !this.target || !this.target.hasH264 || this.h264Disabled) return
    this.streamStartedAt = Date.now()
    const startedTarget = this.target
    if (this.h264PosterTimer) clearTimeout(this.h264PosterTimer)
    // Static Android home screens may not emit an H.264 IDR until motion occurs; show a 1-shot poster frame quickly.
    this.h264PosterTimer = setTimeout(() => {
      this.h264PosterTimer = undefined
      if (this.target === startedTarget && this.mode === 'h264' && this.h264EmittedCount === 0 && this.hasLiveSubscribers()) {
        this.pushH264PosterSnapshot(startedTarget)
      }
    }, 1_100)
    ;(this.h264PosterTimer as { unref?: () => void }).unref?.()
    const sep = this.target.previewUrl.includes('?') ? '&' : '?'
    const streamUrl = `${this.target.previewUrl}/h264${sep}q=${encodeURIComponent(this.scaler.quality())}`
    const requestFn = streamUrl.startsWith('https://') ? httpsRequest : httpRequest
    const decoder = new H264PacketDecoder()
    const req = requestFn(streamUrl, (res) => {
      if (res.statusCode === 404 || res.statusCode === 410) {
        res.resume()
        this.handleExpiredSession()
        return
      }
      if ((res.statusCode ?? 500) >= 400) {
        res.resume()
        if (this.streamReq === req) this.streamReq = null
        this.fallbackFromH264()
        return
      }
      this.mode = 'h264'
      this.lastError = undefined
      res.on('data', (chunk: Buffer) => {
        for (const pkt of decoder.push(chunk)) {
          this.pushH264Unit(pkt.data, pkt.keyframe, pkt.timestampMs, pkt.duoInner)
        }
      })
      res.on('end', () => {
        if (this.streamReq === req) this.streamReq = null
        if (this.h264EmittedCount === 0) {
          this.fallbackFromH264()
          return
        }
        if (this.hasLiveSubscribers() && this.target && this.mode === 'h264') {
          const t = setTimeout(() => {
            if (this.hasLiveSubscribers() && this.target) this.ensureUpstream()
          }, 300)
          ;(t as { unref?: () => void }).unref?.()
        }
      })
    })
    this.streamReq = req
    req.on('socket', (sock) => {
      sock.setKeepAlive(true, 15_000)
    })
    req.on('error', () => {
      if (this.streamReq === req) this.streamReq = null
      this.fallbackFromH264()
    })
    req.end()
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
        if (this.streamReq === req) this.streamReq = null
        this.mode = 'snapshot'
        this.notifyWaiters()
        this.notifySubscribersState()
        if (this.hasLiveSubscribers()) {
          this.startSnapshotLoop()
          this.scheduleMjpegRetry()
        }
        return
      }
      const recoveredFromSnapshot = this.mjpegRetryCount > 0 || this.mode !== 'mjpeg'
      this.mode = 'mjpeg'
      this.mjpegRetryCount = 0
      if (this.mjpegRetryTimer) {
        clearTimeout(this.mjpegRetryTimer)
        this.mjpegRetryTimer = undefined
      }
      this.lastError = undefined
      if (recoveredFromSnapshot) this.notifySubscribersState()
      let buf: Buffer = Buffer.alloc(0)
      res.on('data', (chunk: Buffer) => {
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        if (buf.length > 8 * 1024 * 1024) buf = buf.subarray(-2 * 1024 * 1024)
        const parsed: { jpeg: Buffer; remoteScaled: boolean; duoHeader?: boolean }[] = []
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
          const remoteScaled = /x-scaled:\s*1/i.test(hdr)
          const duoMatch = /x-duo-inner:\s*([01])/i.exec(hdr)
          const duoHeader = duoMatch ? duoMatch[1] === '1' : undefined
          const jpg = buf.subarray(start, end + 2)
          if (jpg.length > 100) {
            parsed.push({ jpeg: Buffer.from(jpg), remoteScaled, duoHeader })
          }
          buf = buf.subarray(end + 2)
        }
        if (parsed.length === 0) return
        const items = parsed.length > MAX_MJPEG_BATCH ? parsed.slice(-MAX_MJPEG_BATCH) : parsed
        for (const item of items) {
          const copy = item.jpeg
          // Deduplicate byte-identical idle frames so static screens spend 0 posts of the 200/10s quota.
          if (this.lastRawFrame && this.lastRawFrame.length === copy.length && this.lastRawFrame.equals(copy)) {
            continue
          }
          this.lastRawFrame = copy
          const isFoldable = Boolean(this.target && this.target.platform === 'ios' && /\bduo\b|\bfold\b/i.test(this.target.deviceName))
          const dim = isFoldable && item.duoHeader === undefined ? readJpegSize(copy) : null
          // iPhone Duo outer display is 1398x2034 (portrait upright); inner display is 2007x2853 (mounted 90deg CCW).
          const duoInner = item.duoHeader !== undefined
            ? item.duoHeader
            : Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
          if (isFoldable && (item.duoHeader !== undefined || dim) && Date.now() >= this.foldPendingUntil) {
            if (!duoInner && this.hingeAngle > 15) this.hingeAngle = 0
            else if (duoInner && this.hingeAngle <= 15) this.hingeAngle = 180
          }
          if (this.sharpenTimer) {
            clearTimeout(this.sharpenTimer)
            this.sharpenTimer = undefined
          }
          // If the remote Bridge already scaled this frame, push directly with zero local re-encoding.
          if (item.remoteScaled) {
            this.pushFrame(copy.toString('base64'), 'image/jpeg', 'mjpeg', duoInner)
            continue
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
      if (this.hasLiveSubscribers()) {
        this.startSnapshotLoop()
        this.scheduleMjpegRetry()
      }
    })
    req.end()
  }

  private scheduleMjpegRetry(): void {
    if (this.mjpegRetryTimer || !this.target?.hasMjpeg || this.mode !== 'snapshot' || !this.hasLiveSubscribers()) {
      return
    }
    const delay = Math.min(MAX_MJPEG_RETRY_MS, this.mjpegRetryBaseMs * Math.pow(2, Math.min(this.mjpegRetryCount, 3)))
    this.mjpegRetryCount++
    this.mjpegRetryTimer = setTimeout(() => {
      this.mjpegRetryTimer = undefined
      if (!this.target?.hasMjpeg || this.mode !== 'snapshot' || !this.hasLiveSubscribers()) return
      if (this.snapshotTimer) {
        clearTimeout(this.snapshotTimer)
        this.snapshotTimer = undefined
      }
      this.mode = 'mjpeg'
      this.lastRawFrame = null
      this.startMjpegStream()
    }, delay)
    ;(this.mjpegRetryTimer as { unref?: () => void }).unref?.()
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
    const startedTarget = this.target
    if (!startedTarget) return
    const modeAtStart = this.mode
    const since = Date.now() - this.lastSnapAt
    if (since < 280) {
      await new Promise((r) => setTimeout(r, 280 - since))
    }
    if (this.target !== startedTarget || this.mode !== modeAtStart) return
    this.lastSnapAt = Date.now()
    const sep = startedTarget.previewUrl.includes('?') ? '&' : '?'
    const res = await fetch(
      `${startedTarget.previewUrl}/frame.png${sep}format=jpeg&q=${encodeURIComponent(this.scaler.quality())}&t=${Date.now()}`,
      { signal: AbortSignal.timeout(8_000) }
    )
    if (this.target !== startedTarget || this.mode !== modeAtStart) return
    if (res.status === 404 || res.status === 410) {
      this.handleExpiredSession()
      return
    }
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      throw new Error(data.error || `Snapshot failed (HTTP ${res.status})`)
    }
    const bytes = Buffer.from(await res.arrayBuffer())
    if (this.target !== startedTarget || this.mode !== modeAtStart || bytes.length === 0) return
    if (
      this.frames.size > 0 &&
      this.lastRawFrame &&
      this.lastRawFrame.length === bytes.length &&
      this.lastRawFrame.equals(bytes)
    ) {
      this.lastError = undefined
      return
    }
    this.lastRawFrame = bytes
    const isFoldable = Boolean(startedTarget.platform === 'ios' && /\bduo\b|\bfold\b/i.test(startedTarget.deviceName))
    const duoHeaderRaw = res.headers.get('x-duo-inner')
    const duoHeader = duoHeaderRaw === '1' ? true : duoHeaderRaw === '0' ? false : undefined
    const isJpeg = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8
    const dim = isFoldable && duoHeader === undefined ? (isJpeg ? readJpegSize(bytes) : readPngSize(bytes)) : null
    const duoInner = duoHeader !== undefined ? duoHeader : Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
    if (isFoldable && (duoHeader !== undefined || dim) && Date.now() >= this.foldPendingUntil) {
      if (!duoInner && this.hingeAngle > 15) this.hingeAngle = 0
      else if (duoInner && this.hingeAngle <= 15) this.hingeAngle = 180
    }
    this.lastError = undefined
    const remoteScaled = /^1$/i.test(res.headers.get('x-scaled') ?? '')
    if (remoteScaled || !this.scaler.shouldScale(bytes)) {
      this.pushFrame(bytes.toString('base64'), isJpeg ? 'image/jpeg' : 'image/png', 'snapshot', duoInner)
      return
    }
    await new Promise<void>((resolveScaled) => {
      let settled = false
      const finish = (ready: Buffer) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.target === startedTarget && this.mode === modeAtStart) {
          const readyJpeg = ready.length >= 2 && ready[0] === 0xff && ready[1] === 0xd8
          this.pushFrame(ready.toString('base64'), readyJpeg ? 'image/jpeg' : 'image/png', 'snapshot', duoInner)
        }
        resolveScaled()
      }
      const timer = setTimeout(() => finish(bytes), 1_500)
      ;(timer as { unref?: () => void }).unref?.()
      this.scaler.submit(bytes, finish)
    })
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

    if (this.mode === 'snapshot' || (this.mode === 'h264' && this.frames.size === 0)) {
      try {
        await this.fetchSnapshotFrame()
      } catch (e) {
        if (this.mode === 'snapshot') {
          this.lastError = (e as Error).message
          return { ok: false, error: this.lastError }
        }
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
      if (this.streamReq && this.mode === 'h264' && this.target.hasH264 && !this.h264Disabled) {
        const oldReq = this.streamReq
        this.streamReq = null
        this.h264Gop = []
        oldReq.destroy()
        for (const sub of this.subscribers.values()) sub.lastPushedSeq = 0
        if (this.hasLiveSubscribers()) this.startH264Stream()
      } else if (this.streamReq && this.mode === 'mjpeg' && this.target.hasMjpeg) {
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
    const isFoldAction = payload.action === 'fold' && Number.isFinite(Number(payload.angle))
    const prevHingeAngle = this.hingeAngle
    if (isFoldAction) {
      // Hold our target hinge angle while `fold <deg>` executes so in-flight outer frames cannot
      // snap Closed (0°) -> Partially Open (120°) back to 0° and then jump straight to Open (180°).
      this.hingeAngle = Math.round(Math.max(0, Math.min(180, Number(payload.angle))))
      this.foldPendingUntil = Date.now() + 20_000
    }
    try {
      const res = await fetch(`${this.target.previewUrl}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(isFoldAction ? 22_000 : 15_000)
      })
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string }
      if (!res.ok || data.ok === false) {
        if (isFoldAction) {
          this.hingeAngle = prevHingeAngle
          this.foldPendingUntil = 0
        }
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
      if (isFoldAction) {
        this.hingeAngle = Math.round(Math.max(0, Math.min(180, Number(payload.angle))))
        this.foldPendingUntil = Date.now() + 2_500
      }
      if (payload.action === 'appearance' && (payload.style === 'light' || payload.style === 'dark')) {
        this.appearance = payload.style
      }
      return { ok: true }
    } catch (e) {
      if (isFoldAction) {
        this.hingeAngle = prevHingeAngle
        this.foldPendingUntil = 0
      }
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
    if (this.mjpegRetryTimer) {
      clearTimeout(this.mjpegRetryTimer)
      this.mjpegRetryTimer = undefined
    }
    if (this.h264PosterTimer) {
      clearTimeout(this.h264PosterTimer)
      this.h264PosterTimer = undefined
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
    this.h264Gop = []
    this.seq = 0
  }
}
