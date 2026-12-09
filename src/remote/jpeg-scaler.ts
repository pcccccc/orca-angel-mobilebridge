// Persistent macOS ImageIO hardware-subsampled JPEG downscaler for the Device Preview sidebar.
// Default "fast" (560p, 4x DCT subsample, q=0.60) turns 550 KB (2007x2853) iPhone Duo frames
// into ~30 KB (~39 KB base64) in ~7 ms (~140 fps capacity), cutting IPC & GPU decode cost >10x.
// Compiles once on demand via macOS `/usr/bin/swiftc` into `$TMPDIR/orca-angel-mobilebridge/jpeg-scaler-v2`
// and falls back transparently to raw passthrough if unavailable.
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { access, chmod, lstat, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { exec } from '../exec'
import { workDir } from '../platforms/runner'

export type PreviewQuality = 'auto' | 'fast' | 'hd' | 'full'
export type ScalePreset = PreviewQuality | 'low'

export type AdaptiveTier = 0 | 1 | 2

export type AdaptiveTierSpec = {
  tier: AdaptiveTier
  scalePreset: ScalePreset
  minIntervalMs: number
  allowRawSharpen: boolean
}

const ADAPTIVE_TIERS: readonly AdaptiveTierSpec[] = [
  // Tier 0 (LAN / fast Wi-Fi): 640p motion (~38 KB, ~45fps cap packed in micro-batches) + native Full Retina settle sharpen.
  { tier: 0, scalePreset: 'auto', minIntervalMs: 22, allowRawSharpen: true },
  // Tier 1 (moderate WAN / VPN / 5G): 560p motion (~28 KB, ~20fps cap), skip 500 KB raw sharpen bursts.
  { tier: 1, scalePreset: 'fast', minIntervalMs: 50, allowRawSharpen: false },
  // Tier 2 (congested WAN / cellular / DERP relay): 420p motion (~15 KB, ~9.5fps cap, ~1.1 Mbps).
  { tier: 2, scalePreset: 'low', minIntervalMs: 105, allowRawSharpen: false }
]

/**
 * Congestion controller for `auto` MJPEG streams. Steps resolution & frame rate down quickly when
 * TCP backpressure or slow socket drains indicate a constrained WAN/cellular link, and recovers
 * gently after sustained clean delivery.
 */
export class AdaptiveStreamController {
  private tier: AdaptiveTier = 0
  private stallTimes: number[] = []
  private lastStepDownAt = 0
  private lastCongestionAt = 0
  private cleanFrames = 0

  spec(): AdaptiveTierSpec {
    return ADAPTIVE_TIERS[this.tier]!
  }

  /** Record either a dropped frame under backpressure or a completed socket drain. Returns true if tier changed. */
  noteCongestion(drainMs: number, now = Date.now()): boolean {
    this.lastCongestionAt = now
    this.cleanFrames = 0
    this.stallTimes = this.stallTimes.filter((t) => now - t <= 3_000)
    this.stallTimes.push(now)
    const severe = drainMs >= 160
    const repeated = this.stallTimes.length >= 2
    if (this.tier < 2 && (severe || repeated) && now - this.lastStepDownAt >= 1_500) {
      this.tier = (this.tier + 1) as AdaptiveTier
      this.lastStepDownAt = now
      this.stallTimes = []
      return true
    }
    return false
  }

  /** Record a frame written cleanly without backpressure. Gently recovers one tier after 8s of smooth flow. */
  noteCleanFrame(now = Date.now()): boolean {
    if (this.tier === 0) return false
    this.cleanFrames++
    if (this.cleanFrames >= 12 && now - this.lastCongestionAt >= 8_000) {
      this.tier = (this.tier - 1) as AdaptiveTier
      this.cleanFrames = 0
      this.lastCongestionAt = now
      this.stallTimes = []
      return true
    }
    return false
  }
}

/** Reads width/height from a JPEG SOF marker in <0.02ms without decoding pixels. */
export function readJpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++
      continue
    }
    while (i < buf.length && buf[i] === 0xff) i++
    if (i >= buf.length) break
    const marker = buf[i++]!
    if (marker === 0xd9 || marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (i + 2 > buf.length) break
    const len = buf.readUInt16BE(i)
    if (len < 2 || i + len > buf.length) break
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (i + 7 <= buf.length) {
        return { height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) }
      }
      break
    }
    i += len
  }
  return null
}

type QualitySpec = {
  maxPx: number
  quality: number
  subsample: number
  minBytes: number
}

const QUALITY_SPECS: Record<Exclude<ScalePreset, 'full'>, QualitySpec> = {
  // High-FPS 640p (~38 KB, ~7 ms, 3-4 frames fit in a single 220 KB micro-batched IPC post) during motion;
  // snaps to native Full Retina once the screen settles.
  auto: { maxPx: 640, quality: 0.65, subsample: 2, minBytes: 55_000 },
  // Ultra-light 560p (~28 KB, 5 ms) for internet / VPN / cellular links.
  fast: { maxPx: 560, quality: 0.60, subsample: 4, minBytes: 40_000 },
  // Congested WAN / cellular / DERP relay tier (~15 KB, ~1.1 Mbps at 10fps).
  low: { maxPx: 420, quality: 0.50, subsample: 4, minBytes: 22_000 },
  // Crisp 1080p (~100 KB, ~14 ms, 2 frames per IPC post) for high-detail inspection.
  hd: { maxPx: 1080, quality: 0.76, subsample: 2, minBytes: 120_000 }
}

const SCALER_VERSION = 'v2'

const SWIFT_SOURCE = `import Foundation
import ImageIO
import UniformTypeIdentifiers

let maxPx = CommandLine.arguments.count > 1 ? (Int(CommandLine.arguments[1]) ?? 560) : 560
let quality = CommandLine.arguments.count > 2 ? (Double(CommandLine.arguments[2]) ?? 0.60) : 0.60
let sub = CommandLine.arguments.count > 3 ? (Int(CommandLine.arguments[3]) ?? 4) : 4

func readExact(_ count: Int) -> Data? {
  var buf = Data()
  buf.reserveCapacity(count)
  while buf.count < count {
    let chunk = FileHandle.standardInput.readData(ofLength: count - buf.count)
    if chunk.isEmpty { return nil }
    buf.append(chunk)
  }
  return buf
}

let srcOpts: [CFString: Any] = [
  kCGImageSourceCreateThumbnailFromImageAlways: true,
  kCGImageSourceCreateThumbnailWithTransform: false,
  kCGImageSourceShouldCacheImmediately: false,
  kCGImageSourceSubsampleFactor: sub,
  kCGImageSourceThumbnailMaxPixelSize: maxPx
]
let dstOpts: [CFString: Any] = [
  kCGImageDestinationLossyCompressionQuality: quality
]

while true {
  guard let hdr = readExact(4) else { break }
  let len = Int(hdr[0]) << 24 | Int(hdr[1]) << 16 | Int(hdr[2]) << 8 | Int(hdr[3])
  if len <= 0 || len > 32 * 1024 * 1024 { break }
  guard let jpg = readExact(len) else { break }
  var outData = jpg
  autoreleasepool {
    if let src = CGImageSourceCreateWithData(jpg as CFData, nil),
       let thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, srcOpts as CFDictionary) {
      let mut = NSMutableData()
      if let dst = CGImageDestinationCreateWithData(mut, UTType.jpeg.identifier as CFString, 1, nil) {
        CGImageDestinationAddImage(dst, thumb, dstOpts as CFDictionary)
        if CGImageDestinationFinalize(dst), mut.length > 0, mut.length < jpg.count {
          outData = mut as Data
        }
      }
    }
  }
  let n = UInt32(outData.count).bigEndian
  var outHdr = withUnsafeBytes(of: n) { Data($0) }
  outHdr.append(outData)
  FileHandle.standardOutput.write(outHdr)
}
`

let cachedBinaryPath: string | null | undefined
let compilePromise: Promise<string | null> | null = null

async function resolveBinary(): Promise<string | null> {
  if (process.platform !== 'darwin' || process.env.ANGEL_MOBILEBRIDGE_DISABLE_SCALER === '1') return null
  if (cachedBinaryPath !== undefined) return cachedBinaryPath
  if (compilePromise) return compilePromise

  compilePromise = (async () => {
    try {
      const dir = await workDir()
      const binPath = join(dir, `jpeg-scaler-${SCALER_VERSION}`)
      try {
        await access(binPath)
        const st = await lstat(binPath)
        const owned = typeof process.getuid !== 'function' || st.uid === process.getuid()
        if (st.isFile() && !st.isSymbolicLink() && owned) {
          await chmod(binPath, 0o700).catch(() => undefined)
          cachedBinaryPath = binPath
          return binPath
        }
        await rm(binPath, { force: true }).catch(() => undefined)
      } catch {
        // Compile once into a temp file and atomically rename into place.
      }
      const id = `${process.pid}-${Date.now()}`
      const srcPath = join(dir, `jpeg-scaler-${id}.swift`)
      const tmpBin = join(dir, `jpeg-scaler-${id}.bin`)
      try {
        await writeFile(srcPath, SWIFT_SOURCE, 'utf8')
        await exec('/usr/bin/swiftc', ['-O', srcPath, '-o', tmpBin], { timeoutMs: 25_000 })
        await chmod(tmpBin, 0o700)
        await rename(tmpBin, binPath)
        cachedBinaryPath = binPath
        return binPath
      } finally {
        await rm(srcPath, { force: true }).catch(() => undefined)
        await rm(tmpBin, { force: true }).catch(() => undefined)
      }
    } catch {
      cachedBinaryPath = null
      return null
    } finally {
      compilePromise = null
    }
  })()

  return compilePromise
}

export class JpegScaler {
  private proc: ChildProcessByStdio<Writable, Readable, null> | null = null
  private procPreset: ScalePreset | null = null
  private preset: PreviewQuality = 'auto'
  private scalePreset: ScalePreset = 'auto'
  private outBuf: Buffer = Buffer.alloc(0)
  private inFlight: ((buf: Buffer) => void) | null = null
  private pending: Buffer | null = null
  private onScaled: ((buf: Buffer) => void) | null = null
  private closed = false

  setQuality(preset: PreviewQuality): void {
    if (this.preset === preset && this.scalePreset === preset) return
    this.preset = preset
    this.scalePreset = preset
    this.resetProc()
  }

  /** Overrides the active encoding tier (e.g. stepping `auto` down to `fast` or `low` under WAN congestion). */
  setScalePreset(preset: ScalePreset): void {
    if (this.scalePreset === preset) return
    this.scalePreset = preset
    this.resetProc()
  }

  quality(): PreviewQuality {
    return this.preset
  }

  /** Triggers background compilation without blocking the first few preview frames. */
  warmup(): void {
    void resolveBinary()
  }

  /** Waits for the native macOS ImageIO scaler binary to be ready (false on non-macOS or disabled). */
  async ready(): Promise<boolean> {
    return Boolean(await resolveBinary())
  }

  /** Returns true when a raw JPEG should be downscaled under the active preset. */
  shouldScale(jpeg: Buffer): boolean {
    if (this.scalePreset === 'full') return false
    return jpeg.length > QUALITY_SPECS[this.scalePreset].minBytes
  }

  /**
   * Submits the latest JPEG for asynchronous scaling (latest-frame-wins, single-flight).
   * If the native helper isn't compiled yet, emits the raw buffer immediately so there is zero startup delay.
   */
  submit(jpeg: Buffer, onResult: (scaled: Buffer) => void): void {
    if (this.closed) return
    if (!this.shouldScale(jpeg)) {
      onResult(jpeg)
      return
    }
    if (!cachedBinaryPath) {
      this.warmup()
      onResult(jpeg)
      return
    }
    this.onScaled = onResult
    if (this.inFlight) {
      this.pending = jpeg
      return
    }
    this.dispatch(jpeg)
  }

  private ensureProc(): ChildProcessByStdio<Writable, Readable, null> | null {
    if (this.closed || !cachedBinaryPath || this.scalePreset === 'full') return null
    if (this.proc && this.procPreset === this.scalePreset && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc
    }
    this.resetProc()
    const spec = QUALITY_SPECS[this.scalePreset]
    try {
      const child = spawn(
        cachedBinaryPath,
        [String(spec.maxPx), String(spec.quality), String(spec.subsample)],
        { stdio: ['pipe', 'pipe', 'ignore'] }
      )
      this.outBuf = Buffer.alloc(0)
      this.procPreset = this.scalePreset
      child.stdin.on('error', () => {
        if (this.proc === child) this.resetProc()
      })
      child.stdout.on('data', (chunk: Buffer) => {
        this.outBuf = this.outBuf.length ? Buffer.concat([this.outBuf, chunk]) : chunk
        while (this.outBuf.length >= 4) {
          const len = this.outBuf.readUInt32BE(0)
          if (len <= 0 || len > 32 * 1024 * 1024) {
            this.resetProc()
            return
          }
          if (this.outBuf.length < 4 + len) break
          const scaled = Buffer.from(this.outBuf.subarray(4, 4 + len))
          this.outBuf = this.outBuf.subarray(4 + len)
          const done = this.inFlight
          this.inFlight = null
          done?.(scaled)
        }
      })
      child.on('exit', () => {
        if (this.proc === child) {
          this.proc = null
          this.inFlight = null
        }
      })
      child.on('error', () => {
        if (this.proc === child) {
          this.proc = null
          this.inFlight = null
        }
      })
      this.proc = child
      return child
    } catch {
      return null
    }
  }

  private dispatch(jpeg: Buffer): void {
    const proc = this.ensureProc()
    if (!proc) {
      this.onScaled?.(jpeg)
      return
    }
    this.inFlight = (scaled) => {
      if (!this.closed) this.onScaled?.(scaled)
      const next = this.pending
      this.pending = null
      if (next && !this.closed) this.dispatch(next)
    }
    const hdr = Buffer.allocUnsafe(4)
    hdr.writeUInt32BE(jpeg.length, 0)
    try {
      if (!proc.stdin.writable || proc.stdin.destroyed) {
        this.resetProc()
        this.onScaled?.(jpeg)
        return
      }
      proc.stdin.write(hdr)
      proc.stdin.write(jpeg)
    } catch {
      this.resetProc()
      this.onScaled?.(jpeg)
    }
  }

  private resetProc(): void {
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        // Ignore.
      }
      this.proc = null
    }
    this.procPreset = null
    this.outBuf = Buffer.alloc(0)
    this.inFlight = null
    this.pending = null
  }

  stop(): void {
    this.resetProc()
  }

  close(): void {
    this.closed = true
    this.resetProc()
    this.onScaled = null
  }
}
