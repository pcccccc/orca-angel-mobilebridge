// Angel MobileBridge's worker: follows the focused workspace (local or paired remote Orca host),
// keeps each workspace's run config, drives the status bar item, optionally serves the Remote
// Bridge Server on this host, and orchestrates builds + live Orca Emulator previews.
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { basename, join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { CLI_SCRIPT, installCliSymlink, parseRequest, removeCliSymlink, type CliRequest } from './cli'
import { exec, shellQuote } from './exec'
import { catalogFor, normalizeLocale, t as tr, type SupportedLocale } from './i18n'
import {
  activateRemoteWorkspace,
  attachEmulator,
  closeRemoteTerminal,
  createRemoteTerminal,
  findRemoteWorkspace,
  focusRemoteTerminal,
  isBotFolderWorkspace,
  isSyntheticWorkspaceId,
  listBotTargetOptions,
  listEnvironments,
  listEnvironmentWorktrees,
  listOrcaEmulatorDevices,
  listRemoteTerminals,
  openPluginPanel,
  sendPromptToBot,
  sendPromptToWorktreeAgent,
  setupRemoteBridgeOverOrca,
  type RawBotTargetCandidate
} from './orca-cli'
import {
  DEFAULT_CONFIGURATION,
  chooseDestination,
  defaultDestination,
  defaultTarget,
  findProjects,
  formatFlutterTargetLabel,
  isSafeDeviceId,
  listConfigurations,
  listDevices,
  listTargets,
  parseFlutterConfiguration,
  platformOf,
  shutdownSimulator,
  signalFlutterRun,
  startRun,
  summarizeCrashFile
} from './platforms'
import { createSimulator } from './platforms/ios'
import { extractBuildErrors, formatLiveLog, inferAppleOsFamily, logTail } from './platforms/ios-parse'
import { followCommand, isAlive, readFileTail, stopProcessGroup, workDir } from './platforms/runner'
import { cleanXcodeStorage, parseStorageCleanRequest, scanXcodeStorage } from './platforms/xcode-storage'
import { progressOf } from './progress'
import './protocol'
import { BridgeClient } from './remote/bridge-client'
import { startBridgeServer, type BridgeServerHandle } from './remote/bridge-server'
import { RemoteManager } from './remote/manager'
import { PreviewStreamPump } from './remote/preview-pump'
import {
  DEFAULT_BRIDGE_PORT,
  isRelayHost,
  parseHostOverrides,
  type RemoteBackend,
  type RemoteSettings
} from './remote/types'
import {
  isActive,
  supportsEmulatorPreview,
  workspaceKey,
  worktreeSimulatorName,
  type BotWorkspaceOption,
  type BridgeServerStatus,
  type Destination,
  type Device,
  type DevicePlatform,
  type MobileBridgeState,
  type OtherRun,
  type PairedHostInfo,
  type Platform,
  type ProjectRef,
  type RemoteTransportKind,
  type RunPhase,
  type RunState,
  type WorkspaceConfig,
  type WorkspaceInfo
} from './types'

const STATUS_ITEM = 'run'
const POLL_MS = 1000
const SPIN_MS = 250
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const DEFAULT_CONFIG: WorkspaceConfig = { configuration: 'Debug' }

type Context = { workspaceId?: string; branch: string; displayName: string } | null

/** Timers and teardown hooks the worker owns; `deactivate` clears them cleanly. */
const timers = new Set<ReturnType<typeof setInterval>>()
const cleanups = new Set<() => void | Promise<void>>()

function every(ms: number, fn: () => void): ReturnType<typeof setInterval> {
  const timer = setInterval(fn, ms)
  ;(timer as { unref?: () => void }).unref?.() // Orca keeps the worker alive, not its timers
  timers.add(timer)
  return timer
}

function cancel(timer: ReturnType<typeof setInterval> | undefined): void {
  if (!timer) return
  clearInterval(timer)
  timers.delete(timer)
}

export async function deactivate(): Promise<void> {
  for (const timer of timers) clearInterval(timer)
  timers.clear()
  const hooks = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(hooks.map((fn) => fn()))
}

export default function activate(orca: OrcaWorkerApi): void {
  let active = true
  cleanups.add(() => {
    active = false
  })
  let focused: WorkspaceInfo | null = null
  let focusedBot: { home: WorkspaceInfo; options: BotWorkspaceOption[]; bound: WorkspaceInfo | null } | null = null
  let focusedProjects: ProjectRef[] = []
  let focusedTransport: RemoteTransportKind | undefined
  let focusedRemoteError: string | undefined
  let uiLocale: SupportedLocale = 'en'

  const runs = new Map<string, RunState>() // keyed by workspaceKey(workspace)
  const runWorkspaces = new Map<string, WorkspaceInfo>()
  const pollers = new Map<string, ReturnType<typeof setInterval>>()
  const schemeCache = new Map<string, { schemes: string[]; appSchemes: string[] }>()
  let spinTimer: ReturnType<typeof setInterval> | undefined
  let spinFrame = 0
  let spinBackoff = 0

  // ── Settings & Remote Bridge Server ─────────────────────────────────────────────────────────

  const hasSettings = () => orca.grantedCapabilities.includes('settings:own')
  const SETTINGS_FALLBACK_KEY = 'settingsFallback'

  async function readAllSettings(): Promise<Record<string, JsonValue>> {
    let raw: Record<string, JsonValue> = {}
    if (hasSettings()) {
      raw = (await orca.settings.get().catch(() => ({}))) as Record<string, JsonValue>
    } else {
      const stored = await orca.storage.get(SETTINGS_FALLBACK_KEY).catch(() => null)
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        raw = stored as Record<string, JsonValue>
      }
    }
    return raw
  }

  async function writeSetting(key: string, value: string | number | boolean): Promise<void> {
    if (hasSettings()) {
      await orca.settings.set(key, value)
      return
    }
    const existing = await readAllSettings()
    await orca.storage.set(SETTINGS_FALLBACK_KEY, toJson({ ...existing, [key]: value }))
  }

  async function readBridgeServerConfig(): Promise<{
    enabled: boolean
    bind: string
    port: number
    token: string
  }> {
    const s = await readAllSettings()
    const envEnabled = process.env.ANGEL_MOBILEBRIDGE_BRIDGE_ENABLED
    const enabled =
      envEnabled === '1' || envEnabled === 'true'
        ? true
        : envEnabled === '0' || envEnabled === 'false'
          ? false
          : Boolean(s['bridge.server.enabled'])
    const bind =
      process.env.ANGEL_MOBILEBRIDGE_BRIDGE_BIND ||
      (typeof s['bridge.server.bind'] === 'string' && s['bridge.server.bind'].trim()) ||
      '0.0.0.0'
    const envPort = Number(process.env.ANGEL_MOBILEBRIDGE_BRIDGE_PORT)
    const rawPort = Number.isFinite(envPort) && envPort >= 0 ? envPort : Number(s['bridge.server.port'])
    const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : DEFAULT_BRIDGE_PORT
    const token =
      process.env.ANGEL_MOBILEBRIDGE_BRIDGE_TOKEN ??
      (typeof s['bridge.server.token'] === 'string' ? s['bridge.server.token'].trim() : '')
    return { enabled, bind, port, token }
  }

  async function readRemoteSettings(): Promise<RemoteSettings> {
    const s = await readAllSettings()
    const envPort = Number(process.env.ANGEL_MOBILEBRIDGE_REMOTE_BRIDGE_PORT)
    const rawPort = Number.isFinite(envPort) && envPort > 0 ? envPort : Number(s['remote.bridgePort'])
    const bridgePort = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : DEFAULT_BRIDGE_PORT
    const bridgeToken =
      process.env.ANGEL_MOBILEBRIDGE_REMOTE_BRIDGE_TOKEN ??
      (typeof s['remote.bridgeToken'] === 'string' ? s['remote.bridgeToken'].trim() : '')
    const envSshFallback = process.env.ANGEL_MOBILEBRIDGE_SSH_FALLBACK
    const sshFallback =
      envSshFallback === '0' || envSshFallback === 'false'
        ? false
        : envSshFallback === '1' || envSshFallback === 'true'
          ? true
          : s['remote.sshFallback'] === true
    const sshUser =
      process.env.ANGEL_MOBILEBRIDGE_SSH_USER ??
      (typeof s['remote.sshUser'] === 'string' ? s['remote.sshUser'].trim() : '')
    const hosts =
      process.env.ANGEL_MOBILEBRIDGE_REMOTE_HOSTS ??
      (typeof s['remote.hosts'] === 'string' ? s['remote.hosts'] : '')
    return { bridgePort, bridgeToken, sshFallback, sshUser, hosts }
  }

  let bridgeHandle: BridgeServerHandle | null = null
  let bridgeSignature = ''
  let bridgeError: string | undefined
  let bridgeChain: Promise<void> = Promise.resolve()

  function syncBridgeServer(): Promise<void> {
    bridgeChain = bridgeChain
      .then(async () => {
        const cfg = await readBridgeServerConfig()
        const sig = JSON.stringify(cfg)
        if (!cfg.enabled) {
          bridgeSignature = ''
          bridgeError = undefined
          if (bridgeHandle) {
            const old = bridgeHandle
            bridgeHandle = null
            await old.close().catch(() => undefined)
            orca.log('bridge server stopped')
          }
          return
        }
        if (bridgeHandle && bridgeSignature === sig) return
        if (bridgeHandle) {
          const old = bridgeHandle
          bridgeHandle = null
          await old.close().catch(() => undefined)
        }
        bridgeSignature = sig
        bridgeError = undefined
        try {
          bridgeHandle = await startBridgeServer({
            bind: cfg.bind,
            port: cfg.port,
            token: cfg.token,
            log: (msg) => orca.log(msg)
          })
        } catch (e) {
          bridgeError = (e as Error).message
          orca.log(`bridge server failed: ${bridgeError}`)
        }
      })
      .catch((e) => orca.log(`syncBridgeServer: ${(e as Error).message}`))
    return bridgeChain
  }

  const remoteManager = new RemoteManager(readRemoteSettings)
  let localPreviewHandle: BridgeServerHandle | null = null
  let localPreviewToken = ''
  let localPreviewStarting: Promise<BridgeServerHandle> | null = null
  async function ensureLocalPreviewBackend(): Promise<RemoteBackend> {
    if (!localPreviewHandle) {
      if (!localPreviewStarting) {
        const token = randomBytes(24).toString('base64url')
        localPreviewStarting = startBridgeServer({
          bind: '127.0.0.1',
          port: 0,
          token,
          log: (msg) => orca.log(msg)
        })
          .then((h) => {
            localPreviewToken = token
            localPreviewHandle = h
            return h
          })
          .finally(() => {
            localPreviewStarting = null
          })
      }
      await localPreviewStarting
    }
    return new BridgeClient(`http://127.0.0.1:${localPreviewHandle!.port}`, localPreviewToken, 'Local Mac')
  }

  let lastPreview: { workspace: WorkspaceInfo; dest: Destination } | null = null
  let lastDeviceHostWorkspace: WorkspaceInfo | null = null
  let warmedPreviewRunId = ''
  let renewingPreview: Promise<void> | null = null
  const previewPump = new PreviewStreamPump({
    onChunk: (panelId, chunk) => {
      orca.panels.post('preview.chunk', toJson(chunk), { panel: panelId })
    },
    onState: (panelId, state) => {
      orca.panels.post('preview.changed', toJson(state), { panel: panelId })
    },
    onExpired: () => {
      if (renewingPreview || !lastPreview) return
      const { workspace, dest } = lastPreview
      renewingPreview = openHostPreview(workspace, dest, undefined, false)
        .then(() => undefined)
        .catch(() => {
          orca.panels.post('preview.changed', toJson(previewPump.state()))
        })
        .finally(() => {
          renewingPreview = null
        })
    }
  })

  if (hasSettings()) {
    const sub = orca.settings.onDidChange(({ key }) => {
      if (key.startsWith('bridge.server.')) {
        void syncBridgeServer().then(() => publish())
      } else if (key.startsWith('remote.')) {
        void remoteManager.invalidate().then(() => {
          if (focused?.environment) return reloadFocusedRemote()
          return publish()
        })
      }
    })
    cleanups.add(() => sub.dispose())
  }
  cleanups.add(async () => {
    previewPump.close()
    if (localPreviewHandle) {
      const oldLocal = localPreviewHandle
      localPreviewHandle = null
      await oldLocal.close().catch(() => undefined)
    }
    if (bridgeHandle) {
      const old = bridgeHandle
      bridgeHandle = null
      await old.close().catch(() => undefined)
    }
    await remoteManager.invalidate()
  })

  async function enableBridgeServer(opts: { token?: string; port?: number; bind?: string } = {}): Promise<string> {
    const current = await readBridgeServerConfig()
    const token = opts.token?.trim() || current.token || randomBytes(24).toString('base64url')
    const port = opts.port && opts.port > 0 ? opts.port : current.port || DEFAULT_BRIDGE_PORT
    const bind = opts.bind?.trim() || current.bind || '0.0.0.0'
    await writeSetting('bridge.server.bind', bind)
    await writeSetting('bridge.server.port', port)
    await writeSetting('bridge.server.token', token)
    await writeSetting('bridge.server.enabled', true)
    await syncBridgeServer()
    if (bridgeError) throw new Error(bridgeError)
    return `Remote Bridge Server listening on ${bridgeHandle?.address ?? `http://${bind}:${port}`}\nToken: ${token}\nPaste this token into Angel MobileBridge's Remote Bridge Token setting on your desktop Orca.`
  }

  async function disableBridgeServer(): Promise<string> {
    await writeSetting('bridge.server.enabled', false)
    await syncBridgeServer()
    return 'Remote Bridge Server disabled.'
  }

  async function bridgeStatusText(showToken = false): Promise<string> {
    const cfg = await readBridgeServerConfig()
    if (!cfg.enabled) return 'Remote Bridge Server is disabled. Run `mobilebridge bridge enable` or enable it in Angel MobileBridge settings.'
    if (bridgeError) return `Remote Bridge Server error: ${bridgeError}`
    if (!bridgeHandle) return 'Remote Bridge Server is starting…'
    const tokenPreview = cfg.token
      ? showToken
        ? cfg.token
        : `${cfg.token.slice(0, 6)}…${cfg.token.slice(-4)}`
      : '(missing)'
    return `Remote Bridge Server listening on ${bridgeHandle.address}\nToken: ${tokenPreview}`
  }

  // ── Per-workspace storage & helpers ─────────────────────────────────────────────────────────

  const keyOf = (ws: Pick<WorkspaceInfo, 'path' | 'environment'>) => workspaceKey(ws)
  const configKey = (key: string) => `config:${key}`
  const fileFor = async (key: string, kind: 'status' | 'build' | 'out') =>
    join(await workDir(), `${kind}-${createHash('sha1').update(key).digest('hex').slice(0, 12)}.${kind === 'status' ? 'txt' : 'log'}`)
  const buildTimeKey = (key: string) => `buildMs:${key}`
  /** The device the latest run of the platform used, isolated per host (local vs paired environment). */
  const lastDestinationKey = (platform: Platform, envId?: string) =>
    envId ? `lastDestination:${envId}:${platform}` : `lastDestination:${platform}`

  async function lastDestination(platform: Platform, envId?: string): Promise<Destination | undefined> {
    const stored = (await orca.storage.get(lastDestinationKey(platform, envId)).catch(() => null)) as Destination | null
    if (!stored) return undefined
    return platform === 'flutter' || stored.platform === platform ? stored : undefined
  }

  async function readConfig(key: string): Promise<WorkspaceConfig> {
    const stored = await orca.storage.get(configKey(key))
    return { ...DEFAULT_CONFIG, ...((stored as WorkspaceConfig | null) ?? {}) }
  }

  async function writeConfig(key: string, patch: Partial<WorkspaceConfig>): Promise<WorkspaceConfig> {
    const next = { ...(await readConfig(key)), ...patch }
    // Storage takes JSON only: drop the keys a patch cleared with `undefined`.
    const json = JSON.parse(JSON.stringify(next)) as WorkspaceConfig
    await orca.storage.set(configKey(key), json)
    return json
  }

  /** Finds a run key from a caller-provided key or workspace path. */
  function resolveRunKey(keyOrPath?: string): string | undefined {
    if (!keyOrPath) return focused ? keyOf(focused) : undefined
    if (runs.has(keyOrPath) || runWorkspaces.has(keyOrPath)) return keyOrPath
    const prefixed = keyOrPath.startsWith('env:') ? keyOrPath : `env:${keyOrPath}`
    if (runs.has(prefixed) || runWorkspaces.has(prefixed)) return prefixed
    for (const [k, ws] of runWorkspaces) {
      if (ws.path === keyOrPath) return k
    }
    return keyOrPath
  }

  const botTargetKey = (home: WorkspaceInfo) => `botTarget:${keyOf(home)}`

  async function readLocalBotHints(
    homePath: string
  ): Promise<{ specialty?: string; skillProjectIds?: string[]; boundProjectId?: string }> {
    const out: { specialty?: string; skillProjectIds?: string[]; boundProjectId?: string } = {}
    try {
      const raw = JSON.parse(await readFile(join(homePath, 'bot.json'), 'utf8')) as {
        skillProjects?: unknown
        projectId?: unknown
      }
      if (Array.isArray(raw.skillProjects)) {
        const ids = raw.skillProjects.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        if (ids.length) out.skillProjectIds = ids
      }
      if (typeof raw.projectId === 'string' && raw.projectId.trim()) {
        out.boundProjectId = raw.projectId.trim()
      }
    } catch {
      // bot.json may not exist yet or be unreadable.
    }
    try {
      const soul = (await readFile(join(homePath, 'SOUL.md'), 'utf8')).slice(0, 1200)
      const para = soul
        .split(/\r?\n\s*\r?\n/)
        .map((p) =>
          p
            .split(/\r?\n/)
            .filter((line) => !/^\s*#+/.test(line))
            .join(' ')
            .trim()
        )
        .find((p) => p.length > 0)
      if (para) out.specialty = para.slice(0, 400)
    } catch {
      // SOUL.md is optional.
    }
    return out
  }

  function botOptionToWorkspace(home: WorkspaceInfo, opt: BotWorkspaceOption): WorkspaceInfo {
    return {
      id: opt.id,
      name: opt.name,
      branch: opt.branch,
      path: opt.path,
      ...(home.environment ? { environment: home.environment } : {}),
      ...(home.botHome ? { botHome: home.botHome } : {})
    }
  }

  async function loadBotOptions(home: WorkspaceInfo): Promise<BotWorkspaceOption[]> {
    const botHome = home.botHome!
    const extraCandidates: RawBotTargetCandidate[] = []
    if (!home.environment) {
      const listed = await orca.host.call('workspace.list').catch(() => ({ workspaces: [] }))
      for (const w of listed.workspaces) {
        if (w.hostId && w.hostId !== 'local') continue
        if (!w.path || w.id.startsWith('folder:')) continue
        extraCandidates.push({
          id: w.id,
          name: w.name,
          branch: w.branch ?? '',
          path: w.path,
          ...(w.project ? { repo: w.project } : {}),
          ...(w.projectId ? { repoId: w.projectId } : {})
        })
      }
    }
    const localHints = !home.environment ? await readLocalBotHints(home.path) : undefined
    return listBotTargetOptions({
      botWorkspaceId: botHome.workspaceId,
      botName: botHome.name,
      ...(home.environment ? { env: home.environment } : {}),
      extraCandidates,
      ...(localHints ? { localHints } : {})
    })
  }

  async function resolveBotFocus(home: WorkspaceInfo): Promise<WorkspaceInfo> {
    const options = await loadBotOptions(home).catch(() => [] as BotWorkspaceOption[])
    const saved = (await orca.storage.get(botTargetKey(home)).catch(() => null)) as {
      path?: string
      id?: string
    } | null
    let chosen: BotWorkspaceOption | undefined
    if (saved?.path || saved?.id) {
      chosen =
        options.find((o) => saved.path && o.path === saved.path) ??
        options.find((o) => saved.id && o.id === saved.id)
    }
    if (!chosen && focusedBot?.home.id === home.id && focusedBot.bound) {
      chosen = options.find((o) => o.path === focusedBot!.bound!.path)
    }
    if (!chosen) {
      chosen = options.find((o) => o.botOwned) ?? options.find((o) => o.recommended)
    }
    const bound = chosen ? botOptionToWorkspace(home, chosen) : null
    focusedBot = { home, options, bound }
    return bound ?? home
  }

  /** Maps Orca's focused-workspace context to the workspace (local or paired remote environment). */
  async function resolveWorkspace(context: Context): Promise<WorkspaceInfo | null> {
    if (!context?.workspaceId) return null
    const { workspaces } = await orca.host.call('workspace.list')
    const row =
      workspaces.find((w) => w.id === context.workspaceId) ??
      workspaces.find((w) => context.workspaceId!.endsWith(w.id) || w.id.endsWith(context.workspaceId!))
    if (row && (!row.hostId || row.hostId === 'local')) {
      const name = context.displayName || row.name
      const bot = isBotFolderWorkspace(row.id, row.path)
      return {
        id: context.workspaceId,
        desktopId: row.id,
        name,
        branch: context.branch,
        path: row.path,
        ...(bot ? { botHome: { workspaceId: row.id, name, homePath: row.path } } : {})
      }
    }
    const remote = await findRemoteWorkspace(context.workspaceId, context.displayName, context.branch).catch((e) => {
      orca.log(`findRemoteWorkspace: ${(e as Error).message}`)
      return null
    })
    if (!remote) {
      orca.log(`workspace ${context.workspaceId} not found in workspace.list or paired environments`)
      return null
    }
    return { ...remote, desktopId: row?.id ?? context.workspaceId }
  }

  /** Switches local Orca Desktop's sidebar to `workspace` (local or paired remote host). */
  async function openWorkspaceInDesktop(workspace: WorkspaceInfo): Promise<boolean> {
    if (!canNavigate()) return false
    const candidates: string[] = []
    const addCandidate = (id?: string) => {
      if (id && !candidates.includes(id)) candidates.push(id)
    }
    let diag = ''
    try {
      const { workspaces } = await orca.host.call('workspace.list')
      const isRemote = Boolean(workspace.environment)
      const hit =
        workspaces.find((w) => Boolean(workspace.desktopId) && w.id === workspace.desktopId) ??
        workspaces.find((w) => {
          const rowRemote = Boolean(w.hostId && w.hostId !== 'local')
          if (rowRemote !== isRemote) return false
          return (
            w.id === workspace.id ||
            w.id.endsWith(workspace.id) ||
            workspace.id.endsWith(w.id) ||
            w.path === workspace.path
          )
        }) ??
        workspaces.find((w) => w.id === workspace.id || w.id.endsWith(workspace.id) || workspace.id.endsWith(w.id))
      if (hit) addCandidate(hit.id)
      else if (isRemote) {
        const remotes = workspaces.filter((w) => w.hostId && w.hostId !== 'local').map((w) => `${w.hostId}:${w.id}`)
        diag = remotes.length ? ` (remote rows: ${remotes.slice(0, 4).join(', ')})` : ' (no remote rows in workspace.list)'
      }
    } catch {
      // Fall through to direct candidate ids.
    }
    addCandidate(workspace.desktopId)
    addCandidate(workspace.id)
    if (workspace.environment) {
      addCandidate(`runtime:${workspace.environment.id}::${workspace.id}`)
    }
    let lastErr: string | undefined
    for (const workspaceId of candidates) {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        return true
      } catch (e) {
        lastErr = (e as Error).message
      }
    }
    if (workspace.environment) {
      if (lastErr) orca.log(`workspace.open(${workspace.name}): ${lastErr}${diag}`)
      await activateRemoteWorkspace(workspace.environment.id, workspace.id).catch(() => undefined)
    }
    return false
  }

  const canNavigate = () => orca.grantedCapabilities.includes('workspace:write')
  const RECENT_MS = 15 * 60_000

  /** Runs outside the focused worktree worth showing: in progress, running, or a failure or crash
   *  from the last few minutes. */
  function otherRuns(): OtherRun[] {
    const now = Date.now()
    const focusedKey = focused ? keyOf(focused) : undefined
    const out: OtherRun[] = []
    for (const [key, run] of runs) {
      const workspace = runWorkspaces.get(key)
      if (!workspace || key === focusedKey) continue
      const recentBadEnd = (run.phase === 'failed' || run.phase === 'crashed') && now - (run.finishedAt ?? 0) < RECENT_MS
      if (isActive(run.phase) || run.phase === 'running' || recentBadEnd) out.push({ workspace, run })
    }
    return out.sort((a, b) => (b.run.startedAt ?? 0) - (a.run.startedAt ?? 0))
  }

  const CONFIGURED_ENVS_KEY = 'remote.configuredEnvs'
  const DISMISSED_ENVS_KEY = 'remote.dismissedEnvs'

  async function readStringList(storageKey: string): Promise<string[]> {
    const raw = await orca.storage.get(storageKey).catch(() => null)
    if (!Array.isArray(raw)) return []
    return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
  }

  async function markEnvConfigured(envId: string): Promise<void> {
    const configured = new Set(await readStringList(CONFIGURED_ENVS_KEY))
    configured.add(envId)
    await orca.storage.set(CONFIGURED_ENVS_KEY, toJson([...configured]))
    const dismissed = (await readStringList(DISMISSED_ENVS_KEY)).filter((id) => id !== envId)
    await orca.storage.set(DISMISSED_ENVS_KEY, toJson(dismissed))
  }

  async function markEnvDismissed(envId: string): Promise<void> {
    const dismissed = new Set(await readStringList(DISMISSED_ENVS_KEY))
    dismissed.add(envId)
    await orca.storage.set(DISMISSED_ENVS_KEY, toJson([...dismissed]))
  }

  function localLanUrls(bind: string, port: number): string[] {
    if (bind === '127.0.0.1' || bind === 'localhost' || bind === '::1') {
      return [`http://127.0.0.1:${port}`]
    }
    const ifaces = networkInterfaces()
    const prioritized: { name: string; addr: string }[] = []
    for (const [name, list] of Object.entries(ifaces)) {
      for (const info of list ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue
        if (info.address.startsWith('169.254.')) continue
        prioritized.push({ name, addr: info.address })
      }
    }
    prioritized.sort((a, b) => {
      const rank = (n: string) => (n === 'en0' ? 0 : n.startsWith('en') ? 1 : n.startsWith('utun') ? 2 : 3)
      return rank(a.name) - rank(b.name)
    })
    const seen = new Set<string>()
    const urls: string[] = []
    for (const item of prioritized) {
      if (seen.has(item.addr)) continue
      seen.add(item.addr)
      urls.push(`http://${item.addr}:${port}`)
    }
    return urls.length ? urls : [`http://127.0.0.1:${port}`]
  }

  async function bridgeServerStatus(): Promise<BridgeServerStatus> {
    const cfg = await readBridgeServerConfig()
    const activePort = bridgeHandle?.port ?? cfg.port
    return {
      enabled: cfg.enabled,
      listening: Boolean(bridgeHandle),
      bind: cfg.bind,
      port: activePort,
      ...(bridgeHandle?.address ? { address: bridgeHandle.address } : {}),
      lanUrls: localLanUrls(cfg.bind, activePort),
      ...(cfg.token ? { token: cfg.token } : {}),
      ...(bridgeError ? { error: bridgeError } : {})
    }
  }

  async function pairedHostsInfo(force = false): Promise<PairedHostInfo[]> {
    const envs = await listEnvironments(force).catch(() => [])
    if (!envs.length) return []
    const [settings, configuredList, dismissedList] = await Promise.all([
      readRemoteSettings(),
      readStringList(CONFIGURED_ENVS_KEY),
      readStringList(DISMISSED_ENVS_KEY)
    ])
    const overrides = parseHostOverrides(settings.hosts)
    const configuredSet = new Set(configuredList)
    const dismissedSet = new Set(dismissedList)
    return envs.map((env) => {
      const ov = overrides[env.id] ?? overrides[env.name] ?? (env.host ? overrides[env.host] : undefined)
      const configured =
        configuredSet.has(env.id) ||
        Boolean(ov?.bridgeToken || ov?.bridgeUrl || ov?.sshTarget) ||
        Boolean(remoteManager.transportOf(env.id))
      const dismissed = !configured && dismissedSet.has(env.id)
      const relay = isRelayHost(env.host || env.name)
      return {
        id: env.id,
        name: env.name,
        ...(env.host ? { host: env.host } : {}),
        configured,
        dismissed,
        ...(relay ? { isRelay: true } : {})
      }
    })
  }

  async function state(): Promise<MobileBridgeState> {
    const [bridgeServer, pairedHosts] = await Promise.all([bridgeServerStatus(), pairedHostsInfo()])
    if (!focused) {
      return toJson({
        workspace: null,
        projects: [],
        config: DEFAULT_CONFIG,
        run: { phase: 'idle' as const },
        otherRuns: otherRuns(),
        canNavigate: canNavigate(),
        bridgeServer,
        pairedHosts
      })
    }
    const key = keyOf(focused)
    let config = await readConfig(key)
    if (!config.project || !focusedProjects.some((p) => p.path === config.project)) {
      if (focusedProjects[0]) config = await switchProject(key, focusedProjects[0], focusedProjects)
    }
    return toJson({
      workspace: focused,
      projects: focusedProjects,
      config,
      run: runs.get(key) ?? { phase: 'idle' },
      otherRuns: otherRuns(),
      canNavigate: canNavigate(),
      ...(focusedTransport ? { transport: focusedTransport } : {}),
      ...(focusedRemoteError ? { remoteError: focusedRemoteError } : {}),
      bridgeServer,
      pairedHosts,
      ...(focusedBot?.home.botHome
        ? {
            botContext: {
              workspaceId: focusedBot.home.botHome.workspaceId,
              name: focusedBot.home.botHome.name,
              ...(focusedBot.bound ? { targetPath: focusedBot.bound.path } : {}),
              options: focusedBot.options
            }
          }
        : {})
    })
  }

  let lastState: MobileBridgeState | null = null

  async function publish(): Promise<MobileBridgeState> {
    const s = await state()
    lastState = s
    orca.panels.post('state.changed', s)
    await updateStatusBar(s).catch((e) => orca.log(`statusBar.update: ${(e as Error).message}`))
    animateStatusBar(s)
    return s
  }

  /** Spins the status bar item while any workspace builds. */
  function animateStatusBar(_s: MobileBridgeState): void {
    const active = [...runs.values()].some((r) => isActive(r.phase))
    if (active && !spinTimer) {
      spinTimer = every(SPIN_MS, () => {
        if (spinBackoff > 0) return void spinBackoff--
        spinFrame = (spinFrame + 1) % SPINNER.length
        if (lastState) {
          updateStatusBar(lastState).catch((e: Error & { code?: string }) => {
            spinBackoff = e.code === 'rate_limited' ? 8 : 0
          })
        }
      })
    } else if (!active && spinTimer) {
      cancel(spinTimer)
      spinTimer = undefined
    }
  }

  /** Orca refuses status bar text over 64 characters: shorten the end. */
  function fitStatusText(text: string): string {
    const MAX = 64
    if (text.length <= MAX) return text
    return `${text.slice(0, MAX - 1)}…`
  }

  async function updateStatusBar(s: MobileBridgeState): Promise<void> {
    const elsewhere = s.otherRuns.filter((o) => isActive(o.run.phase)).length
    const elsewhereText = elsewhere ? `${SPINNER[spinFrame]} ${tr(uiLocale, 'status.elsewhere', { count: elsewhere })}` : ''
    if (!s.workspace || s.projects.length === 0) {
      await orca.host.call(
        'statusBar.update',
        elsewhere
          ? {
              id: STATUS_ITEM,
              visible: true,
              text: fitStatusText(`${SPINNER[spinFrame]} ${tr(uiLocale, 'status.buildingElsewhere', { count: elsewhere })}`),
              icon: 'hammer',
              tone: 'accent',
              tooltip: s.otherRuns.map((o) => `${o.run.scheme} · ${o.workspace.name}`).join('\n')
            }
          : { id: STATUS_ITEM, visible: false }
      )
      return
    }
    const target = (s.config.destination?.name ?? tr(uiLocale, 'status.chooseDestination')).replace(/^.*?[’']s\s+/, '')
    const selectedProj = s.projects.find((p) => p.path === s.config.project) ?? s.projects[0]
    const scheme = s.config.scheme
      ? displayTarget(s.config.scheme, selectedProj)
      : selectedProj?.name ?? selectedProj?.label.split('/').pop()?.replace(/\.\w+$/, '')
    const hostSuffix = s.workspace.environment ? ` [${s.workspace.environment.name}]` : ''
    const run = s.run
    const labels: Partial<Record<RunPhase, string>> = {
      preparing: tr(uiLocale, 'phase.preparing'),
      building: tr(uiLocale, 'phase.building'),
      installing: tr(uiLocale, 'phase.installing'),
      launching: tr(uiLocale, 'phase.launching')
    }
    let item: {
      text: string
      icon: 'rocket' | 'hammer' | 'play' | 'error' | 'stop'
      tone: 'neutral' | 'accent' | 'success' | 'danger'
      tooltip: string
    }
    if (isActive(run.phase)) {
      item = {
        text: `${SPINNER[spinFrame]} ${labels[run.phase]} ${progressOf(run, Date.now())}% · ${target}`,
        icon: 'hammer',
        tone: 'accent',
        tooltip: tr(uiLocale, 'status.restartTip', { scheme: run.scheme ?? scheme ?? 'App', target, host: hostSuffix })
      }
    } else if (run.phase === 'running') {
      item = {
        text: `${run.scheme} · ${target}`,
        icon: 'play',
        tone: 'success',
        tooltip: tr(uiLocale, 'status.runningTip', { target, host: hostSuffix })
      }
    } else if (run.phase === 'failed') {
      item = {
        text: `${tr(uiLocale, 'phase.failed')} · ${target}`,
        icon: 'error',
        tone: 'danger',
        tooltip: tr(uiLocale, 'status.failedTip', { message: run.message ?? tr(uiLocale, 'alert.buildFailed'), host: hostSuffix })
      }
    } else if (run.phase === 'crashed') {
      item = {
        text: `${tr(uiLocale, 'phase.crashed')} · ${target}`,
        icon: 'error',
        tone: 'danger',
        tooltip: tr(uiLocale, 'status.crashedTip', {
          scheme: run.scheme ?? scheme ?? 'App',
          reason: run.crashTitle ?? tr(uiLocale, 'alert.seeCrashReport'),
          host: hostSuffix
        })
      }
    } else {
      item = {
        text: `${scheme ?? tr(uiLocale, 'btn.run')} · ${target}`,
        icon: 'rocket',
        tone: 'neutral',
        tooltip: tr(uiLocale, 'status.idleTip', { workspace: s.workspace.name, target, host: hostSuffix })
      }
    }
    if (elsewhereText) {
      item.text = `${item.text}  ·  ${elsewhereText}`
      item.tooltip = `${item.tooltip}\n${tr(uiLocale, 'status.also', {
        list: s.otherRuns.map((o) => `${o.run.scheme} · ${o.workspace.name}`).join(', ')
      })}`
    }
    await orca.host.call('statusBar.update', { id: STATUS_ITEM, visible: true, ...item, text: fitStatusText(item.text) })
  }

  // ── Host-aware operations (local vs remote) ─────────────────────────────────────────────────

  async function loadFocusedProjects(workspace: WorkspaceInfo | null): Promise<void> {
    if (!workspace) {
      focusedProjects = []
      focusedTransport = undefined
      focusedRemoteError = undefined
      return
    }
    const isUnboundBotHome = Boolean(workspace.botHome && workspace.path === workspace.botHome.homePath)
    if (!workspace.environment) {
      focusedTransport = 'local'
      focusedRemoteError = undefined
      focusedProjects = isUnboundBotHome ? [] : await findProjects(workspace.path)
      return
    }
    try {
      const backend = await remoteManager.resolve(workspace.environment)
      focusedTransport = backend.kind
      focusedRemoteError = undefined
      await markEnvConfigured(workspace.environment.id).catch(() => undefined)
      focusedProjects = isUnboundBotHome ? [] : await backend.findProjects(workspace.path)
    } catch (e) {
      focusedTransport = undefined
      focusedRemoteError = (e as Error).message
      focusedProjects = []
    }
  }

  async function reloadFocusedRemote(): Promise<MobileBridgeState> {
    if (focused?.environment) {
      await remoteManager.invalidate(focused.environment.id)
      if (focusedBot) {
        focused = await resolveBotFocus(focusedBot.home)
      }
      await loadFocusedProjects(focused)
    }
    return publish()
  }

  // Focus changes are serialized: the first workspace.changed and a panel's state.get arrive
  // together, and a second focus must not publish before the first has found the projects.
  let focusChain: Promise<void> = Promise.resolve()
  function focus(context: Context): Promise<void> {
    focusChain = focusChain.then(() => applyFocus(context)).catch((e) => orca.log(`focus: ${(e as Error).message}`))
    return focusChain
  }

  async function applyFocus(context: Context): Promise<void> {
    const raw = await resolveWorkspace(context).catch((e) => {
      orca.log(`resolveWorkspace: ${(e as Error).message}`)
      return null
    })
    let next = raw
    if (raw?.botHome) {
      next = await resolveBotFocus(raw)
    } else {
      focusedBot = null
    }
    const prevKey = focused ? keyOf(focused) : undefined
    const nextKey = next ? keyOf(next) : undefined
    if (nextKey !== prevKey || (next?.environment && focusedRemoteError)) {
      await loadFocusedProjects(next)
    }
    focused = next // name and branch may change while the key stays
    await publish()
  }

  async function ensureFocused(): Promise<WorkspaceInfo> {
    if (!focused) await focus(await orca.host.call('workspace.readContext'))
    if (!focused) throw Object.assign(new Error('No active workspace'), { code: 'action_failed' })
    return focused
  }

  async function schemesFor(
    workspace: WorkspaceInfo,
    project: string,
    refresh = false,
    projects: readonly ProjectRef[] = focusedProjects
  ): Promise<{ schemes: string[]; appSchemes: string[] }> {
    const cacheKey = `${workspace.environment?.id ?? 'local'}:${project}`
    if (!refresh && schemeCache.has(cacheKey)) return schemeCache.get(cacheKey)!
    const platform = platformOf(project, projects)
    const entry = workspace.environment
      ? await (await remoteManager.resolve(workspace.environment)).listTargets(platform, project)
      : await listTargets(platform, project)
    schemeCache.set(cacheKey, entry)
    return entry
  }

  async function configurationsFor(
    workspace: WorkspaceInfo,
    platform: Platform,
    project: string,
    target?: string
  ): Promise<string[]> {
    if (workspace.environment) {
      const backend = await remoteManager.resolve(workspace.environment)
      return backend.listConfigurations(platform, project, target)
    }
    return listConfigurations(platform, project, target)
  }

  async function devicesFor(workspace: WorkspaceInfo | null): Promise<{ devices: Device[]; error?: string }> {
    if (!workspace?.environment) return listDevices()
    try {
      const backend = await remoteManager.resolve(workspace.environment)
      return await backend.listDevices()
    } catch (e) {
      const remoteErr = (e as Error).message
      // Even before Bridge/SSH is configured, Orca's paired channel can show available emulators/simulators.
      const fallback = await listOrcaEmulatorDevices(workspace.environment.id).catch(() => [] as Device[])
      return { devices: fallback, error: remoteErr }
    }
  }

  function setRun(key: string, run: RunState): void {
    runs.set(key, toJson(run))
    if (!isActive(run.phase) && run.phase !== 'running') stopPolling(key)
    saveRuns()
    settleWaiters(key, run)
  }

  // Runs outlive the worker (a reinstall, a reload): keep them in storage to pick them up again.
  const RUNS_KEY = 'runs'
  let saving: Promise<unknown> = Promise.resolve()
  function saveRuns(): void {
    const entries = [...runs].flatMap(([key, run]) => {
      const workspace = runWorkspaces.get(key)
      if (!workspace) return []
      const { liveLog: _liveLog, ...persisted } = run
      return [{ path: key, run: persisted, workspace }]
    })
    saving = saving.then(() => orca.storage.set(RUNS_KEY, toJson(entries))).catch((e) => orca.log(`save runs: ${(e as Error).message}`))
  }

  function emitLiveLog(key: string, liveLog: string | undefined): void {
    if (!liveLog) return
    const cur = runs.get(key)
    if (!cur || !isActive(cur.phase) || cur.liveLog === liveLog) return
    runs.set(key, toJson({ ...cur, liveLog }))
    orca.panels.post('run.log', { key, liveLog })
  }

  async function readLocalLiveLog(run: RunState): Promise<string | undefined> {
    let raw = ''
    if (run.outPath) raw = await readFileTail(run.outPath, 24_576).catch(() => '')
    if (!raw && run.logPath) raw = await readFileTail(run.logPath, 24_576).catch(() => '')
    const formatted = formatLiveLog(raw)
    return formatted || undefined
  }

  async function hydrateRunIcon(key: string, workspace: WorkspaceInfo, platform?: Platform): Promise<void> {
    try {
      const projs = workspace.environment
        ? await (await remoteManager.resolve(workspace.environment)).findProjects(workspace.path)
        : await findProjects(workspace.path)
      const hit = (platform ? projs.find((p) => p.platform === platform && p.icon) : undefined) ?? projs.find((p) => p.icon)
      if (!hit?.icon) return
      const cur = runs.get(key)
      if (!cur || cur.appIcon === hit.icon) return
      setRun(key, { ...cur, appIcon: hit.icon })
      void publish()
    } catch {
      // Icon hydration is purely cosmetic; ignore remote/fs errors.
    }
  }

  /** Brings back the runs of an earlier worker: those still alive resume, the rest get their last phase. */
  async function restoreRuns(): Promise<void> {
    const stored = (await orca.storage.get(RUNS_KEY).catch(() => null)) as
      | { path: string; run: RunState; workspace: WorkspaceInfo }[]
      | null
    for (const { run: saved, workspace } of stored ?? []) {
      const key = keyOf(workspace)
      if (runs.has(key)) continue
      const project = saved.platform ? undefined : (await readConfig(key)).project
      const run: RunState = project ? { ...saved, platform: platformOf(project) } : saved
      runWorkspaces.set(key, workspace)
      const ongoing = isActive(run.phase) || run.phase === 'running'
      if (workspace.environment) {
        if (ongoing && run.pid && run.statusPath) {
          try {
            const backend = await remoteManager.resolve(workspace.environment)
            const poll = await backend.pollRun({ pid: run.pid, statusFile: run.statusPath, logPath: run.logPath })
            if (poll.alive) {
              runs.set(key, run)
              startRemotePolling(workspace, run.statusPath, backend)
              if (!run.appIcon) void hydrateRunIcon(key, workspace, run.platform)
              continue
            }
            const word = poll.rawStatus.split(':')[0] as RunPhase
            const ended = ['failed', 'exited', 'crashed', 'stopped'].includes(word) ? word : 'stopped'
            runs.set(key, { ...run, phase: ended, finishedAt: run.finishedAt ?? Date.now() })
            continue
          } catch {
            runs.set(key, { ...run, phase: 'stopped', finishedAt: run.finishedAt ?? Date.now() })
            continue
          }
        }
        runs.set(key, ongoing ? { ...run, phase: 'stopped', finishedAt: run.finishedAt ?? Date.now() } : run)
        continue
      }

      const statusFile = run.statusPath ?? (await fileFor(key, 'status'))
      if (ongoing && run.pid && isAlive(run.pid)) {
        runs.set(key, run)
        startPolling(workspace, statusFile)
        if (!run.appIcon) void hydrateRunIcon(key, workspace, run.platform)
        continue
      }
      if (ongoing) {
        const raw = (await readFile(statusFile, 'utf8').catch(() => '')).trim()
        const word = raw.split(':')[0] as RunPhase
        const ended = ['failed', 'exited', 'crashed', 'stopped'].includes(word) ? word : 'stopped'
        runs.set(key, { ...run, phase: ended, finishedAt: run.finishedAt ?? Date.now() })
      } else {
        runs.set(key, run)
      }
    }
    saveRuns()
  }

  function stopPolling(key: string): void {
    cancel(pollers.get(key))
    pollers.delete(key)
  }

  /** What the panel shows after a failed build: the errors and the end of the log. */
  async function failureDetails(logPath: string): Promise<Partial<RunState>> {
    const log = await readFile(logPath, 'utf8').catch(() => '')
    if (!log) return {}
    return { errors: extractBuildErrors(log), logTail: logTail(log) }
  }

  async function crashDetails(crashPath: string): Promise<Partial<RunState>> {
    try {
      const { title, summary } = summarizeCrashFile(crashPath, await readFile(crashPath, 'utf8'))
      return { crashPath, crashTitle: title, crashSummary: summary.slice(0, 12_000) }
    } catch (e) {
      orca.log(`crash report ${crashPath}: ${(e as Error).message}`)
      return { crashPath }
    }
  }

  async function applyPhaseUpdate(
    workspace: WorkspaceInfo,
    run: RunState,
    raw: string,
    extra: Partial<RunState>
  ): Promise<void> {
    const key = keyOf(workspace)
    const latest = runs.get(key)
    if (!latest || latest.pid !== run.pid || latest.phase === 'stopped') return
    const [word, ...rest] = raw.split(':')
    const phase = word as RunPhase
    const detail = rest.join(':') || undefined
    const now = Date.now()
    const finished = phase === 'failed' || phase === 'exited' || phase === 'stopped' || phase === 'crashed'
    if (run.phase === 'building' && phase !== 'building' && phase !== 'failed' && run.phaseStartedAt) {
      await orca.storage.set(buildTimeKey(key), now - run.phaseStartedAt)
    }
    setRun(key, {
      ...run,
      phase,
      message: phase === 'crashed' ? undefined : detail,
      phaseStartedAt: now,
      finishedAt: finished ? now : undefined,
      ...(isActive(phase) ? {} : { liveLog: undefined }),
      ...extra
    })
    if (phase === 'failed') {
      void notify(tr(uiLocale, 'notify.failed', { scheme: run.scheme ?? 'App', reason: detail ?? tr(uiLocale, 'phase.failed') }), workspace.name)
    } else if (phase === 'crashed') {
      void notify(
        tr(uiLocale, 'notify.crashed', { scheme: run.scheme ?? 'App', reason: extra.crashTitle ?? tr(uiLocale, 'alert.seeCrashReport') }),
        workspace.name
      )
    } else if (phase === 'launching' || phase === 'running') {
      if (phase === 'running') {
        void notify(tr(uiLocale, 'notify.running', { scheme: run.scheme ?? 'App', target: run.destinationName ?? '' }), workspace.name)
      }
      const runDestPlatform = runDestinationPlatform(run)
      if (
        run.destinationUdid &&
        run.destinationKind &&
        runDestPlatform
      ) {
        const dest: Destination = {
          platform: runDestPlatform,
          kind: run.destinationKind,
          udid: run.destinationUdid,
          name: run.destinationName ?? run.destinationUdid,
          ...(run.destinationOsFamily ? { osFamily: run.destinationOsFamily } : {})
        }
        if (supportsEmulatorPreview(dest)) {
          const runTag = `${key}:${run.pid ?? 0}`
          if (phase === 'launching') {
            warmedPreviewRunId = runTag
            void openHostPreview(workspace, dest, undefined, false).catch(() => undefined)
          } else if (warmedPreviewRunId === runTag && previewPump.state().active) {
            void openPluginPanel('preview').catch(() => undefined)
          } else {
            warmedPreviewRunId = runTag
            void openHostPreview(workspace, dest, undefined, true).then((res) => {
              if (!res.attached && res.message) orca.log(`preview attach: ${res.message}`)
            })
          }
        }
      }
    }
    await publish()
  }

  function startPolling(workspace: WorkspaceInfo, statusFile: string): void {
    const key = keyOf(workspace)
    stopPolling(key)
    let ticks = 0
    let last = ''
    const timer = every(POLL_MS, async () => {
      ticks++
      const run = runs.get(key)
      if (!run) return stopPolling(key)
      const raw = (await readFile(statusFile, 'utf8').catch(() => '')).trim()
      // A runner killed outside Angel MobileBridge (say SIGKILL) never writes its last phase.
      if (ticks % 3 === 0 && run.pid && !isAlive(run.pid) && raw === last) {
        if (isActive(run.phase) || run.phase === 'running') {
          setRun(key, { ...run, phase: 'stopped', finishedAt: Date.now() })
          await publish()
        }
        return
      }
      if (!raw || raw === last) {
        if (isActive(run.phase)) {
          emitLiveLog(key, await readLocalLiveLog(run))
        }
        return
      }
      last = raw
      const [word, ...rest] = raw.split(':')
      const phase = word as RunPhase
      const detail = rest.join(':') || undefined
      let extra: Partial<RunState> = {}
      if (isActive(phase)) {
        const liveLog = await readLocalLiveLog(run)
        if (liveLog) extra.liveLog = liveLog
      }
      if (phase === 'failed' && run.logPath) extra = await failureDetails(run.logPath)
      if (phase === 'crashed' && detail) extra = await crashDetails(detail)
      await applyPhaseUpdate(workspace, run, raw, extra)
    })
    pollers.set(key, timer)
  }

  function startRemotePolling(workspace: WorkspaceInfo, statusFile: string, initialBackend: RemoteBackend): void {
    const key = keyOf(workspace)
    stopPolling(key)
    let backend = initialBackend
    let ticks = 0
    let last = ''
    let busy = false
    let consecutiveErrors = 0

    const timer = every(POLL_MS, async () => {
      if (busy) return
      busy = true
      try {
        ticks++
        const run = runs.get(key)
        if (!run) {
          stopPolling(key)
          return
        }
        let poll
        try {
          poll = await backend.pollRun({
            pid: run.pid,
            statusFile,
            logPath: run.logPath,
            outPath: run.outPath,
            lastRaw: last,
            includeLog: isActive(run.phase)
          })
          consecutiveErrors = 0
        } catch (e) {
          consecutiveErrors++
          if (consecutiveErrors === 5 && workspace.environment) {
            orca.log(`remote poll error on ${workspace.environment.name}: ${(e as Error).message}`)
            backend = await remoteManager.resolve(workspace.environment, true).catch(() => backend)
          }
          return
        }

        const raw = poll.rawStatus.trim()
        if (ticks % 3 === 0 && run.pid && !poll.alive && raw === last) {
          if (isActive(run.phase) || run.phase === 'running') {
            setRun(key, { ...run, phase: 'stopped', finishedAt: Date.now(), liveLog: undefined })
            await publish()
          }
          return
        }
        if (!raw || raw === last) {
          if (isActive(run.phase) && poll.liveLog) emitLiveLog(key, poll.liveLog)
          return
        }
        last = raw
        const nextPhase = raw.split(':')[0] as RunPhase
        const extra: Partial<RunState> = {}
        if (isActive(nextPhase) && poll.liveLog) extra.liveLog = poll.liveLog
        if (poll.errors) extra.errors = poll.errors
        if (poll.logTail) extra.logTail = poll.logTail
        if (poll.crashPath) extra.crashPath = poll.crashPath
        if (poll.crashTitle) extra.crashTitle = poll.crashTitle
        if (poll.crashSummary) extra.crashSummary = poll.crashSummary
        await applyPhaseUpdate(workspace, run, raw, extra)
      } finally {
        busy = false
      }
    })
    pollers.set(key, timer)
  }

  async function notify(body: string, title: string): Promise<void> {
    await orca.host.call('notifications.show', { title: `Angel MobileBridge · ${title}`, body }).catch(() => undefined)
  }

  /** Ends a worktree's run (its whole process group) and closes the terminal that follows it. */
  async function endRun(key: string): Promise<void> {
    const run = runs.get(key)
    const workspace = runWorkspaces.get(key)
    if (run?.pid) {
      if (workspace?.environment) {
        const backend = await remoteManager.resolve(workspace.environment).catch(() => null)
        await backend?.stopRun(run.pid).catch(() => undefined)
      } else {
        stopProcessGroup(run.pid)
      }
    }
    if (run?.terminalId) {
      if (workspace?.environment) {
        await closeRemoteTerminal(workspace.environment.id, run.terminalId).catch(() => undefined)
      } else {
        await orca.host.call('terminal.close', { terminalId: run.terminalId }).catch(() => undefined)
      }
    }
  }

  /** A terminal in the run's worktree that follows its output; made again if it was closed. */
  async function showRunTerminal(key: string): Promise<boolean> {
    const run = runs.get(key)
    const workspace = runWorkspaces.get(key)
    if (!run?.outPath || !workspace) return false

    if (workspace.environment) {
      const envId = workspace.environment.id
      const open = run.terminalId
        ? await listRemoteTerminals(envId, workspace.id)
            .then((ids) => ids.includes(run.terminalId!))
            .catch(() => false)
        : false
      let terminalId = run.terminalId
      if (!open) {
        const cmd = `tail -n +1 -f ${shellQuote(run.outPath)}`
        terminalId = (await createRemoteTerminal(envId, workspace.id, `▶ ${run.scheme}`, cmd)).terminalId
        setRun(key, { ...run, terminalId })
      }
      return focusRemoteTerminal(envId, terminalId!)
    }

    const open = run.terminalId
      ? await orca.host
          .call('terminal.list', { workspaceId: workspace.id })
          .then((r) => r.terminals.some((t) => t.id === run.terminalId))
          .catch(() => false)
      : false
    let terminalId = run.terminalId
    if (!open) {
      terminalId = (
        await orca.host.call('terminal.create', {
          workspaceId: workspace.id,
          title: `▶ ${run.scheme}`,
          command: await followCommand(run.outPath, run.pid ?? 0)
        })
      ).terminalId
      setRun(key, { ...run, terminalId })
    }
    return (await orca.host.call('terminal.focus', { terminalId: terminalId! })).focused
  }

  type Overrides = { destination?: Device; scheme?: string; configuration?: string; platform?: Platform }

  /** Makes `project` the worktree's project; scheme, variant and destination start over when the
   *  platform changes. */
  async function switchProject(key: string, project: ProjectRef, projects: readonly ProjectRef[] = focusedProjects): Promise<WorkspaceConfig> {
    const current = await readConfig(key)
    const samePlatform = platformOf(current.project, projects) === project.platform && !!current.project
    return writeConfig(key, {
      project: project.path,
      scheme: undefined,
      ...(samePlatform ? {} : { configuration: DEFAULT_CONFIGURATION[project.platform], destination: undefined })
    })
  }

  /** The config a worktree runs with: its saved one, its first project, and the scheme and
   *  destination picked automatically when none is chosen; `overrides` are saved as well. */
  async function runConfig(workspace: WorkspaceInfo, projects: ProjectRef[], overrides: Overrides = {}): Promise<WorkspaceConfig> {
    const key = keyOf(workspace)
    let config = await readConfig(key)
    if (overrides.platform) {
      const wanted = projects.find((p) => p.platform === overrides.platform)
      const label = overrides.platform === 'ios' ? 'iOS' : overrides.platform === 'android' ? 'Android' : 'Flutter'
      if (!wanted) throw Object.assign(new Error(`No ${label} project in this worktree`), { code: 'action_failed' })
      if (platformOf(config.project, projects) !== overrides.platform) config = await switchProject(key, wanted, projects)
    }
    if (!config.project || !projects.some((p) => p.path === config.project)) {
      if (!projects[0]) throw Object.assign(new Error('No iOS, Android, or Flutter project found in this worktree'), { code: 'action_failed' })
      config = await switchProject(key, projects[0], projects)
    }
    const selectedProject = projects.find((p) => p.path === config.project)
    const platform = platformOf(config.project, projects)
    const patch: Partial<WorkspaceConfig> = {}
    if (overrides.scheme) patch.scheme = overrides.scheme
    if (overrides.configuration) patch.configuration = overrides.configuration
    if (overrides.destination) patch.destination = pickDestination(overrides.destination)
    if (Object.keys(patch).length) config = await writeConfig(key, patch)
    if (!config.scheme) {
      const scheme = defaultTarget(platform, config.project!, await schemesFor(workspace, config.project!, false, projects))
      if (!scheme) {
        const missingMsg =
          platform === 'flutter'
            ? 'No Dart entry point (lib/main.dart) found in this Flutter project'
            : platform === 'android'
              ? 'The Gradle build has no app module'
              : 'The project has no shared schemes'
        throw Object.assign(new Error(missingMsg), { code: 'action_failed' })
      }
      config = await writeConfig(key, { scheme })
    }
    // A variant or destination from the other platform (or another build) does not apply.
    const configurations = await configurationsFor(workspace, platform, config.project!, config.scheme)
    if (!configurations.includes(config.configuration)) {
      config = await writeConfig(key, {
        configuration: configurations.includes(DEFAULT_CONFIGURATION[platform]) ? DEFAULT_CONFIGURATION[platform] : configurations[0]!
      })
    }
    // A destination asked for now is used as is; otherwise the worktree's own one while it is
    // available, then the last device run on (on that host), then the first sensible one.
    if (!overrides.destination) {
      const { devices } = await devicesFor(workspace)
      const allowedFlutter = selectedProject?.flutterPlatforms ?? ['ios', 'android']
      const saved =
        platform === 'flutter'
          ? config.destination &&
            allowedFlutter.includes(config.destination.platform) &&
            (config.destination.osFamily ?? 'ios') !== 'tvos'
            ? config.destination
            : undefined
          : config.destination?.platform === platform
            ? config.destination
            : undefined
      const device = chooseDestination(
        platform,
        devices,
        workspace.name,
        saved,
        await lastDestination(platform, workspace.environment?.id),
        config.scheme,
        selectedProject?.flutterPlatforms
      )
      if (device) {
        if (
          device.udid !== saved?.udid ||
          device.name !== saved.name ||
          device.osFamily !== saved.osFamily ||
          device.platform !== saved.platform
        ) {
          config = await writeConfig(key, { destination: pickDestination(device) })
        }
      } else if (!saved) {
        throw Object.assign(
          new Error(
            platform === 'android'
              ? 'No Android emulators or phones (create an AVD in Android Studio)'
              : 'No simulators or devices available'
          ),
          { code: 'action_failed' }
        )
      }
    }
    return config
  }

  /** Builds and runs a worktree's app: the panel's Build & Run, the status bar and `mobilebridge run`. */
  async function launch(workspace: WorkspaceInfo, projects: ProjectRef[], overrides: Overrides = {}): Promise<RunState> {
    const key = keyOf(workspace)
    const config = await runConfig(workspace, projects, overrides)
    const dest = config.destination!
    const platform = platformOf(config.project, projects)
    await orca.storage.set(lastDestinationKey(platform, workspace.environment?.id), toJson(dest))
    if (platform === 'flutter') {
      await orca.storage.set(lastDestinationKey(dest.platform, workspace.environment?.id), toJson(dest))
    }
    const previous = runs.get(key)
    if (previous) settleWaiters(key, { ...previous, phase: 'stopped', message: 'A new run replaced it' })
    await endRun(key)

    const estimate = await orca.storage.get(buildTimeKey(key))
    const now = Date.now()
    const schemeTitle = displayTarget(config.scheme!, projects.find((p) => p.path === config.project))
    const hotReloadSupported = platform === 'flutter' && parseFlutterConfiguration(config.configuration).mode === 'debug'

    if (workspace.environment) {
      const backend = await remoteManager.resolve(workspace.environment)
      const started = await backend.startRun({
        workspaceId: workspace.id,
        workspacePath: workspace.path,
        platform,
        config: {
          project: config.project!,
          scheme: config.scheme!,
          configuration: config.configuration,
          destination: dest
        },
        // Live Emulator preview is attached from this local desktop Orca over the paired channel.
        openEmulator: false
      })
      let terminalId: string | undefined
      const remoteTermWsId = workspace.id.startsWith('repo:') ? workspace.botHome?.workspaceId : workspace.id
      if (remoteTermWsId) {
        try {
          terminalId = (
            await createRemoteTerminal(
              workspace.environment.id,
              remoteTermWsId,
              `▶ ${schemeTitle}`,
              started.followCommand
            )
          ).terminalId
        } catch (e) {
          orca.log(`remote terminal.create: ${(e as Error).message}`)
        }
      }
      const appIcon = projects.find((p) => p.path === config.project)?.icon
      runWorkspaces.set(key, workspace)
      setRun(key, {
        phase: 'preparing',
        startedAt: now,
        phaseStartedAt: now,
        estimatedBuildMs: typeof estimate === 'number' ? estimate : undefined,
        logPath: started.logFile,
        outPath: started.outFile,
        statusPath: started.statusFile,
        pid: started.pid,
        ...(terminalId ? { terminalId } : {}),
        scheme: schemeTitle,
        platform,
        ...(hotReloadSupported ? { hotReloadSupported: true } : {}),
        destinationName: dest.name,
        destinationUdid: dest.udid,
        destinationKind: dest.kind,
        destinationPlatform: dest.platform,
        ...(dest.osFamily ? { destinationOsFamily: dest.osFamily } : {}),
        ...(appIcon ? { appIcon } : {}),
        transport: backend.kind
      })
      startRemotePolling(workspace, started.statusFile, backend)
      // Stay on Angel MobileBridge during preparing/building/installing so live build logs and any
      // failure + Fix with AI stay visible; preview warms at `launching` and opens on `running`.
      return runs.get(key)!
    }

    const statusFile = await fileFor(key, 'status')
    const logFile = await fileFor(key, 'build')
    const outFile = await fileFor(key, 'out')
    await writeFile(statusFile, 'preparing\n', 'utf8')
    const pid = await startRun(
      {
        platform,
        config: {
          project: config.project!,
          scheme: config.scheme!,
          configuration: config.configuration,
          destination: dest
        },
        statusFile,
        logFile,
        worktreeId: workspace.id,
        openEmulator: false
      },
      outFile
    )
    // The terminal only follows the output: closing it does not touch the build.
    let terminalId: string | undefined
    const localTermWsId = workspace.id.startsWith('repo:') ? workspace.botHome?.workspaceId : workspace.id
    if (localTermWsId) {
      try {
        terminalId = (
          await orca.host.call('terminal.create', {
            workspaceId: localTermWsId,
            title: `▶ ${schemeTitle}`,
            command: await followCommand(outFile, pid)
          })
        ).terminalId
      } catch (e) {
        orca.log(`terminal.create: ${(e as Error).message}`)
      }
    }
    const localAppIcon = projects.find((p) => p.path === config.project)?.icon
    runWorkspaces.set(key, workspace)
    setRun(key, {
      phase: 'preparing',
      startedAt: now,
      phaseStartedAt: now,
      estimatedBuildMs: typeof estimate === 'number' ? estimate : undefined,
      logPath: logFile,
      outPath: outFile,
      statusPath: statusFile,
      pid,
      ...(terminalId ? { terminalId } : {}),
      scheme: schemeTitle,
      platform,
      ...(hotReloadSupported ? { hotReloadSupported: true } : {}),
      destinationName: dest.name,
      destinationUdid: dest.udid,
      destinationKind: dest.kind,
      destinationPlatform: dest.platform,
      ...(dest.osFamily ? { destinationOsFamily: dest.osFamily } : {}),
      ...(localAppIcon ? { appIcon: localAppIcon } : {}),
      transport: 'local'
    })
    startPolling(workspace, statusFile)
    return runs.get(key)!
  }

  async function runFocused(): Promise<MobileBridgeState> {
    const workspace = await ensureFocused()
    await launch(workspace, focusedProjects)
    return publish()
  }

  async function stopRun(keyOrPath?: string): Promise<MobileBridgeState> {
    const target = resolveRunKey(keyOrPath) ?? keyOf(await ensureFocused())
    const run = runs.get(target)
    const workspace = runWorkspaces.get(target)
    if (run?.pid) {
      if (workspace?.environment) {
        const backend = await remoteManager.resolve(workspace.environment).catch(() => null)
        await backend?.stopRun(run.pid).catch(() => undefined)
      } else {
        stopProcessGroup(run.pid)
      }
    }
    // Keep the terminal: it shows how the run ended.
    if (run && (isActive(run.phase) || run.phase === 'running')) {
      setRun(target, { ...run, phase: 'stopped', finishedAt: Date.now() })
    }
    return publish()
  }

  async function openHostPreview(
    workspace: WorkspaceInfo,
    dest: Destination,
    existingBackend?: RemoteBackend,
    openPanel = true
  ): Promise<{ attached: boolean; previewUrl?: string; message?: string }> {
    const env = workspace.environment
    const hostLabel = env?.name ?? 'Local Mac'
    const backend =
      existingBackend ??
      (env
        ? await remoteManager.resolve(env).catch(() => null)
        : await ensureLocalPreviewBackend().catch(() => null))
    if (backend?.preparePreview) {
      const prep = await backend.preparePreview({
        udid: dest.udid,
        workspaceId: workspace.id,
        name: dest.name,
        platform: dest.platform,
        ...(dest.osFamily ? { osFamily: dest.osFamily } : {})
      })
      if (!prep.attached && !prep.hasMjpeg && !prep.hasH264) {
        return {
          attached: false,
          message: prep.message || `Could not attach ${dest.name}`
        }
      }
      lastPreview = { workspace, dest }
      const nextState = previewPump.setTarget({
        previewUrl: prep.previewUrl,
        hasMjpeg: prep.hasMjpeg,
        ...(prep.hasH264 ? { hasH264: true } : {}),
        deviceName: dest.name,
        host: hostLabel,
        platform: dest.platform,
        ...(dest.osFamily ? { osFamily: dest.osFamily } : {}),
        ...(prep.orientation ? { orientation: prep.orientation } : {}),
        udid: dest.udid,
        workspaceId: workspace.id
      })
      orca.panels.post('preview.changed', nextState)
      if (openPanel) {
        // Open Angel MobileBridge's Device Preview panel directly inside Orca's right sidebar.
        const opened = await openPluginPanel('preview')
        if (!opened.opened && opened.message) {
          orca.log(`openPluginPanel(preview): ${opened.message}`)
        }
      }
      return {
        attached: true,
        previewUrl: prep.previewUrl,
        ...(prep.message ? { message: prep.message } : {})
      }
    }
    return attachEmulator({
      device: dest.udid,
      workspaceId: workspace.id,
      ...(env ? { envId: env.id } : {}),
      focus: openPanel
    })
  }

  let restoreRunsReady: Promise<void> = Promise.resolve()
  let autoAttachInFlight: Promise<void> | null = null
  async function autoAttachRunningPreview(): Promise<void> {
    await restoreRunsReady.catch(() => undefined)
    if (previewPump.state().active) return
    if (autoAttachInFlight) return autoAttachInFlight
    autoAttachInFlight = (async () => {
      for (const [otherKey, otherRun] of runs.entries()) {
        const otherDestPlatform = runDestinationPlatform(otherRun)
        if (
          (isActive(otherRun.phase) || otherRun.phase === 'running') &&
          otherRun.destinationUdid &&
          otherRun.destinationKind &&
          otherDestPlatform &&
          supportsEmulatorPreview({
            platform: otherDestPlatform,
            kind: otherRun.destinationKind,
            udid: otherRun.destinationUdid,
            name: otherRun.destinationName ?? otherRun.destinationUdid,
            osFamily: otherRun.destinationOsFamily
          })
        ) {
          const otherWs = runWorkspaces.get(otherKey)
          if (otherWs) {
            await openHostPreview(
              otherWs,
              {
                platform: otherDestPlatform,
                kind: otherRun.destinationKind,
                udid: otherRun.destinationUdid,
                name: otherRun.destinationName ?? otherRun.destinationUdid,
                ...(otherRun.destinationOsFamily ? { osFamily: otherRun.destinationOsFamily } : {})
              },
              undefined,
              false
            ).catch(() => undefined)
            break
          }
        }
      }
    })().finally(() => {
      autoAttachInFlight = null
    })
    return autoAttachInFlight
  }

  async function resolvePreviewWorkspaceForEnv(envId?: string): Promise<WorkspaceInfo | null> {
    if (!envId) return null
    if (envId === 'local') {
      const currentFocused = await ensureFocused().catch(() => null)
      if (currentFocused && !currentFocused.environment && !isSyntheticWorkspaceId(currentFocused.id)) {
        return currentFocused
      }
      if (lastPreview?.workspace && !lastPreview.workspace.environment && !isSyntheticWorkspaceId(lastPreview.workspace.id)) {
        return lastPreview.workspace
      }
      for (const ws of runWorkspaces.values()) {
        if (!ws.environment && !isSyntheticWorkspaceId(ws.id)) return ws
      }
      const listed = await orca.host.call('workspace.list').catch(() => ({ workspaces: [] }))
      const firstLocal = listed.workspaces[0]
      if (firstLocal) {
        return {
          id: firstLocal.id,
          name: firstLocal.name,
          branch: firstLocal.branch ?? '',
          path: firstLocal.path
        }
      }
      return { id: 'local:preview', path: '', name: 'Local Mac', branch: '' }
    }
    const currentFocused = await ensureFocused().catch(() => null)
    if (currentFocused?.environment?.id === envId && !isSyntheticWorkspaceId(currentFocused.id)) {
      return currentFocused
    }
    if (lastPreview?.workspace.environment?.id === envId && !isSyntheticWorkspaceId(lastPreview.workspace.id)) {
      return lastPreview.workspace
    }
    for (const ws of runWorkspaces.values()) {
      if (ws.environment?.id === envId && !isSyntheticWorkspaceId(ws.id)) return ws
    }
    const envs = await listEnvironments(false).catch(() => [])
    const matched = envs.find((e) => e.id === envId)
    if (!matched) return null
    const remoteWorktrees = await listEnvironmentWorktrees(matched, false).catch(() => [])
    if (remoteWorktrees[0]) return remoteWorktrees[0]
    return { id: `remote:${matched.id}`, path: '', name: matched.name, branch: '', environment: matched }
  }

  async function openPreview(
    udid?: string,
    runKey?: string,
    focusPanel = true,
    syncDestination = false,
    envId?: string
  ): Promise<{ attached: boolean; previewUrl?: string; message?: string; syncedDestination?: boolean }> {
    await restoreRunsReady.catch(() => undefined)
    let workspace: WorkspaceInfo | undefined = envId
      ? (await resolvePreviewWorkspaceForEnv(envId)) ?? undefined
      : undefined
    if (!workspace && !envId && !runKey && udid && lastPreview?.dest.udid === udid) {
      workspace = lastPreview.workspace
    }
    if (!workspace && runKey) {
      workspace = runWorkspaces.get(runKey)
    }
    if (!workspace && runKey && lastPreview && keyOf(lastPreview.workspace) === runKey) {
      workspace = lastPreview.workspace
    }
    if (!workspace && runKey && lastDeviceHostWorkspace && keyOf(lastDeviceHostWorkspace) === runKey) {
      workspace = lastDeviceHostWorkspace
    }
    if (!workspace && runKey) {
      const currentFocused = await ensureFocused()
      if (keyOf(currentFocused) === runKey) workspace = currentFocused
    }
    let key = workspace ? keyOf(workspace) : undefined
    let run = key ? runs.get(key) : undefined
    let config: WorkspaceConfig | undefined = key && workspace?.path ? await readConfig(key) : undefined
    let dest: Destination | undefined

    if (!workspace) {
      const focused = await ensureFocused()
      const focusedKey = keyOf(focused)
      const focusedCfg = await readConfig(focusedKey)
      const focusedRun = runs.get(focusedKey)
      if (focusedProjects.length > 0 || focusedCfg.destination || focusedRun?.destinationUdid || udid) {
        workspace = focused
        key = focusedKey
        run = focusedRun
        config = focusedCfg
      } else {
        // When focused on a non-mobile worktree, attach to an active simulator/emulator run in another worktree.
        for (const [otherKey, otherRun] of runs.entries()) {
          const otherDestPlatform = runDestinationPlatform(otherRun)
          if (
            (isActive(otherRun.phase) || otherRun.phase === 'running') &&
            otherRun.destinationUdid &&
            otherRun.destinationKind &&
            otherDestPlatform &&
            supportsEmulatorPreview({
              platform: otherDestPlatform,
              kind: otherRun.destinationKind,
              udid: otherRun.destinationUdid,
              name: otherRun.destinationName ?? otherRun.destinationUdid,
              osFamily: otherRun.destinationOsFamily
            })
          ) {
            const otherWs = runWorkspaces.get(otherKey)
            if (otherWs) {
              workspace = otherWs
              key = otherKey
              run = otherRun
              config = await readConfig(otherKey)
              break
            }
          }
        }
        if (!workspace) {
          workspace = focused
          key = focusedKey
          run = focusedRun
          config = focusedCfg
        }
      }
    }

    dest = config?.destination
    let pickedFromSwitcher: Device | undefined
    if (udid) {
      const { devices } = await devicesFor(workspace)
      const hit = devices.find((d) => d.udid === udid)
      if (hit) {
        pickedFromSwitcher = hit
        dest = pickDestination(hit)
      }
    }
    const fallbackDestPlatform = run ? runDestinationPlatform(run) : undefined
    if (!dest && run?.destinationUdid && fallbackDestPlatform && run.destinationKind) {
      dest = {
        platform: fallbackDestPlatform,
        kind: run.destinationKind,
        udid: run.destinationUdid,
        name: run.destinationName ?? run.destinationUdid,
        ...(run.destinationOsFamily ? { osFamily: run.destinationOsFamily } : {})
      }
    }
    if (!dest && !udid && !run && !workspace.environment && focusedProjects.length === 0) {
      return {
        attached: false,
        message: 'No active mobile project or running simulator to preview. Use Choose Simulator to pick one.'
      }
    }
    if (!dest) {
      const { devices } = await devicesFor(workspace)
      const selectedProj = focusedProjects.find((p) => p.path === config?.project) ?? focusedProjects[0]
      const platform = platformOf(config?.project, focusedProjects)
      const fallback = defaultDestination(platform, devices, workspace.name, config?.scheme, selectedProj?.flutterPlatforms)
      if (fallback) dest = pickDestination(fallback)
    }
    if (!dest) {
      return { attached: false, message: 'No simulator or Android device available to preview.' }
    }
    if (!supportsEmulatorPreview(dest)) {
      return {
        attached: false,
        message: 'Live screen preview is supported for iOS/tvOS simulators and Android emulators/phones. Physical iOS/tvOS devices stream console logs only.'
      }
    }
    const result = await openHostPreview(workspace, dest, undefined, focusPanel)
    let syncedDestination = false
    if (result.attached && syncDestination && pickedFromSwitcher && focused && focusedProjects.length > 0) {
      const focusedKey = keyOf(focused)
      const sameHost = (focused.environment?.id ?? 'local') === (workspace.environment?.id ?? 'local')
      if (sameHost && keyOf(workspace) === focusedKey) {
        const focusedCfg = await readConfig(focusedKey)
        const focusedProj = focusedProjects.find((p) => p.path === focusedCfg.project) ?? focusedProjects[0]
        const targetPlatform = platformOf(focusedCfg.project, focusedProjects)
        const flutterAllowed = focusedProj?.flutterPlatforms ?? ['ios', 'android']
        const platformMatches =
          targetPlatform === 'flutter'
            ? flutterAllowed.includes(pickedFromSwitcher.platform) && (pickedFromSwitcher.osFamily ?? 'ios') !== 'tvos'
            : pickedFromSwitcher.platform === targetPlatform
        const scheme = focusedCfg.scheme
        const macScheme = Boolean(scheme && /(?:macos|osx)/i.test(scheme))
        const familyMatches =
          targetPlatform !== 'ios' ||
          !scheme ||
          macScheme ||
          (pickedFromSwitcher.osFamily ?? 'ios') === inferAppleOsFamily(scheme)
        if (platformMatches && familyMatches) {
          const nextDest = pickDestination(pickedFromSwitcher)
          if (
            focusedCfg.destination?.udid !== nextDest.udid ||
            focusedCfg.destination?.name !== nextDest.name ||
            focusedCfg.destination?.osFamily !== nextDest.osFamily ||
            focusedCfg.destination?.platform !== nextDest.platform
          ) {
            await writeConfig(focusedKey, { destination: nextDest })
            await publish()
          }
          syncedDestination = true
        }
      }
    }
    return syncedDestination ? { ...result, syncedDestination: true } : result
  }

  // ── Commands ────────────────────────────────────────────────────────────────────────────────

  function registerCommand(id: string, handler: (args: unknown) => unknown): void {
    try {
      orca.commands.register(id, handler)
    } catch (e) {
      // Tolerate tests mounting the worker with a subset of manifest commands.
      orca.log(`command ${id}: ${(e as Error).message}`)
    }
  }

  registerCommand('mobilebridge.run', async () => {
    try {
      const s = await runFocused()
      return `Build & Run: ${s.config.scheme} → ${s.config.destination?.name}`
    } catch (e) {
      const message = (e as Error).message
      await notify(message, focused?.name ?? 'Angel MobileBridge')
      return message
    }
  })

  registerCommand('mobilebridge.stop', async () => {
    await stopRun()
    return 'Stopped'
  })

  registerCommand('mobilebridge.preview', async () => {
    try {
      const res = await openPreview()
      return res.attached ? 'Opened live Emulator preview' : res.message ?? 'Could not open preview'
    } catch (e) {
      const message = (e as Error).message
      await notify(message, focused?.name ?? 'Angel MobileBridge')
      return message
    }
  })

  registerCommand('mobilebridge.bridge.enable', async () => {
    try {
      const msg = await enableBridgeServer()
      await notify(tr(uiLocale, 'notify.bridgeRunning'), tr(uiLocale, 'bridge.title'))
      void publish()
      return msg
    } catch (e) {
      return `Failed to start Remote Bridge Server: ${(e as Error).message}`
    }
  })

  registerCommand('mobilebridge.bridge.status', () => bridgeStatusText(false))

  registerCommand('mobilebridge.cli.install', async () => {
    try {
      const dir = await workDir()
      const cli = join(dir, 'mobilebridge')
      const msg = await installCliSymlink(cli, dir)
      await notify(msg, 'Angel MobileBridge')
      return msg
    } catch (e) {
      const msg = (e as Error).message
      await notify(msg, 'Angel MobileBridge')
      return msg
    }
  })

  registerCommand('mobilebridge.cli.remove', async () => {
    try {
      const dir = await workDir()
      const msg = await removeCliSymlink(dir)
      await notify(msg, 'Angel MobileBridge')
      return msg
    } catch (e) {
      const msg = (e as Error).message
      await notify(msg, 'Angel MobileBridge')
      return msg
    }
  })

  // ── Events & panel handlers ─────────────────────────────────────────────────────────────────

  orca.events.on('workspace.changed', ({ context }) => focus(context))

  orca.panels.handle('i18n.get', async (input) => {
    const nextLocale = normalizeLocale(input?.locale)
    const changed = nextLocale !== uiLocale
    uiLocale = nextLocale
    if (changed && lastState) {
      void updateStatusBar(lastState).catch(() => undefined)
    }
    return toJson(catalogFor(nextLocale))
  })

  orca.panels.handle('state.get', async () => {
    if (!focused) await focus(await orca.host.call('workspace.readContext'))
    return state()
  })

  orca.panels.handle('schemes.list', async ({ refresh }) => {
    const s = await state()
    if (!s.workspace || !s.config.project) return { schemes: [], appSchemes: [], configurations: [] }
    const platform = platformOf(s.config.project, s.projects)
    try {
      const targets = await schemesFor(s.workspace, s.config.project, refresh)
      const target = s.config.scheme ?? defaultTarget(platform, s.config.project, targets)
      return { ...targets, configurations: await configurationsFor(s.workspace, platform, s.config.project, target) }
    } catch (e) {
      return { schemes: [], appSchemes: [], configurations: [], error: (e as Error).message }
    }
  })

  orca.panels.handle('devices.list', async () => {
    if (!focused) await focus(await orca.host.call('workspace.readContext')).catch(() => undefined)
    return devicesFor(focused)
  })

  orca.panels.handle('config.update', async (patch) => {
    const workspace = await ensureFocused()
    const key = keyOf(workspace)
    // `null` clears a field; a new project invalidates the scheme picked for the old one.
    const cleared = Object.fromEntries(
      Object.entries(patch).map(([k, v]) => [k, v === null ? undefined : v])
    ) as Partial<WorkspaceConfig>
    if (cleared.project !== undefined && !('scheme' in patch)) {
      const project = focusedProjects.find((p) => p.path === cleared.project)
      if (project) {
        await switchProject(key, project)
        delete cleared.project
      } else {
        cleared.scheme = undefined
      }
    }
    // Switching between iOS and tvOS targets automatically updates an incompatible saved destination.
    if (typeof cleared.scheme === 'string' && !('destination' in patch)) {
      const currentCfg = await readConfig(key)
      const projPath = cleared.project ?? currentCfg.project
      const platform = platformOf(projPath, focusedProjects)
      if (platform === 'ios') {
        const wantedFamily = inferAppleOsFamily(cleared.scheme)
        const curDest = currentCfg.destination
        const curFamily = curDest?.osFamily ?? 'ios'
        if (!curDest || curDest.platform !== 'ios' || curFamily !== wantedFamily) {
          const { devices } = await devicesFor(workspace).catch(() => ({ devices: [] as Device[] }))
          const picked = chooseDestination(
            'ios',
            devices,
            workspace.name,
            undefined,
            await lastDestination('ios', workspace.environment?.id),
            cleared.scheme
          )
          if (picked && (picked.osFamily ?? 'ios') === wantedFamily) {
            cleared.destination = pickDestination(picked)
          }
        }
      }
    }
    await writeConfig(key, cleared)
    return publish()
  })

  function buildAiFixPrompt(workspace: WorkspaceInfo, run: RunState, extraLog?: string): string {
    const scheme = run.scheme || workspace.name
    const target = run.destinationName || 'simulator'
    const hostSuffix = workspace.environment ? ` on remote host ${workspace.environment.name}` : ''
    if (run.phase === 'crashed') {
      const summary = (run.crashSummary || extraLog || '').trim().slice(0, 3_500)
      return [
        `${scheme} crashed after launching on ${target}${hostSuffix}.`,
        workspace.path ? `Workspace: ${workspace.path}${workspace.branch ? ` (${workspace.branch})` : ''}` : '',
        run.crashTitle ? `Crash: ${run.crashTitle}` : '',
        run.crashPath ? `Crash report: ${run.crashPath}` : '',
        summary ? `\nCrash summary:\n\`\`\`\n${summary}\n\`\`\`` : '',
        '\nPlease diagnose the crash and fix the root cause.'
      ]
        .filter(Boolean)
        .join('\n')
    }
    const errs = (run.errors ?? []).slice(0, 12)
    const tail = (run.logTail || extraLog || '').trim().slice(-3_500)
    return [
      `Angel MobileBridge build failed for ${scheme} (${target}${hostSuffix}).`,
      workspace.path ? `Workspace: ${workspace.path}${workspace.branch ? ` (${workspace.branch})` : ''}` : '',
      run.message ? `Status: ${run.message}` : '',
      run.logPath ? `Full build log: ${run.logPath}` : '',
      errs.length ? `\nExtracted errors:\n\`\`\`\n${errs.join('\n')}\n\`\`\`` : '',
      tail ? `\nBuild log tail:\n\`\`\`\n${tail}\n\`\`\`` : '',
      '\nPlease diagnose the root cause and fix the build error.'
    ]
      .filter(Boolean)
      .join('\n')
  }

  async function resolveRunTarget(keyOrPath?: string): Promise<{ workspace: WorkspaceInfo; key: string; run: RunState } | null> {
    if (keyOrPath) {
      const resolved = resolveRunKey(keyOrPath)
      if (!resolved) return null
      const workspace = runWorkspaces.get(resolved)
      const run = runs.get(resolved)
      if (!workspace || !run) return null
      return { workspace, key: resolved, run }
    }
    const workspace = await ensureFocused()
    const key = keyOf(workspace)
    const run = runs.get(key)
    if (!run) return null
    return { workspace, key, run }
  }

  orca.panels.handle('log.open', async ({ kind, key, path: targetPath }) => {
    const resolved = await resolveRunTarget(key ?? targetPath)
    if (!resolved) return { opened: false, error: 'No run log available' }
    const { workspace, run } = resolved
    const filePath = kind === 'crash' ? run.crashPath : run.logPath
    if (!filePath) return { opened: false, error: 'No log file found for this run' }
    let localPath = filePath
    if (workspace.environment) {
      const backend = await remoteManager.resolve(workspace.environment)
      const content = await backend.readFile(filePath, 2 * 1024 * 1024)
      const dir = join(await workDir(), 'remote-logs')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const hash = createHash('sha1').update(`${workspace.environment.id}:${filePath}`).digest('hex').slice(0, 10)
      localPath = join(dir, `${hash}-${basename(filePath)}`)
      await writeFile(localPath, content, 'utf8')
    }
    // Modern Console.app renders `.ips` crash reports well, but silently ignores temp `.log`
    // build logs outside ~/Library/Logs, so open build logs in the default text editor (`open -t`).
    if (process.platform === 'darwin') {
      if (kind === 'crash') {
        await exec('open', ['-a', 'Console', localPath])
          .catch(() => exec('open', ['-t', localPath]))
          .catch(() => exec('open', [localPath]))
      } else {
        await exec('open', ['-t', localPath]).catch(() => exec('open', [localPath]))
      }
    } else {
      await exec('xdg-open', [localPath])
    }
    return { opened: true, path: localPath }
  })

  orca.panels.handle('log.tail', async ({ key, path: targetPath, kind }) => {
    const resolved = await resolveRunTarget(key ?? targetPath)
    if (!resolved) return { ok: false, error: 'No active run found' }
    const { workspace, run } = resolved
    const filePath = kind === 'build' ? run.logPath || run.outPath : run.outPath || run.logPath
    if (!filePath) return { ok: false, error: 'No output file recorded for this run' }
    try {
      const raw = workspace.environment
        ? await (await remoteManager.resolve(workspace.environment)).readFile(filePath, 32_768)
        : await readFileTail(filePath, 32_768)
      return { ok: true, content: formatLiveLog(raw, 120, 9_000) }
    } catch (e) {
      return { ok: false, error: (e as Error).message }
    }
  })

  orca.panels.handle('bot.selectWorkspace', async (input) => {
    if (!focusedBot) {
      await ensureFocused().catch(() => undefined)
    }
    if (!focusedBot) return state()
    if (input?.refresh || focusedBot.options.length === 0) {
      focusedBot.options = await loadBotOptions(focusedBot.home).catch(() => focusedBot!.options)
    }
    if (input?.path || input?.id) {
      const opt =
        focusedBot.options.find((o) => input.path && o.path === input.path) ??
        focusedBot.options.find((o) => input.id && o.id === input.id)
      if (opt) {
        await orca.storage.set(botTargetKey(focusedBot.home), toJson({ path: opt.path, id: opt.id }))
        const nextBound = botOptionToWorkspace(focusedBot.home, opt)
        focusedBot.bound = nextBound
        focused = nextBound
        await loadFocusedProjects(nextBound)
      }
    }
    return publish()
  })

  orca.panels.handle('ai.fix', async ({ key, path: targetPath }) => {
    const resolved = await resolveRunTarget(key ?? targetPath)
    if (!resolved) return { sent: false, message: 'No failed or crashed run to send' }
    const { workspace, run } = resolved
    let extraLog: string | undefined
    if (run.phase === 'failed' && !run.logTail && run.logPath) {
      extraLog = workspace.environment
        ? await (await remoteManager.resolve(workspace.environment)).readFile(run.logPath, 24_576).catch(() => undefined)
        : await readFileTail(run.logPath, 24_576).catch(() => undefined)
    }
    const prompt = buildAiFixPrompt(workspace, run, extraLog ? formatLiveLog(extraLog, 90, 3_500) : undefined)
    const botHome =
      workspace.botHome ??
      (focusedBot?.bound && keyOf(focusedBot.bound) === resolved.key ? focusedBot.home.botHome : undefined)
    if (botHome) {
      const subject =
        run.phase === 'crashed'
          ? `${run.scheme || workspace.name} crashed on ${run.destinationName || 'simulator'}`
          : `Build failed: ${run.scheme || workspace.name} (${run.destinationName || 'simulator'})`
      const botRes = await sendPromptToBot({
        botName: botHome.name,
        ...(workspace.environment ? { envName: workspace.environment.name } : {}),
        subject,
        prompt
      })
      if (botRes.sent) {
        return { ...botRes, opened: false }
      }
    }
    const res = await sendPromptToWorktreeAgent({
      workspaceId: workspace.id,
      ...(workspace.environment ? { envId: workspace.environment.id } : {}),
      prompt
    })
    if (res.sent) {
      const opened = await openWorkspaceInDesktop(workspace)
      return { ...res, opened }
    }
    return res
  })

  orca.panels.handle('preview.open', async (input) =>
    openPreview(input?.udid, input?.key, input?.focusPanel ?? true, Boolean(input?.syncDestination), input?.envId)
  )
  orca.panels.handle('preview.devices', async (input) => {
    await restoreRunsReady.catch(() => undefined)
    const activeState = previewPump.state()
    let targetWs: WorkspaceInfo | null = input?.envId
      ? await resolvePreviewWorkspaceForEnv(input.envId)
      : null
    if (!targetWs) {
      targetWs = activeState.active && lastPreview?.workspace ? lastPreview.workspace : null
    }
    if (!targetWs) {
      const currentFocused = await ensureFocused()
      if (currentFocused.environment || focusedProjects.length > 0) {
        targetWs = currentFocused
      } else {
        for (const [otherKey, otherRun] of runs.entries()) {
          if (isActive(otherRun.phase) || otherRun.phase === 'running') {
            const ws = runWorkspaces.get(otherKey)
            if (ws) {
              targetWs = ws
              break
            }
          }
        }
        if (!targetWs) targetWs = currentFocused
      }
    }
    if (targetWs) lastDeviceHostWorkspace = targetWs
    const [{ devices, error }, paired] = await Promise.all([
      devicesFor(targetWs),
      pairedHostsInfo(Boolean(input?.refresh)).catch(() => [] as PairedHostInfo[])
    ])
    const selectedHostId = targetWs?.environment?.id ?? 'local'
    const activeHostId = activeState.active ? (lastPreview?.workspace.environment?.id ?? 'local') : undefined
    const hostMap = new Map<string, { id: string; name: string; isRemote: boolean }>()
    hostMap.set('local', { id: 'local', name: 'Local Mac', isRemote: false })
    for (const h of paired) {
      if (h.configured || h.id === selectedHostId || h.id === activeHostId) {
        hostMap.set(h.id, { id: h.id, name: h.name, isRemote: true })
      }
    }
    if (targetWs?.environment && !hostMap.has(targetWs.environment.id)) {
      hostMap.set(targetWs.environment.id, {
        id: targetWs.environment.id,
        name: targetWs.environment.name,
        isRemote: true
      })
    }
    if (lastPreview?.workspace.environment && !hostMap.has(lastPreview.workspace.environment.id)) {
      hostMap.set(lastPreview.workspace.environment.id, {
        id: lastPreview.workspace.environment.id,
        name: lastPreview.workspace.environment.name,
        isRemote: true
      })
    }
    const previewable = devices
      .filter((d) => supportsEmulatorPreview(d))
      .sort((a, b) => {
        const rank = (d: Device) => {
          if (activeState.udid && activeHostId === selectedHostId && d.udid === activeState.udid) return 0
          if (d.state === 'booted' || d.state === 'connected') return 1
          return 2
        }
        const diff = rank(a) - rank(b)
        if (diff !== 0) return diff
        return a.name.localeCompare(b.name)
      })
    return toJson({
      devices: previewable,
      host: targetWs?.environment?.name ?? 'Local Mac',
      isRemote: Boolean(targetWs?.environment),
      selectedHostId,
      ...(activeHostId ? { activeHostId } : {}),
      hosts: Array.from(hostMap.values()),
      ...(activeState.udid ? { activeUdid: activeState.udid } : {}),
      ...(targetWs ? { workspaceKey: keyOf(targetWs) } : {}),
      ...(error ? { error } : {})
    })
  })
  orca.panels.handle('preview.state', () => toJson(previewPump.state()))
  orca.panels.handle('preview.subscribe', async (input, ctx) => {
    const active = Boolean(input?.active)
    if (active && !previewPump.state().active) {
      await autoAttachRunningPreview().catch(() => undefined)
    }
    return toJson(
      previewPump.subscribe(ctx.panel.id, active, Boolean(input?.reset), {
        ...(input?.webCodecs !== undefined ? { webCodecs: Boolean(input.webCodecs) } : {}),
        ...(input?.h264Fallback ? { h264Fallback: true } : {})
      })
    )
  })
  orca.panels.handle('preview.frame', async (input) => toJson(await previewPump.nextFrame(input ?? {})))
  orca.panels.handle('preview.input', async (input) => toJson(await previewPump.sendInput(input ?? {})))

  orca.panels.handle('remote.configure', async (input) => {
    const envId = input.envId || focused?.environment?.id
    if (envId) {
      const current = await readRemoteSettings()
      const overrides = parseHostOverrides(current.hosts)
      const existing = overrides[envId] ?? {}
      overrides[envId] = {
        ...existing,
        ...(input.bridgeUrl !== undefined ? { bridgeUrl: input.bridgeUrl.trim() || undefined } : {}),
        ...(input.bridgeToken !== undefined ? { bridgeToken: input.bridgeToken.trim() || undefined } : {}),
        ...(input.sshTarget !== undefined ? { sshTarget: input.sshTarget.trim() || undefined } : {}),
        ...(input.mode ? { mode: input.mode } : {})
      }
      await writeSetting('remote.hosts', JSON.stringify(overrides))
      await markEnvConfigured(envId).catch(() => undefined)
      await remoteManager.invalidate(envId)
    } else if (input.bridgeToken !== undefined) {
      await writeSetting('remote.bridgeToken', input.bridgeToken.trim())
      await remoteManager.invalidate()
    }
    return reloadFocusedRemote()
  })

  orca.panels.handle('remote.retry', () => reloadFocusedRemote())

  orca.panels.handle('remote.dismissSetup', async ({ envId }) => {
    if (envId) await markEnvDismissed(envId)
    return publish()
  })

  orca.panels.handle('remote.autoSetup', async ({ envId }) => {
    const envs = await listEnvironments(true).catch(() => [])
    const env =
      envs.find((e) => e.id === envId) ??
      (focused?.environment?.id === envId ? focused.environment : undefined)
    if (!env) {
      return toJson({ ok: false, code: 'not_found' as const, message: 'Paired environment not found', state: await state() })
    }
    const res = await setupRemoteBridgeOverOrca(env)
    if (!res.ok || !res.token) {
      return toJson({
        ok: false,
        code: res.code ?? ('error' as const),
        ...(res.message ? { message: res.message } : {}),
        state: await state()
      })
    }
    const current = await readRemoteSettings()
    const overrides = parseHostOverrides(current.hosts)
    const existing = overrides[env.id] ?? {}
    const relay = isRelayHost(env.host || env.name)
    const customPortUrl =
      !existing.bridgeUrl && !relay && env.host && res.port && res.port !== current.bridgePort
        ? `http://${env.host}:${res.port}`
        : undefined
    overrides[env.id] = {
      ...existing,
      bridgeToken: res.token,
      ...(customPortUrl ? { bridgeUrl: customPortUrl } : {})
    }
    await writeSetting('remote.hosts', JSON.stringify(overrides))
    await markEnvConfigured(env.id)
    await remoteManager.invalidate(env.id)

    let connected = false
    let probeErr: string | undefined
    try {
      await remoteManager.resolve(env, true)
      connected = true
    } catch (e) {
      probeErr = (e as Error).message
    }
    if (focused?.environment?.id === env.id) {
      await loadFocusedProjects(focused)
    }
    const nextState = await publish()
    return toJson({
      ok: true,
      connected,
      ...(relay ? { isRelay: true } : {}),
      ...(probeErr ? { message: probeErr } : {}),
      state: nextState
    })
  })

  orca.panels.handle('bridge.status', async (input) => {
    if (input?.refresh) {
      await pairedHostsInfo(true)
      void publish()
    }
    return toJson(await bridgeServerStatus())
  })

  orca.panels.handle('bridge.toggle', async ({ enabled }) => {
    if (enabled) await enableBridgeServer()
    else await disableBridgeServer()
    return publish()
  })

  orca.panels.handle('run', () => runFocused())
  orca.panels.handle('stop', ({ key, path }) => stopRun(key ?? path))

  orca.panels.handle('worktree.show', async ({ key, path, terminal }) => {
    const resolved = resolveRunKey(key ?? path)
    const workspace = resolved ? runWorkspaces.get(resolved) : undefined
    if (!workspace || !canNavigate()) return { shown: false }
    if (terminal) return { shown: await showRunTerminal(resolved!) }
    const opened = await openWorkspaceInDesktop(workspace)
    return { shown: opened || Boolean(workspace.environment) }
  })

  orca.panels.handle('simulator.createForWorktree', async ({ baseUdid, osFamily }) => {
    const workspace = await ensureFocused()
    const key = keyOf(workspace)
    const { devices } = await devicesFor(workspace)
    const base = devices.find((d) => d.udid === baseUdid)
    if (!base) throw Object.assign(new Error('Base simulator not found'), { code: 'invalid_params' })
    const family = base.osFamily ?? osFamily ?? 'ios'
    const name = worktreeSimulatorName(workspace.name, family)
    let device = devices.find((d) => d.kind === 'simulator' && d.name === name)
    if (!device) {
      const udid = workspace.environment
        ? await (await remoteManager.resolve(workspace.environment)).createSimulator(name, base)
        : await createSimulator(name, base)
      device = { ...base, udid, name, state: 'shutdown' }
    }
    await writeConfig(key, { destination: pickDestination(device) })
    return { state: await publish(), device }
  })

  orca.panels.handle('simulator.shutdown', async ({ udid, platform, key, envId }) => {
    if (!isSafeDeviceId(udid) || (platform !== 'ios' && platform !== 'android')) {
      return { ok: false, error: 'Invalid simulator identifier' }
    }
    let workspace: WorkspaceInfo | null = envId
      ? await resolvePreviewWorkspaceForEnv(envId)
      : null
    if (!workspace && key) {
      workspace = runWorkspaces.get(key) ?? null
      if (!workspace && lastPreview && keyOf(lastPreview.workspace) === key) workspace = lastPreview.workspace
      if (!workspace && lastDeviceHostWorkspace && keyOf(lastDeviceHostWorkspace) === key) {
        workspace = lastDeviceHostWorkspace
      }
    }
    if (!workspace) {
      workspace = focused ?? (await ensureFocused().catch(() => null))
    }
    const targetHostId = workspace?.environment?.id ?? 'local'
    const activePreviewHostId = lastPreview?.workspace.environment?.id ?? 'local'
    const activePreviewUdid = previewPump.state().udid
    if (activePreviewHostId === targetHostId && (activePreviewUdid === udid || lastPreview?.dest.udid === udid)) {
      // Clear lastPreview BEFORE stopping the pump so `onExpired` never reboots the simulator we are shutting down.
      lastPreview = null
      const nextPreviewState = previewPump.setTarget(null)
      orca.panels.post('preview.changed', toJson(nextPreviewState))
    }
    try {
      if (workspace?.environment) {
        const backend = await remoteManager.resolve(workspace.environment)
        await backend.shutdownSimulator(platform, udid)
      } else {
        localPreviewHandle?.evictPreviewUdid(udid)
        bridgeHandle?.evictPreviewUdid(udid)
        await shutdownSimulator(platform, udid)
      }
      await publish()
      return { ok: true }
    } catch (e) {
      return { ok: false, error: (e as Error).message || 'Could not shut down simulator' }
    }
  })

  async function triggerFlutterSignal(
    signal: 'hotReload' | 'hotRestart',
    keyOrPath?: string
  ): Promise<{ ok: boolean; message: string }> {
    const resolved = await resolveRunTarget(keyOrPath)
    if (!resolved) return { ok: false, message: 'No active Flutter run found' }
    const { workspace, run } = resolved
    if (run.platform !== 'flutter' || run.phase !== 'running' || !run.pid || !run.statusPath) {
      return { ok: false, message: 'Flutter app is not currently running' }
    }
    if (run.hotReloadSupported === false) {
      return { ok: false, message: 'Hot Reload is only available in Flutter debug mode' }
    }
    try {
      if (workspace.environment) {
        const backend = await remoteManager.resolve(workspace.environment)
        if (!backend.signalFlutter) return { ok: false, message: 'Remote host does not support Flutter Hot Reload' }
        return await backend.signalFlutter({ statusFile: run.statusPath, pid: run.pid, signal })
      }
      return await signalFlutterRun(run.statusPath, run.pid, signal)
    } catch (e) {
      return { ok: false, message: (e as Error).message || 'Failed to signal Flutter app' }
    }
  }

  orca.panels.handle('flutter.signal', async ({ signal, key, path: targetPath }) => {
    if (signal !== 'hotReload' && signal !== 'hotRestart') {
      return { ok: false, message: 'Unsupported signal' }
    }
    return triggerFlutterSignal(signal, key ?? targetPath)
  })

  async function resolveStorageHost(envId?: string, refreshHosts = false): Promise<{
    selectedHostId: string
    env: RemoteEnvironment | null
    hosts: Array<{ id: string; name: string; isRemote: boolean }>
  }> {
    const currentFocused = focused ?? (await ensureFocused().catch(() => null))
    const paired = await pairedHostsInfo(refreshHosts).catch(() => [] as PairedHostInfo[])
    const requestedId = envId || currentFocused?.environment?.id || 'local'
    const hostMap = new Map<string, { id: string; name: string; isRemote: boolean }>()
    hostMap.set('local', { id: 'local', name: 'Local Mac', isRemote: false })
    for (const h of paired) {
      if (h.configured || h.id === requestedId || h.id === currentFocused?.environment?.id) {
        hostMap.set(h.id, { id: h.id, name: h.name, isRemote: true })
      }
    }
    if (currentFocused?.environment && !hostMap.has(currentFocused.environment.id)) {
      hostMap.set(currentFocused.environment.id, {
        id: currentFocused.environment.id,
        name: currentFocused.environment.name,
        isRemote: true
      })
    }
    let env: RemoteEnvironment | null = null
    if (requestedId !== 'local') {
      if (currentFocused?.environment?.id === requestedId) {
        env = currentFocused.environment
      } else {
        const hit = paired.find((h) => h.id === requestedId)
        if (hit) {
          env = { id: hit.id, name: hit.name, ...(hit.host ? { host: hit.host } : {}) }
        } else {
          const allEnvs = await listEnvironments().catch(() => [] as RemoteEnvironment[])
          env = allEnvs.find((e) => e.id === requestedId) ?? null
        }
      }
    }
    const selectedHostId = env ? env.id : 'local'
    return { selectedHostId, env, hosts: [...hostMap.values()] }
  }

  orca.panels.handle('storage.scan', async (input) => {
    const { selectedHostId, env, hosts } = await resolveStorageHost(input?.envId, Boolean(input?.refresh))
    try {
      if (!env) {
        const report = await scanXcodeStorage()
        return toJson({ ok: true, selectedHostId, hosts, report })
      }
      const backend = await remoteManager.resolve(env)
      if (!backend.scanXcodeStorage) {
        return toJson({
          ok: false,
          selectedHostId,
          hosts,
          upgradeRequired: true,
          error: `Remote host ${env.name} requires Bridge mode (HTTP Bridge Server) for Xcode storage management.`
        })
      }
      const report = await backend.scanXcodeStorage()
      return toJson({ ok: true, selectedHostId, hosts, report })
    } catch (e) {
      const msg = (e as Error).message || 'Could not scan Xcode storage'
      const upgradeRequired = /Unknown bridge method:\s*storage\.scan/i.test(msg)
      return toJson({
        ok: false,
        selectedHostId,
        hosts,
        ...(upgradeRequired ? { upgradeRequired: true } : {}),
        error: upgradeRequired
          ? `Update Angel MobileBridge on ${env?.name ?? 'the remote Mac'} to inspect its Xcode storage.`
          : msg
      })
    }
  })

  orca.panels.handle('storage.clean', async (input) => {
    const parsed = parseStorageCleanRequest(input?.request)
    if (!parsed) {
      return toJson({ ok: false, freedBytes: 0, removedCount: 0, error: 'Invalid cleanup request' })
    }
    const { selectedHostId, env } = await resolveStorageHost(input?.envId, false)
    if (
      parsed.action === 'deleteItem' &&
      (parsed.categoryId === 'simulators' || parsed.categoryId === 'androidEmulators')
    ) {
      const targetId =
        parsed.categoryId === 'androidEmulators' ? parsed.itemId.replace(/\.avd$/i, '') : parsed.itemId
      const activePreviewHostId = lastPreview?.workspace.environment?.id ?? 'local'
      if (
        activePreviewHostId === selectedHostId &&
        (previewPump.state().udid === targetId || lastPreview?.dest.udid === targetId)
      ) {
        lastPreview = null
        orca.panels.post('preview.changed', toJson(previewPump.setTarget(null)))
      }
      if (!env) {
        localPreviewHandle?.evictPreviewUdid(targetId)
        bridgeHandle?.evictPreviewUdid(targetId)
      }
    }
    try {
      if (!env) {
        return toJson(await cleanXcodeStorage(parsed))
      }
      const backend = await remoteManager.resolve(env)
      if (!backend.cleanXcodeStorage) {
        return toJson({
          ok: false,
          freedBytes: 0,
          removedCount: 0,
          upgradeRequired: true,
          error: `Remote host ${env.name} requires Bridge mode for Xcode storage cleanup.`
        })
      }
      return toJson(await backend.cleanXcodeStorage(parsed))
    } catch (e) {
      const msg = (e as Error).message || 'Could not clean Xcode storage'
      const upgradeRequired = /Unknown bridge method:\s*storage\.clean/i.test(msg)
      return toJson({
        ok: false,
        freedBytes: 0,
        removedCount: 0,
        ...(upgradeRequired ? { upgradeRequired: true } : {}),
        error: upgradeRequired
          ? `Update Angel MobileBridge on ${env?.name ?? 'the remote Mac'} to clean its Xcode storage.`
          : msg
      })
    }
  })

  // ── The `mobilebridge` command ─────────────────────────────────────────────────────────────────
  // Requests arrive as files in a private folder; see src/cli.ts.

  const waiters = new Map<string, string[]>() // worktree key → requests waiting for the run's outcome
  const ENDINGS: RunPhase[] = ['running', 'exited', 'failed', 'crashed', 'stopped']
  const inboxDir = async () => join(await workDir(), 'requests')

  /** Writes a file of shell assignments the command sources; renamed into place whole. */
  async function answer(file: string, values: Record<string, string | number | undefined>): Promise<void> {
    const dir = await inboxDir()
    const body = Object.entries(values)
      .map(([key, value]) => `${key}=${shellQuote(String(value ?? ''))}`)
      .join('\n')
    await writeFile(join(dir, `.${file}`), `${body}\n`, { mode: 0o600 })
    await rename(join(dir, `.${file}`), join(dir, file))
  }

  function settleWaiters(key: string, run: RunState): void {
    const ids = waiters.get(key)
    if (!ids?.length || !ENDINGS.includes(run.phase)) return
    waiters.delete(key)
    for (const id of ids) {
      void answer(`done-${id}.sh`, {
        PHASE: run.phase,
        MESSAGE: run.message,
        ERRORS: (run.errors ?? []).join('\n'),
        CRASH_TITLE: run.crashTitle,
        CRASH_PATH: run.crashPath,
        LOG_FILE: run.logPath
      }).catch((e) => orca.log(`mobilebridge answer: ${(e as Error).message}`))
    }
  }

  /** The Orca worktree that holds `cwd`: the deepest one, so a nested worktree wins. */
  async function worktreeAt(cwd: string): Promise<WorkspaceInfo> {
    const real = await realpath(cwd).catch(() => cwd)
    const { workspaces } = await orca.host.call('workspace.list')
    let best: { id: string; name: string; branch?: string | null; path: string } | undefined
    for (const w of workspaces) {
      for (const p of [w.path, await realpath(w.path).catch(() => w.path)]) {
        if ((real === p || real.startsWith(`${p}/`)) && (!best || p.length > best.path.length)) best = { ...w, path: w.path }
      }
    }
    if (!best) throw new Error(`${cwd} is not inside an Orca worktree`)
    return { id: best.id, name: best.name, branch: best.branch ?? '', path: best.path }
  }

  /** The device `--device NAME` / `--simulator NAME` means. */
  function destinationFor(
    all: Device[],
    platform: Platform,
    workspace: WorkspaceInfo,
    request: CliRequest,
    allowedPlatforms?: readonly DevicePlatform[]
  ): Device | undefined {
    const allowed = new Set<DevicePlatform>(
      platform === 'flutter' ? (allowedPlatforms?.length ? allowedPlatforms : ['ios', 'android']) : [platform]
    )
    const devices = all.filter(
      (d) => allowed.has(d.platform) && (platform !== 'flutter' || (d.osFamily ?? 'ios') !== 'tvos')
    )
    const phone = platform === 'ios' ? 'iPhone/Apple TV' : platform === 'android' ? 'Android phone' : 'device'
    if (request.device !== undefined) {
      const query = request.device.toLowerCase()
      const phones = devices.filter((d) => d.kind === 'device' && d.name.toLowerCase().includes(query))
      const pick = phones.find((d) => d.state === 'connected') ?? phones[0]
      if (!pick) {
        const names = devices.filter((d) => d.kind === 'device').map((d) => d.name)
        throw new Error(`No ${phone} matches "${request.device}"${names.length ? ` (known: ${names.join(', ')})` : ''}`)
      }
      if (pick.state !== 'connected') throw new Error(`${pick.name} is not connected (plug it in, or join its Wi-Fi)`)
      return pick
    }
    if (request.simulator !== undefined) {
      const query = request.simulator.toLowerCase()
      const sims = devices.filter((d) => d.kind === 'simulator' && d.name.toLowerCase().includes(query))
      const pick = query
        ? sims.find((d) => d.state === 'booted') ?? sims[0]
        : defaultDestination(platform, sims, workspace.name, request.scheme, allowedPlatforms)
      if (!pick) throw new Error(`No ${platform === 'android' ? 'emulator' : 'simulator'} matches "${request.simulator}"`)
      return pick
    }
    return undefined
  }

  const PHASE_WORDS: Record<RunPhase, string> = {
    idle: 'no run yet',
    preparing: 'preparing',
    building: 'building',
    installing: 'installing',
    launching: 'launching',
    running: 'running',
    exited: 'the app exited',
    stopped: 'stopped',
    failed: 'failed',
    crashed: 'crashed'
  }

  async function handleRequest(id: string, request: CliRequest): Promise<void> {
    try {
      if (request.cmd === 'bridge') {
        const action = request.bridgeAction ?? 'status'
        let message: string
        if (action === 'enable') {
          const port = request.port ? Number(request.port) : undefined
          message = await enableBridgeServer({
            token: request.token,
            ...(port && Number.isFinite(port) ? { port } : {}),
            bind: request.bind
          })
        } else if (action === 'disable') {
          message = await disableBridgeServer()
        } else {
          message = await bridgeStatusText(request.showToken === '1')
        }
        await answer(`res-${id}.sh`, { OK: 1, MESSAGE: message })
        return
      }
      if (request.cmd === 'devices') {
        const { devices, error } = await listDevices()
        const kindOf = (d: Device) =>
          d.platform === 'ios'
            ? d.osFamily === 'tvos'
              ? d.kind === 'device' ? 'Apple TV' : 'tvOS sim'
              : d.kind === 'device' ? 'iPhone' : 'simulator'
            : d.kind === 'device' ? 'Android' : 'emulator'
        const osOf = (d: Device) =>
          d.platform === 'ios'
            ? `${d.osFamily === 'tvos' ? 'tvOS' : 'iOS'} ${d.os}`
            : /^API /.test(d.os) || !d.os ? d.os || 'Android' : `Android ${d.os}`
        const rows = devices.map((d) => {
          const where =
            d.kind === 'device'
              ? d.state === 'connected'
                ? `${osOf(d)} · ${d.transport === 'cable' ? 'cable' : 'Wi-Fi'}`
                : `${d.unavailableReason ?? 'not connected'}${d.platform === 'android' && d.os && !d.unavailableReason ? ` (${d.os})` : ''}`
              : `${osOf(d)}${d.state === 'booted' ? ' · running' : ''}`
          return `${kindOf(d).padEnd(9)}  ${d.name} · ${where}`
        })
        await answer(`res-${id}.sh`, { OK: 1, DEVICES: rows.join('\n') || error || 'No simulators or devices' })
        return
      }
      const workspace = await worktreeAt(request.cwd ?? '/')
      const key = keyOf(workspace)
      if (request.cmd === 'status') {
        const run = runs.get(key) ?? { phase: 'idle' as const }
        const detail =
          run.phase === 'failed'
            ? [run.message, ...(run.errors ?? [])].filter(Boolean).join('\n')
            : run.phase === 'crashed'
              ? run.crashTitle
              : run.scheme ? `${run.scheme} → ${run.destinationName}` : ''
        await answer(`res-${id}.sh`, { OK: 1, WORKSPACE: workspace.name, PHASE_LABEL: PHASE_WORDS[run.phase], DETAIL: detail })
        return
      }
      if (request.cmd === 'stop') {
        const run = runs.get(key)
        const live = !!run && (isActive(run.phase) || run.phase === 'running')
        await stopRun(key)
        await answer(`res-${id}.sh`, { OK: 1, MESSAGE: live ? `Stopped ${run!.scheme} in ${workspace.name}` : `Nothing runs in ${workspace.name}` })
        return
      }
      if (request.cmd === 'reload' || request.cmd === 'restart') {
        const res = await triggerFlutterSignal(request.cmd === 'reload' ? 'hotReload' : 'hotRestart', key)
        if (!res.ok) {
          await answer(`res-${id}.sh`, { OK: 0, ERROR: res.message })
        } else {
          await answer(`res-${id}.sh`, { OK: 1, MESSAGE: res.message })
        }
        return
      }
      const projects = focused && keyOf(focused) === key ? focusedProjects : await findProjects(workspace.path)
      const saved = await readConfig(key)
      const platform: Platform =
        request.platform ?? (saved.project && projects.some((p) => p.path === saved.project) ? platformOf(saved.project, projects) : projects[0]?.platform ?? 'ios')
      const selectedProj = projects.find((p) => p.path === saved.project && p.platform === platform) ?? projects.find((p) => p.platform === platform)
      const wantsDevice = request.device !== undefined || request.simulator !== undefined
      const destination = wantsDevice
        ? destinationFor((await listDevices()).devices, platform, workspace, request, selectedProj?.flutterPlatforms)
        : undefined
      const run = await launch(workspace, projects, { destination, scheme: request.scheme, configuration: request.configuration, platform })
      waiters.set(key, [...(waiters.get(key) ?? []), id])
      const config = await readConfig(key)
      await publish()
      await answer(`res-${id}.sh`, {
        OK: 1,
        WORKSPACE: workspace.name,
        SCHEME: run.scheme,
        CONFIGURATION: config.configuration,
        DESTINATION: run.destinationName,
        STATUS_FILE: run.statusPath ?? (await fileFor(key, 'status')),
        OUT_FILE: run.outPath,
        LOG_FILE: run.logPath
      })
    } catch (e) {
      await answer(`res-${id}.sh`, { OK: 0, ERROR: (e as Error).message })
    }
  }

  /** Writes the command, then looks for requests every second and marks itself alive. */
  async function startInbox(): Promise<void> {
    const dir = await inboxDir()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    const cli = join(await workDir(), 'mobilebridge')
    await writeFile(
      cli,
      `#!/bin/bash\n# mobilebridge: written by the Angel MobileBridge Orca plugin each time it starts.\nREQ_DIR=${shellQuote(dir)}\n${CLI_SCRIPT}`,
      'utf8'
    )
    await chmod(cli, 0o755)
    const alive = join(dir, '.alive')
    if (!active) return
    let busy = false
    every(POLL_MS, async () => {
      if (!active || busy) return
      busy = true
      try {
        const now = new Date()
        await utimes(alive, now, now).catch(() => writeFile(alive, ''))
        for (const name of await readdir(dir)) {
          const match = /^req-([\w-]+)\.txt$/.exec(name)
          if (!match) continue
          const file = join(dir, name)
          const text = await readFile(file, 'utf8').catch(() => '')
          await rm(file, { force: true })
          const request = parseRequest(text)
          if (request) void handleRequest(match[1]!, request)
          else await answer(`res-${match[1]}.sh`, { OK: 0, ERROR: 'Unreadable request' })
        }
      } catch (e) {
        orca.log(`mobilebridge inbox: ${(e as Error).message}`)
      } finally {
        busy = false
      }
    })
  }

  void syncBridgeServer().then(() => {
    if (lastState) void publish()
  })
  restoreRunsReady = restoreRuns()
    .then(() => {
      void publish()
    })
    .catch((e) => orca.log(`restore runs: ${(e as Error).message}`))
  void startInbox().catch((e) => orca.log(`mobilebridge inbox: ${(e as Error).message}`))
}

/** Resolves the device OS (`ios` or `android`) of a saved or active run. */
function runDestinationPlatform(run: RunState): DevicePlatform | undefined {
  if (run.destinationPlatform) return run.destinationPlatform
  if (run.platform === 'ios' || run.platform === 'android') return run.platform
  return undefined
}

/** What a run is called: the scheme, Android app name (`:app` → Brewlog), or Flutter app/entry name. */
function displayTarget(target: string, project?: ProjectRef): string {
  if (project?.platform === 'flutter' || target.endsWith('.dart')) {
    return formatFlutterTargetLabel(target, project?.name)
  }
  if (!target.startsWith(':')) return target
  return target === ':app' && project?.name ? project.name : target.slice(1)
}

/** Answers and posts must be plain JSON: drops keys whose value is `undefined`. */
function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function pickDestination(device: Device): Destination {
  return {
    platform: device.platform,
    kind: device.kind,
    udid: device.udid,
    name: device.name,
    ...(device.osFamily ? { osFamily: device.osFamily } : {})
  }
}
