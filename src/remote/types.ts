// Shared contract for executing Angel MobileBridge actions against a remote Orca host,
// whether through a dual-plugin HTTP Bridge Server or the SSH ControlMaster fallback.
import type {
  AppleOsFamily,
  Destination,
  Device,
  DevicePlatform,
  Platform,
  ProjectRef,
  RemoteEnvironment,
  RemoteTransportKind,
  WorkspaceConfig,
  XcodeStorageCleanRequest,
  XcodeStorageCleanResult,
  XcodeStorageReport
} from '../types'

export type RemotePreviewRequest = {
  udid: string
  workspaceId: string
  name?: string
  platform: DevicePlatform
  osFamily?: AppleOsFamily
}

export type RemotePreviewOrientation = 'portrait' | 'landscape_left' | 'landscape_right'

export type RemotePreviewResult = {
  attached: boolean
  previewUrl: string
  hasMjpeg: boolean
  hasH264?: boolean
  orientation?: RemotePreviewOrientation
  message?: string
}

export type RemoteRunStartRequest = {
  workspaceId: string
  workspacePath: string
  platform: Platform
  config: Required<Pick<WorkspaceConfig, 'project' | 'scheme' | 'configuration' | 'destination'>>
  openEmulator?: boolean
}

export type RemoteRunStartResult = {
  pid: number
  statusFile: string
  logFile: string
  outFile: string
  /** Shell command that an Orca terminal on the remote host can run to follow `outFile`. */
  followCommand: string
}

export type RemoteRunPollResult = {
  alive: boolean
  rawStatus: string
  errors?: string[]
  logTail?: string
  liveLog?: string
  crashPath?: string
  crashTitle?: string
  crashSummary?: string
}

export interface RemoteBackend {
  readonly kind: Exclude<RemoteTransportKind, 'local'>
  readonly label: string
  probe(): Promise<void>
  findProjects(root: string): Promise<ProjectRef[]>
  listTargets(platform: Platform, project: string): Promise<{ schemes: string[]; appSchemes: string[] }>
  listConfigurations(platform: Platform, project: string, target?: string): Promise<string[]>
  listDevices(): Promise<{ devices: Device[]; error?: string }>
  createSimulator(name: string, base: Device): Promise<string>
  shutdownSimulator(platform: DevicePlatform, udid: string): Promise<void>
  startRun(request: RemoteRunStartRequest): Promise<RemoteRunStartResult>
  signalFlutter?(params: { statusFile: string; pid: number; signal: 'hotReload' | 'hotRestart' }): Promise<{ ok: boolean; message: string }>
  pollRun(params: {
    pid?: number
    statusFile: string
    logPath?: string
    outPath?: string
    lastRaw?: string
    includeLog?: boolean
  }): Promise<RemoteRunPollResult>
  stopRun(pid: number): Promise<void>
  readFile(path: string, maxBytes?: number): Promise<string>
  preparePreview?(request: RemotePreviewRequest): Promise<RemotePreviewResult>
  scanXcodeStorage?(): Promise<XcodeStorageReport>
  cleanXcodeStorage?(request: XcodeStorageCleanRequest): Promise<XcodeStorageCleanResult>
  close?(): Promise<void>
}

export type RemoteSettings = {
  bridgePort: number
  bridgeToken: string
  sshFallback: boolean
  sshUser: string
  hosts: string
}

export type HostOverride = {
  bridgeUrl?: string
  bridgeToken?: string
  sshTarget?: string
  mode?: 'bridge' | 'ssh' | 'auto'
}

export type ResolvedRemoteTarget = {
  bridgeUrl?: string
  bridgeToken: string
  sshTarget?: string
  mode: 'bridge' | 'ssh' | 'auto'
  /** True when Orca's paired endpoint is a cloud relay rather than a direct LAN/VPN host. */
  viaRelay?: boolean
}

export const DEFAULT_BRIDGE_PORT = 47821

/** True when a hostname looks like a cloud WebSocket relay (not directly reachable on port 47821 or SSH). */
export function isRelayHost(host?: string): boolean {
  if (!host) return false
  return /^(?:ws-?)?relay[.-]|\.relay\./i.test(host.trim())
}

/** Validates a standalone hostname/IP (must never start with `-` or contain whitespace/control chars). */
export function isSafeHostname(value: string | undefined): value is string {
  if (!value || value.length > 255) return false
  if (value.startsWith('-')) return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || /^\[[0-9A-Fa-f:.]+\]$/.test(value)
}

/** Validates an SSH target (`host` or `user@host`), rejecting leading `-` and whitespace/control characters
 *  so values can never be misinterpreted as OpenSSH option flags. */
export function isSafeSshTarget(value: string | undefined): value is string {
  if (!value || value.length > 255) return false
  if (value.startsWith('-')) return false
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false
  const at = value.lastIndexOf('@')
  if (at >= 0) {
    const user = value.slice(0, at)
    const host = value.slice(at + 1)
    if (!user || user.startsWith('-') || user.includes('@')) return false
    return isSafeHostname(host)
  }
  return isSafeHostname(value)
}

/** Parses `remote.hosts` setting: either a JSON object mapping env name/id → URL or config, or
 *  line-by-line `env = http://host:port` / `env = ssh://user@host` / `env = user@host`. */
export function parseHostOverrides(raw: string | undefined): Record<string, HostOverride> {
  const text = (raw ?? '').trim()
  if (!text) return {}
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      const out: Record<string, HostOverride> = {}
      for (const [key, val] of Object.entries(parsed)) {
        if (typeof val === 'string') {
          const parsedVal = parseTargetSpec(val)
          if (parsedVal) out[key] = parsedVal
        } else if (val && typeof val === 'object') {
          const obj = val as Record<string, unknown>
          const rawSshTarget = typeof obj.sshTarget === 'string' ? obj.sshTarget.trim() : undefined
          out[key] = {
            ...(typeof obj.bridgeUrl === 'string' ? { bridgeUrl: obj.bridgeUrl } : {}),
            ...(typeof obj.bridgeToken === 'string' ? { bridgeToken: obj.bridgeToken } : {}),
            ...(rawSshTarget && isSafeSshTarget(rawSshTarget) ? { sshTarget: rawSshTarget } : {}),
            ...(obj.mode === 'bridge' || obj.mode === 'ssh' || obj.mode === 'auto' ? { mode: obj.mode } : {})
          }
        }
      }
      return out
    } catch {
      return {}
    }
  }
  const out: Record<string, HostOverride> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    const parsed = parseTargetSpec(value)
    if (key && parsed) out[key] = parsed
  }
  return out
}

function parseTargetSpec(value: string): HostOverride | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return { bridgeUrl: trimmed.replace(/\/+$/, ''), mode: 'bridge' }
  }
  if (/^ssh:\/\//i.test(trimmed)) {
    const target = trimmed.replace(/^ssh:\/\//i, '').replace(/\/.*$/, '').trim()
    return isSafeSshTarget(target) ? { sshTarget: target, mode: 'ssh' } : null
  }
  return isSafeSshTarget(trimmed) ? { sshTarget: trimmed, mode: 'auto' } : null
}

/** Combines Orca's paired environment metadata with plugin settings to determine the Bridge URL
 *  and SSH target for `env`. */
export function resolveRemoteTarget(env: RemoteEnvironment, settings: RemoteSettings): ResolvedRemoteTarget {
  const overrides = parseHostOverrides(settings.hosts)
  const override = overrides[env.id] ?? overrides[env.name] ?? (env.host ? overrides[env.host] : undefined)
  const rawHost = env.host?.trim()
  const host = isSafeHostname(rawHost) ? rawHost : isSafeHostname(env.name.trim()) ? env.name.trim() : undefined
  const viaRelay = Boolean(!override?.bridgeUrl && !override?.sshTarget && isRelayHost(host))
  const directHost = viaRelay ? undefined : host
  const bridgeUrl =
    override?.bridgeUrl ?? (directHost ? `http://${directHost}:${settings.bridgePort || DEFAULT_BRIDGE_PORT}` : undefined)
  const bridgeToken = override?.bridgeToken ?? settings.bridgeToken
  const rawUser = settings.sshUser.trim()
  const safeUser = rawUser && !rawUser.startsWith('-') && !/[\s@\u0000-\u001f\u007f]/.test(rawUser) ? rawUser : ''
  const derivedSshTarget = directHost ? (safeUser ? `${safeUser}@${directHost}` : directHost) : undefined
  const candidateSshTarget = override?.sshTarget ?? derivedSshTarget
  const sshTarget = isSafeSshTarget(candidateSshTarget) ? candidateSshTarget : undefined
  const mode = override?.mode ?? (settings.sshFallback ? 'auto' : 'bridge')
  return { bridgeUrl, bridgeToken, sshTarget, mode, ...(viaRelay ? { viaRelay: true } : {}) }
}

export class RemoteAuthError extends Error {
  readonly code = 'remote_auth_failed'
  constructor(message: string) {
    super(message)
    this.name = 'RemoteAuthError'
  }
}

export type RemoteDeviceDestination = Destination
