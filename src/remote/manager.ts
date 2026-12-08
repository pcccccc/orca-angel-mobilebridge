// Picks and caches the best RemoteBackend for each paired Orca environment:
// 1) Authenticated HTTP Bridge Server (preferred — zero SSH needed, dual-plugin mode)
// 2) Passwordless SSH ControlMaster fallback (when enabled and Bridge is unreachable)
import type { RemoteEnvironment } from '../types'
import { BridgeClient } from './bridge-client'
import { SshClient } from './ssh-client'
import {
  DEFAULT_BRIDGE_PORT,
  RemoteAuthError,
  resolveRemoteTarget,
  type RemoteBackend,
  type RemoteSettings
} from './types'

type BackendFactory = {
  createBridge: (url: string, token: string, label?: string) => RemoteBackend
  createSsh: (target: string, label?: string) => RemoteBackend
}

const DEFAULT_FACTORY: BackendFactory = {
  createBridge: (url, token, label) => new BridgeClient(url, token, label),
  createSsh: (target, label) => new SshClient(target, label)
}

export class RemoteManager {
  private readonly cache = new Map<string, { signature: string; backend: RemoteBackend }>()
  private readonly factory: BackendFactory

  constructor(
    private readonly getSettings: () => Promise<RemoteSettings>,
    factory: Partial<BackendFactory> = {}
  ) {
    this.factory = { ...DEFAULT_FACTORY, ...factory }
  }

  /** Drops any cached backend for `envId` (or all environments when omitted). */
  async invalidate(envId?: string): Promise<void> {
    if (envId) {
      const entry = this.cache.get(envId)
      this.cache.delete(envId)
      await entry?.backend.close?.().catch(() => undefined)
      return
    }
    const entries = [...this.cache.values()]
    this.cache.clear()
    await Promise.all(entries.map((e) => e.backend.close?.().catch(() => undefined)))
  }

  /** Returns a reachable RemoteBackend for `env`, probing Bridge first then SSH (if allowed). */
  async resolve(env: RemoteEnvironment, forceReprobe = false): Promise<RemoteBackend> {
    const settings = await this.getSettings()
    const target = resolveRemoteTarget(env, settings)
    const signature = JSON.stringify(target)
    const existing = this.cache.get(env.id)
    if (!forceReprobe && existing && existing.signature === signature) {
      return existing.backend
    }
    if (existing) {
      this.cache.delete(env.id)
      await existing.backend.close?.().catch(() => undefined)
    }

    const failures: string[] = []
    let authFailure: RemoteAuthError | null = null

    if (target.mode !== 'ssh' && target.bridgeUrl) {
      const bridge = this.factory.createBridge(target.bridgeUrl, target.bridgeToken, env.name)
      try {
        await bridge.probe()
        this.cache.set(env.id, { signature, backend: bridge })
        return bridge
      } catch (e) {
        if (e instanceof RemoteAuthError) {
          authFailure = e
          failures.push(`Bridge (${target.bridgeUrl}): ${e.message}`)
        } else {
          failures.push(`Bridge (${target.bridgeUrl}): ${(e as Error).message}`)
        }
      }
    }

    if (target.mode !== 'bridge' && target.sshTarget) {
      const ssh = this.factory.createSsh(target.sshTarget, env.name)
      try {
        await ssh.probe()
        this.cache.set(env.id, { signature, backend: ssh })
        return ssh
      } catch (e) {
        await ssh.close?.().catch(() => undefined)
        failures.push(`SSH (${target.sshTarget}): ${(e as Error).message}`)
      }
    }

    if (authFailure && target.mode === 'bridge') throw authFailure
    if (authFailure) {
      throw new RemoteAuthError(
        `${authFailure.message}${failures.length > 1 ? ` (SSH fallback also failed: ${failures[1]})` : ''}`
      )
    }

    const port = settings.bridgePort || DEFAULT_BRIDGE_PORT
    const host = env.host || env.name
    if (target.viaRelay && !target.bridgeUrl && !target.sshTarget) {
      throw new Error(
        `Remote host "${env.name}" is paired through Orca Relay (${host}), which cannot reach port ${port} directly. Connect both machines via Tailscale/WireGuard or an HTTPS reverse proxy, then enter a direct Bridge URL (e.g. https://your-mac.ts.net or http://<vpn-ip>:${port}) or SSH target.`
      )
    }
    const hint =
      target.mode === 'ssh'
        ? `Verify passwordless SSH to ${target.sshTarget ?? host}.`
        : `Install Angel MobileBridge on ${host} and enable its Remote Bridge Server (port ${port}) with a matching token, or configure passwordless SSH.`
    throw new Error(`Could not connect to remote host ${env.name}. ${hint}${failures.length ? `\n${failures.join('\n')}` : ''}`)
  }

  /** Returns the currently cached transport kind for `envId`, if connected. */
  transportOf(envId: string): 'bridge' | 'ssh' | undefined {
    return this.cache.get(envId)?.backend.kind
  }
}
