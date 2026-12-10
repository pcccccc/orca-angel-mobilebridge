// One door to all platform adapters: the worker asks here and the project's platform picks
// Flutter, iOS, or Android.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Destination, Device, DevicePlatform, Platform, ProjectRef, WorkspaceConfig } from '../types'
import { worktreeSimulatorName } from '../types'
import {
  findAndroidProjects,
  listAndroidDevices,
  listAppModules,
  listModules,
  listVariants,
  shutdownAndroidEmulator,
  startAndroidRun
} from './android'
import { preferredAndroidDestination, preferredModule, summarizeAndroidCrash } from './android-parse'
import { findAppIcon } from './app-icon'
import {
  findFlutterProjects,
  listFlutterConfigurations,
  listFlutterTargets,
  signalFlutterRun,
  startFlutterRun
} from './flutter'
import { preferredFlutterDestination, preferredFlutterTarget } from './flutter-parse'
import {
  findProjects as findIosProjects,
  listDevices as listIosDevices,
  listDiskSchemes,
  listSchemes,
  shutdownIosSimulator,
  startRun as startIosRun
} from './ios'
import { inferAppleOsFamily, preferredDestination as preferredIosDestination, preferredScheme, summarizeCrash } from './ios-parse'

export { signalFlutterRun } from './flutter'
export type { FlutterSignalKind } from './flutter'
export { formatFlutterTargetLabel, parseFlutterConfiguration } from './flutter-parse'

function isInsideFlutterHostDir(projectPath: string, flutterRoot: string, sub: 'ios' | 'android'): boolean {
  const host = join(flutterRoot, sub).toLowerCase()
  const norm = projectPath.toLowerCase()
  return norm === host || norm.startsWith(`${host}/`)
}

/** Flutter apps first (suppressing their embedded `ios/` & `android/` host wrappers), then native iOS, then Gradle. */
export async function findProjects(root: string): Promise<ProjectRef[]> {
  const [flutter, rawIos, rawAndroid] = await Promise.all([
    findFlutterProjects(root),
    findIosProjects(root),
    findAndroidProjects(root)
  ])
  const ios = rawIos.filter((p) => !flutter.some((f) => isInsideFlutterHostDir(p.path, f.path, 'ios')))
  const android = rawAndroid.filter((p) => !flutter.some((f) => isInsideFlutterHostDir(p.path, f.path, 'android')))
  const [flutterIcons, iosIcon, androidIcon] = await Promise.all([
    Promise.all(flutter.map((f) => findAppIcon(f.path, 'flutter'))),
    ios.length ? findAppIcon(root, 'ios') : Promise.resolve(undefined),
    android.length ? findAppIcon(root, 'android') : Promise.resolve(undefined)
  ])
  return [
    ...flutter.map((p, i) => (flutterIcons[i] ? { ...p, icon: flutterIcons[i] } : p)),
    ...ios.map((p) => (iosIcon ? { ...p, icon: iosIcon } : p)),
    ...android.map((p) => (androidIcon ? { ...p, icon: androidIcon } : p))
  ]
}

/** The platform of a project path, by the project list it came from (`.xc*` means iOS, `pubspec.yaml` means Flutter). */
export function platformOf(projectPath: string | undefined, projects: readonly ProjectRef[] = []): Platform {
  const known = projects.find((p) => p.path === projectPath)?.platform
  if (known) return known
  if (!projectPath) return projects[0]?.platform ?? 'ios'
  if (/\.(xcworkspace|xcodeproj)$/.test(projectPath)) return 'ios'
  if (existsSync(join(projectPath, 'pubspec.yaml'))) return 'flutter'
  return 'android'
}

/** Schemes (iOS), modules (Android), or Dart entry points (Flutter), and those that build an app. */
export async function listTargets(platform: Platform, project: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
  if (platform === 'flutter') {
    return listFlutterTargets(project)
  }
  if (platform === 'android') {
    const [schemes, appSchemes] = await Promise.all([listModules(project), listAppModules(project)])
    return { schemes, appSchemes }
  }
  const disk = await listDiskSchemes(project)
  // Shared/user `.xcscheme` files on disk resolve in ~2 ms and never hang on SwiftPM package fetches.
  if (disk.appSchemes.length > 0) return disk
  try {
    const listed = await listSchemes(project)
    const merged = [...new Set([...disk.schemes, ...listed])].sort()
    return { schemes: merged, appSchemes: disk.appSchemes }
  } catch (e) {
    if (disk.schemes.length > 0) return disk
    throw e
  }
}

export function defaultTarget(platform: Platform, project: string, targets: { schemes: string[]; appSchemes: string[] }): string | undefined {
  if (platform === 'flutter') return preferredFlutterTarget(targets.appSchemes.length ? targets.appSchemes : targets.schemes)
  return platform === 'android' ? preferredModule(targets.appSchemes) : preferredScheme(targets.schemes, project, targets.appSchemes)
}

/** Configurations (iOS), build variants (Android), or build modes/flavors (Flutter) to offer. */
export async function listConfigurations(platform: Platform, project: string, target?: string): Promise<string[]> {
  if (platform === 'flutter') return listFlutterConfigurations(project)
  if (platform === 'android') return target ? listVariants(project, target) : ['debug', 'release']
  return ['Debug', 'Release']
}

export const DEFAULT_CONFIGURATION: Record<Platform, string> = { ios: 'Debug', android: 'debug', flutter: 'debug' }

/** Simulators, emulators and phones of both device OSes. */
export async function listDevices(): Promise<{ devices: Device[]; error?: string }> {
  // Tests list made-up devices from a JSON file instead of asking Xcode and adb.
  const fake = process.env.ANGEL_MOBILEBRIDGE_DEVICES
  if (fake) return { devices: JSON.parse(await readFile(fake, 'utf8')) as Device[] }
  const [ios, android] = await Promise.all([listIosDevices(), listAndroidDevices()])
  const error = [ios.error, android.error].filter(Boolean).join('\n')
  const devices = [...ios.devices, ...android.devices]
  return error ? { devices, error } : { devices }
}

/** A sensible destination for the platform, among its compatible devices only. */
export function defaultDestination(
  platform: Platform,
  devices: readonly Device[],
  workspaceName: string,
  scheme?: string,
  allowedPlatforms?: readonly DevicePlatform[]
): Device | undefined {
  if (platform === 'flutter') {
    return preferredFlutterDestination(devices, allowedPlatforms ?? ['ios', 'android'], workspaceName)
  }
  if (platform === 'android') return preferredAndroidDestination(devices)
  const ios = devices.filter((d) => d.platform === 'ios')
  if (!ios.length) return undefined
  const osFamily = inferAppleOsFamily(scheme)
  return preferredIosDestination(ios, worktreeSimulatorName(workspaceName, osFamily), osFamily)
}

/** The listed device a destination names, when it can be run on now: a simulator or emulator
 *  that is listed (a shut-down one boots on run), or a phone that is connected. */
export function availableDevice(destination: Destination | undefined, devices: readonly Device[]): Device | undefined {
  if (!destination) return undefined
  const device = devices.find((d) => d.platform === destination.platform && d.udid === destination.udid)
  return device && (device.kind === 'simulator' || device.state === 'connected') ? device : undefined
}

/** Where a worktree runs: its own destination while it is available and compatible, else the
 *  platform's last used compatible device, else the first sensible one. */
export function chooseDestination(
  platform: Platform,
  devices: readonly Device[],
  workspaceName: string,
  saved: Destination | undefined,
  lastUsed: Destination | undefined,
  scheme?: string,
  allowedPlatforms?: readonly DevicePlatform[]
): Device | undefined {
  if (platform === 'flutter') {
    const allowed = new Set<DevicePlatform>(allowedPlatforms?.length ? allowedPlatforms : ['ios', 'android'])
    const own = (d: Destination | undefined) => {
      if (!d || !allowed.has(d.platform) || (d.osFamily ?? 'ios') === 'tvos') return undefined
      return availableDevice(d, devices)
    }
    return (
      own(saved) ??
      own(lastUsed) ??
      defaultDestination(
        'flutter',
        devices.filter((d) => d.kind === 'simulator' || d.state === 'connected'),
        workspaceName,
        scheme,
        allowedPlatforms
      )
    )
  }
  const wantedFamily = platform === 'ios' && scheme ? inferAppleOsFamily(scheme) : undefined
  const own = (d: Destination | undefined) => {
    if (d?.platform !== platform) return undefined
    const hit = availableDevice(d, devices)
    if (!hit) return undefined
    if (wantedFamily && (hit.osFamily ?? 'ios') !== wantedFamily) return undefined
    return hit
  }
  return (
    own(saved) ??
    own(lastUsed) ??
    defaultDestination(
      platform,
      devices.filter((d) => d.kind === 'simulator' || d.state === 'connected'),
      workspaceName,
      scheme
    )
  )
}

export type StartRequest = {
  platform: Platform
  config: Required<Pick<WorkspaceConfig, 'project' | 'scheme' | 'configuration' | 'destination'>>
  statusFile: string
  logFile: string
  openEmulator?: boolean
  worktreeId?: string
}

/** Starts the platform's runner; answers its process group's pid. */
export function startRun(request: StartRequest, outFile: string): Promise<number> {
  const { config } = request
  const open = request.openEmulator ?? true
  if (request.platform === 'flutter') {
    return startFlutterRun(
      {
        projectPath: config.project,
        target: config.scheme,
        configuration: config.configuration,
        destination: config.destination,
        statusFile: request.statusFile,
        logFile: request.logFile,
        openEmulatorPane: open,
        worktreeId: request.worktreeId
      },
      outFile
    )
  }
  if (request.platform === 'android') {
    return startAndroidRun(
      {
        projectPath: config.project,
        module: config.scheme,
        variant: config.configuration,
        destination: config.destination,
        statusFile: request.statusFile,
        logFile: request.logFile,
        openEmulatorPane: open,
        worktreeId: request.worktreeId
      },
      outFile
    )
  }
  return startIosRun(
    {
      projectPath: config.project,
      scheme: config.scheme,
      configuration: config.configuration,
      destination: config.destination,
      statusFile: request.statusFile,
      logFile: request.logFile,
      openSimulatorApp: open,
      worktreeId: request.worktreeId
    },
    outFile
  )
}

/** Validates a simulator UDID or Android AVD/serial against option injection and shell metacharacters. */
export function isSafeDeviceId(udid: string | undefined): udid is string {
  return Boolean(udid && udid.length <= 128 && !udid.startsWith('-') && /^[A-Za-z0-9._:@-]+$/.test(udid))
}

/** Shuts down a booted iOS/tvOS simulator or Android emulator. */
export async function shutdownSimulator(platform: DevicePlatform, udid: string): Promise<void> {
  if (!isSafeDeviceId(udid)) throw new Error('Invalid simulator identifier')
  if (platform === 'android') {
    await shutdownAndroidEmulator(udid)
    return
  }
  await shutdownIosSimulator(udid)
}

/** A crash report's title and summary: an iOS `.ips`, or Android's crash buffer (`.txt`). */
export function summarizeCrashFile(path: string, text: string): { title: string; summary: string } {
  return path.endsWith('.txt') ? summarizeAndroidCrash(text) : summarizeCrash(text)
}
