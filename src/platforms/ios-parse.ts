// Pure parsers for Xcode's JSON outputs, kept apart from the code that runs the tools so tests
// can feed them fixtures.
import { dirname, isAbsolute, join } from 'node:path'
import type { AppleOsFamily, Device } from '../types'

type SimctlDevice = {
  udid: string
  name: string
  state: string
  isAvailable?: boolean
  deviceTypeIdentifier?: string
}

/** `xcrun simctl list devices available -j` → iOS and tvOS simulators, booted first, then by name. */
export function parseSimctlDevices(json: string): Device[] {
  const data = JSON.parse(json) as { devices?: Record<string, SimctlDevice[]> }
  const out: Device[] = []
  for (const [runtimeId, devices] of Object.entries(data.devices ?? {})) {
    // Matches both standard runtimes (`SimRuntime.iOS-27-0`, `SimRuntime.tvOS-27-2`) and
    // device-specialized runtimes (`SimRuntime.iOS-27-2-iPhone19-4` for iPhone Duo).
    const match = /SimRuntime\.(iOS|tvOS)-(\d+)-(\d+)(?:-(\d+))?(?:-[A-Za-z][A-Za-z0-9-]*)?$/.exec(runtimeId)
    if (!match) continue // watchOS, visionOS: not yet
    const osFamily: AppleOsFamily = match[1] === 'tvOS' ? 'tvos' : 'ios'
    const os = [match[2], match[3], match[4]].filter(Boolean).join('.')
    for (const d of devices) {
      if (d.isAvailable === false) continue
      out.push({
        platform: 'ios',
        kind: 'simulator',
        udid: d.udid,
        name: d.name,
        state: d.state === 'Booted' ? 'booted' : 'shutdown',
        os,
        ...(osFamily === 'tvos' ? { osFamily } : {}),
        ...(d.deviceTypeIdentifier ? { deviceTypeId: d.deviceTypeIdentifier } : {}),
        runtimeId
      })
    }
  }
  return out.sort(
    (a, b) =>
      Number(b.state === 'booted') - Number(a.state === 'booted') ||
      Number((a.osFamily ?? 'ios') === 'tvos') - Number((b.osFamily ?? 'ios') === 'tvos') ||
      a.name.localeCompare(b.name) ||
      compareVersions(b.os, a.os)
  )
}

type DevicectlDevice = {
  identifier: string
  connectionProperties?: { transportType?: string; tunnelState?: string; pairingState?: string }
  deviceProperties?: { name?: string; osVersionNumber?: string; developerModeStatus?: string }
  hardwareProperties?: { udid?: string; reality?: string; platform?: string; deviceType?: string; marketingName?: string }
  properties?: {
    connection?: { transportType?: string; state?: string; pairingState?: string }
    hardware?: { udid?: string; reality?: string; platform?: string; deviceType?: string; marketingName?: string }
    software?: { osVersionNumber?: { stringValue?: string } }
    state?: { name?: string; developerModeStatus?: string | { disabled?: unknown; enabled?: unknown } }
  }
}

function isDeveloperModeDisabled(status: unknown): boolean {
  if (typeof status === 'string') return status.toLowerCase() === 'disabled'
  if (status && typeof status === 'object') return 'disabled' in status
  return false
}

/** `xcrun devicectl list devices --json-output <file>` → physical iOS and tvOS devices, connected first
 *  (USB cable before Wi-Fi). Supports both legacy `*Properties` and Xcode 27 `properties.*` schemas. */
export function parseDevicectlDevices(json: string): Device[] {
  const data = JSON.parse(json) as { result?: { devices?: DevicectlDevice[] } }
  const out: Device[] = []
  for (const d of data.result?.devices ?? []) {
    const hw = d.properties?.hardware ?? d.hardwareProperties ?? {}
    const legacyHw = d.hardwareProperties ?? {}
    const reality = hw.reality ?? legacyHw.reality
    const platform = hw.platform ?? legacyHw.platform
    if (reality !== 'physical' || (platform !== 'iOS' && platform !== 'tvOS')) continue
    const osFamily: AppleOsFamily = platform === 'tvOS' ? 'tvos' : 'ios'

    const conn = d.properties?.connection ?? d.connectionProperties ?? {}
    const legacyConn = d.connectionProperties ?? {}
    const transportType = conn.transportType ?? legacyConn.transportType
    // Read connection-level state (`properties.connection.state`, not `properties.state`).
    const connState = ('state' in conn ? conn.state : undefined) ?? legacyConn.tunnelState
    const pairingState = conn.pairingState ?? legacyConn.pairingState
    const transport =
      transportType === 'wired'
        ? 'cable'
        : transportType === 'localNetwork'
          ? 'wifi'
          : undefined

    const devState = d.properties?.state
    const legacyDev = d.deviceProperties ?? {}
    const devModeDisabled =
      isDeveloperModeDisabled(devState?.developerModeStatus) ||
      isDeveloperModeDisabled(legacyDev.developerModeStatus)
    const unpaired = Boolean(pairingState && pairingState !== 'paired')
    const reachable = connState === 'connected' || (transport !== undefined && connState !== 'unavailable')
    const connected = reachable && !devModeDisabled && !unpaired
    const unavailableReason = connected
      ? undefined
      : unpaired
        ? 'Trust this Mac'
        : devModeDisabled
          ? 'Enable Developer Mode'
          : 'Offline'

    const rawType = (hw.deviceType ?? legacyHw.deviceType ?? '').toLowerCase()
    const deviceType: Device['deviceType'] | undefined = !rawType
      ? undefined
      : rawType.includes('tv')
        ? 'tv'
        : rawType.includes('ipad')
          ? 'ipad'
          : 'iphone'
    const model = hw.marketingName ?? legacyHw.marketingName
    const os = d.properties?.software?.osVersionNumber?.stringValue ?? legacyDev.osVersionNumber ?? ''

    out.push({
      platform: 'ios',
      kind: 'device',
      // xcodebuild's `-destination id=` wants the hardware UDID; devicectl accepts it too.
      udid: hw.udid ?? legacyHw.udid ?? d.identifier,
      name: devState?.name ?? legacyDev.name ?? (osFamily === 'tvos' ? 'Apple TV' : 'iPhone'),
      state: connected ? 'connected' : 'unavailable',
      ...(osFamily === 'tvos' ? { osFamily } : {}),
      ...(transport ? { transport } : {}),
      ...(model ? { model } : {}),
      ...(deviceType ? { deviceType } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
      os
    })
  }
  return out.sort(
    (a, b) =>
      Number(b.state === 'connected') - Number(a.state === 'connected') ||
      Number(b.transport === 'cable') - Number(a.transport === 'cable') ||
      Number((a.osFamily ?? 'ios') === 'tvos') - Number((b.osFamily ?? 'ios') === 'tvos') ||
      a.name.localeCompare(b.name)
  )
}

/** Infers whether an Xcode scheme targets tvOS or iOS from its name. */
export function inferAppleOsFamily(scheme?: string): AppleOsFamily {
  if (!scheme) return 'ios'
  if (/(?:tvos|appletv)/i.test(scheme)) return 'tvos'
  if (/(?:^|[-_\s])tv(?:$|[-_\s])/i.test(scheme)) return 'tvos'
  if (/[a-z0-9]TV(?:$|[-_\s])/.test(scheme) || /^TV[A-Z0-9_-]/.test(scheme)) return 'tvos'
  return 'ios'
}

/** `xcodebuild -list -json` → scheme names. */
export function parseSchemes(json: string): string[] {
  // xcodebuild can print warnings before the JSON object.
  const start = json.indexOf('{')
  if (start < 0) return []
  const data = JSON.parse(json.slice(start)) as {
    workspace?: { schemes?: string[] }
    project?: { schemes?: string[] }
  }
  return data.workspace?.schemes ?? data.project?.schemes ?? []
}

/** Picks the scheme a person most likely means: an iOS/tvOS app scheme (named like the project first),
 *  skipping macOS-only schemes when mobile targets exist, else the first non-test scheme. */
export function preferredScheme(
  schemes: readonly string[],
  projectPath: string,
  appSchemes: readonly string[] = []
): string | undefined {
  const base = projectPath.split('/').pop()?.replace(/\.(xcworkspace|xcodeproj)$/, '')
  const apps = appSchemes.filter((a) => schemes.length === 0 || schemes.includes(a))
  const mobileApps = apps.filter((a) => !/(?:macos|osx)/i.test(a))
  const pool = mobileApps.length ? mobileApps : apps
  if (pool.length) return (base && pool.find((a) => a === base)) ?? pool[0]
  if (base && schemes.includes(base)) return base
  return schemes.find((s) => !/(tests?|package|-Package|macos|osx)$/i.test(s)) ?? schemes[0]
}

/** Picks a default destination: a booted simulator named for the worktree, any booted simulator
 *  matching the preferred OS family (iOS vs tvOS), the newest matching simulator, then anything. */
export function preferredDestination(
  devices: readonly Device[],
  simulatorName: string,
  osFamily: AppleOsFamily = 'ios'
): Device | undefined {
  const sims = devices.filter((d) => d.kind === 'simulator')
  const sameFamily = sims.filter((d) => (d.osFamily ?? 'ios') === osFamily)
  const pool = sameFamily.length ? sameFamily : sims
  if (osFamily === 'tvos') {
    return (
      pool.find((d) => d.name === simulatorName) ??
      pool.find((d) => d.state === 'booted') ??
      [...pool].sort((a, b) => compareVersions(b.os, a.os))[0] ??
      devices.find((d) => (d.osFamily ?? 'ios') === 'tvos') ??
      devices[0]
    )
  }
  return (
    pool.find((d) => d.name === simulatorName) ??
    pool.find((d) => d.state === 'booted' && /iPhone/.test(d.name)) ??
    pool.find((d) => d.state === 'booted') ??
    [...pool]
      .filter((d) => /iPhone/.test(d.name))
      .sort((a, b) => compareVersions(b.os, a.os))[0] ??
    pool[0] ??
    devices[0]
  )
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff) return diff
  }
  return 0
}

/** True when an `.xcscheme` builds an app (`BuildableName = "X.app"`). */
export function schemeBuildsApp(xml: string): boolean {
  return /BuildableName\s*=\s*"[^"]+\.app"/.test(xml)
}

/** Resolves `.xcodeproj` paths referenced by a `.xcworkspace/contents.xcworkspacedata` XML file,
 *  handling flat `<FileRef>` entries as well as nested `<Group location="...">` containers. */
export function parseWorkspaceProjects(xml: string, workspacePath: string): string[] {
  const wsDir = dirname(workspacePath)
  const projects = new Set<string>()
  const groupStack: string[] = [wsDir]
  const resolveLoc = (raw: string, parentDir: string): string | undefined => {
    const colon = raw.indexOf(':')
    if (colon < 0) return undefined
    const kind = raw.slice(0, colon)
    const rel = raw.slice(colon + 1)
    if (!rel) return parentDir
    if (kind === 'absolute') return rel
    if (kind === 'container' || kind === 'self') return isAbsolute(rel) ? rel : join(wsDir, rel)
    if (kind === 'group') return isAbsolute(rel) ? rel : join(parentDir, rel)
    return undefined
  }
  const tagRe = /<(\/?)(Group|FileRef)\b([^>]*)>/g
  for (const m of xml.matchAll(tagRe)) {
    const closing = m[1] === '/'
    const tag = m[2]!
    const attrs = m[3] ?? ''
    const selfClosing = /\/\s*$/.test(attrs)
    const locMatch = /location\s*=\s*"([^"]+)"/.exec(attrs)
    const parentDir = groupStack[groupStack.length - 1] ?? wsDir
    if (tag === 'Group') {
      if (closing) {
        if (groupStack.length > 1) groupStack.pop()
      } else if (!selfClosing) {
        const nextDir = locMatch ? resolveLoc(locMatch[1]!, parentDir) ?? parentDir : parentDir
        groupStack.push(nextDir)
      }
    } else if (tag === 'FileRef' && !closing && locMatch) {
      const resolved = resolveLoc(locMatch[1]!, parentDir)
      if (resolved && resolved.endsWith('.xcodeproj')) projects.add(resolved)
    }
  }
  return [...projects]
}

/** Extracts target names (and `.app` targets) from a `project.pbxproj` file as an instant
 *  fallback when no `.xcscheme` files exist on disk and `xcodebuild -list` is slow or fails.
 *  Indentation-agnostic (handles Xcode, XcodeGen, and Tuist). */
export function parsePbxprojTargets(pbxproj: string): { schemes: string[]; appSchemes: string[] } {
  const schemes = new Set<string>()
  const appSchemes = new Set<string>()
  const secMatch = /\/\*\s*Begin PBXNativeTarget section\s*\*\/([\s\S]*?)\/\*\s*End PBXNativeTarget section\s*\*\//.exec(
    pbxproj
  )
  const region = secMatch?.[1] ?? pbxproj
  const isaRe = /\bisa\s*=\s*PBXNativeTarget\s*;/g
  for (const m of region.matchAll(isaRe)) {
    const start = m.index ?? 0
    let depth = 1
    let end = start + m[0].length
    while (end < region.length && depth > 0) {
      const ch = region[end++]
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    const body = region.slice(start, end)
    const nameMatch = /\bname\s*=\s*(?:"([^"]+)"|([^\s;]+))\s*;/.exec(body)
    const name = (nameMatch?.[1] ?? nameMatch?.[2])?.trim()
    if (!name) continue
    schemes.add(name)
    if (/productType\s*=\s*"com\.apple\.product-type\.application"/.test(body)) {
      appSchemes.add(name)
    }
  }
  return { schemes: [...schemes].sort(), appSchemes: [...appSchemes].sort() }
}

/** The lines worth showing from a failed `xcodebuild` or Gradle log: compiler and linker errors first,
 *  then the build's own summary, without duplicates. When an error header ends with `:` (such as
 *  `xcodebuild: error: Could not resolve package dependencies:`), also captures the indented reason lines. */
export function extractBuildErrors(log: string, max = 12): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const lines = log.split('\n')
  const pushLine = (line: string): boolean => {
    const short = line.replace(/file:\/\//g, '').replace(/\/(?:[^/\s:]+\/)+([^/\s:]+:\d+(?::\d+)?)/g, '$1')
    if (seen.has(short)) return false
    seen.add(short)
    out.push(short.length > 300 ? `${short.slice(0, 300)}…` : short)
    return true
  }
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const line = raw.trim()
    if (
      // xcodebuild, devicectl, CocoaPods, Gradle, and Flutter/Dart/Pub errors.
      !/(\berror:|:\d+:\d+:\s*Error:|^Error:|❌|fatal error|\*\* BUILD FAILED \*\*|Command \w+ failed|xcodebuild: error|Underlying Error:|✗ |^e: |^ERROR:|FAILURE: Build failed|^> Task \S+ FAILED|^> (?!Task |Configure )|Target kernel_snapshot_program failed:|Exception: Gradle task .* failed|Could not build the application for|Failed to build (?:iOS|Android) app|\(Xcode\):|Unhandled exception:|^\[!\] |CocoaPods not installed|Unable to find a specification for|pub get failed|version solving failed|Could not resolve all (?:files|dependencies) for configuration|Could not download )/.test(
        line
      ) ||
      /^\s*$/.test(line)
    ) {
      continue
    }
    pushLine(line)
    if (out.length >= max) break
    // Attach indented explanation lines right beneath a multi-line error header ending in `:`.
    if (line.endsWith(':')) {
      let extra = 0
      while (i + 1 < lines.length && extra < 2 && out.length < max) {
        const nextRaw = lines[i + 1]!
        if (!/^[ \t]+\S/.test(nextRaw)) break
        i++
        if (pushLine(nextRaw.trim())) extra++
      }
    }
  }
  return out
}

/** The end of a log, at most `maxChars` characters, starting on a whole line. */
export function logTail(log: string, maxLines = 160, maxChars = 12_000): string {
  let tail = log.split('\n').slice(-maxLines).join('\n')
  if (tail.length > maxChars) {
    tail = tail.slice(-maxChars)
    tail = tail.slice(tail.indexOf('\n') + 1)
  }
  return tail.trimEnd()
}

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

/** Cleans ANSI codes and carriage-return overwrites from a live build log and returns its tail. */
export function formatLiveLog(raw: string, maxLines = 80, maxChars = 6_000): string {
  if (!raw) return ''
  const cleaned = raw.replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '').replace(/\r\n/g, '\n')
  const lines: string[] = []
  for (const part of cleaned.split('\n')) {
    const line = (part.includes('\r') ? part.slice(part.lastIndexOf('\r') + 1) : part).trimEnd()
    if (!line) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
      continue
    }
    lines.push(line.length > 280 ? `${line.slice(0, 279)}…` : line)
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return logTail(lines.join('\n'), maxLines, maxChars)
}

type IpsFrame = { symbol?: string; imageIndex?: number; imageOffset?: number }
type IpsBody = {
  exception?: { type?: string; signal?: string; codes?: string; subtype?: string }
  termination?: { indicator?: string; namespace?: string }
  asi?: Record<string, string[]>
  faultingThread?: number
  threads?: { frames?: IpsFrame[]; queue?: string; name?: string }[]
  usedImages?: { name?: string }[]
  procName?: string
}

/** A short, readable summary of an `.ips` crash report: what killed the app and the top frames
 *  of the thread that crashed. */
export function summarizeCrash(ips: string, maxFrames = 14): { title: string; summary: string } {
  const newline = ips.indexOf('\n')
  const header = JSON.parse(ips.slice(0, newline)) as { app_name?: string; name?: string; timestamp?: string }
  const body = JSON.parse(ips.slice(newline + 1)) as IpsBody
  const ex = body.exception ?? {}
  const title = [ex.type, ex.signal && `(${ex.signal})`].filter(Boolean).join(' ') || 'Crash'
  const lines: string[] = [`${header.app_name ?? body.procName ?? 'App'} — ${title}`]
  if (ex.subtype) lines.push(ex.subtype)
  if (body.termination?.indicator) lines.push(`Termination: ${body.termination.indicator}`)
  for (const messages of Object.values(body.asi ?? {})) {
    for (const message of messages) lines.push(message)
  }
  const thread = body.threads?.[body.faultingThread ?? 0]
  if (thread) {
    lines.push('', `Thread ${body.faultingThread ?? 0} crashed${thread.queue ? ` (${thread.queue})` : ''}:`)
    for (const [i, frame] of (thread.frames ?? []).slice(0, maxFrames).entries()) {
      const image = body.usedImages?.[frame.imageIndex ?? -1]?.name ?? '???'
      lines.push(`${String(i).padEnd(3)} ${image.padEnd(24)} ${frame.symbol ?? `+${frame.imageOffset ?? 0}`}`)
    }
  }
  return { title, summary: lines.join('\n') }
}
