// Talks to the Orca CLI for capabilities the plugin host API does not expose directly:
// paired remote environments (`--environment`), remote worktree resolution, remote terminals,
// and Orca's native Mobile Emulator pane (`orca emulator attach` / `devices`).
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { exec } from './exec'
import { workDir } from './platforms/runner'
import { isSafeHostname } from './remote/types'
import type { AppleOsFamily, BotWorkspaceOption, Device, RemoteEnvironment, WorkspaceInfo } from './types'

type OrcaJsonEnvelope<T> = {
  ok?: boolean
  result?: T
  error?: { code?: string; message?: string; data?: { nextSteps?: string[] } }
}

const WORKTREE_SELECTOR_RE = /^(?:id|identity|folder|path|name|branch|issue):/

/** True for empty or placeholder preview workspace IDs that must not be passed as `--worktree`. */
export function isSyntheticWorkspaceId(workspaceId?: string): boolean {
  const trimmed = (workspaceId ?? '').trim()
  return !trimmed || trimmed === 'local:preview' || trimmed.startsWith('remote:') || trimmed.startsWith('repo:')
}

/** Formats a workspace ID as a valid Orca `--worktree` selector without double-prefixing
 *  already-qualified IDs like `identity:wt2:local:...` or `folder:...`. */
export function worktreeSelector(workspaceId: string): string {
  const trimmed = workspaceId.trim()
  if (!trimmed || trimmed === 'current' || trimmed === 'active' || WORKTREE_SELECTOR_RE.test(trimmed)) {
    return trimmed
  }
  if (trimmed.startsWith('wt2:')) return `identity:${trimmed}`
  if (trimmed.startsWith('/')) return `path:${trimmed}`
  return `id:${trimmed}`
}

/** Extracts a concise human-readable error message from an `orca ... --json` failure payload. */
export function parseOrcaErrorOutput(output: string): string | undefined {
  const start = output.indexOf('{')
  if (start < 0) return undefined
  try {
    const parsed = JSON.parse(output.slice(start)) as OrcaJsonEnvelope<unknown>
    if (parsed.ok !== false && !parsed.error) return undefined
    const nextStep = parsed.error?.data?.nextSteps?.find((s) => typeof s === 'string' && s.trim().length > 0)?.trim()
    const msg = parsed.error?.message?.trim()
    const code = parsed.error?.code?.trim()
    if (nextStep) return nextStep
    if (msg && msg !== code) return msg
    return msg || code
  } catch {
    return undefined
  }
}

type RawEnvironment = {
  id: string
  name: string
  endpoints?: { endpoint?: string; id?: string }[]
  preferredEndpointId?: string | null
}

type RawWorktree = {
  id: string
  displayName?: string
  name?: string
  branch?: string | null
  path: string
  isArchived?: boolean
}

type RawEmulatorDevice = {
  backend?: string
  id: string
  name: string
  state?: string
  detail?: string
  isAvailable?: boolean
}

type EnvFixture = {
  environments?: RemoteEnvironment[]
  worktrees?: Record<
    string,
    {
      id: string
      name: string
      branch: string
      path: string
      repo?: string
      repoId?: string
      bot?: string
      parentSelector?: string
      botOwned?: boolean
      lastActivityAt?: number
    }[]
  >
  projectSetups?: Record<
    string,
    { id: string; projectId?: string; repoId?: string; displayName: string; path: string; kind?: string }[]
  >
  bots?: Record<string, { id: string; name: string; specialty?: string | null }[]>
  emulatorDevices?: Record<string, Device[]>
}

const CACHE_TTL_MS = 15_000

let envCache: { at: number; items: RemoteEnvironment[] } | null = null
const worktreeCache = new Map<string, { at: number; items: WorkspaceInfo[] }>()
const folderWorkspaceCache = new Map<string, { at: number; item: WorkspaceInfo | null }>()

export function clearOrcaCliCache(): void {
  envCache = null
  worktreeCache.clear()
  folderWorkspaceCache.clear()
}

/** True when a workspace id + path (or Orca `botOwned` flag) represents an Orca Bot home folder. */
export function isBotFolderWorkspace(workspaceId?: string, folderPath?: string, botOwned?: boolean): boolean {
  const id = (workspaceId ?? '').trim()
  if (!id.startsWith('folder:')) return false
  if (botOwned === true) return true
  return Boolean(folderPath && /(?:^|[\\/])\.orca[\\/]bots(?:[\\/]|$)/.test(folderPath))
}

/** Resolves the `orca` executable even when the worker runs with a minimal PATH. */
export function resolveOrcaBinary(): string {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND
  for (const candidate of [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/usr/local/bin/orca',
    '/opt/homebrew/bin/orca'
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return 'orca'
}

/** Extracts the hostname/IP from an Orca environment's endpoint list (e.g. `ws://192.0.2.10:6768`). */
export function parseEnvironmentHost(
  endpoints?: readonly { endpoint?: string; id?: string }[],
  preferredEndpointId?: string | null
): string | undefined {
  if (!endpoints?.length) return undefined
  const ordered = preferredEndpointId
    ? [...endpoints].sort((a, b) => Number(b.id === preferredEndpointId) - Number(a.id === preferredEndpointId))
    : endpoints
  for (const entry of ordered) {
    if (!entry.endpoint) continue
    try {
      const url = new URL(entry.endpoint)
      if (isSafeHostname(url.hostname)) return url.hostname
    } catch {
      // Ignore malformed endpoint strings.
    }
  }
  return undefined
}

async function runOrcaJson<T>(args: string[], timeoutMs = 15_000): Promise<T> {
  let stdout = ''
  try {
    ;({ stdout } = await exec(resolveOrcaBinary(), [...args, '--json'], { timeoutMs }))
  } catch (e) {
    const err = e as Error & { stdout?: string; stderr?: string }
    const detail = parseOrcaErrorOutput(err.stdout ?? '') ?? parseOrcaErrorOutput(err.stderr ?? '')
    if (detail) throw new Error(detail)
    throw e
  }
  const start = stdout.indexOf('{')
  if (start < 0) throw new Error(`Unexpected orca output for "${args.slice(0, 2).join(' ')}"`)
  const parsed = JSON.parse(stdout.slice(start)) as OrcaJsonEnvelope<T>
  if (parsed.ok === false) {
    const detail = parseOrcaErrorOutput(stdout)
    throw new Error(detail || parsed.error?.message || `orca ${args.slice(0, 2).join(' ')} failed`)
  }
  return parsed.result as T
}

async function readFixture(): Promise<EnvFixture | null> {
  const path = process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
  if (!path) return null
  return JSON.parse(await readFile(path, 'utf8')) as EnvFixture
}

/** Lists saved paired remote Orca environments (e.g. `192.0.2.10`). */
export async function listEnvironments(force = false): Promise<RemoteEnvironment[]> {
  const fixture = await readFixture()
  if (fixture) return fixture.environments ?? []
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return []
  if (!force && envCache && Date.now() - envCache.at < CACHE_TTL_MS) return envCache.items
  const res = await runOrcaJson<{ environments?: RawEnvironment[] }>(['environment', 'list'])
  const items: RemoteEnvironment[] = (res?.environments ?? []).map((e) => {
    const host = parseEnvironmentHost(e.endpoints, e.preferredEndpointId) ?? (isSafeHostname(e.name.trim()) ? e.name.trim() : undefined)
    return host ? { id: e.id, name: e.name, host } : { id: e.id, name: e.name }
  })
  envCache = { at: Date.now(), items }
  return items
}

function stripBranchPrefix(branch?: string | null): string {
  return (branch ?? '').replace(/^refs\/heads\//, '')
}

/** Lists non-archived worktrees belonging to a paired remote Orca environment. */
export async function listEnvironmentWorktrees(env: RemoteEnvironment, force = false): Promise<WorkspaceInfo[]> {
  const fixture = await readFixture()
  if (fixture) {
    const rows = fixture.worktrees?.[env.id] ?? fixture.worktrees?.[env.name] ?? []
    return rows.map((w) => ({ ...w, environment: env }))
  }
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return []
  const cached = worktreeCache.get(env.id)
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.items
  const res = await runOrcaJson<{ worktrees?: RawWorktree[] }>(['worktree', 'list', '--environment', env.id], 20_000)
  const items: WorkspaceInfo[] = (res?.worktrees ?? [])
    .filter((w) => !w.isArchived)
    .map((w) => ({
      id: w.id,
      name: w.displayName || w.name || w.path.split('/').pop() || w.id,
      branch: stripBranchPrefix(w.branch),
      path: w.path,
      environment: env
    }))
  worktreeCache.set(env.id, { at: Date.now(), items })
  return items
}

function matchesWorkspaceId(candidateId: string, wantedId: string): boolean {
  const cleanWanted = wantedId.replace(/^id:/, '')
  return (
    candidateId === cleanWanted ||
    cleanWanted.endsWith(candidateId) ||
    candidateId.endsWith(cleanWanted)
  )
}

type RawWorktreeShowResult = {
  worktree?: {
    id?: string
    displayName?: string
    name?: string
    branch?: string | null
    path?: string
  }
  botOwned?: boolean
}

/** Looks up a single workspace (including `folder:<id>` bot homes) via `orca worktree show`. */
export async function showWorktree(
  workspaceId: string,
  env?: RemoteEnvironment
): Promise<WorkspaceInfo | null> {
  const fixture = await readFixture()
  if (fixture) {
    const key = env ? env.id : 'local'
    const rows = fixture.worktrees?.[key] ?? (env ? fixture.worktrees?.[env.name] : undefined) ?? []
    const hit = rows.find((w) => matchesWorkspaceId(w.id, workspaceId))
    if (!hit) return null
    const bot = isBotFolderWorkspace(hit.id, hit.path, hit.botOwned)
    return {
      id: hit.id,
      name: hit.name,
      branch: hit.branch,
      path: hit.path,
      ...(env ? { environment: env } : {}),
      ...(bot ? { botHome: { workspaceId: hit.id, name: hit.name, homePath: hit.path } } : {})
    }
  }
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return null
  const args = ['worktree', 'show', '--worktree', worktreeSelector(workspaceId)]
  if (env) args.push('--environment', env.id)
  const res = await runOrcaJson<RawWorktreeShowResult>(args, 12_000).catch(() => null)
  const wt = res?.worktree
  if (!wt?.id || !wt.path) return null
  const name = wt.displayName || wt.name || wt.path.split('/').pop() || wt.id
  const bot = isBotFolderWorkspace(wt.id, wt.path, res?.botOwned)
  return {
    id: wt.id,
    name,
    branch: stripBranchPrefix(wt.branch),
    path: wt.path,
    ...(env ? { environment: env } : {}),
    ...(bot ? { botHome: { workspaceId: wt.id, name, homePath: wt.path } } : {})
  }
}

/** Resolves a focused workspaceId that was not found in the local `workspace.list` by searching
 *  paired remote Orca environments (including remote `folder:<id>` Bot workspaces). */
export async function findRemoteWorkspace(
  workspaceId: string,
  displayName?: string,
  branch?: string
): Promise<WorkspaceInfo | null> {
  if (workspaceId.startsWith('folder:')) {
    const cached = folderWorkspaceCache.get(workspaceId)
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.item
        ? {
            ...cached.item,
            name: displayName || cached.item.name,
            ...(cached.item.botHome
              ? { botHome: { ...cached.item.botHome, name: displayName || cached.item.botHome.name } }
              : {})
          }
        : null
    }
    const envs = await listEnvironments(false).catch(() => [] as RemoteEnvironment[])
    for (const env of envs) {
      const shown = await showWorktree(workspaceId, env).catch(() => null)
      if (shown) {
        const mergedName = displayName || shown.name
        const resolved: WorkspaceInfo = {
          ...shown,
          desktopId: workspaceId,
          name: mergedName,
          branch: branch || shown.branch,
          ...(shown.botHome ? { botHome: { ...shown.botHome, name: mergedName } } : {})
        }
        folderWorkspaceCache.set(workspaceId, { at: Date.now(), item: resolved })
        return resolved
      }
    }
    folderWorkspaceCache.set(workspaceId, { at: Date.now(), item: null })
    return null
  }
  const search = async (force: boolean): Promise<WorkspaceInfo | null> => {
    const envs = await listEnvironments(force).catch(() => [] as RemoteEnvironment[])
    for (const env of envs) {
      const worktrees = await listEnvironmentWorktrees(env, force).catch(() => [] as WorkspaceInfo[])
      const hit = worktrees.find((w) => matchesWorkspaceId(w.id, workspaceId))
      if (hit) {
        return {
          ...hit,
          desktopId: workspaceId,
          name: displayName || hit.name,
          branch: branch || hit.branch
        }
      }
    }
    return null
  }
  return (await search(false)) ?? (await search(true))
}

export type RawBotTargetCandidate = {
  id: string
  name: string
  branch: string
  path: string
  repo?: string
  repoId?: string
  projectId?: string
  bot?: string
  parentSelector?: string
  isProjectRoot?: boolean
  lastActivityAt?: number
}

export type BotTargetHints = {
  botWorkspaceId: string
  botName: string
  specialty?: string | null
  skillProjectIds?: readonly string[]
  boundProjectId?: string
}

const STOP_WORDS = new Set([
  'app',
  'bot',
  'dev',
  'git',
  'ios',
  'main',
  'repo',
  'code',
  'orca',
  'test',
  'work',
  'master',
  'develop',
  'android',
  'project',
  'workspace'
])

/** Ranks and deduplicates candidate worktrees/project repos on a Bot's host by relevance. */
export function rankBotTargetOptions(
  candidates: readonly RawBotTargetCandidate[],
  hints: BotTargetHints
): BotWorkspaceOption[] {
  const skillSet = new Set((hints.skillProjectIds ?? []).filter(Boolean))
  const boundProjectId = hints.boundProjectId?.trim() || undefined
  const botNameLower = hints.botName.trim().toLowerCase()
  const specialty = (hints.specialty ?? '').trim()

  // Backticked repo/project identifiers in SOUL.md/specialty (e.g. "`flutter`", "`NewPathOnline_iOS`") are high-signal.
  const backtickTokens = new Set<string>()
  for (const m of specialty.matchAll(/`([^`\n]{2,80})`/g)) {
    const tok = m[1]!.trim().toLowerCase()
    if (tok && tok.length >= 2) backtickTokens.add(tok)
  }
  const looseTokens = new Set<string>()
  for (const raw of [hints.botName, specialty]) {
    for (const m of raw.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]{2,}/g)) {
      const tok = m[0]!.toLowerCase()
      if (!STOP_WORDS.has(tok)) looseTokens.add(tok)
    }
  }

  // Deduplicate by filesystem path: keep real worktree entries ahead of project-root entries,
  // while always merging bot ownership / repo / project metadata across sources.
  const byPath = new Map<string, RawBotTargetCandidate>()
  for (const c of candidates) {
    if (!c.path || c.name === '~' || c.repo === '~') continue
    const existing = byPath.get(c.path)
    if (!existing) {
      byPath.set(c.path, { ...c })
      continue
    }
    const preferIncoming = Boolean(existing.isProjectRoot && !c.isProjectRoot)
    const primary = preferIncoming ? c : existing
    const secondary = preferIncoming ? existing : c
    byPath.set(c.path, {
      ...secondary,
      ...primary,
      repo: primary.repo || secondary.repo,
      repoId: primary.repoId || secondary.repoId,
      projectId: primary.projectId || secondary.projectId,
      bot: primary.bot || secondary.bot,
      parentSelector: primary.parentSelector || secondary.parentSelector,
      lastActivityAt: Math.max(primary.lastActivityAt ?? 0, secondary.lastActivityAt ?? 0) || undefined,
      isProjectRoot: Boolean(existing.isProjectRoot && c.isProjectRoot)
    })
  }

  type Scored = { opt: BotWorkspaceOption; tier: number; subScore: number }
  const scored: Scored[] = []
  for (const c of byPath.values()) {
    const botOwned = Boolean(
      (c.bot && c.bot.trim().toLowerCase() === botNameLower) ||
        (c.parentSelector && c.parentSelector === hints.botWorkspaceId)
    )
    const exactBinding = Boolean(
      (boundProjectId && c.projectId === boundProjectId) ||
        (c.repoId && skillSet.has(c.repoId))
    )
    const repoLower = (c.repo ?? '').trim().toLowerCase()
    const nameLower = c.name.trim().toLowerCase()
    const baseLower = basename(c.path).toLowerCase()
    const labels = [repoLower, nameLower, baseLower].filter(Boolean)

    const backtickMatch =
      backtickTokens.size > 0 &&
      labels.some((lbl) => backtickTokens.has(lbl))
    const nameTokenMatch =
      !backtickMatch &&
      ((repoLower.length >= 3 && botNameLower.includes(repoLower)) ||
        (looseTokens.size > 0 && labels.some((lbl) => looseTokens.has(lbl))))

    const recommended = exactBinding || botOwned || backtickMatch || nameTokenMatch
    const tier = exactBinding ? 0 : botOwned ? 1 : backtickMatch ? 2 : nameTokenMatch ? 3 : 4
    const subScore = (c.isProjectRoot ? 0 : 1) * 10
    scored.push({
      tier,
      subScore,
      opt: {
        id: c.id,
        name: c.name,
        branch: c.branch,
        path: c.path,
        ...(c.repo ? { repo: c.repo } : {}),
        ...(botOwned ? { botOwned: true } : {}),
        ...(c.isProjectRoot ? { isProjectRoot: true } : {}),
        ...(recommended ? { recommended: true } : {}),
        ...(c.lastActivityAt ? { lastActivityAt: c.lastActivityAt } : {})
      }
    })
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.subScore !== b.subScore) return b.subScore - a.subScore
    const actDiff = (b.opt.lastActivityAt ?? 0) - (a.opt.lastActivityAt ?? 0)
    if (actDiff !== 0) return actDiff
    const repoDiff = (a.opt.repo ?? a.opt.name).localeCompare(b.opt.repo ?? b.opt.name)
    if (repoDiff !== 0) return repoDiff
    return a.opt.name.localeCompare(b.opt.name)
  })
  return scored.map((s) => s.opt)
}

type RawWorktreePsRow = {
  workspaceKind?: string
  worktreeId?: string
  repoId?: string
  repo?: string
  path?: string
  branch?: string | null
  displayName?: string
  isArchived?: boolean
  bot?: string
  botHome?: boolean
  lastActivityAt?: number
  parent?: { selector?: string } | null
}

type RawProjectSetupRow = {
  id?: string
  projectId?: string
  repoId?: string
  displayName?: string
  path?: string
  kind?: string
}

type RawBotRosterRow = {
  id?: string
  name?: string
  specialty?: string | null
  server?: { name?: string; on?: string }
}

/** Lists and ranks selectable worktrees & project repositories on a Bot's host (local or remote). */
export async function listBotTargetOptions(options: {
  botWorkspaceId: string
  botName: string
  env?: RemoteEnvironment
  extraCandidates?: readonly RawBotTargetCandidate[]
  localHints?: { specialty?: string | null; skillProjectIds?: readonly string[]; boundProjectId?: string }
}): Promise<BotWorkspaceOption[]> {
  const candidates: RawBotTargetCandidate[] = [...(options.extraCandidates ?? [])]
  let specialty = options.localHints?.specialty ?? null

  const fixture = await readFixture()
  if (fixture) {
    const key = options.env ? options.env.id : 'local'
    const wts = fixture.worktrees?.[key] ?? (options.env ? fixture.worktrees?.[options.env.name] : undefined) ?? []
    for (const w of wts) {
      if (w.id.startsWith('folder:')) continue
      candidates.push({
        id: w.id,
        name: w.name,
        branch: w.branch,
        path: w.path,
        ...(w.repo ? { repo: w.repo } : {}),
        ...(w.repoId ? { repoId: w.repoId } : {}),
        ...(w.bot ? { bot: w.bot } : {}),
        ...(w.parentSelector ? { parentSelector: w.parentSelector } : {}),
        ...(w.lastActivityAt ? { lastActivityAt: w.lastActivityAt } : {})
      })
    }
    const setups = fixture.projectSetups?.[key] ?? (options.env ? fixture.projectSetups?.[options.env.name] : undefined) ?? []
    for (const s of setups) {
      if (s.kind === 'folder' && s.displayName === '~') continue
      candidates.push({
        id: `repo:${s.repoId || s.id}`,
        name: s.displayName,
        branch: '',
        path: s.path,
        repo: s.displayName,
        repoId: s.repoId || s.id,
        projectId: s.projectId,
        isProjectRoot: true
      })
    }
    if (!specialty) {
      const bots = fixture.bots?.[key] ?? (options.env ? fixture.bots?.[options.env.name] : undefined) ?? []
      const hit = bots.find((b) => b.name.toLowerCase() === options.botName.toLowerCase())
      if (hit?.specialty) specialty = hit.specialty
    }
    return rankBotTargetOptions(candidates, {
      botWorkspaceId: options.botWorkspaceId,
      botName: options.botName,
      specialty,
      skillProjectIds: options.localHints?.skillProjectIds,
      boundProjectId: options.localHints?.boundProjectId
    })
  }

  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return rankBotTargetOptions(candidates, {
      botWorkspaceId: options.botWorkspaceId,
      botName: options.botName,
      specialty,
      skillProjectIds: options.localHints?.skillProjectIds,
      boundProjectId: options.localHints?.boundProjectId
    })
  }

  const envArgs = options.env ? ['--environment', options.env.id] : []
  const [psRes, setupRes, botRes] = await Promise.all([
    runOrcaJson<{ worktrees?: RawWorktreePsRow[] }>(['worktree', 'ps', '--limit', '80', ...envArgs], 15_000).catch(
      () => null
    ),
    runOrcaJson<{ setups?: RawProjectSetupRow[] }>(['project', 'setups', ...envArgs], 12_000).catch(() => null),
    !specialty
      ? runOrcaJson<{ bots?: RawBotRosterRow[] }>(['bot', 'list', ...envArgs], 10_000).catch(() => null)
      : Promise.resolve(null)
  ])

  const projectIdByRepo = new Map<string, string>()
  for (const s of setupRes?.setups ?? []) {
    if (!s.path || !s.displayName) continue
    if (s.repoId && s.projectId) projectIdByRepo.set(s.repoId, s.projectId)
    if (s.kind === 'folder' && s.displayName === '~') continue
    candidates.push({
      id: `repo:${s.repoId || s.id || s.displayName}`,
      name: s.displayName,
      branch: '',
      path: s.path,
      repo: s.displayName,
      ...(s.repoId ? { repoId: s.repoId } : {}),
      ...(s.projectId ? { projectId: s.projectId } : {}),
      isProjectRoot: true
    })
  }

  for (const w of psRes?.worktrees ?? []) {
    if (w.isArchived || w.botHome || w.workspaceKind === 'folder-workspace') continue
    if (!w.worktreeId || !w.path || w.worktreeId.startsWith('folder:')) continue
    if (w.displayName === '~' || w.repo === '~') continue
    candidates.push({
      id: w.worktreeId,
      name: w.displayName || basename(w.path) || w.worktreeId,
      branch: stripBranchPrefix(w.branch),
      path: w.path,
      ...(w.repo ? { repo: w.repo } : {}),
      ...(w.repoId ? { repoId: w.repoId } : {}),
      ...(w.repoId && projectIdByRepo.get(w.repoId) ? { projectId: projectIdByRepo.get(w.repoId) } : {}),
      ...(w.bot ? { bot: w.bot } : {}),
      ...(w.parent?.selector ? { parentSelector: w.parent.selector } : {}),
      ...(typeof w.lastActivityAt === 'number' ? { lastActivityAt: w.lastActivityAt } : {})
    })
  }

  if (!specialty && botRes?.bots) {
    const match = botRes.bots.find((b) => {
      if (!b.name || b.name.toLowerCase() !== options.botName.toLowerCase()) return false
      // When listing local bots without --environment, prefer bots without a remote `server` tag.
      if (!options.env && b.server) return false
      return true
    })
    if (match?.specialty) specialty = match.specialty
  }

  return rankBotTargetOptions(candidates, {
    botWorkspaceId: options.botWorkspaceId,
    botName: options.botName,
    specialty,
    skillProjectIds: options.localHints?.skillProjectIds,
    boundProjectId: options.localHints?.boundProjectId
  })
}

/** Creates a terminal tab in a paired remote environment's worktree. */
export async function createRemoteTerminal(
  envId: string,
  workspaceId: string,
  title: string,
  command: string
): Promise<{ terminalId: string }> {
  const res = await runOrcaJson<{ terminalId?: string; handle?: string; id?: string; terminal?: { handle?: string; id?: string } }>([
    'terminal',
    'create',
    '--environment',
    envId,
    '--worktree',
    worktreeSelector(workspaceId),
    '--title',
    title,
    '--command',
    command
  ])
  const terminalId = res?.terminalId ?? res?.handle ?? res?.id ?? res?.terminal?.handle ?? res?.terminal?.id
  if (!terminalId) throw new Error('Remote terminal.create did not return a terminal handle')
  return { terminalId }
}

/** Lists terminal handles in a paired remote environment's worktree. */
export async function listRemoteTerminals(envId: string, workspaceId: string): Promise<string[]> {
  const res = await runOrcaJson<{ terminals?: { id?: string; handle?: string; terminalId?: string }[] }>([
    'terminal',
    'list',
    '--environment',
    envId,
    '--worktree',
    worktreeSelector(workspaceId)
  ])
  return (res?.terminals ?? [])
    .map((t) => t.id ?? t.handle ?? t.terminalId)
    .filter((id): id is string => Boolean(id))
}

/** Focuses a terminal tab on a paired remote environment (and asks local desktop to show it). */
export async function focusRemoteTerminal(envId: string, terminalId: string): Promise<boolean> {
  const res = await runOrcaJson<{ navigated?: boolean; focused?: boolean }>([
    'terminal',
    'switch',
    '--environment',
    envId,
    '--terminal',
    terminalId
  ])
  return Boolean(res?.navigated ?? res?.focused ?? true)
}

/** Closes a terminal tab on a paired remote environment. */
export async function closeRemoteTerminal(envId: string, terminalId: string): Promise<void> {
  await runOrcaJson(['terminal', 'close', '--environment', envId, '--terminal', terminalId, '--tab'])
}

/** Reads recent output lines from a terminal on a paired remote environment. */
export async function readRemoteTerminal(envId: string, terminalId: string, limit = 200): Promise<{ status: string; text: string }> {
  const res = await runOrcaJson<{
    terminal?: { status?: string; tail?: string[] }
    status?: string
    tail?: string[]
  }>(['terminal', 'read', '--environment', envId, '--terminal', terminalId, '--limit', String(limit)], 12_000)
  const term = res?.terminal ?? res
  const tail = Array.isArray(term?.tail) ? term.tail : []
  return { status: term?.status ?? 'unknown', text: tail.join('\n') }
}

export type RemotePluginRow = {
  pluginKey?: string
  id?: string
  name?: string
  status?: string
}

/** Lists plugins installed on a paired remote Orca environment. */
export async function listRemotePlugins(envId: string): Promise<RemotePluginRow[]> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return []
  const res = await runOrcaJson<{ plugins?: RemotePluginRow[] }>(['plugin', 'list', '--environment', envId], 15_000)
  return Array.isArray(res?.plugins) ? res.plugins : []
}

export type RemoteAutoSetupResult = {
  ok: boolean
  code?: 'not_installed' | 'disabled' | 'no_worktree' | 'timeout' | 'token_missing' | 'error'
  token?: string
  port?: number
  address?: string
  message?: string
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')
}

/** Parses token & optional listening URL/port emitted by `mobilebridge bridge enable`. */
export function parseBridgeEnableOutput(raw: string): { token?: string; address?: string; port?: number } {
  const clean = stripAnsi(raw)
  const tokenMatch = /(?:^|\n)\s*Token:\s*([A-Za-z0-9_-]{8,})/m.exec(clean)
  const addrMatch = /listening on\s+(https?:\/\/[^\s]+)/i.exec(clean)
  const address = addrMatch?.[1]?.trim()
  let port: number | undefined
  if (address) {
    try {
      const parsed = new URL(address)
      const n = Number(parsed.port)
      if (Number.isFinite(n) && n > 0) port = n
    } catch {
      // Ignore malformed URLs.
    }
  }
  return {
    ...(tokenMatch?.[1] ? { token: tokenMatch[1].trim() } : {}),
    ...(address ? { address } : {}),
    ...(port ? { port } : {})
  }
}

export const REMOTE_BRIDGE_ENABLE_CMD =
  'sh -c \'U="$(id -u)"; D="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null)"; T="${TMPDIR:-/tmp}"; C=""; ' +
  'for P in "${D:+${D%/}/orca-angel-mobilebridge-$U/mobilebridge}" "${T%/}/orca-angel-mobilebridge-$U/mobilebridge" "${D:+${D%/}/orca-angel-mobilebridge/mobilebridge}" "$HOME/.local/bin/mobilebridge"; do ' +
  'case "$P" in /*) if [ -x "$P" ] && [ -O "$P" ]; then C="$P"; break; fi ;; esac; ' +
  'done; ' +
  'if [ -n "$C" ]; then "$C" bridge enable; else printf "\\n__MB_%s__\\n" NOCLI; fi; printf "\\n__MB_%s__\\n" DONE\''

export const SENTINEL_DONE_RE = /(?:^|\n)__MB_DONE__(?:\n|$)/
export const SENTINEL_NOCLI_RE = /(?:^|\n)__MB_NOCLI__(?:\n|$)/

/** Opt-in guided setup over Orca's native pairing: verifies Angel MobileBridge is installed & running
 *  on `env`, enables its Remote Bridge Server via an ephemeral terminal, and returns the Bridge token. */
export async function setupRemoteBridgeOverOrca(env: RemoteEnvironment): Promise<RemoteAutoSetupResult> {
  const mockPath = process.env.ANGEL_MOBILEBRIDGE_REMOTE_SETUP_MOCK
  if (mockPath) {
    try {
      const raw = JSON.parse(await readFile(mockPath, 'utf8')) as Record<string, RemoteAutoSetupResult>
      const hit = raw[env.id] ?? raw[env.name] ?? raw.default
      if (hit) return hit
    } catch (e) {
      return { ok: false, code: 'error', message: (e as Error).message }
    }
  }
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { ok: false, code: 'error', message: 'Orca CLI disabled in test mode' }
  }

  let plugins: RemotePluginRow[]
  try {
    plugins = await listRemotePlugins(env.id)
  } catch (e) {
    return { ok: false, code: 'error', message: (e as Error).message }
  }
  const hit = plugins.find(
    (p) =>
      p.pluginKey?.endsWith('.angel-mobilebridge') ||
      p.id === 'angel-mobilebridge' ||
      p.name === 'Angel MobileBridge'
  )
  if (!hit) {
    return { ok: false, code: 'not_installed', message: `Angel MobileBridge is not installed on ${env.name}.` }
  }
  if (hit.status && hit.status !== 'running') {
    return { ok: false, code: 'disabled', message: `Angel MobileBridge is ${hit.status} on ${env.name}.` }
  }

  let worktrees: WorkspaceInfo[]
  try {
    worktrees = await listEnvironmentWorktrees(env, true)
  } catch (e) {
    return { ok: false, code: 'error', message: (e as Error).message }
  }
  const wt = worktrees[0]
  if (!wt) {
    return { ok: false, code: 'no_worktree', message: `No active worktree found on ${env.name}.` }
  }

  let terminalId: string | undefined
  try {
    ;({ terminalId } = await createRemoteTerminal(env.id, wt.id, 'MobileBridge Setup', REMOTE_BRIDGE_ENABLE_CMD))
    const deadline = Date.now() + 20_000
    let lastText = ''
    let exitedSeen = false
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500))
      const read = await readRemoteTerminal(env.id, terminalId).catch(() => null)
      if (read?.text) lastText = read.text
      const clean = stripAnsi(lastText)
      const parsed = parseBridgeEnableOutput(clean)
      if (parsed.token) {
        return { ok: true, ...parsed }
      }
      if (SENTINEL_NOCLI_RE.test(clean)) {
        return {
          ok: false,
          code: 'disabled',
          message: `Angel MobileBridge worker is not ready on ${env.name}.`
        }
      }
      if (SENTINEL_DONE_RE.test(clean)) {
        return {
          ok: false,
          code: 'token_missing',
          message:
            clean
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && l !== '__MB_DONE__')
              .slice(-3)
              .join(' · ') || 'Bridge token was not printed.'
        }
      }
      if (read?.status === 'exited') {
        if (exitedSeen) {
          return {
            ok: false,
            code: 'token_missing',
            message:
              clean
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .slice(-3)
                .join(' · ') || 'Bridge token was not printed.'
          }
        }
        exitedSeen = true
      }
    }
    return { ok: false, code: 'timeout', message: `Timed out waiting for Bridge Server on ${env.name}.` }
  } catch (e) {
    return { ok: false, code: 'error', message: (e as Error).message }
  } finally {
    if (terminalId) {
      await closeRemoteTerminal(env.id, terminalId).catch(() => undefined)
    }
  }
}

/** Activates a remote worktree on its host. */
export async function activateRemoteWorkspace(envId: string, workspaceId: string): Promise<void> {
  await runOrcaJson(['worktree', 'activate', '--environment', envId, '--worktree', worktreeSelector(workspaceId)])
}

/** Attaches a simulator, emulator or Android phone to Orca's live Emulator pane (local or remote). */
export async function attachEmulator(options: {
  device: string
  workspaceId?: string
  envId?: string
  focus?: boolean
}): Promise<{ attached: boolean; message?: string }> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { attached: true, message: 'Skipped in test mode' }
  }
  const useWorktree = !isSyntheticWorkspaceId(options.workspaceId)
  const buildArgs = (withWorktree: boolean): string[] => {
    const args = ['emulator', 'attach', options.device]
    if (withWorktree && options.workspaceId) {
      args.push('--worktree', worktreeSelector(options.workspaceId))
    }
    if (options.envId) args.push('--environment', options.envId)
    if (options.focus !== false) args.push('--focus')
    return args
  }
  try {
    await runOrcaJson(buildArgs(useWorktree), 45_000)
    return { attached: true }
  } catch (e) {
    if (useWorktree) {
      try {
        await runOrcaJson(buildArgs(false), 45_000)
        return { attached: true }
      } catch {
        // Fall through to original error message.
      }
    }
    return { attached: false, message: (e as Error).message }
  }
}

let cachedSelfPluginKey: string | undefined

/** Opens one of Angel MobileBridge's own sidebar panels (e.g. `preview`) inside the local Orca window. */
export async function openPluginPanel(panelId: string): Promise<{ opened: boolean; message?: string }> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { opened: true }
  }
  try {
    if (!cachedSelfPluginKey) {
      const res = await runOrcaJson<{
        plugins?: { pluginKey?: string; name?: string; status?: string; panels?: { id?: string }[] }[]
      }>(['plugin', 'list'], 10_000)
      const hit =
        res?.plugins?.find(
          (p) => p.status === 'running' && p.panels?.some((panel) => panel.id === panelId) && p.name === 'Angel MobileBridge'
        ) ??
        res?.plugins?.find(
          (p) => p.panels?.some((panel) => panel.id === panelId) && p.pluginKey?.endsWith('.angel-mobilebridge')
        )
      cachedSelfPluginKey = hit?.pluginKey
    }
    if (!cachedSelfPluginKey) {
      return { opened: false, message: 'Could not determine Angel MobileBridge plugin key' }
    }
    await runOrcaJson(['plugin', 'open', cachedSelfPluginKey, '--panel', panelId], 10_000)
    return { opened: true }
  } catch (e) {
    return { opened: false, message: (e as Error).message }
  }
}

/** Opens (or reuses and focuses) an embedded Orca browser tab in the target worktree — used to
 *  display the live interactive remote simulator preview split beside the terminal. */
export async function openBrowserTab(options: {
  url: string
  workspaceId: string
  envId?: string
  split?: 'right' | 'left' | 'down' | 'up'
  focus?: boolean
  matchUrlPrefix?: string
}): Promise<{ opened: boolean; browserPageId?: string; message?: string }> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { opened: true, message: 'Skipped in test mode' }
  }
  const envArgs = options.envId ? ['--environment', options.envId] : []
  const wtArgs = ['--worktree', worktreeSelector(options.workspaceId)]
  try {
    if (options.matchUrlPrefix) {
      const listed = await runOrcaJson<{
        tabs?: { browserPageId?: string; index?: number; url?: string }[]
      }>(['tab', 'list', ...envArgs, ...wtArgs], 10_000).catch(() => null)
      const hit = listed?.tabs?.find((t) => t.url?.startsWith(options.matchUrlPrefix!))
      if (hit?.browserPageId) {
        if (hit.url !== options.url) {
          await runOrcaJson(['goto', ...envArgs, '--page', hit.browserPageId, '--url', options.url], 15_000)
        }
        if (options.focus !== false && typeof hit.index === 'number') {
          await runOrcaJson(['tab', 'switch', ...envArgs, ...wtArgs, '--index', String(hit.index)], 10_000).catch(
            () => undefined
          )
        }
        return { opened: true, browserPageId: hit.browserPageId }
      }
    }
    const createArgs = ['tab', 'create', ...envArgs, ...wtArgs, '--url', options.url]
    if (options.split) createArgs.push('--split', options.split)
    if (options.focus !== false) createArgs.push('--focus')
    const created = await runOrcaJson<{
      browserPageId?: string
      tab?: { browserPageId?: string }
    }>(createArgs, 20_000)
    return { opened: true, browserPageId: created?.browserPageId ?? created?.tab?.browserPageId }
  } catch (e) {
    return { opened: false, message: (e as Error).message }
  }
}

/** Parses `orca emulator devices --json` into Angel MobileBridge `Device[]` (used as a zero-config
 *  fallback when neither Bridge nor SSH is reachable on a paired remote host). */
export function parseOrcaEmulatorDevices(raw: readonly RawEmulatorDevice[]): Device[] {
  const out: Device[] = []
  for (const d of raw) {
    if (d.isAvailable === false) continue
    if (d.backend === 'ios') {
      const match = /SimRuntime\.(iOS|tvOS)-(\d+)-(\d+)(?:-(\d+))?(?:-[A-Za-z][A-Za-z0-9-]*)?/.exec(d.detail ?? '')
      if (!match) continue
      const osFamily: AppleOsFamily = match[1] === 'tvOS' ? 'tvos' : 'ios'
      const os = [match[2], match[3], match[4]].filter(Boolean).join('.')
      out.push({
        platform: 'ios',
        kind: 'simulator',
        udid: d.id,
        name: d.name,
        state: d.state === 'booted' ? 'booted' : 'shutdown',
        os,
        ...(osFamily === 'tvos' ? { osFamily } : {}),
        runtimeId: d.detail
      })
    } else if (d.backend === 'android') {
      const booted = d.state === 'booted' || d.state === 'connected' || d.state === 'device'
      const isEmulator = d.id.startsWith('emulator-') || /avd|emulator/i.test(d.detail ?? '') || d.state === 'shutdown'
      out.push({
        platform: 'android',
        kind: isEmulator ? 'simulator' : 'device',
        udid: d.id,
        name: d.name,
        state: isEmulator ? (booted ? 'booted' : 'shutdown') : booted ? 'connected' : 'unavailable',
        os: d.detail ?? ''
      })
    }
  }
  return out
}

/** Lists devices via `orca emulator devices [--environment <envId>] --json`. */
export async function listOrcaEmulatorDevices(envId?: string): Promise<Device[]> {
  const fixture = await readFixture()
  if (fixture) return fixture.emulatorDevices?.[envId ?? 'local'] ?? []
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') return []
  const args = ['emulator', 'devices']
  if (envId) args.push('--environment', envId)
  const raw = await runOrcaJson<RawEmulatorDevice[]>(args, 15_000)
  return parseOrcaEmulatorDevices(Array.isArray(raw) ? raw : [])
}

type RawAgentRow = {
  orcaSessionId?: string
  kind?: string
  agent?: string
  state?: string
  title?: string
  updatedAt?: number
}

type RawInstalledAgent = {
  id: string
  name?: string
  default?: boolean
}

export type SendToAgentResult = {
  sent: boolean
  mode?: 'chat' | 'launched' | 'bot'
  agent?: string
  title?: string
  message?: string
}

/** Sends a build failure or crash diagnostic handoff directly to an Orca Bot (local or paired server). */
export async function sendPromptToBot(options: {
  botName: string
  envName?: string
  subject: string
  prompt: string
}): Promise<SendToAgentResult> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { sent: true, mode: 'bot', agent: options.botName }
  }
  const tmpFile = join(await workDir(), `bot-fix-${randomBytes(6).toString('hex')}.txt`)
  try {
    await writeFile(tmpFile, options.prompt, { encoding: 'utf8', mode: 0o600 })
    const args = [
      'orchestration',
      'send',
      '--to',
      `bot:${options.botName}`,
      '--type',
      'handoff',
      '--subject',
      options.subject,
      '--body-file',
      tmpFile
    ]
    if (options.envName) {
      args.push('--on', options.envName)
    }
    await runOrcaJson(args, 20_000)
    return {
      sent: true,
      mode: 'bot',
      agent: options.botName
    }
  } catch (e) {
    return { sent: false, message: (e as Error).message }
  } finally {
    await rm(tmpFile, { force: true }).catch(() => undefined)
  }
}

/** Sends a build failure or crash diagnostic prompt to the active chat agent in `workspaceId`,
 *  or launches the host's default installed agent there when no chat exists yet. */
export async function sendPromptToWorktreeAgent(options: {
  workspaceId: string
  envId?: string
  prompt: string
}): Promise<SendToAgentResult> {
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI === '1') {
    return { sent: true, mode: 'chat', agent: 'test-agent', title: 'Test Session' }
  }
  const envArgs = options.envId ? ['--environment', options.envId] : []
  const wtArgs = ['--worktree', worktreeSelector(options.workspaceId)]
  try {
    const listed = await runOrcaJson<{ agents?: RawAgentRow[] }>(['agent', 'list', ...envArgs, ...wtArgs], 15_000).catch(
      () => ({ agents: [] as RawAgentRow[] })
    )
    const chats = (listed?.agents ?? [])
      .filter((a) => a.kind === 'chat' && Boolean(a.orcaSessionId))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const hit = chats[0]
    if (hit?.orcaSessionId) {
      const sessionId = hit.orcaSessionId.startsWith('orca_session_id:')
        ? hit.orcaSessionId
        : `orca_session_id:${hit.orcaSessionId}`
      await runOrcaJson(['agent', 'send', sessionId, options.prompt, ...envArgs], 20_000)
      const label = hit.agent ? hit.agent.charAt(0).toUpperCase() + hit.agent.slice(1) : 'AI'
      return {
        sent: true,
        mode: 'chat',
        agent: label,
        ...(hit.title ? { title: hit.title } : {})
      }
    }

    const installed = await runOrcaJson<{ agents?: RawInstalledAgent[] }>(['agent', 'installed', ...envArgs], 15_000)
    const agents = installed?.agents ?? []
    const chosen = agents.find((a) => a.default) ?? agents[0]
    if (!chosen) {
      return { sent: false, message: 'No installed AI agent found on this host.' }
    }
    await runOrcaJson(
      ['agent', 'launch', '--agent', chosen.id, ...wtArgs, '--prompt', options.prompt, '--focus', ...envArgs],
      30_000
    )
    return {
      sent: true,
      mode: 'launched',
      agent: chosen.name || chosen.id
    }
  } catch (e) {
    return { sent: false, message: (e as Error).message }
  }
}
