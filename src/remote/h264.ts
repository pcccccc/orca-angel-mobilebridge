// Pure-TypeScript H.264 Annex-B Access Unit assembler and binary wire framing for low-latency
// WebCodecs (`VideoDecoder`) streaming over `/preview/<ticket>/h264` and `orca.panels.post`.

export type H264AccessUnit = {
  /** Self-contained Annex-B bytes (keyframes always begin with cached SPS + PPS). */
  data: Buffer
  /** True for IDR keyframes (independently decodable). */
  keyframe: boolean
  /** WebCodecs `avc1.PPCCLL` codec string derived from the active SPS, when known. */
  codec?: string
}

export type H264WirePacket = {
  data: Buffer
  keyframe: boolean
  duoInner: boolean
  timestampMs: number
}

const START_CODE_4 = Buffer.from([0x00, 0x00, 0x00, 0x01])
const WIRE_HEADER_BYTES = 9
const MAX_WIRE_PAYLOAD_BYTES = 8 * 1024 * 1024
const FLAG_KEYFRAME = 0x01
const FLAG_DUO_INNER = 0x02

/** Extracts the WebCodecs AVC codec string (`avc1.PPCCLL`) from a raw SPS NAL unit (without start code). */
export function avcCodecFromSps(sps: Uint8Array): string | undefined {
  if (sps.length < 4 || (sps[0]! & 0x1f) !== 7) return undefined
  const hex = (n: number) => n.toString(16).padStart(2, '0')
  return `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`
}

/** Finds the next Annex-B start code (`00 00 01` or `00 00 00 01`) at or after `from`. */
function findStartCode(buf: Buffer, from: number): { offset: number; len: number } | null {
  const limit = buf.length - 3
  for (let i = Math.max(0, from); i <= limit; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { offset: i, len: 3 }
      if (i <= buf.length - 4 && buf[i + 2] === 0 && buf[i + 3] === 1) {
        return { offset: i, len: 4 }
      }
    }
  }
  return null
}

/**
 * Incremental Annex-B byte-stream parser. Splits incoming chunks from `adb exec-out screenrecord
 * --output-format=h264 -` (or any Annex-B encoder) into complete, immediately-decodable
 * Access Units, prepending the latest SPS + PPS onto every IDR keyframe.
 */
export class H264AnnexBParser {
  private buf: Buffer = Buffer.alloc(0)
  private sps: Buffer | null = null
  private pps: Buffer | null = null
  private codec: string | undefined
  private pendingVcl: Buffer[] = []
  private pendingKey = false
  private sawKeyframe = false

  /** Feeds raw Annex-B bytes and returns any completed Access Units. */
  push(chunk: Buffer): H264AccessUnit[] {
    if (!chunk.length) return []
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk)
    if (this.buf.length > 16 * 1024 * 1024) {
      this.buf = this.buf.subarray(-4 * 1024 * 1024)
    }
    const out: H264AccessUnit[] = []
    let first = findStartCode(this.buf, 0)
    if (!first) {
      if (this.buf.length > 4) this.buf = this.buf.subarray(-4)
      return out
    }
    while (first) {
      const nalStart = first.offset + first.len
      const next = findStartCode(this.buf, nalStart)
      if (!next) {
        if (first.offset > 0) this.buf = this.buf.subarray(first.offset)
        break
      }
      const nal = this.buf.subarray(nalStart, next.offset)
      this.consumeNal(nal, out)
      this.buf = this.buf.subarray(next.offset)
      first = findStartCode(this.buf, 0)
    }
    return out
  }

  /** Flushes any trailing buffered NAL/Access Unit (called on stream end or short idle pause). */
  flush(includeTrailingBuffer = false): H264AccessUnit[] {
    const out: H264AccessUnit[] = []
    if (includeTrailingBuffer && this.buf.length > 4) {
      const first = findStartCode(this.buf, 0)
      if (first) {
        const nal = this.buf.subarray(first.offset + first.len)
        this.buf = Buffer.alloc(0)
        if (nal.length > 0) this.consumeNal(nal, out)
      }
    }
    this.emitPending(out)
    return out
  }

  /** Flushes the trailing VCL NAL currently sitting at the end of `buf` when the encoder pauses
   *  between frames (keeps zero tail latency on static screens). */
  flushIdleTail(): H264AccessUnit[] {
    const out: H264AccessUnit[] = []
    if (this.buf.length > 4) {
      const first = findStartCode(this.buf, 0)
      if (first) {
        const nal = this.buf.subarray(first.offset + first.len)
        const nalType = nal.length > 0 ? nal[0]! & 0x1f : 0
        // Only flush complete-looking VCL slices (type 1 or 5) on idle; keep partial parameter sets intact.
        if (nal.length >= 4 && (nalType === 1 || nalType === 5)) {
          this.buf = Buffer.alloc(0)
          this.consumeNal(nal, out)
        }
      }
    }
    this.emitPending(out)
    return out
  }

  private consumeNal(rawNal: Buffer, out: H264AccessUnit[]): void {
    // Strip trailing zero padding bytes before the next start code.
    let end = rawNal.length
    while (end > 0 && rawNal[end - 1] === 0) end--
    if (end === 0) return
    const nal = Buffer.from(rawNal.subarray(0, end))
    const nalType = nal[0]! & 0x1f

    if (nalType === 7) {
      this.emitPending(out)
      this.sps = nal
      this.codec = avcCodecFromSps(nal)
      return
    }
    if (nalType === 8) {
      this.emitPending(out)
      this.pps = nal
      return
    }
    if (nalType === 9) {
      // Access Unit Delimiter marks boundary of previous frame.
      this.emitPending(out)
      return
    }
    if (nalType === 5 || nalType === 1) {
      // H.264 Exp-Golomb `first_mb_in_slice == 0` encodes as leading bit 1 (`nal[1] & 0x80`).
      const startsNewFrame = nal.length >= 2 && (nal[1]! & 0x80) !== 0
      if (this.pendingVcl.length > 0 && (startsNewFrame || (nalType === 5) !== this.pendingKey)) {
        this.emitPending(out)
      }
      if (this.pendingVcl.length === 0) {
        this.pendingKey = nalType === 5
      }
      this.pendingVcl.push(nal)
    }
  }

  private emitPending(out: H264AccessUnit[]): void {
    if (this.pendingVcl.length === 0) return
    const isKey = this.pendingKey
    const slices = this.pendingVcl
    this.pendingVcl = []
    this.pendingKey = false

    if (isKey) {
      if (!this.sps || !this.pps) return
      const parts: Buffer[] = [START_CODE_4, this.sps, START_CODE_4, this.pps]
      for (const s of slices) parts.push(START_CODE_4, s)
      this.sawKeyframe = true
      out.push({
        data: Buffer.concat(parts),
        keyframe: true,
        ...(this.codec ? { codec: this.codec } : {})
      })
      return
    }
    // Drop orphan delta frames arriving before the very first IDR keyframe.
    if (!this.sawKeyframe) return
    const parts: Buffer[] = []
    for (const s of slices) parts.push(START_CODE_4, s)
    out.push({
      data: Buffer.concat(parts),
      keyframe: false,
      ...(this.codec ? { codec: this.codec } : {})
    })
  }
}

/** Encodes one H.264 Access Unit into the 9-byte length-prefixed binary wire format. */
export function encodeH264Packet(
  data: Buffer,
  opts: { keyframe: boolean; duoInner?: boolean; timestampMs: number }
): Buffer {
  const hdr = Buffer.allocUnsafe(WIRE_HEADER_BYTES)
  hdr.writeUInt32BE(data.length, 0)
  hdr[4] = (opts.keyframe ? FLAG_KEYFRAME : 0) | (opts.duoInner ? FLAG_DUO_INNER : 0)
  hdr.writeUInt32BE(Math.max(0, Math.floor(opts.timestampMs)) >>> 0, 5)
  return Buffer.concat([hdr, data])
}

/** Stateful decoder for length-prefixed `/preview/<ticket>/h264` binary streams. */
export class H264PacketDecoder {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): H264WirePacket[] {
    if (!chunk.length) return []
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk)
    const out: H264WirePacket[] = []
    while (this.buf.length >= WIRE_HEADER_BYTES) {
      const len = this.buf.readUInt32BE(0)
      if (len === 0 || len > MAX_WIRE_PAYLOAD_BYTES) {
        this.buf = Buffer.alloc(0)
        break
      }
      if (this.buf.length < WIRE_HEADER_BYTES + len) break
      const flags = this.buf[4]!
      const timestampMs = this.buf.readUInt32BE(5)
      const data = Buffer.from(this.buf.subarray(WIRE_HEADER_BYTES, WIRE_HEADER_BYTES + len))
      this.buf = this.buf.subarray(WIRE_HEADER_BYTES + len)
      out.push({
        data,
        keyframe: Boolean(flags & FLAG_KEYFRAME),
        duoInner: Boolean(flags & FLAG_DUO_INNER),
        timestampMs
      })
    }
    return out
  }
}
