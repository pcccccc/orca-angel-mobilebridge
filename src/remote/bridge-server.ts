// HTTP JSON-RPC Bridge Server: when enabled on a remote Mac/Linux Orca host (such as 192.0.2.10),
// lets a local Orca Desktop's Angel MobileBridge discover projects/devices, run builds natively,
// and view + control live remote simulators/emulators in an interactive preview stream.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, realpath, rm, writeFile } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { exec } from '../exec'
import { isSyntheticWorkspaceId, resolveOrcaBinary, worktreeSelector } from '../orca-cli'
import {
  findProjects,
  isSafeDeviceId,
  listConfigurations,
  listDevices,
  listTargets,
  shutdownSimulator,
  signalFlutterRun,
  startRun,
  summarizeCrashFile
} from '../platforms'
import { sdkDir } from '../platforms/android'
import { createSimulator } from '../platforms/ios'
import { extractBuildErrors, formatLiveLog, logTail } from '../platforms/ios-parse'
import { followCommand, isAlive, readFileTail, stopProcessGroup, workDir } from '../platforms/runner'
import {
  cleanXcodeStorage,
  parseStorageCleanRequest,
  scanXcodeStorage,
  type XcodeStorageOptions
} from '../platforms/xcode-storage'
import { isActive, type AppleOsFamily, type Device, type DevicePlatform, type Platform, type RunPhase } from '../types'
import { AdaptiveStreamController, JpegScaler, readJpegSize, type PreviewQuality } from './jpeg-scaler'
import { H264AnnexBParser, encodeH264Packet } from './h264'
import { renderPreviewHtml } from './preview-page'
import type {
  RemotePreviewOrientation,
  RemotePreviewRequest,
  RemoteRunPollResult,
  RemoteRunStartRequest,
  RemoteRunStartResult
} from './types'

export type BridgeServerConfig = {
  bind: string
  port: number
  token: string
  log?: (message: string) => void
  /** Optional override used only by unit tests to isolate Xcode storage scans/cleanups. */
  xcodeStorageOptions?: XcodeStorageOptions
}

export type BridgeServerHandle = {
  readonly bind: string
  readonly port: number
  readonly address: string
  evictPreviewUdid(udid: string): void
  close(): Promise<void>
}

type PreviewSession = {
  ticket: string
  udid: string
  workspaceId: string
  name: string
  platform: DevicePlatform
  osFamily?: AppleOsFamily
  streamUrl?: string
  createdAt: number
}

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const DEFAULT_MAX_LOG_BYTES = 512 * 1024
const PREVIEW_TTL_MS = 12 * 60 * 60 * 1000 // 12 hours

function isLoopback(bind: string): boolean {
  return bind === '127.0.0.1' || bind === 'localhost' || bind === '::1'
}

function isAllowedLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader || port <= 0) return false
  const normalized = hostHeader.trim().toLowerCase()
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  )
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false
  const mime = header.split(';')[0]?.trim().toLowerCase()
  return mime === 'application/json'
}

function tokenMatches(expected: string, header: string | undefined): boolean {
  if (!expected || !header) return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(match[1]!, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function fileFor(workspacePath: string, kind: 'status' | 'build' | 'out'): Promise<string> {
  const hash = createHash('sha1').update(workspacePath).digest('hex').slice(0, 12)
  return join(await workDir(), `${kind}-${hash}.${kind === 'status' ? 'txt' : 'log'}`)
}

async function canonicalizePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath)
  } catch {
    const abs = resolve(filePath)
    const dir = await realpath(dirname(abs)).catch(() => dirname(abs))
    return join(dir, basename(abs))
  }
}

async function isAllowedLogPath(filePath: string): Promise<boolean> {
  const target = await canonicalizePath(filePath)
  const wdir = await workDir()
  const diagDir = resolve(join(homedir(), 'Library/Logs/DiagnosticReports'))
  const allowedRoots = [
    await realpath(wdir).catch(() => resolve(wdir)),
    await realpath(diagDir).catch(() => diagDir)
  ]
  return allowedRoots.some((root) => target === root || target.startsWith(`${root}/`))
}

/** Captures raw binary stdout from a short command (used for PNG screenshots). */
function execBinary(file: string, args: string[], timeoutMs = 10_000): Promise<Buffer> {
  return new Promise((resolveBin, rejectBin) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      rejectBin(new Error(`${file} timed out`))
    }, timeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    child.stdout.on('data', (c: Buffer) => chunks.push(c))
    child.stderr.on('data', (c: Buffer) => errChunks.push(c))
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectBin(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolveBin(Buffer.concat(chunks))
      else rejectBin(new Error(Buffer.concat(errChunks).toString('utf8').trim() || `${file} exited ${code}`))
    })
  })
}

/** Builds the Orca CLI device target flags. Omitting `--worktree` when targeting an explicit
 *  device UDID avoids `selector_not_found` errors for cross-host preview sessions. */
export function buildEmulatorDeviceScope(udid: string): string[] {
  return ['--device', udid, '--json']
}

/** Attaches the simulator/emulator on this host via `orca emulator attach` and returns its local streamUrl. */
async function attachLocalEmulatorStream(
  udid: string,
  workspaceId?: string,
  log?: (message: string) => void
): Promise<{ attached: boolean; streamUrl?: string; message?: string }> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { attached: true }
  }
  const orcaBin = resolveOrcaBinary()
  const runAttach = async (
    args: string[]
  ): Promise<{ attached: boolean; streamUrl?: string; message?: string }> => {
    const { stdout } = await exec(orcaBin, args, { timeoutMs: 75_000 })
    const start = stdout.indexOf('{')
    if (start >= 0) {
      const parsed = JSON.parse(stdout.slice(start)) as {
        ok?: boolean
        result?: { attached?: boolean; info?: { streamUrl?: string } }
        error?: { message?: string }
      }
      if (parsed.ok !== false) {
        return {
          attached: parsed.result?.attached ?? true,
          streamUrl: parsed.result?.info?.streamUrl
        }
      }
      return { attached: false, message: parsed.error?.message }
    }
    return { attached: true }
  }

  const useWorktree = !isSyntheticWorkspaceId(workspaceId)
  const attempts: string[][] = useWorktree
    ? [
        ['emulator', 'attach', udid, '--worktree', worktreeSelector(workspaceId!), '--json'],
        ['emulator', 'attach', udid, '--json']
      ]
    : [['emulator', 'attach', udid, '--json']]

  let lastError: string | undefined
  for (const args of attempts) {
    try {
      const res = await runAttach(args)
      if (res.attached && isHttpStreamUrl(res.streamUrl)) return res
      if (res.attached && args === attempts[attempts.length - 1]) return res
      lastError = res.message
    } catch (e) {
      lastError = (e as Error).message
    }
  }

  // Check if an existing helper session is already streaming for this UDID.
  try {
    const { stdout } = await exec(orcaBin, ['emulator', 'list', '--worktree', 'all', '--json'], { timeoutMs: 8_000 })
    const start = stdout.indexOf('{')
    if (start >= 0) {
      const parsed = JSON.parse(stdout.slice(start)) as {
        result?: { sessions?: { deviceUdid?: string; streamUrl?: string }[] }
      }
      const hit = parsed.result?.sessions?.find((s) => s.deviceUdid === udid && s.streamUrl)
      if (hit?.streamUrl) return { attached: true, streamUrl: hit.streamUrl }
    }
  } catch {
    // Ignore fallback lookup failure.
  }
  if (lastError) log?.(`preview attach ${udid} failed: ${lastError}`)
  return { attached: false, message: lastError }
}

function isHttpStreamUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url))
}

async function resolveAndroidSerial(udidOrAvd: string): Promise<string> {
  const adb = join(sdkDir(), 'platform-tools/adb')
  if (udidOrAvd.startsWith('emulator-') || udidOrAvd.includes(':')) {
    return udidOrAvd
  }
  try {
    const { stdout } = await exec(adb, ['devices'], { timeoutMs: 5_000 })
    const serials: string[] = []
    for (const line of stdout.split('\n')) {
      const m = /^(\S+)\s+device\b/.exec(line.trim())
      if (!m) continue
      if (m[1] === udidOrAvd) return udidOrAvd
      if (m[1]!.startsWith('emulator-')) serials.push(m[1]!)
    }
    for (const serial of serials) {
      const { stdout: avdOut } = await exec(adb, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 3_000 }).catch(
        () => ({ stdout: '' })
      )
      if (avdOut.trim().split('\n')[0]?.trim() === udidOrAvd) return serial
    }
  } catch {
    // Fall through to raw id.
  }
  return udidOrAvd
}

async function isAndroidDeviceOnline(udidOrAvd: string): Promise<boolean> {
  const adb = join(sdkDir(), 'platform-tools/adb')
  if (!existsSync(adb)) return false
  try {
    const { stdout } = await exec(adb, ['devices'], { timeoutMs: 5_000 })
    const emulators: string[] = []
    for (const line of stdout.split('\n')) {
      const m = /^(\S+)\s+device\b/.exec(line.trim())
      if (!m) continue
      if (m[1] === udidOrAvd) return true
      if (m[1]!.startsWith('emulator-')) emulators.push(m[1]!)
    }
    for (const serial of emulators) {
      const { stdout: avdOut } = await exec(adb, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 3_000 }).catch(
        () => ({ stdout: '' })
      )
      if (avdOut.trim().split('\n')[0]?.trim() === udidOrAvd) return true
    }
  } catch {
    // Ignore adb probe failure.
  }
  return false
}

async function androidScreenSize(serial: string): Promise<{ width: number; height: number } | null> {
  const adb = join(sdkDir(), 'platform-tools/adb')
  if (!existsSync(adb)) return null
  try {
    const { stdout } = await exec(adb, ['-s', serial, 'shell', 'wm', 'size'], { timeoutMs: 4_000 })
    // Prefer "Override size: WxH" if present, else "Physical size: WxH".
    const override = /Override size:\s*(\d+)x(\d+)/i.exec(stdout)
    const physical = /Physical size:\s*(\d+)x(\d+)/i.exec(stdout)
    const hit = override ?? physical
    if (!hit) return null
    const width = Number(hit[1])
    const height = Number(hit[2])
    return width > 0 && height > 0 ? { width, height } : null
  } catch {
    return null
  }
}

const ANDROID_KEYCODES: Record<string, number> = {
  home: 3,
  back: 4,
  power: 26,
  volume_up: 24,
  volume_down: 25,
  recents: 187
}

export const ANDROID_KEY_INPUT_CODES: Record<string, number> = {
  Backspace: 67,
  Delete: 112,
  Enter: 66,
  Tab: 61,
  Escape: 111,
  Space: 62,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93
}

export const ALLOWED_KEYS = new Set(Object.keys(ANDROID_KEY_INPUT_CODES))

/** Converts short US-ASCII text into safe `adb shell input` lines for the persistent stdin pool.
 *  Returns `null` for non-ASCII, `%` (which Android `input text` interprets as `%s` space),
 *  control characters other than `\n`/`\t`, or long pastes so they fall back to `orca emulator type`. */
export function buildAndroidTextShellCommands(text: string): string[] | null {
  if (!text || text.length > 256) return null
  if (!/^[\t\n\x20-\x7e]+$/.test(text) || text.includes('%')) return null
  const cmds: string[] = []
  let buf = ''
  const flushBuf = () => {
    if (!buf) return
    cmds.push(`input text '${buf.replace(/'/g, "'\\''")}'`)
    buf = ''
  }
  for (const ch of text) {
    if (ch === '\n') {
      flushBuf()
      cmds.push('input keyevent 66')
    } else if (ch === '\t') {
      flushBuf()
      cmds.push('input keyevent 61')
    } else if (ch === ' ') {
      flushBuf()
      cmds.push('input keyevent 62')
    } else {
      buf += ch
    }
  }
  flushBuf()
  return cmds.length ? cmds : null
}

export function isServeSimAscii(text: string): boolean {
  return text.length > 0 && text.length <= 512 && /^[\t\n\x20-\x7e]+$/.test(text)
}

const IOS_DELETE_KEY_RE =
  /^(delete|backspace|删除|退格|刪除|削除|삭제|supprimer|löschen|borrar|apagar|удалить|sil)$/i
const IOS_KEYBOARD_SIBLING_RE =
  /^(space|空格|空白|return|enter|search|go|done|send|next|join|route|continue|换行|換行|回车|回車|搜索|搜尋|前往|完成|发送|傳送|下一项|下一項|shift|大写|大寫|more,\s*(numbers|letters|symbols)|numbers|letters|123|abc|dictation|听写|聽寫|emoji|表情符号|表情符號|next keyboard|下一个键盘|下一個鍵盤|改行|検索|スペース|스페이스|이동|완료|줄바꿈)$/i

/** Locates the iOS on-screen software keyboard's Delete key in an `orca emulator ax --json` payload.
 *  Strictly requires at least one other recognizable iOS keyboard sibling key in the bottom half
 *  of the screen so we never accidentally tap an in-app "Delete" button. */
export function findIosKeyboardDeleteCoords(axPayload: unknown): { x: number; y: number } | null {
  type NodeInfo = { label: string; id: string; x: number; y: number; w: number; h: number }
  const bottomNodes: NodeInfo[] = []
  const seen = new Set<object>()

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const obj = node as Record<string, unknown>
    const frame = (obj.frame ?? obj.bounds) as Record<string, unknown> | undefined
    if (frame && typeof frame === 'object') {
      const x = Number(frame.x)
      const y = Number(frame.y)
      const w = Number(frame.width ?? frame.w)
      const h = Number(frame.height ?? frame.h)
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(w) &&
        Number.isFinite(h) &&
        x >= -0.02 &&
        y >= 0.5 &&
        w > 0 &&
        w <= 0.55 &&
        h > 0 &&
        h <= 0.16
      ) {
        const label = String(obj.label ?? obj.title ?? '').trim()
        const id = String(obj.identifier ?? '').trim()
        if (label || id) bottomNodes.push({ label, id, x, y, w, h })
      }
    }
    for (const key of ['result', 'tree', 'children', 'elements', 'nodes']) {
      if (key in obj) walk(obj[key])
    }
  }

  walk(axPayload)
  if (bottomNodes.length < 2) return null

  const del = bottomNodes.find(
    (n) =>
      n.y >= 0.55 &&
      n.w <= 0.28 &&
      n.h <= 0.14 &&
      (IOS_DELETE_KEY_RE.test(n.label) || IOS_DELETE_KEY_RE.test(n.id))
  )
  if (!del) return null

  const hasSibling = bottomNodes.some(
    (n) =>
      n !== del &&
      n.y >= 0.55 &&
      (IOS_KEYBOARD_SIBLING_RE.test(n.label) || IOS_KEYBOARD_SIBLING_RE.test(n.id))
  )
  if (!hasSibling) return null

  return {
    x: Number(Math.max(0.01, Math.min(0.99, del.x + del.w / 2)).toFixed(4)),
    y: Number(Math.max(0.01, Math.min(0.99, del.y + del.h / 2)).toFixed(4))
  }
}

/** Persistent `adb -s <serial> shell` stdin pool for ~30-60ms Android touch/button injection
 *  without paying the ~1s `orca` CLI cold-start cost on every tap or swipe. */
class AndroidShellInputPool {
  private shells = new Map<
    string,
    { proc: ChildProcess; idleTimer?: ReturnType<typeof setTimeout> }
  >()
  private sizes = new Map<string, { width: number; height: number; at: number }>()

  private drop(serial: string): void {
    const entry = this.shells.get(serial)
    if (!entry) return
    this.shells.delete(serial)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    try {
      entry.proc.stdin?.end()
      entry.proc.kill('SIGTERM')
    } catch {
      // Ignore cleanup errors.
    }
  }

  invalidateSize(serial: string): void {
    this.sizes.delete(serial)
  }

  evict(serialOrAvd: string): void {
    this.drop(serialOrAvd)
    this.sizes.delete(serialOrAvd)
  }

  private async sizeFor(serial: string): Promise<{ width: number; height: number } | null> {
    const cached = this.sizes.get(serial)
    if (cached && Date.now() - cached.at < 30_000) return { width: cached.width, height: cached.height }
    const dim = await androidScreenSize(serial)
    if (dim) this.sizes.set(serial, { ...dim, at: Date.now() })
    return dim
  }

  private getShell(serial: string): ChildProcess | null {
    const adb = join(sdkDir(), 'platform-tools/adb')
    if (!existsSync(adb)) return null
    let entry = this.shells.get(serial)
    if (!entry || entry.proc.killed || entry.proc.exitCode !== null || !entry.proc.stdin?.writable) {
      this.drop(serial)
      const proc = spawn(adb, ['-s', serial, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] })
      proc.on('error', () => this.drop(serial))
      proc.on('exit', () => {
        if (this.shells.get(serial)?.proc === proc) this.drop(serial)
      })
      entry = { proc }
      this.shells.set(serial, entry)
    }
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => this.drop(serial), 60_000)
    ;(entry.idleTimer as { unref?: () => void }).unref?.()
    return entry.proc
  }

  private writeLine(serial: string, cmd: string): boolean {
    const proc = this.getShell(serial)
    if (!proc?.stdin?.writable) return false
    try {
      proc.stdin.write(`${cmd}\n`)
      return true
    } catch {
      this.drop(serial)
      return false
    }
  }

  async tryDispatch(udidOrAvd: string, body: Record<string, unknown>): Promise<boolean> {
    if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return false
    const action = String(body.action ?? '')
    const serial = await resolveAndroidSerial(udidOrAvd)
    if (!serial) return false
    if (action === 'rotate') {
      this.invalidateSize(serial)
      return false
    }
    if (action === 'button') {
      const code = ANDROID_KEYCODES[String(body.name ?? '')]
      if (!code) return false
      return this.writeLine(serial, `input keyevent ${code}`)
    }
    if (action === 'key') {
      const key = String(body.key ?? '')
      const code = ANDROID_KEY_INPUT_CODES[key]
      if (!code) return false
      const count = Math.max(1, Math.min(20, Math.round(Number(body.count) || 1)))
      const lines = Array.from({ length: count }, () => `input keyevent ${code}`).join('\n')
      return this.writeLine(serial, lines)
    }
    if (action === 'type') {
      const text = String(body.text ?? '')
      if (!text) return true
      const cmds = buildAndroidTextShellCommands(text)
      if (!cmds) return false
      return this.writeLine(serial, cmds.join('\n'))
    }
    if (action === 'tap') {
      const x = Math.max(0, Math.min(1, Number(body.x)))
      const y = Math.max(0, Math.min(1, Number(body.y)))
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false
      const dim = await this.sizeFor(serial)
      if (!dim) return false
      const px = Math.round(x * dim.width)
      const py = Math.round(y * dim.height)
      return this.writeLine(serial, `input tap ${px} ${py}`)
    }
    if (action === 'gesture') {
      const rawPts = Array.isArray(body.points) ? body.points : []
      if (rawPts.length < 2) return false
      const first = rawPts[0] as Record<string, unknown>
      const last = rawPts[rawPts.length - 1] as Record<string, unknown>
      const x1 = Math.max(0, Math.min(1, Number(first?.x)))
      const y1 = Math.max(0, Math.min(1, Number(first?.y)))
      const x2 = Math.max(0, Math.min(1, Number(last?.x)))
      const y2 = Math.max(0, Math.min(1, Number(last?.y)))
      if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return false
      const dim = await this.sizeFor(serial)
      if (!dim) return false
      const durMs = Math.max(80, Math.min(900, Math.round(Number(body.durationMs) || 180)))
      return this.writeLine(
        serial,
        `input swipe ${Math.round(x1 * dim.width)} ${Math.round(y1 * dim.height)} ${Math.round(x2 * dim.width)} ${Math.round(y2 * dim.height)} ${durMs}`
      )
    }
    return false
  }

  closeAll(): void {
    for (const serial of [...this.shells.keys()]) this.drop(serial)
    this.sizes.clear()
  }
}

const activeDisplayByUdid = new Map<string, string>()

function clearActiveDisplayCache(udid?: string): void {
  if (!udid) activeDisplayByUdid.clear()
  else activeDisplayByUdid.delete(udid)
}

async function captureFramePng(session: PreviewSession): Promise<Buffer> {
  if (session.platform === 'android') {
    const adb = join(sdkDir(), 'platform-tools/adb')
    const serial = await resolveAndroidSerial(session.udid)
    return execBinary(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 10_000)
  }
  const tmpFile = join(await workDir(), `frame-${randomBytes(6).toString('hex')}.png`)
  try {
    // Foldable simulators (iPhone Duo) have two displays and require `--display=<id>`.
    // Reuse the last active display so snapshot fallback takes 1 simctl call instead of 3.
    const cachedDisplay = activeDisplayByUdid.get(session.udid)
    if (cachedDisplay) {
      try {
        await exec(
          'xcrun',
          ['simctl', 'io', session.udid, 'screenshot', `--display=${cachedDisplay}`, '--type=png', tmpFile],
          { timeoutMs: 10_000 }
        )
        const data = await readFile(tmpFile)
        // Inactive displays render solid black (~10-15 KB PNG); re-probe all displays if suspiciously tiny.
        if (data.length >= 25_000) return data
        activeDisplayByUdid.delete(session.udid)
      } catch {
        activeDisplayByUdid.delete(session.udid)
      }
    }
    try {
      await exec('xcrun', ['simctl', 'io', session.udid, 'screenshot', '--type=png', tmpFile], { timeoutMs: 10_000 })
    } catch (e) {
      // Try all reported displays and pick the largest PNG (inactive displays render solid black).
      const err = e as Error & { stderr?: string; stdout?: string }
      const msg = `${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.message ?? ''}`
      const displays = [...new Set([...msg.matchAll(/--display=(\S+)/g)].map((m) => m[1]!).filter(Boolean))]
      if (!displays.length) throw e
      let best: Buffer | null = null
      let bestDisplay: string | undefined
      for (const id of displays) {
        try {
          await exec(
            'xcrun',
            ['simctl', 'io', session.udid, 'screenshot', `--display=${id}`, '--type=png', tmpFile],
            { timeoutMs: 10_000 }
          )
          const data = await readFile(tmpFile)
          if (!best || data.length > best.length) {
            best = data
            bestDisplay = id
          }
        } catch {
          // Try next display.
        }
      }
      if (!best) throw e
      if (bestDisplay) activeDisplayByUdid.set(session.udid, bestDisplay)
      return best
    }
    return await readFile(tmpFile)
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined)
  }
}

const ALLOWED_BUTTONS = new Set([
  // iOS / iPhone Duo
  'home',
  'side_button',
  'app_switcher',
  'swipe_home',
  'lock',
  'siri',
  // Android
  'back',
  'recents',
  'power',
  'volume_up',
  'volume_down',
  // Apple TV (Siri Remote)
  'menu',
  'select',
  'up',
  'down',
  'left',
  'right',
  'play_pause',
  'tv'
])
const ALLOWED_ORIENTATIONS = new Set(['portrait', 'landscape_left', 'landscape_right', 'portrait_upside_down'])
const ALLOWED_APPEARANCES = new Set(['light', 'dark'])

async function runOrcaEmulatorCmd(orcaBin: string, args: string[], timeoutMs = 10_000): Promise<void> {
  try {
    await exec(orcaBin, args, { timeoutMs })
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string }
    const raw = err.stdout || err.stderr || err.message || ''
    const start = raw.indexOf('{')
    if (start >= 0) {
      try {
        const parsed = JSON.parse(raw.slice(start)) as { error?: { code?: string; message?: string } }
        if (parsed.error?.message) {
          const status = parsed.error.code === 'emulator_input_blocked' ? 409 : 500
          throw Object.assign(new Error(parsed.error.message), { status, code: parsed.error.code })
        }
      } catch (inner) {
        if ((inner as { status?: number }).status) throw inner
      }
    }
    throw e
  }
}

const UNSUPPORTED_KEY_CMD_CODES = new Set([
  'incompatible_runtime',
  'unknown_command',
  'unknown_subcommand',
  'unknown_method',
  'method_not_found',
  'unsupported',
  'not_implemented'
])

/** Detects errors returned when the local/remote Orca binary or daemon predates `orca emulator key` (v1.4.324+). */
export function isOrcaEmulatorKeyUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; status?: unknown; message?: unknown; stdout?: unknown; stderr?: unknown }
  if (e.code === 'emulator_input_blocked' || e.status === 409) return false
  if (e.code === 'emulator_no_active') return false
  if (typeof e.code === 'string' && UNSUPPORTED_KEY_CMD_CODES.has(e.code)) return true
  const text = `${String(e.message ?? '')}\n${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}`
  if (/\btoo old\b[^\n]*\bemulator key\b|\bincompatible_runtime\b/i.test(text)) return true
  if (/\b(unknown|unrecognized|invalid)\s+(?:\w+\s+)?(?:sub)?command\b/i.test(text)) return true
  if (/\b(unknown method|method not found|not supported|unsupported)\b/i.test(text)) return true
  if (/\busage:\s*orca\s+emulator\b/i.test(text) && !/\bkey\b/i.test(text.split('\n')[0] ?? '')) return true
  return false
}

type NativeKeySupportEntry = { supported: boolean; expiresAt: number }
const orcaEmulatorKeySupportCache = new Map<string, NativeKeySupportEntry>()

export function clearOrcaEmulatorKeySupportCache(): void {
  orcaEmulatorKeySupportCache.clear()
}

async function tryNativeOrcaEmulatorKey(
  orcaBin: string,
  session: PreviewSession,
  key: string,
  count: number,
  scope: string[]
): Promise<boolean> {
  const cached = orcaEmulatorKeySupportCache.get(orcaBin)
  if (cached && !cached.supported && cached.expiresAt > Date.now()) {
    return false
  }
  const args = ['emulator', 'key', key, ...scope]
  const sendOnce = async (allowReattach: boolean): Promise<boolean> => {
    try {
      await runOrcaEmulatorCmd(orcaBin, args, 10_000)
      return true
    } catch (e) {
      const err = e as { code?: string; status?: number }
      if (err.code === 'emulator_input_blocked' || err.status === 409) throw e
      if (isOrcaEmulatorKeyUnsupportedError(e)) {
        orcaEmulatorKeySupportCache.set(orcaBin, { supported: false, expiresAt: Date.now() + 60_000 })
        return false
      }
      if (err.code === 'emulator_no_active' && allowReattach) {
        const reattached = await attachLocalEmulatorStream(session.udid, session.workspaceId).catch(() => null)
        if (reattached?.streamUrl) {
          session.streamUrl = reattached.streamUrl
          return sendOnce(false)
        }
        return false
      }
      if (err.code === 'emulator_no_active') {
        return false
      }
      throw e
    }
  }
  for (let i = 0; i < count; i++) {
    const ok = await sendOnce(i === 0)
    if (!ok) return false
  }
  orcaEmulatorKeySupportCache.set(orcaBin, { supported: true, expiresAt: Date.now() + 300_000 })
  return true
}

async function unblockIosSimulatorInput(session: PreviewSession): Promise<void> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return
  if (session.platform === 'android') return
  await exec('xcrun', ['simctl', 'spawn', session.udid, 'notifyutil', '-s', 'com.apple.coredevice.dtuhidd.active', '0'], {
    timeoutMs: 10_000
  })
  await exec('xcrun', ['simctl', 'spawn', session.udid, 'launchctl', 'kickstart', '-k', 'system/com.apple.backboardd'], {
    timeoutMs: 10_000
  })
  const orcaBin = resolveOrcaBinary()
  await exec(orcaBin, ['emulator', 'kill', ...buildEmulatorDeviceScope(session.udid)], {
    timeoutMs: 10_000
  }).catch(() => undefined)
  const reattached = await attachLocalEmulatorStream(session.udid, session.workspaceId)
  if (reattached.streamUrl) session.streamUrl = reattached.streamUrl
}

type SoftDeleteCacheEntry = { coords: { x: number; y: number } | null; expiresAt: number }
const iosSoftDeleteCache = new Map<string, SoftDeleteCacheEntry>()

function clearIosSoftDeleteCache(udid?: string): void {
  if (!udid) {
    iosSoftDeleteCache.clear()
    return
  }
  iosSoftDeleteCache.delete(udid)
}

async function resolveIosSoftDeleteCoords(
  orcaBin: string,
  session: PreviewSession,
  scope: string[]
): Promise<{ x: number; y: number } | null> {
  const cached = iosSoftDeleteCache.get(session.udid)
  if (cached && cached.expiresAt > Date.now()) return cached.coords
  try {
    const { stdout } = await exec(orcaBin, ['emulator', 'ax', ...scope], { timeoutMs: 5_000 })
    const start = stdout.indexOf('{')
    if (start >= 0) {
      const parsed = JSON.parse(stdout.slice(start)) as unknown
      const coords = findIosKeyboardDeleteCoords(parsed)
      iosSoftDeleteCache.set(session.udid, { coords, expiresAt: Date.now() + (coords ? 8_000 : 4_000) })
      return coords
    }
  } catch {
    // Ignore AX lookup failures and cache a brief negative result.
  }
  iosSoftDeleteCache.set(session.udid, { coords: null, expiresAt: Date.now() + 4_000 })
  return null
}

/** Sends US-ASCII text/Enter/Tab on iOS Simulator via `serve-sim type --file` so keystrokes arrive
 *  as real HID keyboard events (faster than Cmd+V paste and free of iOS Smart-Insert extra spaces). */
async function typeViaServeSimFile(orcaBin: string, scope: string[], text: string): Promise<boolean> {
  const dir = await workDir()
  const tmpFile = join(dir, `type-${randomBytes(6).toString('hex')}.txt`)
  if (/\s/.test(tmpFile)) return false
  try {
    await writeFile(tmpFile, text, { encoding: 'utf8', mode: 0o600 })
    await runOrcaEmulatorCmd(orcaBin, ['emulator', 'exec', '--command', `type --file ${tmpFile}`, ...scope], 10_000)
    return true
  } catch (e) {
    const err = e as { code?: string; status?: number }
    if (err.code === 'emulator_input_blocked' || err.status === 409) throw e
    return false
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined)
  }
}

const TVOS_KEY_TO_BUTTON: Record<string, string> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'select',
  Escape: 'menu',
  Space: 'play_pause'
}

async function dispatchPreviewInput(session: PreviewSession, body: Record<string, unknown>): Promise<void> {
  const orcaBin = resolveOrcaBinary()
  const scope = buildEmulatorDeviceScope(session.udid)
  const cliDisabled = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1'
  const runOrca = (args: string[]) => (cliDisabled ? Promise.resolve() : runOrcaEmulatorCmd(orcaBin, args, 10_000))
  const action = String(body.action ?? '')
  if (action === 'unblock') {
    await unblockIosSimulatorInput(session)
    return
  }
  if (action === 'tap') {
    const x = Math.max(0, Math.min(1, Number(body.x)))
    const y = Math.max(0, Math.min(1, Number(body.y)))
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw Object.assign(new Error('Invalid tap coords'), { status: 400 })
    await runOrca(['emulator', 'tap', String(x), String(y), ...scope])
    return
  }
  if (action === 'gesture') {
    const rawPts = Array.isArray(body.points) ? body.points : []
    const coords = rawPts
      .slice(0, 64)
      .map((p) => {
        const obj = p as Record<string, unknown>
        return {
          x: Math.max(0, Math.min(1, Number(obj.x))),
          y: Math.max(0, Math.min(1, Number(obj.y)))
        }
      })
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    // Drop consecutive identical endpoints while keeping at least start + end.
    const deduped = coords.filter((p, i) => {
      if (i === 0 || i === coords.length - 1) return true
      const prev = coords[i - 1]!
      return p.x !== prev.x || p.y !== prev.y
    })
    if (deduped.length < 2) throw Object.assign(new Error('Gesture requires at least 2 points'), { status: 400 })
    // `orca emulator gesture` requires each touch point to carry `type: "begin" | "move" | "end"`.
    const pts = deduped.map((p, i) => ({
      type: i === 0 ? 'begin' : i === deduped.length - 1 ? 'end' : 'move',
      x: p.x,
      y: p.y
    }))
    await runOrca(['emulator', 'gesture', JSON.stringify(pts), ...scope])
    return
  }
  if (action === 'type') {
    const text = String(body.text ?? '')
    if (!text) return
    if (session.platform !== 'android' && !cliDisabled && isServeSimAscii(text)) {
      const ok = await typeViaServeSimFile(orcaBin, scope, text)
      if (ok) return
    }
    await runOrca(['emulator', 'type', '--text', text, ...scope])
    return
  }
  if (action === 'key') {
    const key = String(body.key ?? '')
    if (!ALLOWED_KEYS.has(key)) throw Object.assign(new Error(`Unsupported key: ${key}`), { status: 400 })
    const count = Math.max(1, Math.min(20, Math.round(Number(body.count) || 1)))
    if (session.platform === 'android') {
      const code = ANDROID_KEY_INPUT_CODES[key]!
      if (!cliDisabled) {
        const sentNative = await tryNativeOrcaEmulatorKey(orcaBin, session, key, count, scope)
        if (sentNative) return
        for (let i = 0; i < count; i++) {
          await runOrca(['emulator', 'exec', '--command', `input keyevent ${code}`, ...scope])
        }
      }
      return
    }
    if (session.osFamily === 'tvos') {
      const btn = TVOS_KEY_TO_BUTTON[key]
      if (btn) {
        for (let i = 0; i < count; i++) {
          await runOrca(['emulator', 'button', btn, ...scope])
        }
        return
      }
    }
    // Orca 1.4.324+ natively delivers all 14 named keys over the active iOS/tvOS simulator stream
    // (including hardware Backspace/Delete/Escape/Arrow/Home/End/PageUp/PageDown with soft keyboard hidden).
    if (!cliDisabled) {
      const sentNative = await tryNativeOrcaEmulatorKey(orcaBin, session, key, count, scope)
      if (sentNative) return
    }
    // Graceful fallback for older Orca hosts (< 1.4.324) that predate `orca emulator key`.
    if (key === 'Enter' || key === 'Tab' || key === 'Space') {
      const ch = key === 'Enter' ? '\n' : key === 'Tab' ? '\t' : ' '
      const seq = ch.repeat(count)
      if (!cliDisabled) {
        const ok = await typeViaServeSimFile(orcaBin, scope, seq)
        if (!ok) await runOrca(['emulator', 'type', '--text', seq, ...scope])
      }
      return
    }
    if (key === 'Backspace' && !cliDisabled) {
      const coords = await resolveIosSoftDeleteCoords(orcaBin, session, scope)
      if (coords) {
        for (let i = 0; i < count; i++) {
          await runOrca(['emulator', 'tap', String(coords.x), String(coords.y), ...scope])
        }
        return
      }
    }
    throw Object.assign(
      new Error(
        key === 'Backspace'
          ? 'iOS Simulator CLI cannot send hardware Backspace while the on-screen keyboard is hidden'
          : `Key ${key} is not supported by Orca iOS Simulator CLI`
      ),
      { status: 422, code: 'ios_key_unsupported' }
    )
  }
  if (action === 'button') {
    const name = String(body.name ?? '')
    if (!ALLOWED_BUTTONS.has(name)) throw Object.assign(new Error(`Unsupported button: ${name}`), { status: 400 })
    await runOrca(['emulator', 'button', name, ...scope])
    return
  }
  if (action === 'rotate') {
    const orientation = String(body.orientation ?? '')
    if (!ALLOWED_ORIENTATIONS.has(orientation)) throw Object.assign(new Error(`Unsupported orientation: ${orientation}`), { status: 400 })
    clearIosSoftDeleteCache(session.udid)
    await runOrca(['emulator', 'rotate', orientation, ...scope])
    return
  }
  if (action === 'fold') {
    const rawAngle = Number(body.angle)
    if (!Number.isFinite(rawAngle)) throw Object.assign(new Error('Invalid fold angle'), { status: 400 })
    const deg = Math.round(Math.max(0, Math.min(180, rawAngle)))
    clearIosSoftDeleteCache(session.udid)
    clearActiveDisplayCache(session.udid)
    if (!cliDisabled) {
      await runOrcaEmulatorCmd(orcaBin, ['emulator', 'exec', '--command', `fold ${deg}`, ...scope], 18_000)
    }
    return
  }
  if (action === 'appearance') {
    const style = String(body.style ?? '')
    if (!ALLOWED_APPEARANCES.has(style)) throw Object.assign(new Error(`Unsupported appearance: ${style}`), { status: 400 })
    if (cliDisabled) return
    if (session.platform === 'android') {
      await runOrca(['emulator', 'exec', '--command', `cmd uimode night ${style === 'dark' ? 'yes' : 'no'}`, ...scope])
    } else {
      await exec('xcrun', ['simctl', 'ui', session.udid, 'appearance', style], { timeoutMs: 8_000 })
    }
    return
  }
  throw Object.assign(new Error(`Unknown input action: ${action}`), { status: 400 })
}

/** Reads PNG width/height from its 24-byte IHDR header without decoding pixels. */
function readPngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
}

/** Detects the live orientation of an iOS simulator so the preview canvas stays synced with its
 *  raw MJPEG stream even across plugin restarts, relaunches, or external rotations. */
async function detectIosSimulatorOrientation(
  session: PreviewSession,
  cached: RemotePreviewOrientation | undefined
): Promise<RemotePreviewOrientation | undefined> {
  if (process.platform !== 'darwin' || session.platform !== 'ios' || session.osFamily === 'tvos') {
    return cached
  }
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return cached
  let dim: { width: number; height: number } | null = null
  try {
    dim = readPngSize(await captureFramePng(session))
  } catch {
    return cached
  }
  if (!dim) return cached

  const isFoldable = /\bduo\b|\bfold\b/i.test(session.name)
  const isDuoInner = isFoldable && Math.max(dim.width, dim.height) >= 2400
  if (isDuoInner) {
    // iPhone Duo inner display: simctl PNG is 2853x2007 in `portrait` (Inner Landscape)
    // and 2007x2853 in `landscape_left` (180° raw) or `landscape_right` (0° raw).
    if (dim.width > dim.height) return 'portrait'
    if (cached === 'landscape_left' || cached === 'landscape_right') return cached
    // Inner Portrait with unknown polarity after a cold start: normalize to `landscape_right`
    // (same 669x951 Inner Portrait layout, guaranteed 0° upright raw MJPEG).
    const orcaBin = resolveOrcaBinary()
    await runOrcaEmulatorCmd(
      orcaBin,
      ['emulator', 'rotate', 'landscape_right', ...buildEmulatorDeviceScope(session.udid)],
      8_000
    ).catch(() => undefined)
    return 'landscape_right'
  }

  if (dim.height >= dim.width) return 'portrait'
  if (cached === 'landscape_left' || cached === 'landscape_right') return cached
  return 'landscape_left'
}

/** Starts the authenticated HTTP JSON-RPC Bridge Server on this host. */
export async function startBridgeServer(config: BridgeServerConfig): Promise<BridgeServerHandle> {
  const bind = config.bind.trim() || '0.0.0.0'
  const token = config.token.trim()
  if (!token) {
    throw new Error('Bridge Server requires a non-empty token')
  }

  const previewSessions = new Map<string, PreviewSession>()
  const orientationByUdid = new Map<string, RemotePreviewOrientation>()
  const activeUpstreams = new Set<{ destroy(): void }>()
  const activeScalers = new Set<JpegScaler>()
  const activeH264Procs = new Set<ChildProcess>()
  const androidShellInput = new AndroidShellInputPool()
  const ownedPids = new Set<number>()
  let boundPort = config.port
  let snapshotScaler: JpegScaler | null = null
  let snapshotScaleChain: Promise<void> = Promise.resolve()
  // Pre-compile the native macOS ImageIO scaler once in the background so streams start hot.
  const warmupScaler = new JpegScaler()
  warmupScaler.warmup()
  warmupScaler.close()

  async function scaleSnapshotToJpeg(png: Buffer, quality: PreviewQuality): Promise<Buffer | null> {
    if (quality === 'full' || process.platform !== 'darwin' || process.env.ANGEL_MOBILEBRIDGE_DISABLE_SCALER === '1') {
      return null
    }
    let result: Buffer | null = null
    const task = snapshotScaleChain.then(async () => {
      if (!snapshotScaler) {
        snapshotScaler = new JpegScaler()
        activeScalers.add(snapshotScaler)
      }
      snapshotScaler.setQuality(quality)
      if (!(await snapshotScaler.ready())) return
      if (!snapshotScaler.shouldScale(png)) return
      const out = await new Promise<Buffer | null>((resolveOut) => {
        const timer = setTimeout(() => resolveOut(null), 1_500)
        ;(timer as { unref?: () => void }).unref?.()
        snapshotScaler!.submit(png, (scaled) => {
          clearTimeout(timer)
          resolveOut(scaled)
        })
      })
      if (out && out.length > 100 && out[0] === 0xff && out[1] === 0xd8) {
        result = out
      }
    })
    snapshotScaleChain = task.catch(() => undefined)
    await task.catch(() => undefined)
    return result
  }

  function pruneSessions(): void {
    const cutoff = Date.now() - PREVIEW_TTL_MS
    for (const [ticket, s] of previewSessions) {
      if (s.createdAt < cutoff) previewSessions.delete(ticket)
    }
  }

  function evictPreviewUdid(udid: string): void {
    for (const [ticket, s] of previewSessions) {
      if (s.udid === udid) previewSessions.delete(ticket)
    }
    orientationByUdid.delete(udid)
    clearIosSoftDeleteCache(udid)
    clearActiveDisplayCache(udid)
    androidShellInput.evict(udid)
  }

  function findOrCreateSession(
    req: RemotePreviewRequest,
    streamUrl: string | undefined,
    attachedOk: boolean
  ): PreviewSession {
    pruneSessions()
    for (const existing of previewSessions.values()) {
      if (existing.udid === req.udid && existing.workspaceId === req.workspaceId) {
        existing.createdAt = Date.now()
        if (req.name) existing.name = req.name
        if (streamUrl) existing.streamUrl = streamUrl
        else if (!attachedOk) existing.streamUrl = undefined
        return existing
      }
    }
    const ticket = randomBytes(24).toString('base64url')
    const session: PreviewSession = {
      ticket,
      udid: req.udid,
      workspaceId: req.workspaceId,
      name: req.name || req.udid,
      platform: req.platform,
      ...(req.osFamily ? { osFamily: req.osFamily } : {}),
      ...(streamUrl ? { streamUrl } : {}),
      createdAt: Date.now()
    }
    previewSessions.set(ticket, session)
    return session
  }

  async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'projects.find': {
        const root = String(params.root ?? '')
        if (!root) throw Object.assign(new Error('root is required'), { status: 400 })
        return { projects: await findProjects(root) }
      }
      case 'targets.list': {
        const platform = params.platform as Platform
        const project = String(params.project ?? '')
        if (!project) throw Object.assign(new Error('project is required'), { status: 400 })
        return listTargets(platform, project)
      }
      case 'configurations.list': {
        const platform = params.platform as Platform
        const project = String(params.project ?? '')
        const target = typeof params.target === 'string' ? params.target : undefined
        return { configurations: await listConfigurations(platform, project, target) }
      }
      case 'devices.list': {
        return listDevices()
      }
      case 'simulator.create': {
        const name = String(params.name ?? '')
        const base = params.base as Device
        if (!name || !base) throw Object.assign(new Error('name and base are required'), { status: 400 })
        return { udid: await createSimulator(name, base) }
      }
      case 'simulator.shutdown': {
        const udid = String(params.udid ?? '')
        const platform = params.platform === 'android' ? 'android' : params.platform === 'ios' ? 'ios' : null
        if (!platform || !isSafeDeviceId(udid)) {
          throw Object.assign(new Error('Valid platform and udid are required'), { status: 400 })
        }
        if (platform === 'android') {
          const serial = await resolveAndroidSerial(udid).catch(() => udid)
          if (serial && serial !== udid) androidShellInput.evict(serial)
        }
        evictPreviewUdid(udid)
        await shutdownSimulator(platform, udid)
        return { ok: true }
      }
      case 'run.start': {
        const req = params as unknown as RemoteRunStartRequest
        const statusFile = await fileFor(req.workspacePath, 'status')
        const logFile = await fileFor(req.workspacePath, 'build')
        const outFile = await fileFor(req.workspacePath, 'out')
        await writeFile(statusFile, 'preparing\n', 'utf8')
        const pid = await startRun(
          {
            platform: req.platform,
            config: req.config,
            statusFile,
            logFile,
            openEmulator: req.openEmulator ?? true,
            worktreeId: req.workspaceId
          },
          outFile
        )
        ownedPids.add(pid)
        if (ownedPids.size > 256) {
          for (const oldPid of ownedPids) {
            if (oldPid !== pid && !isAlive(oldPid)) ownedPids.delete(oldPid)
            if (ownedPids.size <= 256) break
          }
        }
        const follow = await followCommand(outFile, pid)
        const result: RemoteRunStartResult = { pid, statusFile, logFile, outFile, followCommand: follow }
        return result
      }
      case 'run.poll': {
        const pid = typeof params.pid === 'number' ? params.pid : undefined
        const statusFile = String(params.statusFile ?? '')
        const logPath = typeof params.logPath === 'string' ? params.logPath : undefined
        const outPath = typeof params.outPath === 'string' ? params.outPath : undefined
        const lastRaw = typeof params.lastRaw === 'string' ? params.lastRaw : ''
        const includeLog = Boolean(params.includeLog)
        if (statusFile && !(await isAllowedLogPath(statusFile))) {
          throw Object.assign(new Error('statusFile is outside Angel MobileBridge logs'), { status: 403 })
        }
        if (logPath && !(await isAllowedLogPath(logPath))) {
          throw Object.assign(new Error('logPath is outside Angel MobileBridge logs'), { status: 403 })
        }
        if (outPath && !(await isAllowedLogPath(outPath))) {
          throw Object.assign(new Error('outPath is outside Angel MobileBridge logs'), { status: 403 })
        }
        const rawStatus = statusFile ? (await readFile(statusFile, 'utf8').catch(() => '')).trim() : ''
        const alive = pid ? isAlive(pid) : false
        if (pid && !alive) ownedPids.delete(pid)
        const result: RemoteRunPollResult = { alive, rawStatus }
        const currentPhase = rawStatus.split(':')[0] as RunPhase
        if ((includeLog || isActive(currentPhase)) && (outPath || logPath)) {
          let rawTail = ''
          if (outPath) {
            rawTail = await readFileTail(outPath, 24_576).catch(() => '')
          }
          if (!rawTail && logPath) {
            rawTail = await readFileTail(logPath, 24_576).catch(() => '')
          }
          const formatted = formatLiveLog(rawTail)
          if (formatted) result.liveLog = formatted
        }
        if (rawStatus && rawStatus !== lastRaw) {
          const [word, ...rest] = rawStatus.split(':')
          const phase = word as RunPhase
          const detail = rest.join(':') || undefined
          if (phase === 'failed' && logPath) {
            const log = await readFile(logPath, 'utf8').catch(() => '')
            if (log) {
              result.errors = extractBuildErrors(log)
              result.logTail = logTail(log)
            }
          } else if (phase === 'crashed' && detail && (await isAllowedLogPath(detail))) {
            result.crashPath = detail
            const text = await readFile(detail, 'utf8').catch(() => '')
            if (text) {
              try {
                const { title, summary } = summarizeCrashFile(detail, text)
                result.crashTitle = title
                result.crashSummary = summary.slice(0, 12_000)
              } catch {
                // Keep crashPath even if report format is unrecognized.
              }
            }
          }
        }
        return result
      }
      case 'run.stop': {
        const pid = Number(params.pid)
        if (!Number.isInteger(pid) || pid <= 0) {
          throw Object.assign(new Error('Invalid pid'), { status: 400 })
        }
        if (!ownedPids.has(pid)) {
          throw Object.assign(new Error('PID is not owned by this Bridge Server'), { status: 403 })
        }
        stopProcessGroup(pid)
        ownedPids.delete(pid)
        return { stopped: true }
      }
      case 'run.signal': {
        const pid = Number(params.pid)
        const statusFile = String(params.statusFile ?? '')
        const signal = params.signal === 'hotReload' || params.signal === 'hotRestart' ? params.signal : null
        if (!Number.isInteger(pid) || pid <= 0 || !signal || !statusFile) {
          throw Object.assign(new Error('Valid pid, statusFile, and signal are required'), { status: 400 })
        }
        if (!ownedPids.has(pid)) {
          throw Object.assign(new Error('PID is not owned by this Bridge Server'), { status: 403 })
        }
        if (!(await isAllowedLogPath(statusFile))) {
          throw Object.assign(new Error('statusFile is outside Angel MobileBridge logs'), { status: 403 })
        }
        return signalFlutterRun(statusFile, pid, signal)
      }
      case 'log.read': {
        const filePath = String(params.path ?? '')
        const rawMax = Number(params.maxBytes)
        const maxBytes =
          Number.isFinite(rawMax) && rawMax > 0
            ? Math.min(Math.floor(rawMax), 2 * 1024 * 1024)
            : DEFAULT_MAX_LOG_BYTES
        if (!filePath || !(await isAllowedLogPath(filePath))) {
          throw Object.assign(new Error('Path is outside Angel MobileBridge logs'), { status: 403 })
        }
        const content = await readFile(filePath, 'utf8')
        return { content: content.length > maxBytes ? content.slice(-maxBytes) : content }
      }
      case 'preview.prepare': {
        const req = params as unknown as RemotePreviewRequest
        if (!req.udid) {
          throw Object.assign(new Error('udid is required'), { status: 400 })
        }
        const workspaceId = isSyntheticWorkspaceId(req.workspaceId) ? '' : req.workspaceId.trim()
        const normalizedReq: RemotePreviewRequest = { ...req, workspaceId }
        const attached = await attachLocalEmulatorStream(req.udid, workspaceId, config.log)
        const httpStreamUrl = isHttpStreamUrl(attached.streamUrl) ? attached.streamUrl : undefined
        const androidReady =
          req.platform === 'android' && (attached.attached || (await isAndroidDeviceOnline(req.udid)))
        const isAttached = attached.attached || Boolean(httpStreamUrl) || androidReady
        const session = findOrCreateSession(normalizedReq, httpStreamUrl, isAttached)
        const orientation = isAttached
          ? await detectIosSimulatorOrientation(session, orientationByUdid.get(session.udid))
          : undefined
        if (orientation) orientationByUdid.set(session.udid, orientation)
        const androidMjpeg = androidReady && session.platform === 'android' && process.platform === 'darwin'
        const androidH264 =
          androidReady &&
          session.platform === 'android' &&
          process.env.ANGEL_MOBILEBRIDGE_DISABLE_H264 !== '1' &&
          existsSync(join(sdkDir(), 'platform-tools/adb'))
        return {
          attached: isAttached,
          ticket: session.ticket,
          previewPath: `/preview/${session.ticket}`,
          hasMjpeg: isHttpStreamUrl(session.streamUrl) || androidMjpeg,
          ...(androidH264 ? { hasH264: true } : {}),
          ...(orientation ? { orientation } : {}),
          ...(attached.message && !isAttached ? { message: attached.message } : {})
        }
      }
      case 'storage.scan': {
        return scanXcodeStorage(config.xcodeStorageOptions)
      }
      case 'storage.clean': {
        const parsed = parseStorageCleanRequest(params)
        if (!parsed) {
          throw Object.assign(new Error('Invalid storage cleanup request'), { status: 400 })
        }
        if (parsed.action === 'deleteItem' && parsed.categoryId === 'simulators') {
          evictPreviewUdid(parsed.itemId)
        } else if (parsed.action === 'deleteItem' && parsed.categoryId === 'androidEmulators') {
          evictPreviewUdid(parsed.itemId.replace(/\.avd$/i, ''))
        }
        return cleanXcodeStorage(parsed, config.xcodeStorageOptions)
      }
      default:
        throw Object.assign(new Error(`Unknown bridge method: ${method}`), { status: 404 })
    }
  }

  function parseStreamQuality(raw: string | null): PreviewQuality {
    if (raw === 'fast' || raw === 'hd' || raw === 'full') return raw
    return 'auto'
  }

  function streamAndroidScreencap(
    session: PreviewSession,
    res: ServerResponse,
    quality: PreviewQuality = 'auto'
  ): void {
    const scaler = new JpegScaler()
    scaler.setQuality(quality === 'full' ? 'hd' : quality)
    activeScalers.add(scaler)
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastRawPng: Buffer | null = null
    let consecutiveErrors = 0

    const cleanup = () => {
      if (closed) return
      closed = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      activeScalers.delete(scaler)
      scaler.close()
    }
    res.on('close', cleanup)

    const encodeJpeg = (png: Buffer): Promise<Buffer> =>
      new Promise((resolve) => {
        scaler.submit(png, (out) => resolve(out))
      })

    void (async () => {
      const canScale = await scaler.ready()
      if (closed || res.destroyed) return
      if (!canScale) {
        cleanup()
        if (!res.headersSent) sendJson(res, 503, { ok: false, error: 'Android MJPEG scaler unavailable; use frame.png' })
        return
      }
      res.socket?.setNoDelay(true)
      res.writeHead(200, {
        'content-type': 'multipart/x-mixed-replace; boundary=frame',
        'cache-control': 'no-cache, no-store',
        'x-accel-buffering': 'no',
        connection: 'keep-alive'
      })

      const step = async () => {
        if (closed || res.destroyed) return
        const t0 = Date.now()
        let nextDelay = 160
        try {
          const png = await captureFramePng(session)
          if (closed || res.destroyed) return
          consecutiveErrors = 0
          if (lastRawPng && lastRawPng.length === png.length && lastRawPng.equals(png)) {
            nextDelay = 240
          } else {
            lastRawPng = png
            const jpeg = await encodeJpeg(png)
            if (closed || res.destroyed) return
            if (jpeg.length > 100 && jpeg[0] === 0xff && jpeg[1] === 0xd8) {
              const hdr =
                `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\nX-Scaled: 1\r\n\r\n`
              res.write(hdr)
              res.write(jpeg)
              res.write('\r\n')
            }
            nextDelay = Math.max(40, 120 - (Date.now() - t0))
          }
        } catch {
          consecutiveErrors++
          nextDelay = 400
          if (consecutiveErrors >= 6) {
            cleanup()
            if (!res.destroyed) res.end()
            return
          }
        }
        if (!closed && !res.destroyed) {
          timer = setTimeout(() => void step(), nextDelay)
          ;(timer as { unref?: () => void }).unref?.()
        }
      }
      void step()
    })()
  }

  function streamAndroidH264(
    session: PreviewSession,
    res: ServerResponse,
    quality: PreviewQuality = 'auto'
  ): void {
    const adb = join(sdkDir(), 'platform-tools/adb')
    if (session.platform !== 'android' || !existsSync(adb)) {
      sendJson(res, 503, { ok: false, error: 'Android H.264 stream unavailable' })
      return
    }
    let closed = false
    let currentProc: ChildProcess | null = null
    let idleFlushTimer: ReturnType<typeof setTimeout> | undefined
    const startedAt = Date.now()
    let emittedFrames = 0
    let consecutiveQuickExits = 0

    const stopProc = () => {
      if (idleFlushTimer) {
        clearTimeout(idleFlushTimer)
        idleFlushTimer = undefined
      }
      if (!currentProc) return
      const p = currentProc
      currentProc = null
      activeH264Procs.delete(p)
      try {
        p.kill('SIGTERM')
      } catch {
        // Ignore already-exited child.
      }
    }

    const cleanup = () => {
      if (closed) return
      closed = true
      stopProc()
    }
    res.on('close', cleanup)

    const h264Spec = (q: PreviewQuality): { maxLong: number; bitrate: number } => {
      if (q === 'fast') return { maxLong: 560, bitrate: 2_200_000 }
      if (q === 'hd' || q === 'full') return { maxLong: 1080, bitrate: 6_000_000 }
      return { maxLong: 720, bitrate: 4_000_000 }
    }

    const align16 = (n: number) => Math.max(16, Math.round(n / 16) * 16)

    void (async () => {
      const serial = await resolveAndroidSerial(session.udid)
      if (closed || res.destroyed) return
      const dim = await androidScreenSize(serial)
      if (closed || res.destroyed) return
      const spec = h264Spec(quality)
      let sizeArg: string | undefined
      if (dim) {
        const longSide = Math.max(dim.width, dim.height)
        const scale = longSide > spec.maxLong ? spec.maxLong / longSide : 1
        sizeArg = `${align16(dim.width * scale)}x${align16(dim.height * scale)}`
      }

      const startSegment = () => {
        if (closed || res.destroyed) return
        const segStartedAt = Date.now()
        const parser = new H264AnnexBParser()
        const args = [
          '-s',
          serial,
          'exec-out',
          'screenrecord',
          '--output-format=h264',
          '--bit-rate',
          String(spec.bitrate),
          '--time-limit',
          '180',
          ...(sizeArg ? ['--size', sizeArg] : []),
          '-'
        ]
        const proc = spawn(adb, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        currentProc = proc
        activeH264Procs.add(proc)

        const writeAu = (au: { data: Buffer; keyframe: boolean }) => {
          if (closed || res.destroyed) return
          if (!res.headersSent) {
            res.socket?.setNoDelay(true)
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'x-stream-codec': 'h264',
              'cache-control': 'no-cache, no-store',
              'x-accel-buffering': 'no',
              connection: 'keep-alive'
            })
          }
          emittedFrames++
          consecutiveQuickExits = 0
          res.write(
            encodeH264Packet(au.data, {
              keyframe: au.keyframe,
              timestampMs: Date.now() - startedAt
            })
          )
        }

        proc.stdout.on('data', (chunk: Buffer) => {
          if (closed || res.destroyed) return
          if (idleFlushTimer) {
            clearTimeout(idleFlushTimer)
            idleFlushTimer = undefined
          }
          for (const au of parser.push(chunk)) writeAu(au)
          idleFlushTimer = setTimeout(() => {
            idleFlushTimer = undefined
            if (closed || res.destroyed) return
            for (const au of parser.flushIdleTail()) writeAu(au)
          }, 8)
          ;(idleFlushTimer as { unref?: () => void }).unref?.()
        })

        proc.on('error', () => {
          stopProc()
          if (!closed && !res.destroyed) {
            if (!res.headersSent) sendJson(res, 503, { ok: false, error: 'Android H.264 stream failed to start' })
            else res.end()
          }
        })

        proc.on('close', (code) => {
          if (currentProc === proc) {
            currentProc = null
            activeH264Procs.delete(proc)
          }
          if (idleFlushTimer) {
            clearTimeout(idleFlushTimer)
            idleFlushTimer = undefined
          }
          if (closed || res.destroyed) return
          for (const au of parser.flush(true)) writeAu(au)
          const elapsed = Date.now() - segStartedAt
          // If screenrecord never produced a frame or exited quickly repeatedly, let client fall back to MJPEG.
          if (emittedFrames === 0 || (elapsed < 2_000 && code !== 0)) {
            consecutiveQuickExits++
            if (emittedFrames === 0 || consecutiveQuickExits >= 3) {
              cleanup()
              if (!res.headersSent) {
                sendJson(res, 503, { ok: false, error: 'Android screenrecord H.264 unavailable; falling back to MJPEG' })
              } else {
                res.end()
              }
              return
            }
          }
          // Seamless rotation before/after screenrecord's 180s limit.
          const retryDelay = elapsed < 2_000 ? 250 : 10
          const t = setTimeout(() => startSegment(), retryDelay)
          ;(t as { unref?: () => void }).unref?.()
        })
      }

      startSegment()
    })()
  }

  function proxyMjpegStream(
    session: PreviewSession,
    res: ServerResponse,
    quality: PreviewQuality = 'auto',
    allowReattach = true
  ): void {
    if (!isHttpStreamUrl(session.streamUrl) && session.platform === 'android') {
      streamAndroidScreencap(session, res, quality)
      return
    }
    const tryReattachOrFail = (status: number, error: string) => {
      if (!allowReattach || res.headersSent || res.destroyed) {
        config.log?.(`preview stream ${session.udid} failed (${status}): ${error}`)
        if (!res.headersSent) sendJson(res, status, { ok: false, error })
        else res.end()
        return
      }
      void attachLocalEmulatorStream(session.udid, session.workspaceId, config.log)
        .then((reattached) => {
          if (res.destroyed) return
          if (isHttpStreamUrl(reattached.streamUrl)) {
            session.streamUrl = reattached.streamUrl
            proxyMjpegStream(session, res, quality, false)
            return
          }
          config.log?.(`preview stream ${session.udid} reattach unavailable (${status}): ${reattached.message || error}`)
          if (!res.headersSent) sendJson(res, status, { ok: false, error })
        })
        .catch(() => {
          if (!res.headersSent && !res.destroyed) sendJson(res, status, { ok: false, error })
        })
    }

    if (!isHttpStreamUrl(session.streamUrl)) {
      tryReattachOrFail(503, 'MJPEG stream not attached')
      return
    }

    const SOI = Buffer.from([0xff, 0xd8])
    const EOI = Buffer.from([0xff, 0xd9])
    const isFoldable = session.platform === 'ios' && /\bduo\b|\bfold\b/i.test(session.name)
    const scaler = new JpegScaler()
    scaler.setQuality(quality)
    activeScalers.add(scaler)
    const adaptive = quality === 'auto' ? new AdaptiveStreamController() : null
    const loopback = isLoopback(bind)
    const minIntervalMs = () =>
      loopback
        ? 0
        : adaptive
          ? adaptive.spec().minIntervalMs
          : quality === 'full'
            ? 0
            : quality === 'fast'
              ? 16
              : 25

    let buf: Buffer = Buffer.alloc(0)
    let lastRaw: Buffer | null = null
    let pendingRaw: Buffer | null = null
    let draining = false
    let drainStartedAt = 0
    let lastEmitAt = 0
    let paceTimer: ReturnType<typeof setTimeout> | undefined
    let sharpenTimer: ReturnType<typeof setTimeout> | undefined
    let closed = false

    const syncAdaptiveTier = (): void => {
      if (!adaptive) return
      scaler.setScalePreset(adaptive.spec().scalePreset)
    }

    const writePart = (jpeg: Buffer, scaled: boolean, duoInner: boolean): void => {
      if (closed || res.destroyed || !res.headersSent) return
      const hdr =
        `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n` +
        (scaled ? 'X-Scaled: 1\r\n' : '') +
        (adaptive ? `X-Adaptive-Tier: ${adaptive.spec().tier}\r\n` : '') +
        (isFoldable ? `X-Duo-Inner: ${duoInner ? 1 : 0}\r\n` : '') +
        '\r\n'
      const ok1 = res.write(hdr)
      const ok2 = res.write(jpeg)
      const ok3 = res.write('\r\n')
      const now = Date.now()
      lastEmitAt = now
      if (!ok1 || !ok2 || !ok3) {
        draining = true
        drainStartedAt = now
      } else if (adaptive && adaptive.noteCleanFrame(now)) {
        syncAdaptiveTier()
      }
    }

    const emitFrame = (raw: Buffer): void => {
      if (closed || res.destroyed) return
      const dim = isFoldable ? readJpegSize(raw) : null
      const duoInner = Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
      if (sharpenTimer) {
        clearTimeout(sharpenTimer)
        sharpenTimer = undefined
      }
      if (quality === 'full' || !scaler.shouldScale(raw)) {
        writePart(raw, false, duoInner)
        return
      }
      scaler.submit(raw, (ready) => {
        if (closed || res.destroyed) return
        writePart(ready, ready !== raw, duoInner)
      })
      if (adaptive && adaptive.spec().allowRawSharpen) {
        sharpenTimer = setTimeout(() => {
          sharpenTimer = undefined
          if (!closed && !res.destroyed && !draining && lastRaw === raw && adaptive.spec().allowRawSharpen) {
            writePart(raw, false, duoInner)
          }
        }, 320)
        ;(sharpenTimer as { unref?: () => void }).unref?.()
      }
    }

    const pumpPending = (): void => {
      if (closed || res.destroyed || !pendingRaw) return
      if (draining) {
        // Another frame arrived while the socket is still backpressured: note congestion for adaptive scaling.
        if (adaptive && adaptive.noteCongestion(Date.now() - drainStartedAt)) {
          syncAdaptiveTier()
        }
        return
      }
      const gap = minIntervalMs()
      const wait = gap > 0 ? gap - (Date.now() - lastEmitAt) : 0
      if (wait > 0) {
        if (!paceTimer) {
          paceTimer = setTimeout(() => {
            paceTimer = undefined
            pumpPending()
          }, wait)
          ;(paceTimer as { unref?: () => void }).unref?.()
        }
        return
      }
      const next = pendingRaw
      pendingRaw = null
      lastEmitAt = Date.now()
      emitFrame(next)
    }

    res.on('drain', () => {
      const drainMs = drainStartedAt > 0 ? Date.now() - drainStartedAt : 0
      draining = false
      drainStartedAt = 0
      if (adaptive && drainMs >= 80 && adaptive.noteCongestion(drainMs)) {
        syncAdaptiveTier()
      }
      pumpPending()
    })

    const upstream = httpRequest(session.streamUrl, (upRes) => {
      if ((upRes.statusCode ?? 500) >= 400) {
        upRes.resume()
        cleanup()
        tryReattachOrFail(502, `Upstream stream returned HTTP ${upRes.statusCode}`)
        return
      }
      res.socket?.setNoDelay(true)
      res.writeHead(200, {
        'content-type': 'multipart/x-mixed-replace; boundary=frame',
        'cache-control': 'no-cache, no-store',
        'x-accel-buffering': 'no',
        connection: 'keep-alive'
      })
      upRes.on('data', (chunk: Buffer) => {
        if (closed || res.destroyed) return
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
        if (buf.length > 8 * 1024 * 1024) buf = buf.subarray(-2 * 1024 * 1024)
        let latestJpeg: Buffer | null = null
        while (true) {
          const start = buf.indexOf(SOI)
          if (start < 0) {
            buf = Buffer.alloc(0)
            break
          }
          const end = buf.indexOf(EOI, start + 2)
          if (end < 0) {
            if (start > 0) buf = buf.subarray(start)
            break
          }
          latestJpeg = buf.subarray(start, end + 2)
          buf = buf.subarray(end + 2)
        }
        if (!latestJpeg || latestJpeg.length <= 100) return
        const copy = Buffer.from(latestJpeg)
        // Drop byte-identical idle frames right on the remote host: 0 network traffic while static.
        if (lastRaw && lastRaw.length === copy.length && lastRaw.equals(copy)) return
        lastRaw = copy
        pendingRaw = copy
        pumpPending()
      })
      upRes.on('end', () => {
        cleanup()
        if (!res.destroyed) res.end()
      })
    })
    activeUpstreams.add(upstream)
    const cleanup = () => {
      if (closed) return
      closed = true
      if (paceTimer) {
        clearTimeout(paceTimer)
        paceTimer = undefined
      }
      if (sharpenTimer) {
        clearTimeout(sharpenTimer)
        sharpenTimer = undefined
      }
      activeUpstreams.delete(upstream)
      activeScalers.delete(scaler)
      scaler.close()
      upstream.destroy()
    }
    upstream.on('error', () => {
      cleanup()
      tryReattachOrFail(502, 'Upstream stream disconnected')
    })
    res.on('close', cleanup)
    upstream.end()
  }

  async function handlePreviewRoute(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const match = /^\/preview\/([A-Za-z0-9_-]+)(?:\/(stream|h264|frame\.png|input))?$/.exec(url.pathname)
    if (!match) return false
    const ticket = match[1]!
    const sub = match[2]
    pruneSessions()
    const session = previewSessions.get(ticket)
    if (!session) {
      sendJson(res, 404, { ok: false, error: 'Preview session expired or not found' })
      return true
    }

    if (!sub && req.method === 'GET') {
      const html = renderPreviewHtml({
        ticket: session.ticket,
        name: session.name,
        host: hostname().replace(/\.local$/, ''),
        platform: session.platform,
        osFamily: session.osFamily,
        hasMjpeg: isHttpStreamUrl(session.streamUrl) || (session.platform === 'android' && process.platform === 'darwin')
      })
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(html)
      })
      res.end(html)
      return true
    }

    if (sub === 'stream' && req.method === 'GET') {
      proxyMjpegStream(session, res, parseStreamQuality(url.searchParams.get('q')))
      return true
    }

    if (sub === 'h264' && req.method === 'GET') {
      streamAndroidH264(session, res, parseStreamQuality(url.searchParams.get('q')))
      return true
    }

    if (sub === 'frame.png' && req.method === 'GET') {
      const png = await captureFramePng(session)
      const isFoldable = session.platform === 'ios' && /\bduo\b|\bfold\b/i.test(session.name)
      const dim = isFoldable ? readPngSize(png) : null
      const duoInner = Boolean(dim && Math.max(dim.width, dim.height) >= 2400)
      const wantJpeg = url.searchParams.get('format') === 'jpeg'
      const scaled = wantJpeg ? await scaleSnapshotToJpeg(png, parseStreamQuality(url.searchParams.get('q'))) : null
      const body = scaled ?? png
      res.writeHead(200, {
        'content-type': scaled ? 'image/jpeg' : 'image/png',
        'cache-control': 'no-store',
        'content-length': body.length,
        ...(scaled ? { 'x-scaled': '1' } : {}),
        ...(isFoldable && dim ? { 'x-duo-inner': duoInner ? '1' : '0' } : {})
      })
      res.end(body)
      return true
    }

    if (sub === 'input' && req.method === 'POST') {
      if (!isJsonContentType(req.headers['content-type'])) {
        sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
        return true
      }
      const text = await readBody(req)
      const parsed = JSON.parse(text || '{}') as Record<string, unknown>
      const handledFast =
        session.platform === 'android' ? await androidShellInput.tryDispatch(session.udid, parsed) : false
      if (!handledFast) {
        await dispatchPreviewInput(session, parsed)
      }
      if (parsed.action === 'rotate' && typeof parsed.orientation === 'string') {
        const o = parsed.orientation
        if (o === 'portrait' || o === 'landscape_left' || o === 'landscape_right') {
          orientationByUdid.set(session.udid, o)
        }
      }
      sendJson(res, 200, { ok: true })
      return true
    }

    sendJson(res, 405, { ok: false, error: 'Method not allowed' })
    return true
  }

  const server: Server = createServer(async (req, res) => {
    try {
      if (isLoopback(bind) && !isAllowedLoopbackHost(req.headers.host, boundPort)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden Host header for loopback Bridge Server' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname.startsWith('/preview/')) {
        const handled = await handlePreviewRoute(req, res, url)
        if (handled) return
      }
      if (!tokenMatches(token, req.headers.authorization)) {
        sendJson(res, 401, { ok: false, error: 'Invalid or missing bridge token' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, platform: process.platform, hostname: hostname() })
        return
      }
      if (req.method === 'POST' && url.pathname === '/rpc') {
        if (!isJsonContentType(req.headers['content-type'])) {
          sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' })
          return
        }
        const text = await readBody(req)
        const parsed = JSON.parse(text || '{}') as { method?: string; params?: Record<string, unknown> }
        if (!parsed.method || typeof parsed.method !== 'string') {
          sendJson(res, 400, { ok: false, error: 'Missing method' })
          return
        }
        const result = await dispatch(parsed.method, parsed.params ?? {})
        sendJson(res, 200, { ok: true, result })
        return
      }
      sendJson(res, 404, { ok: false, error: 'Not found' })
    } catch (e) {
      const err = e as Error & { status?: number; code?: string }
      const status = typeof err.status === 'number' ? err.status : 500
      if (!res.headersSent) {
        sendJson(res, status, {
          ok: false,
          ...(err.code ? { code: err.code } : {}),
          error: err.message || 'Internal bridge error'
        })
      }
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(config.port, bind, () => {
      server.removeListener('error', rejectListen)
      const a = server.address()
      if (typeof a === 'object' && a) boundPort = a.port
      resolveListen()
    })
  })

  const actualPort = boundPort
  const address = `http://${bind}:${actualPort}`
  config.log?.(`bridge server listening on ${address}`)

  return {
    bind,
    port: actualPort,
    address,
    evictPreviewUdid,
    close(): Promise<void> {
      for (const up of activeUpstreams) up.destroy()
      activeUpstreams.clear()
      for (const sc of activeScalers) sc.close()
      activeScalers.clear()
      for (const p of activeH264Procs) {
        try {
          p.kill('SIGTERM')
        } catch {
          // Ignore already-exited child.
        }
      }
      activeH264Procs.clear()
      androidShellInput.closeAll()
      clearIosSoftDeleteCache()
      clearActiveDisplayCache()
      snapshotScaler = null
      previewSessions.clear()
      return new Promise((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      })
    }
  }
}
