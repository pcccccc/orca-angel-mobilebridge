// Discovers a mobile project's real App Icon (iOS/tvOS .appiconset / .icon / .imagestack, or
// Android mipmap/drawable ic_launcher) and encodes a crisp 96x96 PNG data URI cached per root.
import { randomBytes } from 'node:crypto'
import { readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import { exec } from '../exec'
import type { Platform } from '../types'
import { workDir } from './runner'

const SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.gradle',
  '.idea',
  '.build',
  '.swiftpm',
  '.orca',
  'node_modules',
  'Pods',
  'Carthage',
  'DerivedData',
  'build',
  'dist',
  'out',
  'vendor',
  '__pycache__'
])

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MAX_RAW_BYTES = 64 * 1024
const ICON_CACHE_LIMIT = 48

type Candidate = { path: string; score: number }

const iconCache = new Map<string, string | null>()

function cacheSet(key: string, value: string | null): void {
  if (iconCache.size >= ICON_CACHE_LIMIT) {
    const first = iconCache.keys().next().value
    if (first !== undefined) iconCache.delete(first)
  }
  iconCache.set(key, value)
}

function scoreApplePath(relPath: string, baseScore: number): number {
  let score = baseScore
  const lower = relPath.toLowerCase()
  const depth = relPath.split('/').length
  score -= depth * 2
  if (/(?:^|\/)ios(?:\/|$)/.test(lower)) score += 18
  if (/(?:^|\/)macos(?:\/|$)/.test(lower)) score -= 22
  if (/(?:^|\/)(?:tests?|uitests?|watchos|widget|extension)(?:\/|$)/.test(lower)) score -= 30
  return score
}

async function pickFromAppIconSet(dir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(dir, 'Contents.json'), 'utf8')
    const parsed = JSON.parse(raw) as {
      images?: { filename?: string; size?: string; scale?: string; appearances?: unknown[]; idiom?: string }[]
    }
    const entries = (parsed.images ?? []).filter((img) => typeof img.filename === 'string' && img.filename.length > 0)
    if (entries.length > 0) {
      const scored = entries.map((img) => {
        let s = 0
        if (!img.appearances || img.appearances.length === 0) s += 40
        if (img.idiom === 'universal' || img.idiom === 'iphone' || img.idiom === 'ios-marketing') s += 15
        const sizeMatch = /(\d+(?:\.\d+)?)x/.exec(img.size ?? '')
        const scaleMatch = /(\d+)x/.exec(img.scale ?? '')
        const px = (sizeMatch ? Number(sizeMatch[1]) : 60) * (scaleMatch ? Number(scaleMatch[1]) : 1)
        // Prefer crisp icons around 120..1024px (avoid tiny 20px notification icons).
        if (px >= 120) s += 20
        else if (px >= 60) s += 10
        s += Math.min(px, 1024) / 200
        return { filename: img.filename!, score: s }
      })
      scored.sort((a, b) => b.score - a.score)
      const dirReal = await realpath(dir).catch(() => resolve(dir))
      for (const item of scored) {
        if (!item.filename || basename(item.filename) !== item.filename) continue
        if (!IMAGE_EXTS.has(extname(item.filename).toLowerCase())) continue
        const full = join(dir, item.filename)
        try {
          const fullReal = await realpath(full)
          if (fullReal !== dirReal && !fullReal.startsWith(`${dirReal}/`)) continue
          const st = await stat(fullReal)
          if (!st.isFile() || st.size === 0 || st.size > MAX_RAW_BYTES * 8) continue
          return fullReal
        } catch {
          // Missing file referenced in Contents.json; try next.
        }
      }
    }
  } catch {
    // Fall back to direct image scan below.
  }
  const files = await readdir(dir).catch(() => [] as string[])
  const img = files.find((f) => IMAGE_EXTS.has(extname(f).toLowerCase()))
  return img ? join(dir, img) : null
}

async function pickFromIconBundle(dir: string): Promise<string | null> {
  const assetsDir = join(dir, 'Assets')
  const files = await readdir(assetsDir).catch(() => [] as string[])
  const imgs = files.filter((f) => IMAGE_EXTS.has(extname(f).toLowerCase()))
  if (!imgs.length) return null
  imgs.sort((a, b) => Number(b.toLowerCase() === 'icon.png') - Number(a.toLowerCase() === 'icon.png') || a.localeCompare(b))
  return join(assetsDir, imgs[0]!)
}

async function findIosIconFile(root: string): Promise<string | null> {
  const candidates: Candidate[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 5) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (SKIP_DIRS.has(name) || name.startsWith('.') || name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace')) {
        continue
      }
      const full = join(dir, name)
      const rel = relative(root, full)
      if (name.endsWith('.appiconset')) {
        const file = await pickFromAppIconSet(full)
        if (file) {
          const isPrimary = name.toLowerCase() === 'appicon.appiconset'
          candidates.push({ path: file, score: scoreApplePath(rel, isPrimary ? 120 : 90) })
        }
        continue
      }
      if (name.endsWith('.icon')) {
        const file = await pickFromIconBundle(full)
        if (file) {
          const isPrimary = /appicon/i.test(name)
          candidates.push({ path: file, score: scoreApplePath(rel, isPrimary ? 95 : 75) })
        }
        continue
      }
      if (name.endsWith('.imageset') && /app\s*icon/i.test(rel)) {
        const file = await pickFromAppIconSet(full)
        if (file) candidates.push({ path: file, score: scoreApplePath(rel, 70) })
        continue
      }
      await walk(full, depth + 1)
    }
  }

  await walk(root, 0)
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0]?.path ?? null
}

const DENSITY_SCORE: Record<string, number> = {
  xxxhdpi: 50,
  xxhdpi: 45,
  xhdpi: 40,
  hdpi: 30,
  mdpi: 20,
  ldpi: 10
}

async function findAndroidIconFile(root: string): Promise<string | null> {
  const candidates: Candidate[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const name = entry.name
      const full = join(dir, name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith('.')) continue
        if (/^(?:test|androidTest|ios|iOS|macOS)$/i.test(name)) continue
        await walk(full, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(name).toLowerCase()
      if (!IMAGE_EXTS.has(ext)) continue
      if (!/^ic_launcher(?:_round|_foreground)?\./i.test(name)) continue
      const rel = relative(root, full)
      const lower = rel.toLowerCase()
      const densityMatch = /(?:mipmap|drawable)-([a-z]+)/.exec(lower)
      const density = densityMatch ? (DENSITY_SCORE[densityMatch[1]!] ?? 15) : 15
      let score = 60 + density
      if (lower.includes('mipmap')) score += 20
      if (/^ic_launcher\./i.test(name)) score += 15
      else if (/^ic_launcher_round\./i.test(name)) score += 12
      if (lower.includes('/main/res/')) score += 15
      candidates.push({ path: full, score })
    }
  }

  await walk(root, 0)
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0]?.path ?? null
}

function detectImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

async function encodeIconDataUri(filePath: string, rootDir: string): Promise<string | null> {
  const rootReal = await realpath(rootDir).catch(() => resolve(rootDir))
  const fileReal = await realpath(filePath).catch(() => null)
  if (!fileReal || (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}/`))) return null
  const st = await stat(fileReal).catch(() => null)
  if (!st || !st.isFile() || st.size === 0 || st.size > MAX_RAW_BYTES * 8) return null
  if (process.platform === 'darwin') {
    const outPath = join(await workDir(), `icon-${process.pid}-${randomBytes(4).toString('hex')}.png`)
    try {
      await exec('/usr/bin/sips', ['-Z', '96', '-s', 'format', 'png', fileReal, '--out', outPath], { timeoutMs: 4000 })
      const bytes = await readFile(outPath)
      if (bytes.length > 0 && bytes.length <= MAX_RAW_BYTES && detectImageMime(bytes) === 'image/png') {
        return `data:image/png;base64,${bytes.toString('base64')}`
      }
    } catch {
      // Fall back to direct read if sips is unavailable or declines the input format.
    } finally {
      await rm(outPath, { force: true }).catch(() => undefined)
    }
  }
  try {
    if (st.size > MAX_RAW_BYTES) return null
    const bytes = await readFile(fileReal)
    const mime = detectImageMime(bytes)
    if (!mime || bytes.length === 0 || bytes.length > MAX_RAW_BYTES) return null
    return `data:${mime};base64,${bytes.toString('base64')}`
  } catch {
    return null
  }
}

/** Finds and encodes the project's real App Icon as a compact PNG data URI (cached per root+platform). */
export async function findAppIcon(root: string, platform: Platform): Promise<string | undefined> {
  const key = `${platform}:${root}`
  if (iconCache.has(key)) return iconCache.get(key) ?? undefined
  try {
    const file =
      platform === 'android'
        ? await findAndroidIconFile(root)
        : platform === 'flutter'
          ? (await findIosIconFile(root)) ?? (await findAndroidIconFile(root))
          : await findIosIconFile(root)
    const uri = file ? await encodeIconDataUri(file, root) : null
    cacheSet(key, uri)
    return uri ?? undefined
  } catch {
    cacheSet(key, null)
    return undefined
  }
}
