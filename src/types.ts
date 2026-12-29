// Shapes shared by the worker, the panel and the platform adapters. Plain JSON only: they cross
// the panel <-> worker bridge and live in orca.storage.

/** Physical/simulated device OS families Angel MobileBridge targets. */
export type DevicePlatform = 'ios' | 'android'

/** Platforms Angel MobileBridge knows how to build. */
export type Platform = 'ios' | 'android' | 'flutter'

/** Apple OS family for an iOS/tvOS destination. Defaults to `'ios'` when omitted. */
export type AppleOsFamily = 'ios' | 'tvos'

/** `simulator` is an Apple simulator (iOS/tvOS) or an Android emulator. */
export type DestinationKind = 'simulator' | 'device'

/** A paired remote Orca server (`--environment`). */
export type RemoteEnvironment = {
  id: string
  name: string
  /** Hostname or IP parsed from the environment's WebSocket endpoint (e.g. `192.0.2.10`). */
  host?: string
}

/** How the worker executes build/discovery commands for a workspace. */
export type RemoteTransportKind = 'local' | 'bridge' | 'ssh'

/** What a workspace remembers as "run here". */
export type Destination = {
  platform: DevicePlatform
  kind: DestinationKind
  /** iOS/tvOS: the UDID. Android: the AVD name for an emulator, the adb serial for a device. */
  udid: string
  name: string
  /** Apple destinations only: `'tvos'` for Apple TV, `'ios'` (or omitted) for iPhone/iPad. */
  osFamily?: AppleOsFamily
}

export type Device = Destination & {
  /** `booted`/`shutdown` for simulators, `connected`/`unavailable` for physical devices. */
  state: 'booted' | 'shutdown' | 'connected' | 'unavailable'
  /** Physical devices only. */
  transport?: 'wifi' | 'cable'
  os: string
  /** Hardware marketing name when reported (e.g. `iPhone 14 Pro Max`, `iPad Air 11-inch (M3)`). */
  model?: string
  /** Physical device form factor for icon selection even when a device has a custom name. */
  deviceType?: 'iphone' | 'ipad' | 'tv'
  /** Why an unavailable physical device cannot be run on yet (e.g. `Enable Developer Mode`). */
  unavailableReason?: string
  /** Simulators only: what `simctl create` needs to make a sibling. */
  deviceTypeId?: string
  runtimeId?: string
}

/** An Xcode workspace/project, Gradle build, or Flutter app found in the worktree. `path` is
 *  absolute: the .xcworkspace/.xcodeproj, the folder with settings.gradle(.kts), or the Flutter
 *  folder with pubspec.yaml. */
export type ProjectRef = {
  platform: Platform
  kind: 'workspace' | 'project' | 'gradle' | 'flutter'
  path: string
  /** Path relative to the worktree, for display. */
  label: string
  /** Gradle's rootProject.name or Flutter's pubspec.yaml name. */
  name?: string
  /** Flutter only: which mobile runner folders exist (`['ios', 'android']`, `['ios']`, or `['android']`). */
  flutterPlatforms?: DevicePlatform[]
  /** Optional 96x96 PNG data URI for the project's real App Icon. */
  icon?: string
}

export type WorkspaceConfig = {
  project?: string
  /** iOS: the Xcode scheme. Android: the app module, such as `:app`. */
  scheme?: string
  /** iOS: Debug or Release. Android: the build variant, such as `debug`. */
  configuration: string
  destination?: Destination
}

export type RunPhase =
  | 'idle'
  | 'preparing'
  | 'building'
  | 'installing'
  | 'launching'
  | 'running'
  | 'exited'
  | 'stopped'
  | 'failed'
  | 'crashed'

export type RunState = {
  phase: RunPhase
  message?: string
  startedAt?: number
  /** When the current phase began: drives the panel's progress animation. */
  phaseStartedAt?: number
  finishedAt?: number
  /** The previous successful build of this worktree took this long; null while unknown. */
  estimatedBuildMs?: number
  /** Full build log on disk, and what the panel shows of it after a failure. */
  logPath?: string
  errors?: string[]
  logTail?: string
  /** Live trimmed build output shown while compiling/installing (not persisted to storage). */
  liveLog?: string
  /** Crash report on disk, and its summary, when the app crashed after launching. */
  crashPath?: string
  crashTitle?: string
  crashSummary?: string
  /** The Orca terminal that follows the run's output; closing it does not stop the run. */
  terminalId?: string
  /** The runner's process group, and the file its output goes to. */
  pid?: number
  outPath?: string
  /** Remote status file path on the remote host (used to poll remote runs). */
  statusPath?: string
  destinationName?: string
  destinationUdid?: string
  destinationKind?: DestinationKind
  destinationPlatform?: DevicePlatform
  destinationOsFamily?: AppleOsFamily
  scheme?: string
  /** Which app ran: older saved runs lack it. */
  platform?: Platform
  /** True when the active Flutter run supports Hot Reload (`SIGUSR1`) and Hot Restart (`SIGUSR2`). */
  hotReloadSupported?: boolean
  /** Transport that started this run (`local`, `bridge`, or `ssh`). */
  transport?: RemoteTransportKind
  /** Optional 96x96 PNG data URI of the running app's icon. */
  appIcon?: string
}

export type BotHomeInfo = {
  /** The Bot's home folder workspace id (`folder:<id>`). */
  workspaceId: string
  /** Display name of the Bot (used for `bot:<name>` messaging). */
  name: string
  /** Filesystem path of the Bot's home folder on its host. */
  homePath: string
}

export type BotWorkspaceOption = {
  /** Worktree selector id, or `repo:<repoId>` when targeting a repository root without a worktree. */
  id: string
  name: string
  branch: string
  path: string
  repo?: string
  /** True when this worktree belongs to or was spawned by the current Bot. */
  botOwned?: boolean
  /** True when this option targets the repository checkout root rather than a worktree. */
  isProjectRoot?: boolean
  /** True when matched by Bot skillProjects, bound project, or name/specialty hints. */
  recommended?: boolean
  lastActivityAt?: number
}

export type BotContextInfo = {
  workspaceId: string
  name: string
  targetPath?: string
  options: BotWorkspaceOption[]
}

export type WorkspaceInfo = {
  /** The id Orca's terminal and workspace calls take (on the workspace's own host). */
  id: string
  /** The id local Orca Desktop reports in `workspace.readContext` / `workspace.list` for `workspace.open`. */
  desktopId?: string
  name: string
  branch: string
  path: string
  /** Present when this worktree lives on a paired remote Orca server. */
  environment?: RemoteEnvironment
  /** Present when the user is viewing a Bot page and building a target worktree/project for that Bot. */
  botHome?: BotHomeInfo
}

/** A run in a worktree other than the focused one. */
export type OtherRun = { workspace: WorkspaceInfo; run: RunState }

/** Status of this machine's local Remote Bridge Server (for the Remote Bridge panel card). */
export type BridgeServerStatus = {
  enabled: boolean
  listening: boolean
  bind: string
  port: number
  address?: string
  lanUrls: string[]
  token?: string
  error?: string
}

/** A paired remote Orca environment and whether Angel MobileBridge has configured it. */
export type PairedHostInfo = {
  id: string
  name: string
  host?: string
  configured: boolean
  dismissed: boolean
  isRelay?: boolean
}

export type MobileBridgeState = {
  workspace: WorkspaceInfo | null
  projects: ProjectRef[]
  config: WorkspaceConfig
  run: RunState
  /** Runs in other worktrees that are in progress, running, or ended badly a moment ago. */
  otherRuns: OtherRun[]
  /** Whether Orca lets the plugin switch worktrees and focus terminals (`workspace:write`). */
  canNavigate: boolean
  /** How Angel MobileBridge talks to the focused workspace's host. */
  transport?: RemoteTransportKind
  /** Actionable error when a remote workspace could not be reached via Bridge or SSH. */
  remoteError?: string
  /** This Mac's Remote Bridge Server status (bind, port, LAN URLs, token). */
  bridgeServer?: BridgeServerStatus
  /** Paired remote Orca Macs and their per-host Bridge setup state. */
  pairedHosts?: PairedHostInfo[]
  /** Present when focused on an Orca Bot page, exposing selectable worktrees/projects on the Bot's host. */
  botContext?: BotContextInfo
}

export const ACTIVE_PHASES: readonly RunPhase[] = [
  'preparing',
  'building',
  'installing',
  'launching'
]

export function isActive(phase: RunPhase): boolean {
  return ACTIVE_PHASES.includes(phase)
}

/** Stable key for per-worktree state/storage: keeps local paths compatible while isolating
 *  remote worktrees that happen to share the same path on another machine. */
export function workspaceKey(workspace: Pick<WorkspaceInfo, 'path' | 'environment'>): string {
  return workspace.environment ? `env:${workspace.environment.id}:${workspace.path}` : workspace.path
}

/** Whether Orca's built-in Emulator pane can preview this destination live. */
export function supportsEmulatorPreview(destination: Destination | undefined): boolean {
  if (!destination) return false
  // iOS/tvOS simulators and Android emulators/USB+Wi-Fi phones all support Orca Emulator attach.
  // Physical iOS/tvOS devices (devicectl) do not stream video through Orca Emulator.
  return destination.kind === 'simulator' || destination.platform === 'android'
}

/** The simulator name Angel MobileBridge gives a worktree, matching "<worktree> iPhone" or "<worktree> Apple TV". */
export function worktreeSimulatorName(workspaceName: string, osFamily: AppleOsFamily = 'ios'): string {
  return osFamily === 'tvos' ? `${workspaceName} Apple TV` : `${workspaceName} iPhone`
}

// ── Xcode Storage Management ──────────────────────────────────────────────────────────────────

export type XcodeStorageCategoryId =
  | 'derivedData'
  | 'deviceSupport'
  | 'caches'
  | 'simulators'
  | 'runtimes'
  | 'archives'
  | 'androidCaches'
  | 'androidEmulators'
  | 'androidImages'

export type XcodeStorageItem = {
  /** Category-scoped stable identifier (never a raw arbitrary filesystem path). */
  id: string
  /** Human-friendly display name. */
  name: string
  /** Secondary metadata (e.g. OS version, build number, archive date, or folder name). */
  detail?: string
  /** Exact or du-reported size in bytes. */
  bytes: number
  /** Last modified or last used epoch ms when known. */
  lastModifiedAt?: number
  /** True when this item can be deleted directly. */
  deletable: boolean
  /** True when this item supports resetting data in place (simulators). */
  erasable?: boolean
  /** True when currently active/booted and protected from destructive cleanup. */
  active?: boolean
  /** True for unavailable simulators from removed Xcode runtimes. */
  unavailable?: boolean
  /** Optional semantic tag (`ios`, `tvos`, `watchos`, `visionos`, `booted`, `unavailable`). */
  badge?: string
}

export type XcodeStorageCategory = {
  id: XcodeStorageCategoryId
  /** True when clearing this entire category is safe (Xcode/package caches recreate automatically). */
  safe: boolean
  /** Total disk bytes used by this category. */
  bytes: number
  /** Bytes inside this category eligible for one-click safe cleanup. */
  safeBytes: number
  /** Number of items in this category. */
  count: number
  /** Unavailable simulator count (populated on the `simulators` category). */
  unavailableCount?: number
  /** Items sorted largest-first. */
  items: XcodeStorageItem[]
}

export type XcodeStorageReport = {
  supported: boolean
  reason?: string
  scannedAt: number
  hostName: string
  volume?: {
    totalBytes: number
    freeBytes: number
    usedBytes: number
  }
  totalXcodeBytes: number
  safeReclaimableBytes: number
  categories: XcodeStorageCategory[]
}

export type XcodeStorageCleanRequest =
  | {
      action: 'cleanCategory'
      categoryId:
        | 'derivedData'
        | 'deviceSupport'
        | 'caches'
        | 'unavailableSimulators'
        | 'androidCaches'
        | 'safeAll'
    }
  | {
      action: 'deleteItem'
      categoryId: XcodeStorageCategoryId
      itemId: string
      subAction?: 'delete' | 'erase'
    }

export type XcodeStorageCleanResult = {
  ok: boolean
  freedBytes: number
  removedCount: number
  message?: string
  error?: string
}
