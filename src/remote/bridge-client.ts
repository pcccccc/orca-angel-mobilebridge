// HTTP JSON-RPC client talking to a remote Angel MobileBridge Bridge Server.
import type {
  Device,
  DevicePlatform,
  Platform,
  ProjectRef,
  XcodeStorageCleanRequest,
  XcodeStorageCleanResult,
  XcodeStorageReport
} from '../types'
import {
  RemoteAuthError,
  type RemoteBackend,
  type RemotePreviewRequest,
  type RemotePreviewResult,
  type RemoteRunPollResult,
  type RemoteRunStartRequest,
  type RemoteRunStartResult
} from './types'

type BridgeResponse<T> = { ok: true; result: T } | { ok: false; error?: string }

export class BridgeClient implements RemoteBackend {
  readonly kind = 'bridge' as const
  readonly label: string

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    label?: string
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.label = label ?? this.baseUrl
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json' }
    if (this.token) h.authorization = `Bearer ${this.token}`
    return h
  }

  async probe(): Promise<void> {
    const res = await fetch(`${this.baseUrl}/health`, {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(5_000)
    })
    if (res.status === 401) {
      throw new RemoteAuthError(
        `Remote bridge at ${this.baseUrl} rejected the token. Set the same token in Angel MobileBridge settings on both machines.`
      )
    }
    if (!res.ok) throw new Error(`Remote bridge health check failed (HTTP ${res.status})`)
  }

  private async rpc<T>(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rpc`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(timeoutMs)
    })
    const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as BridgeResponse<T>
    if (res.status === 401) {
      throw new RemoteAuthError(
        `Remote bridge at ${this.baseUrl} rejected the token. Set the same token in Angel MobileBridge settings on both machines.`
      )
    }
    if (!res.ok || !data.ok) {
      throw new Error((!data.ok && data.error) || `Bridge RPC ${method} failed (HTTP ${res.status})`)
    }
    return data.result
  }

  async findProjects(root: string): Promise<ProjectRef[]> {
    return (await this.rpc<{ projects: ProjectRef[] }>('projects.find', { root }, 20_000)).projects
  }

  listTargets(platform: Platform, project: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
    return this.rpc<{ schemes: string[]; appSchemes: string[] }>('targets.list', { platform, project }, 90_000)
  }

  async listConfigurations(platform: Platform, project: string, target?: string): Promise<string[]> {
    return (
      await this.rpc<{ configurations: string[] }>(
        'configurations.list',
        { platform, project, ...(target ? { target } : {}) },
        20_000
      )
    ).configurations
  }

  listDevices(): Promise<{ devices: Device[]; error?: string }> {
    return this.rpc<{ devices: Device[]; error?: string }>('devices.list', {}, 35_000)
  }

  async createSimulator(name: string, base: Device): Promise<string> {
    return (await this.rpc<{ udid: string }>('simulator.create', { name, base }, 30_000)).udid
  }

  async shutdownSimulator(platform: DevicePlatform, udid: string): Promise<void> {
    await this.rpc('simulator.shutdown', { platform, udid }, 25_000)
  }

  startRun(request: RemoteRunStartRequest): Promise<RemoteRunStartResult> {
    return this.rpc<RemoteRunStartResult>('run.start', request as unknown as Record<string, unknown>, 30_000)
  }

  signalFlutter(params: { statusFile: string; pid: number; signal: 'hotReload' | 'hotRestart' }): Promise<{ ok: boolean; message: string }> {
    return this.rpc<{ ok: boolean; message: string }>('run.signal', params as unknown as Record<string, unknown>, 10_000)
  }

  pollRun(params: {
    pid?: number
    statusFile: string
    logPath?: string
    outPath?: string
    lastRaw?: string
    includeLog?: boolean
  }): Promise<RemoteRunPollResult> {
    return this.rpc<RemoteRunPollResult>('run.poll', params as unknown as Record<string, unknown>, 15_000)
  }

  async stopRun(pid: number): Promise<void> {
    await this.rpc('run.stop', { pid }, 15_000)
  }

  async readFile(path: string, maxBytes?: number): Promise<string> {
    return (
      await this.rpc<{ content: string }>('log.read', { path, ...(maxBytes ? { maxBytes } : {}) }, 20_000)
    ).content
  }

  async preparePreview(request: RemotePreviewRequest): Promise<RemotePreviewResult> {
    const res = await this.rpc<{
      attached: boolean
      previewPath: string
      hasMjpeg: boolean
      hasH264?: boolean
      orientation?: RemotePreviewResult['orientation']
      message?: string
    }>(
      'preview.prepare',
      request as unknown as Record<string, unknown>,
      80_000
    )
    return {
      attached: res.attached,
      previewUrl: `${this.baseUrl}${res.previewPath}`,
      hasMjpeg: res.hasMjpeg,
      ...(res.hasH264 ? { hasH264: true } : {}),
      ...(res.orientation ? { orientation: res.orientation } : {}),
      ...(res.message ? { message: res.message } : {})
    }
  }

  scanXcodeStorage(): Promise<XcodeStorageReport> {
    return this.rpc<XcodeStorageReport>('storage.scan', {}, 60_000)
  }

  cleanXcodeStorage(request: XcodeStorageCleanRequest): Promise<XcodeStorageCleanResult> {
    return this.rpc<XcodeStorageCleanResult>(
      'storage.clean',
      request as unknown as Record<string, unknown>,
      180_000
    )
  }
}
