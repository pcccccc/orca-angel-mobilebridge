// Safe macOS Xcode & Simulator storage scanner and cleaner.
// All destructive operations use strict category/item allowlists and symlink-safe path confinement
// — callers never pass arbitrary filesystem paths.
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, rm, rmdir, statfs } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { exec } from '../exec'
import type {
  XcodeStorageCategory,
  XcodeStorageCategoryId,
  XcodeStorageCleanRequest,
  XcodeStorageCleanResult,
  XcodeStorageItem,
  XcodeStorageReport
} from '../types'
import { sdkDir as defaultAndroidSdkDir } from './android'

export type XcodeStorageOptions = {
  homeDir?: string
  platform?: NodeJS.Platform
  xcrunBin?: string
  duBin?: string
  androidSdkDir?: string
  adbBin?: string
  hostName?: string
}

const DEVICE_SUPPORT_DIRS = [
  { dir: 'iOS DeviceSupport', label: 'iOS', badge: 'ios' },
  { dir: 'watchOS DeviceSupport', label: 'watchOS', badge: 'watchos' },
  { dir: 'tvOS DeviceSupport', label: 'tvOS', badge: 'tvos' },
  { dir: 'visionOS DeviceSupport', label: 'visionOS', badge: 'visionos' }
] as const

const CACHE_ENTRIES = [
  { id: 'xcode', name: 'Xcode Cache', relPath: 'Library/Caches/com.apple.dt.Xcode', detail: 'com.apple.dt.Xcode' },
  {
    id: 'coreSimulator',
    name: 'CoreSimulator Cache',
    relPath: 'Library/Developer/CoreSimulator/Caches',
    detail: 'CoreSimulator/Caches'
  },
  { id: 'swiftpm', name: 'SwiftPM Cache', relPath: 'Library/Caches/org.swift.swiftpm', detail: 'org.swift.swiftpm' },
  { id: 'cocoapods', name: 'CocoaPods Cache', relPath: 'Library/Caches/CocoaPods', detail: 'CocoaPods' }
] as const

const ALLOWED_DEVICE_SUPPORT_SET = new Set<string>(DEVICE_SUPPORT_DIRS.map((d) => d.dir))
const CACHE_MAP = new Map<string, (typeof CACHE_ENTRIES)[number]>(CACHE_ENTRIES.map((c) => [c.id, c]))
const SAFE_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

const ANDROID_CACHE_ENTRIES = [
  { id: 'gradleCaches', name: 'Gradle Caches', base: 'home', relPath: '.gradle/caches', detail: '~/.gradle/caches' },
  { id: 'gradleWrapper', name: 'Gradle Wrapper', base: 'home', relPath: '.gradle/wrapper/dists', detail: '~/.gradle/wrapper/dists' },
  { id: 'androidBuildCache', name: 'Android Build Cache', base: 'home', relPath: '.android/build-cache', detail: '~/.android/build-cache' },
  { id: 'androidCache', name: 'Android Cache', base: 'home', relPath: '.android/cache', detail: '~/.android/cache' },
  { id: 'sdkTemp', name: 'Android SDK Temp', base: 'sdk', relPath: '.temp', detail: 'sdk/.temp' },
  { id: 'sdkDownloads', name: 'Android SDK Downloads', base: 'sdk', relPath: '.downloadIntermediates', detail: 'sdk/.downloadIntermediates' }
] as const

const ANDROID_CACHE_MAP = new Map<string, (typeof ANDROID_CACHE_ENTRIES)[number]>(
  ANDROID_CACHE_ENTRIES.map((c) => [c.id, c])
)

/** Runtime user-data & snapshot artifacts inside an `.avd` folder safe to wipe when stopped. */
const AVD_ERASE_ENTRIES = [
  'userdata-qemu.img',
  'userdata-qemu.img.qcow2',
  'cache.img',
  'cache.img.qcow2',
  'encryptionkey.img',
  'encryptionkey.img.qcow2',
  'snapshots',
  'data',
  'tmpAdbCmds',
  'read-snapshot.txt',
  'bootcompleted.ini',
  'multiinstance.lock',
  'hardware-qemu.ini.lock'
] as const

const ANDROID_API_VERSIONS: Record<number, string> = {
  28: '9',
  29: '10',
  30: '11',
  31: '12',
  32: '12L',
  33: '13',
  34: '14',
  35: '15',
  36: '16'
}

/** Formats `android-35` (or `android-35-ext14`) into `Android 15 (API 35)`. */
export function formatAndroidApiLabel(raw: string): string {
  const m = /android-(\d+)/i.exec(raw)
  if (!m) return raw
  const api = Number(m[1])
  const ver = ANDROID_API_VERSIONS[api]
  return ver ? `Android ${ver} (API ${api})` : `Android API ${api}`
}

/** Formats an Android system image tag segment (e.g. `google_apis_playstore` -> `Google Play`). */
export function formatAndroidImageTag(tag: string): string {
  const low = tag.toLowerCase()
  if (low === 'google_apis_playstore') return 'Google Play'
  if (low === 'google_apis') return 'Google APIs'
  if (low === 'default') return 'AOSP'
  if (low === 'google_atd' || low === 'aosp_atd') return 'ATD'
  if (low.includes('tv')) return 'Android TV'
  if (low.includes('wear')) return 'Wear OS'
  if (low.includes('automotive')) return 'Automotive'
  return tag.replace(/[_-]+/g, ' ')
}

/** Normalizes `image.sysdir.1` from an AVD `config.ini` into `<api>/<tag>/<abi>`. */
export function normalizeAndroidSysdirKey(rawSysdir?: string): string | null {
  if (!rawSysdir) return null
  const cleaned = rawSysdir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const stripped = cleaned.replace(/^system-images\//i, '')
  const parts = stripped.split('/').filter(Boolean)
  if (parts.length !== 3) return null
  if (!parts.every((p) => isSafeStorageSegment(p))) return null
  return parts.join('/')
}

/** Rejects path traversal, separators, null bytes, and hidden dotfiles. */
export function isSafeStorageSegment(segment: string): boolean {
  if (!segment || segment.length > 255) return false
  if (segment === '.' || segment === '..' || segment.startsWith('.')) return false
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return false
  return true
}

/** Formats Xcode's `AppName-<28-char-hash>` DerivedData folder name cleanly. */
export function formatDerivedDataName(folderName: string): { name: string; detail?: string } {
  const m = /^(.+)-([a-z]{28})$/.exec(folderName)
  if (m && m[1]) {
    return { name: m[1], detail: `${m[2].slice(0, 8)}…` }
  }
  return { name: folderName }
}

/** Parses a `com.apple.CoreSimulator.SimRuntime.iOS-27-2` runtime key into a label + OS badge. */
export function parseSimRuntimeKey(runtimeKey: string): { label: string; badge: string } {
  const m = /SimRuntime\.([A-Za-z]+)-(\d+)(?:-(\d+))?(?:-(\d+))?/.exec(runtimeKey)
  if (m) {
    const rawOs = m[1]!
    const ver = [m[2], m[3], m[4]].filter(Boolean).join('.')
    const low = rawOs.toLowerCase()
    const badge = low.includes('tv')
      ? 'tvos'
      : low.includes('watch')
        ? 'watchos'
        : low.includes('xr') || low.includes('vision')
          ? 'visionos'
          : 'ios'
    const osLabel = badge === 'tvos' ? 'tvOS' : badge === 'watchos' ? 'watchOS' : badge === 'visionos' ? 'visionOS' : 'iOS'
    return { label: `${osLabel} ${ver}`, badge }
  }
  return { label: runtimeKey.split('.').pop() || runtimeKey, badge: 'ios' }
}

/** Maps a simctl runtime `platformIdentifier` to an OS label and semantic badge. */
export function parseRuntimePlatform(platformId?: string): { label: string; badge: string } {
  const low = (platformId ?? '').toLowerCase()
  if (low.includes('appletv') || low.includes('tvos')) return { label: 'tvOS', badge: 'tvos' }
  if (low.includes('watch')) return { label: 'watchOS', badge: 'watchos' }
  if (low.includes('xr') || low.includes('vision')) return { label: 'visionOS', badge: 'visionos' }
  return { label: 'iOS', badge: 'ios' }
}

/** Parses `du -k` stdout lines (`<KiB>\t<path>`) into path -> bytes. */
export function parseDuOutput(stdout: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd()
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const kb = Number(line.slice(0, tab).trim())
    const p = line.slice(tab + 1)
    if (!Number.isFinite(kb) || kb < 0 || !p) continue
    out.set(p, Math.round(kb * 1024))
  }
  return out
}

async function runDu(duBin: string, args: string[], timeoutMs = 25_000): Promise<Map<string, number>> {
  try {
    const { stdout } = await exec(duBin, args, { timeoutMs })
    return parseDuOutput(stdout)
  } catch (e) {
    // `du` can exit 1 on partial permission errors while still reporting readable subtrees on stdout.
    const stdout = (e as { stdout?: string }).stdout ?? ''
    if (stdout.trim()) return parseDuOutput(stdout)
    return new Map()
  }
}

async function isRealDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await lstat(dirPath)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

async function safeMtimeMs(targetPath: string): Promise<number | undefined> {
  try {
    const st = await lstat(targetPath)
    return Math.round(st.mtimeMs)
  } catch {
    return undefined
  }
}

async function measureSingleDir(duBin: string, dirPath: string): Promise<number> {
  if (!(await isRealDirectory(dirPath))) return 0
  const map = await runDu(duBin, ['-sk', dirPath])
  return map.get(dirPath) ?? [...map.values()][0] ?? 0
}

async function measureEntryBytes(duBin: string, targetPath: string): Promise<number> {
  try {
    const st = await lstat(targetPath)
    if (st.isSymbolicLink()) return 0
    if (st.isDirectory()) return measureSingleDir(duBin, targetPath)
    return Math.max(0, Math.round(st.size))
  } catch {
    return 0
  }
}

/** Verifies that `rootDir/<segments...>` stays strictly inside `rootDir` without traversing symlinks. */
async function resolveConfinedTarget(rootDir: string, segments: string[]): Promise<string | null> {
  if (!(await isRealDirectory(rootDir))) return null
  const realRoot = await realpath(rootDir)
  let current = realRoot
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (!isSafeStorageSegment(seg)) return null
    const next = join(current, seg)
    let st
    try {
      st = await lstat(next)
    } catch {
      return null
    }
    const isLast = i === segments.length - 1
    if (!isLast) {
      if (!st.isDirectory() || st.isSymbolicLink()) return null
      const realNext = await realpath(next)
      if (!realNext.startsWith(`${realRoot}${sep}`)) return null
      current = realNext
    } else {
      // Final target may be a file, directory, or symlink (rm unlinks symlinks without following them).
      const rel = relative(realRoot, next)
      if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return null
      return next
    }
  }
  return null
}

/** Empties all direct entries of a real directory without removing the directory itself. */
async function emptyRealDir(dirPath: string): Promise<number> {
  if (!(await isRealDirectory(dirPath))) return 0
  const realRoot = await realpath(dirPath)
  const entries = await readdir(realRoot).catch(() => [])
  let removed = 0
  for (const name of entries) {
    if (name === '.' || name === '..') continue
    const target = join(realRoot, name)
    await rm(target, { recursive: true, force: true })
    removed++
  }
  return removed
}

async function scanDerivedData(home: string, duBin: string): Promise<XcodeStorageCategory> {
  const root = join(home, 'Library/Developer/Xcode/DerivedData')
  if (!(await isRealDirectory(root))) {
    return { id: 'derivedData', safe: true, bytes: 0, safeBytes: 0, count: 0, items: [] }
  }
  const sizes = await runDu(duBin, ['-k', '-d', '1', root])
  const items: XcodeStorageItem[] = []
  let rootBytes = 0
  for (const [p, bytes] of sizes) {
    if (p === root) {
      rootBytes = bytes
      continue
    }
    const rel = relative(root, p)
    if (!rel || rel.includes(sep) || !isSafeStorageSegment(rel)) continue
    const formatted = formatDerivedDataName(rel)
    const mtime = await safeMtimeMs(p)
    items.push({
      id: rel,
      name: formatted.name,
      ...(formatted.detail ? { detail: formatted.detail } : {}),
      bytes,
      ...(mtime ? { lastModifiedAt: mtime } : {}),
      deletable: true
    })
  }
  items.sort((a, b) => b.bytes - a.bytes)
  const totalBytes = rootBytes || items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    id: 'derivedData',
    safe: true,
    bytes: totalBytes,
    safeBytes: totalBytes,
    count: items.length,
    items
  }
}

async function scanDeviceSupport(home: string, duBin: string): Promise<XcodeStorageCategory> {
  const xcodeDir = join(home, 'Library/Developer/Xcode')
  const items: XcodeStorageItem[] = []
  let totalBytes = 0
  await Promise.all(
    DEVICE_SUPPORT_DIRS.map(async ({ dir, label, badge }) => {
      const root = join(xcodeDir, dir)
      if (!(await isRealDirectory(root))) return
      const sizes = await runDu(duBin, ['-k', '-d', '1', root])
      let dirTotal = 0
      for (const [p, bytes] of sizes) {
        if (p === root) {
          dirTotal = bytes
          continue
        }
        const rel = relative(root, p)
        if (!rel || rel.includes(sep) || !isSafeStorageSegment(rel)) continue
        const mtime = await safeMtimeMs(p)
        items.push({
          id: `${dir}/${rel}`,
          name: rel,
          detail: label,
          bytes,
          ...(mtime ? { lastModifiedAt: mtime } : {}),
          deletable: true,
          badge
        })
      }
      totalBytes += dirTotal || 0
    })
  )
  items.sort((a, b) => b.bytes - a.bytes)
  const finalBytes = Math.max(totalBytes, items.reduce((s, i) => s + i.bytes, 0))
  return {
    id: 'deviceSupport',
    safe: true,
    bytes: finalBytes,
    safeBytes: finalBytes,
    count: items.length,
    items
  }
}

async function scanCaches(home: string, duBin: string): Promise<XcodeStorageCategory> {
  const measured = await Promise.all(
    CACHE_ENTRIES.map(async (entry) => {
      const fullPath = join(home, entry.relPath)
      const bytes = await measureSingleDir(duBin, fullPath)
      if (bytes <= 0) return null
      const mtime = await safeMtimeMs(fullPath)
      const item: XcodeStorageItem = {
        id: entry.id,
        name: entry.name,
        detail: entry.detail,
        bytes,
        ...(mtime ? { lastModifiedAt: mtime } : {}),
        deletable: true
      }
      return item
    })
  )
  const items = measured.filter((x): x is XcodeStorageItem => x !== null).sort((a, b) => b.bytes - a.bytes)
  const bytes = items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    id: 'caches',
    safe: true,
    bytes,
    safeBytes: bytes,
    count: items.length,
    items
  }
}

async function scanArchives(home: string, duBin: string): Promise<XcodeStorageCategory> {
  const root = join(home, 'Library/Developer/Xcode/Archives')
  if (!(await isRealDirectory(root))) {
    return { id: 'archives', safe: false, bytes: 0, safeBytes: 0, count: 0, items: [] }
  }
  const sizes = await runDu(duBin, ['-k', '-d', '2', root])
  const items: XcodeStorageItem[] = []
  let rootBytes = 0
  for (const [p, bytes] of sizes) {
    if (p === root) {
      rootBytes = bytes
      continue
    }
    const rel = relative(root, p)
    const parts = rel.split(sep).filter(Boolean)
    if (parts.length !== 2) continue
    const [dateDir, archiveName] = parts as [string, string]
    if (!isSafeStorageSegment(dateDir) || !isSafeStorageSegment(archiveName)) continue
    if (!archiveName.endsWith('.xcarchive') && bytes <= 0) continue
    const mtime = await safeMtimeMs(p)
    items.push({
      id: `${dateDir}/${archiveName}`,
      name: archiveName.replace(/\.xcarchive$/i, ''),
      detail: dateDir,
      bytes,
      ...(mtime ? { lastModifiedAt: mtime } : {}),
      deletable: true
    })
  }
  items.sort((a, b) => b.bytes - a.bytes)
  const totalBytes = rootBytes || items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    id: 'archives',
    safe: false,
    bytes: totalBytes,
    safeBytes: 0,
    count: items.length,
    items
  }
}

type RawSimDevice = {
  udid?: string
  name?: string
  state?: string
  isAvailable?: boolean
  dataPathSize?: number
  logPathSize?: number
  lastUsedAt?: string
}

async function fetchRawSimDevices(xcrunBin: string): Promise<Array<{ runtimeKey: string; device: RawSimDevice }>> {
  try {
    const { stdout } = await exec(xcrunBin, ['simctl', 'list', 'devices', '-j'], { timeoutMs: 15_000 })
    const parsed = JSON.parse(stdout) as { devices?: Record<string, RawSimDevice[]> }
    const out: Array<{ runtimeKey: string; device: RawSimDevice }> = []
    for (const [runtimeKey, list] of Object.entries(parsed.devices ?? {})) {
      if (!Array.isArray(list)) continue
      for (const device of list) out.push({ runtimeKey, device })
    }
    return out
  } catch {
    return []
  }
}

async function scanSimulators(xcrunBin: string): Promise<XcodeStorageCategory> {
  const raw = await fetchRawSimDevices(xcrunBin)
  const items: XcodeStorageItem[] = []
  let totalBytes = 0
  let unavailableBytes = 0
  let unavailableCount = 0

  for (const { runtimeKey, device } of raw) {
    const udid = device.udid
    if (!udid || !SAFE_DEVICE_ID_RE.test(udid)) continue
    const rt = parseSimRuntimeKey(runtimeKey)
    const dataSize = Number(device.dataPathSize) || 0
    const logSize = Number(device.logPathSize) || 0
    const bytes = Math.max(0, Math.round(dataSize + logSize))
    const active = device.state === 'Booted'
    const unavailable = device.isAvailable === false
    const lastUsed = device.lastUsedAt ? Date.parse(device.lastUsedAt) : Number.NaN

    totalBytes += bytes
    if (unavailable) {
      unavailableCount++
      unavailableBytes += bytes
    }

    items.push({
      id: udid,
      name: device.name || udid,
      detail: rt.label,
      bytes,
      ...(Number.isFinite(lastUsed) ? { lastModifiedAt: lastUsed } : {}),
      deletable: !active,
      erasable: !active && !unavailable,
      ...(active ? { active: true } : {}),
      ...(unavailable ? { unavailable: true } : {}),
      badge: active ? 'booted' : unavailable ? 'unavailable' : rt.badge
    })
  }

  items.sort((a, b) => b.bytes - a.bytes)
  return {
    id: 'simulators',
    safe: false,
    bytes: totalBytes,
    safeBytes: unavailableBytes,
    count: items.length,
    unavailableCount,
    items
  }
}

type RawSimRuntime = {
  identifier?: string
  version?: string
  build?: string
  platformIdentifier?: string
  sizeBytes?: number
  deletable?: boolean
  lastUsedAt?: string
  state?: string
}

async function fetchRawSimRuntimes(xcrunBin: string): Promise<RawSimRuntime[]> {
  try {
    const { stdout } = await exec(xcrunBin, ['simctl', 'runtime', 'list', '-j'], { timeoutMs: 15_000 })
    const parsed = JSON.parse(stdout) as Record<string, RawSimRuntime> | RawSimRuntime[]
    if (Array.isArray(parsed)) return parsed
    return Object.values(parsed ?? {})
  } catch {
    return []
  }
}

async function scanRuntimes(xcrunBin: string): Promise<XcodeStorageCategory> {
  const raw = await fetchRawSimRuntimes(xcrunBin)
  const items: XcodeStorageItem[] = []
  let totalBytes = 0

  for (const rt of raw) {
    const id = rt.identifier
    if (!id || !SAFE_DEVICE_ID_RE.test(id)) continue
    const plat = parseRuntimePlatform(rt.platformIdentifier)
    const bytes = Math.max(0, Math.round(Number(rt.sizeBytes) || 0))
    const lastUsed = rt.lastUsedAt ? Date.parse(rt.lastUsedAt) : Number.NaN
    totalBytes += bytes
    const version = rt.version ? `${plat.label} ${rt.version}` : plat.label
    items.push({
      id,
      name: version,
      detail: rt.build ? `Build ${rt.build}` : rt.state || undefined,
      bytes,
      ...(Number.isFinite(lastUsed) ? { lastModifiedAt: lastUsed } : {}),
      deletable: rt.deletable !== false,
      badge: plat.badge
    })
  }

  items.sort((a, b) => b.bytes - a.bytes)
  return {
    id: 'runtimes',
    safe: false,
    bytes: totalBytes,
    safeBytes: 0,
    count: items.length,
    items
  }
}

async function readVolumeSpace(targetPath: string): Promise<XcodeStorageReport['volume']> {
  try {
    const st = await statfs(targetPath)
    const bsize = Number(st.bsize) || 0
    const totalBytes = Math.max(0, Math.round(Number(st.blocks) * bsize))
    const freeBytes = Math.max(0, Math.round(Number(st.bavail) * bsize))
    if (totalBytes <= 0) return undefined
    return {
      totalBytes,
      freeBytes: Math.min(totalBytes, freeBytes),
      usedBytes: Math.max(0, totalBytes - Math.min(totalBytes, freeBytes))
    }
  } catch {
    return undefined
  }
}

function resolveAndroidPaths(options: XcodeStorageOptions, home: string, plat: NodeJS.Platform): {
  sdkRoot: string
  adbBin: string
} {
  const sdkRoot =
    options.androidSdkDir ??
    (options.homeDir
      ? join(home, plat === 'darwin' ? 'Library/Android/sdk' : 'Android/Sdk')
      : defaultAndroidSdkDir())
  const adbBin = options.adbBin ?? join(sdkRoot, 'platform-tools/adb')
  return { sdkRoot, adbBin }
}

function parseSimpleIni(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key) out[key] = val
  }
  return out
}

async function listRunningAndroidAvds(adbBin: string): Promise<Set<string>> {
  const running = new Set<string>()
  if (!adbBin || !existsSync(adbBin)) return running
  try {
    const { stdout } = await exec(adbBin, ['devices'], { timeoutMs: 5_000 })
    const serials: string[] = []
    for (const line of stdout.split('\n')) {
      const m = /^(emulator-\d+)\s+device\b/.exec(line.trim())
      if (m?.[1]) serials.push(m[1])
    }
    await Promise.all(
      serials.map(async (serial) => {
        try {
          const res = await exec(adbBin, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 3_000 })
          const name = res.stdout.split('\n')[0]?.trim()
          if (name && name !== 'OK') running.add(name)
        } catch {
          // Ignore transient emulator queries.
        }
      })
    )
  } catch {
    // adb server not running or unavailable.
  }
  return running
}

type AvdIniLink = {
  iniFile: string
  avdName: string
  avdDirName: string
  target?: string
}

async function readAvdIniLinks(avdRoot: string): Promise<AvdIniLink[]> {
  if (!(await isRealDirectory(avdRoot))) return []
  const entries = await readdir(avdRoot).catch(() => [])
  const links: AvdIniLink[] = []
  await Promise.all(
    entries
      .filter((name) => name.endsWith('.ini') && isSafeStorageSegment(name))
      .map(async (iniFile) => {
        const full = join(avdRoot, iniFile)
        const text = await readFile(full, 'utf8').catch(() => '')
        if (!text) return
        const kv = parseSimpleIni(text)
        const relRef = kv['path.rel'] || kv.path || ''
        const dirName = basename(relRef.replace(/\\/g, '/'))
        if (!dirName || !dirName.endsWith('.avd') || !isSafeStorageSegment(dirName)) return
        links.push({
          iniFile,
          avdName: iniFile.slice(0, -4),
          avdDirName: dirName,
          ...(kv.target ? { target: kv.target } : {})
        })
      })
  )
  return links
}

type AndroidImageUsage = { total: number; running: number }

async function scanAndroidEmulators(
  home: string,
  duBin: string,
  adbBin: string
): Promise<{ category: XcodeStorageCategory; imageUsage: Map<string, AndroidImageUsage> }> {
  const avdRoot = join(home, '.android/avd')
  const imageUsage = new Map<string, AndroidImageUsage>()
  if (!(await isRealDirectory(avdRoot))) {
    return {
      category: { id: 'androidEmulators', safe: false, bytes: 0, safeBytes: 0, count: 0, items: [] },
      imageUsage
    }
  }

  const [sizes, iniLinks, runningAvds] = await Promise.all([
    runDu(duBin, ['-k', '-d', '1', avdRoot]),
    readAvdIniLinks(avdRoot),
    listRunningAndroidAvds(adbBin)
  ])
  const iniByDir = new Map<string, AvdIniLink>()
  for (const link of iniLinks) {
    if (!iniByDir.has(link.avdDirName)) iniByDir.set(link.avdDirName, link)
  }

  const items: XcodeStorageItem[] = []
  for (const [p, bytes] of sizes) {
    if (p === avdRoot) continue
    const rel = relative(avdRoot, p)
    if (!rel || rel.includes(sep) || !rel.endsWith('.avd') || !isSafeStorageSegment(rel)) continue
    const link = iniByDir.get(rel)
    const fallbackName = rel.slice(0, -4)
    const avdName = link?.avdName ?? fallbackName
    const cfgText = await readFile(join(p, 'config.ini'), 'utf8').catch(() => '')
    const cfg = cfgText ? parseSimpleIni(cfgText) : {}
    const displayName = cfg['avd.ini.displayname'] || avdName.replace(/_/g, ' ')
    const sysKey = normalizeAndroidSysdirKey(cfg['image.sysdir.1'])
    const targetApi = link?.target || (sysKey ? sysKey.split('/')[0] : undefined)
    const apiLabel = targetApi ? formatAndroidApiLabel(targetApi) : undefined
    const tagLabel = cfg['tag.display'] || (cfg['tag.id'] ? formatAndroidImageTag(cfg['tag.id']) : undefined)
    const abi = cfg['abi.type']
    const active = runningAvds.has(avdName) || runningAvds.has(fallbackName)
    if (sysKey) {
      const cur = imageUsage.get(sysKey) ?? { total: 0, running: 0 }
      cur.total++
      if (active) cur.running++
      imageUsage.set(sysKey, cur)
    }
    const mtime = await safeMtimeMs(p)
    const detail = [apiLabel, tagLabel, abi].filter(Boolean).join(' · ')
    items.push({
      id: rel,
      name: displayName,
      ...(detail ? { detail } : {}),
      bytes,
      ...(mtime ? { lastModifiedAt: mtime } : {}),
      deletable: !active,
      erasable: !active,
      ...(active ? { active: true } : {}),
      badge: active ? 'booted' : 'android'
    })
  }

  items.sort((a, b) => b.bytes - a.bytes)
  const totalBytes = items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    category: {
      id: 'androidEmulators',
      safe: false,
      bytes: totalBytes,
      safeBytes: 0,
      count: items.length,
      items
    },
    imageUsage
  }
}

async function scanAndroidImages(
  sdkRoot: string,
  duBin: string,
  imageUsage: Map<string, AndroidImageUsage>
): Promise<XcodeStorageCategory> {
  const root = join(sdkRoot, 'system-images')
  if (!(await isRealDirectory(root))) {
    return { id: 'androidImages', safe: false, bytes: 0, safeBytes: 0, count: 0, items: [] }
  }
  const sizes = await runDu(duBin, ['-k', '-d', '3', root])
  const items: XcodeStorageItem[] = []
  let rootBytes = 0

  for (const [p, bytes] of sizes) {
    if (p === root) {
      rootBytes = bytes
      continue
    }
    const rel = relative(root, p)
    const parts = rel.split(sep).filter(Boolean)
    if (parts.length !== 3) continue
    const [apiDir, tagDir, abiDir] = parts as [string, string, string]
    if (!isSafeStorageSegment(apiDir) || !isSafeStorageSegment(tagDir) || !isSafeStorageSegment(abiDir)) continue
    const key = `${apiDir}/${tagDir}/${abiDir}`
    const usage = imageUsage.get(key)
    const active = Boolean(usage && usage.running > 0)
    const mtime = await safeMtimeMs(p)
    const name = `${formatAndroidApiLabel(apiDir)} · ${formatAndroidImageTag(tagDir)}`
    const detailParts = [abiDir, usage && usage.total > 0 ? `${usage.total} AVD` : undefined].filter(Boolean)
    items.push({
      id: key,
      name,
      detail: detailParts.join(' · '),
      bytes,
      ...(mtime ? { lastModifiedAt: mtime } : {}),
      deletable: !active,
      ...(active ? { active: true } : {}),
      badge: active ? 'booted' : 'android'
    })
  }

  items.sort((a, b) => b.bytes - a.bytes)
  const totalBytes = rootBytes || items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    id: 'androidImages',
    safe: false,
    bytes: totalBytes,
    safeBytes: 0,
    count: items.length,
    items
  }
}

async function scanAndroidCaches(home: string, sdkRoot: string, duBin: string): Promise<XcodeStorageCategory> {
  const measured = await Promise.all(
    ANDROID_CACHE_ENTRIES.map(async (entry) => {
      const fullPath = join(entry.base === 'sdk' ? sdkRoot : home, entry.relPath)
      const bytes = await measureSingleDir(duBin, fullPath)
      if (bytes <= 0) return null
      const mtime = await safeMtimeMs(fullPath)
      const item: XcodeStorageItem = {
        id: entry.id,
        name: entry.name,
        detail: entry.detail,
        bytes,
        ...(mtime ? { lastModifiedAt: mtime } : {}),
        deletable: true,
        badge: 'android'
      }
      return item
    })
  )
  const items = measured.filter((x): x is XcodeStorageItem => x !== null).sort((a, b) => b.bytes - a.bytes)
  const bytes = items.reduce((sum, i) => sum + i.bytes, 0)
  return {
    id: 'androidCaches',
    safe: true,
    bytes,
    safeBytes: bytes,
    count: items.length,
    items
  }
}

/** Scans macOS Xcode/iOS and cross-platform Android Emulator/SDK storage in parallel. */
export async function scanXcodeStorage(options: XcodeStorageOptions = {}): Promise<XcodeStorageReport> {
  const plat = options.platform ?? process.platform
  const hostName = options.hostName ?? hostname().replace(/\.local$/, '')
  if (plat !== 'darwin' && plat !== 'linux') {
    return {
      supported: false,
      reason: 'Storage management is only available on macOS and Linux hosts.',
      scannedAt: Date.now(),
      hostName,
      totalXcodeBytes: 0,
      safeReclaimableBytes: 0,
      categories: []
    }
  }

  const home = options.homeDir ?? homedir()
  const duBin = options.duBin ?? 'du'
  const xcrunBin = options.xcrunBin ?? 'xcrun'
  const { sdkRoot, adbBin } = resolveAndroidPaths(options, home, plat)

  const [volume, androidCaches, avdScan] = await Promise.all([
    readVolumeSpace(home),
    scanAndroidCaches(home, sdkRoot, duBin),
    scanAndroidEmulators(home, duBin, adbBin)
  ])
  const androidImages = await scanAndroidImages(sdkRoot, duBin, avdScan.imageUsage)

  let categories: XcodeStorageCategory[]
  if (plat === 'darwin') {
    const [derivedData, deviceSupport, caches, simulators, runtimes, archives] = await Promise.all([
      scanDerivedData(home, duBin),
      scanDeviceSupport(home, duBin),
      scanCaches(home, duBin),
      scanSimulators(xcrunBin),
      scanRuntimes(xcrunBin),
      scanArchives(home, duBin)
    ])
    categories = [
      derivedData,
      deviceSupport,
      caches,
      simulators,
      runtimes,
      archives,
      androidCaches,
      avdScan.category,
      androidImages
    ]
  } else {
    categories = [androidCaches, avdScan.category, androidImages]
  }

  const totalXcodeBytes = categories.reduce((sum, c) => sum + c.bytes, 0)
  const safeReclaimableBytes = categories.reduce((sum, c) => sum + c.safeBytes, 0)

  return {
    supported: true,
    scannedAt: Date.now(),
    hostName,
    ...(volume ? { volume } : {}),
    totalXcodeBytes,
    safeReclaimableBytes,
    categories
  }
}

/** Executes a strictly allowlisted Xcode & Android storage cleanup action. */
export async function cleanXcodeStorage(
  req: XcodeStorageCleanRequest,
  options: XcodeStorageOptions = {}
): Promise<XcodeStorageCleanResult> {
  const plat = options.platform ?? process.platform
  if (plat !== 'darwin' && plat !== 'linux') {
    return {
      ok: false,
      freedBytes: 0,
      removedCount: 0,
      error: 'Storage cleanup is only supported on macOS and Linux hosts.'
    }
  }

  const home = options.homeDir ?? homedir()
  const duBin = options.duBin ?? 'du'
  const xcrunBin = options.xcrunBin ?? 'xcrun'
  const { sdkRoot, adbBin } = resolveAndroidPaths(options, home, plat)
  const xcodeDir = join(home, 'Library/Developer/Xcode')

  const isDarwinOnlyCategory = (cid: string) =>
    cid === 'derivedData' ||
    cid === 'deviceSupport' ||
    cid === 'caches' ||
    cid === 'simulators' ||
    cid === 'runtimes' ||
    cid === 'archives' ||
    cid === 'unavailableSimulators'

  if (plat !== 'darwin' && isDarwinOnlyCategory(req.categoryId)) {
    return { ok: false, freedBytes: 0, removedCount: 0, error: 'Xcode cleanup is only supported on macOS hosts.' }
  }

  if (req.action === 'cleanCategory') {
    const cleanDerived = async () => {
      const root = join(xcodeDir, 'DerivedData')
      const before = await measureSingleDir(duBin, root)
      const count = await emptyRealDir(root)
      return { freedBytes: count > 0 ? before : 0, removedCount: count }
    }
    const cleanDeviceSupport = async () => {
      let freedBytes = 0
      let removedCount = 0
      for (const { dir } of DEVICE_SUPPORT_DIRS) {
        const root = join(xcodeDir, dir)
        const before = await measureSingleDir(duBin, root)
        const count = await emptyRealDir(root)
        if (count > 0) {
          freedBytes += before
          removedCount += count
        }
      }
      return { freedBytes, removedCount }
    }
    const cleanCaches = async () => {
      let freedBytes = 0
      let removedCount = 0
      for (const entry of CACHE_ENTRIES) {
        const root = join(home, entry.relPath)
        const before = await measureSingleDir(duBin, root)
        const count = await emptyRealDir(root)
        if (count > 0) {
          freedBytes += before
          removedCount++
        }
      }
      return { freedBytes, removedCount }
    }
    const cleanUnavailableSims = async () => {
      const raw = await fetchRawSimDevices(xcrunBin)
      const unavailable = raw.filter(({ device }) => device.isAvailable === false && device.state !== 'Booted')
      if (unavailable.length === 0) return { freedBytes: 0, removedCount: 0 }
      const before = unavailable.reduce(
        (sum, { device }) => sum + (Number(device.dataPathSize) || 0) + (Number(device.logPathSize) || 0),
        0
      )
      await exec(xcrunBin, ['simctl', 'delete', 'unavailable'], { timeoutMs: 60_000 })
      return { freedBytes: Math.max(0, Math.round(before)), removedCount: unavailable.length }
    }
    const cleanAndroidCaches = async () => {
      let freedBytes = 0
      let removedCount = 0
      for (const entry of ANDROID_CACHE_ENTRIES) {
        const root = join(entry.base === 'sdk' ? sdkRoot : home, entry.relPath)
        const before = await measureSingleDir(duBin, root)
        const count = await emptyRealDir(root)
        if (count > 0) {
          freedBytes += before
          removedCount++
        }
      }
      return { freedBytes, removedCount }
    }

    switch (req.categoryId) {
      case 'derivedData':
        return { ok: true, ...(await cleanDerived()) }
      case 'deviceSupport':
        return { ok: true, ...(await cleanDeviceSupport()) }
      case 'caches':
        return { ok: true, ...(await cleanCaches()) }
      case 'unavailableSimulators':
        return { ok: true, ...(await cleanUnavailableSims()) }
      case 'androidCaches':
        return { ok: true, ...(await cleanAndroidCaches()) }
      case 'safeAll': {
        if (plat !== 'darwin') {
          return { ok: true, ...(await cleanAndroidCaches()) }
        }
        const [a, b, c, d, e] = await Promise.all([
          cleanDerived(),
          cleanDeviceSupport(),
          cleanCaches(),
          cleanUnavailableSims(),
          cleanAndroidCaches()
        ])
        return {
          ok: true,
          freedBytes: a.freedBytes + b.freedBytes + c.freedBytes + d.freedBytes + e.freedBytes,
          removedCount: a.removedCount + b.removedCount + c.removedCount + d.removedCount + e.removedCount
        }
      }
      default:
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Unsupported cleanup category.' }
    }
  }

  if (req.action === 'deleteItem') {
    const { categoryId, itemId, subAction } = req
    if (!itemId || typeof itemId !== 'string') {
      return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid item identifier.' }
    }

    if (categoryId === 'derivedData') {
      const target = await resolveConfinedTarget(join(xcodeDir, 'DerivedData'), [itemId])
      if (!target) return { ok: false, freedBytes: 0, removedCount: 0, error: 'DerivedData entry not found or unsafe.' }
      const before = await measureEntryBytes(duBin, target)
      await rm(target, { recursive: true, force: true })
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'deviceSupport') {
      const slash = itemId.indexOf('/')
      if (slash <= 0) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid DeviceSupport entry.' }
      const dir = itemId.slice(0, slash)
      const child = itemId.slice(slash + 1)
      if (!ALLOWED_DEVICE_SUPPORT_SET.has(dir)) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Unsupported DeviceSupport directory.' }
      }
      const target = await resolveConfinedTarget(join(xcodeDir, dir), [child])
      if (!target) return { ok: false, freedBytes: 0, removedCount: 0, error: 'DeviceSupport entry not found or unsafe.' }
      const before = await measureEntryBytes(duBin, target)
      await rm(target, { recursive: true, force: true })
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'caches') {
      const entry = CACHE_MAP.get(itemId)
      if (!entry) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Unsupported cache entry.' }
      const root = join(home, entry.relPath)
      const before = await measureSingleDir(duBin, root)
      const count = await emptyRealDir(root)
      return { ok: true, freedBytes: count > 0 ? before : 0, removedCount: count > 0 ? 1 : 0 }
    }

    if (categoryId === 'archives') {
      const parts = itemId.split('/')
      if (parts.length !== 2) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid archive identifier.' }
      const [dateDir, archiveName] = parts as [string, string]
      const archivesRoot = join(xcodeDir, 'Archives')
      const target = await resolveConfinedTarget(archivesRoot, [dateDir, archiveName])
      if (!target) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Archive entry not found or unsafe.' }
      const before = await measureEntryBytes(duBin, target)
      await rm(target, { recursive: true, force: true })
      // Clean up the parent date folder if it is now completely empty.
      const parentDir = join(archivesRoot, dateDir)
      const remaining = await readdir(parentDir).catch(() => ['keep'])
      if (remaining.length === 0) await rmdir(parentDir).catch(() => undefined)
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'simulators') {
      if (!SAFE_DEVICE_ID_RE.test(itemId)) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid simulator UDID.' }
      }
      const raw = await fetchRawSimDevices(xcrunBin)
      const hit = raw.find(({ device }) => device.udid === itemId)?.device
      if (!hit) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Simulator not found.' }
      if (hit.state === 'Booted') {
        return {
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          error: 'Shut down this simulator before erasing or deleting it.'
        }
      }
      const before = Math.max(0, Math.round((Number(hit.dataPathSize) || 0) + (Number(hit.logPathSize) || 0)))
      const mode = subAction === 'erase' ? 'erase' : 'delete'
      await exec(xcrunBin, ['simctl', mode, itemId], { timeoutMs: 60_000 })
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'runtimes') {
      if (!SAFE_DEVICE_ID_RE.test(itemId)) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid runtime identifier.' }
      }
      const raw = await fetchRawSimRuntimes(xcrunBin)
      const hit = raw.find((r) => r.identifier === itemId)
      if (!hit) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Simulator runtime not found.' }
      if (hit.deletable === false) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'This simulator runtime is marked non-deletable by macOS.' }
      }
      const before = Math.max(0, Math.round(Number(hit.sizeBytes) || 0))
      await exec(xcrunBin, ['simctl', 'runtime', 'delete', itemId], { timeoutMs: 120_000 })
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'androidCaches') {
      const entry = ANDROID_CACHE_MAP.get(itemId)
      if (!entry) return { ok: false, freedBytes: 0, removedCount: 0, error: 'Unsupported Android cache entry.' }
      const root = join(entry.base === 'sdk' ? sdkRoot : home, entry.relPath)
      const before = await measureSingleDir(duBin, root)
      const count = await emptyRealDir(root)
      return { ok: true, freedBytes: count > 0 ? before : 0, removedCount: count > 0 ? 1 : 0 }
    }

    if (categoryId === 'androidEmulators') {
      if (!itemId.endsWith('.avd') || !isSafeStorageSegment(itemId)) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid Android emulator identifier.' }
      }
      const avdRoot = join(home, '.android/avd')
      const target = await resolveConfinedTarget(avdRoot, [itemId])
      if (!target || !(await isRealDirectory(target))) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Android emulator not found or unsafe.' }
      }
      const [iniLinks, runningAvds] = await Promise.all([readAvdIniLinks(avdRoot), listRunningAndroidAvds(adbBin)])
      const matchingInis = iniLinks.filter((l) => l.avdDirName === itemId)
      const fallbackName = itemId.slice(0, -4)
      const isRunning =
        runningAvds.has(fallbackName) || matchingInis.some((l) => runningAvds.has(l.avdName))
      if (isRunning) {
        return {
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          error: 'Shut down this Android emulator before erasing or deleting it.'
        }
      }
      if (subAction === 'erase') {
        let freedBytes = 0
        let removedCount = 0
        for (const name of AVD_ERASE_ENTRIES) {
          const entryTarget = await resolveConfinedTarget(target, [name])
          if (!entryTarget) continue
          const sz = await measureEntryBytes(duBin, entryTarget)
          await rm(entryTarget, { recursive: true, force: true })
          freedBytes += sz
          removedCount++
        }
        return { ok: true, freedBytes, removedCount }
      }
      const before = await measureSingleDir(duBin, target)
      await rm(target, { recursive: true, force: true })
      for (const link of matchingInis) {
        const iniTarget = await resolveConfinedTarget(avdRoot, [link.iniFile])
        if (iniTarget) await rm(iniTarget, { force: true }).catch(() => undefined)
      }
      return { ok: true, freedBytes: before, removedCount: 1 }
    }

    if (categoryId === 'androidImages') {
      const parts = itemId.split('/')
      if (parts.length !== 3) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid Android system image identifier.' }
      }
      const [apiDir, tagDir, abiDir] = parts as [string, string, string]
      const imagesRoot = join(sdkRoot, 'system-images')
      const target = await resolveConfinedTarget(imagesRoot, [apiDir, tagDir, abiDir])
      if (!target || !(await isRealDirectory(target))) {
        return { ok: false, freedBytes: 0, removedCount: 0, error: 'Android system image not found or unsafe.' }
      }
      const { imageUsage } = await scanAndroidEmulators(home, duBin, adbBin)
      if ((imageUsage.get(itemId)?.running ?? 0) > 0) {
        return {
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          error: 'Shut down the running Android emulator using this system image first.'
        }
      }
      const before = await measureSingleDir(duBin, target)
      await rm(target, { recursive: true, force: true })
      // Prune empty <tag> and <api> parent directories inside system-images.
      const tagPath = join(imagesRoot, apiDir, tagDir)
      const remTag = await readdir(tagPath).catch(() => ['keep'])
      if (remTag.length === 0) {
        await rmdir(tagPath).catch(() => undefined)
        const apiPath = join(imagesRoot, apiDir)
        const remApi = await readdir(apiPath).catch(() => ['keep'])
        if (remApi.length === 0) await rmdir(apiPath).catch(() => undefined)
      }
      return { ok: true, freedBytes: before, removedCount: 1 }
    }
  }

  return { ok: false, freedBytes: 0, removedCount: 0, error: 'Unsupported storage cleanup action.' }
}

/** Validates a raw RPC payload into a typed `XcodeStorageCleanRequest` (rejecting unknown shapes). */
export function parseStorageCleanRequest(raw: unknown): XcodeStorageCleanRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.action === 'cleanCategory') {
    const cid = obj.categoryId
    if (
      cid === 'derivedData' ||
      cid === 'deviceSupport' ||
      cid === 'caches' ||
      cid === 'unavailableSimulators' ||
      cid === 'androidCaches' ||
      cid === 'safeAll'
    ) {
      return { action: 'cleanCategory', categoryId: cid }
    }
    return null
  }
  if (obj.action === 'deleteItem') {
    const cid = obj.categoryId
    const itemId = obj.itemId
    const sub = obj.subAction
    if (
      (cid === 'derivedData' ||
        cid === 'deviceSupport' ||
        cid === 'caches' ||
        cid === 'simulators' ||
        cid === 'runtimes' ||
        cid === 'archives' ||
        cid === 'androidCaches' ||
        cid === 'androidEmulators' ||
        cid === 'androidImages') &&
      typeof itemId === 'string' &&
      itemId.length > 0 &&
      itemId.length <= 512 &&
      (sub === undefined || sub === 'delete' || sub === 'erase')
    ) {
      return {
        action: 'deleteItem',
        categoryId: cid,
        itemId,
        ...(sub ? { subAction: sub } : {})
      }
    }
  }
  return null
}
