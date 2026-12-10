// Pure parsers for Flutter pubspec.yaml, build modes/flavors, Dart targets, and device selection.
// Kept free of filesystem/process I/O so tests can feed fixtures directly.
import type { Device, DevicePlatform } from '../types'
import { preferredAndroidDestination } from './android-parse'
import { compareVersions, preferredDestination as preferredIosDestination } from './ios-parse'

export type FlutterBuildMode = 'debug' | 'profile' | 'release'

export type ParsedPubspec = {
  name?: string
  hasFlutterSdk: boolean
  isPlugin: boolean
  defaultFlavor?: string
}

/** Strips YAML line comments outside quotes. */
function stripYamlComment(line: string): string {
  let quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = null
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i)
    }
  }
  return line
}

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

/** Parses the minimal subset of `pubspec.yaml` needed to identify a Flutter app. */
export function parsePubspec(yaml: string): ParsedPubspec {
  let name: string | undefined
  let hasFlutterSdk = false
  let isPlugin = false
  let defaultFlavor: string | undefined

  let topSection: string | null = null
  let inDepsFlutter = false
  let depsFlutterIndent = 0
  let inFlutterSection = false
  let flutterSectionIndent = 0

  for (const rawLine of yaml.split(/\r?\n/)) {
    const clean = stripYamlComment(rawLine).replace(/\s+$/, '')
    if (!clean.trim()) continue
    const indent = clean.length - clean.trimStart().length
    const trimmed = clean.trimStart()

    if (indent === 0) {
      inDepsFlutter = false
      inFlutterSection = false
      const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed)
      if (!m) {
        topSection = null
        continue
      }
      topSection = m[1]!
      const val = unquoteYaml(m[2] ?? '')
      if (topSection === 'name' && val) {
        name = val
      } else if (topSection === 'flutter') {
        inFlutterSection = true
        flutterSectionIndent = 0
      }
      continue
    }

    if (topSection === 'dependencies') {
      if (inDepsFlutter && indent <= depsFlutterIndent) inDepsFlutter = false
      const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed)
      if (!m) continue
      const key = m[1]!
      const val = unquoteYaml(m[2] ?? '')
      if (!inDepsFlutter && key === 'flutter') {
        inDepsFlutter = true
        depsFlutterIndent = indent
        if (/sdk\s*:\s*["']?flutter["']?/.test(val)) hasFlutterSdk = true
      } else if (inDepsFlutter && key === 'sdk' && val === 'flutter') {
        hasFlutterSdk = true
      }
      continue
    }

    if (inFlutterSection && indent > flutterSectionIndent) {
      const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed)
      if (!m) continue
      const key = m[1]!
      const val = unquoteYaml(m[2] ?? '')
      if (key === 'plugin') {
        isPlugin = true
      } else if (key === 'default-flavor' && val && isSafeFlutterFlavor(val)) {
        defaultFlavor = val
      }
    }
  }

  return {
    ...(name ? { name } : {}),
    hasFlutterSdk,
    isPlugin,
    ...(defaultFlavor ? { defaultFlavor } : {})
  }
}

/** Validates a Flutter `--flavor` name against option injection and shell metacharacters. */
export function isSafeFlutterFlavor(flavor: string | undefined): flavor is string {
  return Boolean(flavor && flavor.length <= 64 && !flavor.startsWith('-') && /^[A-Za-z0-9._-]+$/.test(flavor))
}

/** Validates a relative Dart entry point like `lib/main.dart` or `lib/main_dev.dart`. */
export function isSafeFlutterTarget(target: string | undefined): target is string {
  if (!target || target.length > 160) return false
  if (target.startsWith('-') || target.startsWith('/') || target.includes('..') || target.includes('\\')) return false
  return /^[A-Za-z0-9._/-]+\.dart$/.test(target)
}

/** Parses a Flutter configuration string (`debug`, `profile`, `release`, or `flavor:debug`). */
export function parseFlutterConfiguration(raw: string | undefined): { mode: FlutterBuildMode; flavor?: string } {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { mode: 'debug' }
  const colon = trimmed.indexOf(':')
  if (colon > 0) {
    const flavor = trimmed.slice(0, colon).trim()
    const modeRaw = trimmed.slice(colon + 1).trim().toLowerCase()
    const mode: FlutterBuildMode = modeRaw === 'release' ? 'release' : modeRaw === 'profile' ? 'profile' : 'debug'
    return isSafeFlutterFlavor(flavor) ? { mode, flavor } : { mode }
  }
  const lower = trimmed.toLowerCase()
  if (lower === 'release') return { mode: 'release' }
  if (lower === 'profile') return { mode: 'profile' }
  if (lower === 'debug') return { mode: 'debug' }
  // Also tolerate camelCase flavor variants like `devDebug` or `prodRelease`.
  const camel = /^([A-Za-z0-9._-]+?)(Debug|Profile|Release)$/.exec(trimmed)
  if (camel && isSafeFlutterFlavor(camel[1])) {
    return { mode: camel[2]!.toLowerCase() as FlutterBuildMode, flavor: camel[1] }
  }
  return { mode: 'debug' }
}

export function formatFlutterConfiguration(mode: FlutterBuildMode, flavor?: string): string {
  return flavor && isSafeFlutterFlavor(flavor) ? `${flavor}:${mode}` : mode
}

/** Extracts Android `productFlavors { ... }` names from a Flutter app's `android/app/build.gradle(.kts)`. */
export function parseFlutterFlavorsFromGradle(gradleText: string): string[] {
  const cleaned = gradleText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const match = /\bproductFlavors\s*\{/.exec(cleaned)
  if (!match) return []
  let depth = 1
  let i = match.index + match[0].length
  const start = i
  while (i < cleaned.length && depth > 0) {
    const ch = cleaned[i++]!
    if (ch === '{') depth++
    else if (ch === '}') depth--
  }
  if (depth !== 0) return []
  const body = cleaned.slice(start, i - 1)
  const flavors: string[] = []
  const seen = new Set<string>()
  const skip = new Set(['dimension', 'flavorDimensions', 'resValue', 'manifestPlaceholders', 'matchingFallbacks'])
  let innerDepth = 0
  let token = ''
  for (let p = 0; p < body.length; p++) {
    const ch = body[p]!
    if (ch === '{') {
      if (innerDepth === 0) {
        const prev = token.trim()
        // Kotlin DSL: `create("dev")` or `register("dev")`; Groovy DSL: `dev`
        const kts = /(?:create|register)\s*\(\s*["']([^"']+)["']\s*\)\s*$/.exec(prev)
        const groovy = /(?:^|[\s;])([A-Za-z_][A-Za-z0-9_-]*)\s*$/.exec(prev)
        const name = kts?.[1] ?? groovy?.[1]
        if (name && !skip.has(name) && isSafeFlutterFlavor(name) && !seen.has(name)) {
          seen.add(name)
          flavors.push(name)
        }
      }
      innerDepth++
      token = ''
    } else if (ch === '}') {
      innerDepth = Math.max(0, innerDepth - 1)
      token = ''
    } else if (innerDepth === 0) {
      token += ch
    }
  }
  return flavors
}

/** Picks the primary Dart entry point: `lib/main.dart` first, then alphabetical `lib/main_*.dart`. */
export function preferredFlutterTarget(targets: readonly string[]): string | undefined {
  if (targets.includes('lib/main.dart')) return 'lib/main.dart'
  return targets[0]
}

/** Human-friendly label for a Flutter entry point in the Launch Card header & status bar. */
export function formatFlutterTargetLabel(target: string, projectName?: string): string {
  const base = target.split('/').pop() ?? target
  if (target === 'lib/main.dart') return projectName || 'Flutter App'
  const m = /^main[_-](.+)\.dart$/i.exec(base)
  if (m && projectName) return `${projectName} (${m[1]})`
  return base
}

/** Picks a sensible mobile destination for a Flutter project across its enabled platforms (excluding tvOS). */
export function preferredFlutterDestination(
  devices: readonly Device[],
  allowedPlatforms: readonly DevicePlatform[] = ['ios', 'android'],
  workspaceName = ''
): Device | undefined {
  const allowed = new Set<DevicePlatform>(allowedPlatforms.length ? allowedPlatforms : ['ios', 'android'])
  const eligible = devices.filter(
    (d) =>
      allowed.has(d.platform) &&
      (d.osFamily ?? 'ios') !== 'tvos' &&
      (d.kind === 'simulator' || d.state === 'connected')
  )
  if (!eligible.length) return undefined

  // Prefer an already-running simulator/emulator first so Flutter launches immediately.
  const wtIosName = workspaceName ? `${workspaceName} iPhone` : ''
  const live = eligible.filter((d) => d.state === 'booted' || d.state === 'connected')
  if (live.length) {
    return (
      (wtIosName ? live.find((d) => d.platform === 'ios' && d.name === wtIosName) : undefined) ??
      live.find((d) => d.kind === 'simulator' && d.platform === 'ios' && /iPhone/.test(d.name)) ??
      live.find((d) => d.kind === 'simulator') ??
      live[0]
    )
  }

  // Otherwise pick the best iOS simulator if iOS is enabled and available, else Android emulator.
  const iosPool = eligible.filter((d) => d.platform === 'ios')
  if (iosPool.length) {
    return (
      preferredIosDestination(iosPool, wtIosName, 'ios') ??
      [...iosPool].sort((a, b) => compareVersions(b.os, a.os))[0]
    )
  }
  const androidPool = eligible.filter((d) => d.platform === 'android')
  if (androidPool.length) return preferredAndroidDestination(androidPool)
  return eligible[0]
}
