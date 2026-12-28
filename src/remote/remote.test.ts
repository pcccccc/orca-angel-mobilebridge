import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { assert, test } from 'orca/testing'
import { installCliSymlink, parseRequest, removeCliSymlink } from '../cli'
import { REMOTE_BRIDGE_ENABLE_CMD, isSyntheticWorkspaceId } from '../orca-cli'
import { isSafeDeviceId } from '../platforms'
import { workDir } from '../platforms/runner'
import { BridgeClient } from './bridge-client'
import {
  buildAndroidTextShellCommands,
  buildEmulatorDeviceScope,
  clearOrcaEmulatorKeySupportCache,
  findIosKeyboardDeleteCoords,
  isOrcaEmulatorKeyUnsupportedError,
  isServeSimAscii,
  startBridgeServer
} from './bridge-server'
import { H264AnnexBParser, H264PacketDecoder, avcCodecFromSps, encodeH264Packet } from './h264'
import { AdaptiveStreamController } from './jpeg-scaler'
import { RemoteManager } from './manager'
import { renderPreviewHtml } from './preview-page'
import { PreviewStreamPump, type PreviewFrameChunk } from './preview-pump'
import { SshClient } from './ssh-client'
import {
  DEFAULT_BRIDGE_PORT,
  RemoteAuthError,
  isRelayHost,
  isSafeHostname,
  isSafeSshTarget,
  parseHostOverrides,
  resolveRemoteTarget,
  type RemoteBackend,
  type RemoteSettings
} from './types'

test('parseHostOverrides and resolveRemoteTarget handle JSON and line formats', () => {
  const lines = parseHostOverrides(`
    # comment
    192.0.2.10 = http://192.0.2.10:49000/
    linux-box = ssh://dev@192.0.2.12
    mac-mini = dev@192.0.2.11
  `)
  assert.deepEqual(lines['192.0.2.10'], { bridgeUrl: 'http://192.0.2.10:49000', mode: 'bridge' })
  assert.deepEqual(lines['linux-box'], { sshTarget: 'dev@192.0.2.12', mode: 'ssh' })
  assert.deepEqual(lines['mac-mini'], { sshTarget: 'dev@192.0.2.11', mode: 'auto' })

  const settings: RemoteSettings = {
    bridgePort: DEFAULT_BRIDGE_PORT,
    bridgeToken: 'global-tok',
    sshFallback: true,
    sshUser: 'dev',
    hosts: JSON.stringify({
      '192.0.2.10': { bridgeUrl: 'http://192.0.2.10:48000', bridgeToken: 'custom-tok', mode: 'auto' }
    })
  }
  const resolved = resolveRemoteTarget({ id: 'env-1', name: '192.0.2.10', host: '192.0.2.10' }, settings)
  assert.equal(resolved.bridgeUrl, 'http://192.0.2.10:48000')
  assert.equal(resolved.bridgeToken, 'custom-tok')
  assert.equal(resolved.sshTarget, 'dev@192.0.2.10')
  assert.equal(resolved.mode, 'auto')
})

test('BridgeServer enforces token on non-loopback and authenticates RPC end-to-end', async () => {
  await assert.rejects(
    () => startBridgeServer({ bind: '0.0.0.0', port: 0, token: '' }),
    /requires a non-empty token/
  )

  const dir = await mkdtemp(join(tmpdir(), 'mobilebridge-bridge-test-'))
  const prevWorkDir = process.env.ANGEL_MOBILEBRIDGE_WORKDIR
  const prevRunner = process.env.ANGEL_MOBILEBRIDGE_RUNNER
  const prevDevices = process.env.ANGEL_MOBILEBRIDGE_DEVICES
  process.env.ANGEL_MOBILEBRIDGE_WORKDIR = join(dir, 'work')
  process.env.ANGEL_MOBILEBRIDGE_RUNNER = join(dir, 'runner.sh')
  process.env.ANGEL_MOBILEBRIDGE_DEVICES = join(dir, 'devices.json')

  await writeFile(process.env.ANGEL_MOBILEBRIDGE_RUNNER, 'sleep 4\n')
  await writeFile(
    process.env.ANGEL_MOBILEBRIDGE_DEVICES,
    JSON.stringify([
      { platform: 'ios', kind: 'simulator', udid: 'DUO-1', name: 'iPhone Duo', state: 'booted', os: '27.2' },
      { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9', state: 'shutdown', os: 'API 36' }
    ])
  )

  const repo = join(dir, 'repo')
  await mkdir(join(repo, 'App.xcworkspace'), { recursive: true })
  await mkdir(join(repo, 'android', 'app'), { recursive: true })
  await writeFile(join(repo, 'android', 'settings.gradle.kts'), 'rootProject.name = "Demo"\ninclude(":app")\n')
  await writeFile(
    join(repo, 'android', 'app', 'build.gradle.kts'),
    'plugins { id("com.android.application") }\nandroid { buildTypes { create("staging") {} } }\n'
  )

  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'secret-token-123' })
  try {
    const wrong = new BridgeClient(server.address, 'wrong-token')
    await assert.rejects(() => wrong.probe(), (err: unknown) => err instanceof RemoteAuthError)

    const client = new BridgeClient(server.address, 'secret-token-123')
    await client.probe()

    const projects = await client.findProjects(repo)
    assert.deepEqual(
      projects.map((p) => `${p.platform}:${p.label}`),
      ['ios:App.xcworkspace', 'android:android']
    )

    const targets = await client.listTargets('android', join(repo, 'android'))
    assert.deepEqual(targets, { schemes: [':app'], appSchemes: [':app'] })

    const configs = await client.listConfigurations('android', join(repo, 'android'), ':app')
    assert.deepEqual(configs, ['debug', 'release', 'staging'])

    const { devices } = await client.listDevices()
    assert.equal(devices.length, 2)
    assert.equal(devices[0]!.name, 'iPhone Duo')

    const started = await client.startRun({
      workspaceId: 'ws-remote',
      workspacePath: repo,
      platform: 'ios',
      config: {
        project: join(repo, 'App.xcworkspace'),
        scheme: 'App',
        configuration: 'Debug',
        destination: { platform: 'ios', kind: 'simulator', udid: 'DUO-1', name: 'iPhone Duo' }
      },
      openEmulator: false
    })
    assert.ok(started.pid > 0)
    assert.ok(started.followCommand.includes(started.outFile))

    await writeFile(started.outFile, '\x1b[1;36m▸ Building App (Debug)\x1b[0m\n[App] Compiling ContentView.swift\n')
    await writeFile(started.statusFile, 'building\n')
    const buildingPoll = await client.pollRun({
      pid: started.pid,
      statusFile: started.statusFile,
      logPath: started.logFile,
      outPath: started.outFile,
      lastRaw: 'preparing',
      includeLog: true
    })
    assert.equal(buildingPoll.rawStatus, 'building')
    assert.equal(buildingPoll.liveLog, '▸ Building App (Debug)\n[App] Compiling ContentView.swift')

    await writeFile(started.logFile, '/src/App.swift:9:3: error: bad token\n** BUILD FAILED **\n')
    await writeFile(started.statusFile, 'failed:Build failed\n')
    const polled = await client.pollRun({
      pid: started.pid,
      statusFile: started.statusFile,
      logPath: started.logFile,
      outPath: started.outFile,
      lastRaw: 'building'
    })
    assert.equal(polled.rawStatus, 'failed:Build failed')
    assert.deepEqual(polled.errors, ['App.swift:9:3: error: bad token', '** BUILD FAILED **'])

    const logContent = await client.readFile(started.logFile)
    assert.match(logContent, /bad token/)

    // Path traversal outside Angel MobileBridge logs must be refused with 403.
    await assert.rejects(() => client.readFile('/etc/passwd'), /outside Angel MobileBridge logs/)

    // Interactive preview session ticket: prepares URL without exposing master Bridge token.
    const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    try {
      const prep = await client.preparePreview({
        udid: 'DUO-1',
        workspaceId: 'ws-remote',
        name: 'iPhone Duo',
        platform: 'ios'
      })
      assert.equal(prep.attached, true)
      assert.match(prep.previewUrl, /\/preview\/[A-Za-z0-9_-]+$/)
      assert.equal(prep.previewUrl.includes('secret-token-123'), false)

      const pageRes = await fetch(prep.previewUrl)
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      assert.match(html, /iPhone Duo/)
      assert.match(html, /Angel MobileBridge Preview/)

      // Invalid preview ticket returns 404.
      const missingRes = await fetch(`${server.address}/preview/does-not-exist`)
      assert.equal(missingRes.status, 404)

      // Valid input actions (tap & gesture) succeed; invalid button returns 400.
      const tapRes = await fetch(`${prep.previewUrl}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 })
      })
      assert.equal(tapRes.status, 200)

      const gestureRes = await fetch(`${prep.previewUrl}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'gesture',
          points: [
            { x: 0.5, y: 0.7 },
            { x: 0.5, y: 0.5 },
            { x: 0.5, y: 0.3 }
          ]
        })
      })
      assert.equal(gestureRes.status, 200)

      const badBtn = await fetch(`${prep.previewUrl}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'button', name: 'evil;rm -rf /' })
      })
      assert.equal(badBtn.status, 400)

      // PreviewStreamPump tracks target state, forwards input, and pushes chunked frames to subscribers.
      const pushed: { panelId: string; seq: number; idx: number; total: number; len: number }[] = []
      const pump = new PreviewStreamPump({
        onChunk: (panelId, pkt) => {
          pushed.push({ panelId, seq: pkt.seq, idx: pkt.idx, total: pkt.total, len: pkt.chunk.length })
        }
      })
      const state = pump.setTarget({
        previewUrl: prep.previewUrl,
        hasMjpeg: false,
        deviceName: 'iPhone Duo',
        host: '192.0.2.10',
        platform: 'ios',
        udid: 'DUO-1',
        workspaceId: 'ws-remote'
      })
      assert.equal(state.active, true)
      assert.equal(state.deviceName, 'iPhone Duo')
      const pumpTap = await pump.sendInput({ action: 'tap', x: 0.4, y: 0.6 })
      assert.equal(pumpTap.ok, true)
      const pumpGesture = await pump.sendInput({
        action: 'gesture',
        points: [
          { x: 0.5, y: 0.7 },
          { x: 0.5, y: 0.3 }
        ]
      })
      assert.equal(pumpGesture.ok, true)
      const pumpRotate = await pump.sendInput({ action: 'rotate', orientation: 'landscape_left' })
      assert.equal(pumpRotate.ok, true)
      assert.equal(pump.state().orientation, 'landscape_left')
      assert.equal(pump.state().isFoldable, true)
      // Bridge remembers orientation per UDID across preparePreview calls, and PreviewStreamPump
      // preserves orientation when reconnecting to the same device instead of resetting to portrait.
      const prepAfterRotate = await client.preparePreview({
        udid: 'DUO-1',
        workspaceId: 'ws-remote',
        name: 'iPhone Duo',
        platform: 'ios'
      })
      assert.equal(prepAfterRotate.orientation, 'landscape_left')
      const reconnected = pump.setTarget({
        previewUrl: prepAfterRotate.previewUrl,
        hasMjpeg: false,
        deviceName: 'iPhone Duo',
        host: '192.0.2.10',
        platform: 'ios',
        udid: 'DUO-1',
        workspaceId: 'ws-remote'
      })
      assert.equal(reconnected.orientation, 'landscape_left')
      const synced = pump.setTarget({
        previewUrl: prepAfterRotate.previewUrl,
        hasMjpeg: false,
        deviceName: 'iPhone Duo',
        host: '192.0.2.10',
        platform: 'ios',
        udid: 'DUO-1',
        workspaceId: 'ws-remote',
        orientation: 'landscape_right'
      })
      assert.equal(synced.orientation, 'landscape_right')
      const pumpFold = await pump.sendInput({ action: 'fold', angle: 120 })
      assert.equal(pumpFold.ok, true)
      assert.equal(pump.state().hingeAngle, 120)
      const pumpDark = await pump.sendInput({ action: 'appearance', style: 'dark' })
      assert.equal(pumpDark.ok, true)
      assert.equal(pump.state().appearance, 'dark')
      assert.equal(pump.state().quality, 'auto')
      const pumpFast = await pump.sendInput({ action: 'quality', quality: 'fast' })
      assert.equal(pumpFast.ok, true)
      assert.equal(pump.state().quality, 'fast')
      const pumpHd = await pump.sendInput({ action: 'quality', preset: 'hd' })
      assert.equal(pumpHd.ok, true)
      assert.equal(pump.state().quality, 'hd')
      const pumpTvMenu = await pump.sendInput({ action: 'button', name: 'menu' })
      assert.equal(pumpTvMenu.ok, true)
      const pumpBad = await pump.sendInput({ action: 'button', name: 'bad' })
      assert.equal(pumpBad.ok, false)

      // Push-mode + ring-buffer test: large frame splits cleanly <= 220 KB per chunk for subscribed panels.
      const frame1 = 'A'.repeat(300_000)
      const frame2 = 'B'.repeat(150_000)
      ;(pump as unknown as { pushFrame: (b64: string, mime: 'image/jpeg', mode: 'mjpeg') => void }).pushFrame(
        frame1,
        'image/jpeg',
        'mjpeg'
      )
      ;(pump as unknown as { pushFrame: (b64: string, mime: 'image/jpeg', mode: 'mjpeg') => void }).pushFrame(
        frame2,
        'image/jpeg',
        'mjpeg'
      )
      // Subscribing defers pushing the cached frame (seq 2) past RPC return so the panel cannot wipe chunkBuffer.
      pump.subscribe('panel-preview-1', true)
      assert.equal(pushed.length, 0)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(pushed.length, 1)
      assert.equal(pushed[0]!.panelId, 'panel-preview-1')
      assert.equal(pushed[0]!.seq, 2)
      assert.equal(pushed[0]!.total, 1)
      assert.equal(pushed[0]!.len, 150_000)

      // Pushing a 300 KB frame immediately after seq 2 is smoothly paced across the 10s budget,
      // then splits cleanly into 2 chunks <= 220 KB each.
      ;(pump as unknown as { pushFrame: (b64: string, mime: 'image/jpeg', mode: 'mjpeg') => void }).pushFrame(
        frame1,
        'image/jpeg',
        'mjpeg'
      )
      assert.equal(pushed.length, 1)
      await new Promise((r) => setTimeout(r, 140))
      assert.equal(pushed.length, 3)
      assert.equal(pushed[1]!.seq, 3)
      assert.equal(pushed[1]!.idx, 0)
      assert.equal(pushed[1]!.total, 2)
      assert.equal(pushed[1]!.len, 220_000)
      assert.equal(pushed[2]!.idx, 1)
      assert.equal(pushed[2]!.len, 80_000)

      // Heartbeat without reset does not re-push an already-seen frame, while reset=true (tab switch / remount) does.
      pump.subscribe('panel-preview-1', true, false)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(pushed.length, 3)
      pump.subscribe('panel-preview-1', true, true)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(pushed.length, 5)
      assert.equal(pushed[3]!.seq, 3)
      assert.equal(pushed[3]!.idx, 0)
      assert.equal(pushed[4]!.idx, 1)

      pump.subscribe('panel-preview-1', false)

      const chunk2 = await pump.nextFrame({ seq: 1, offset: 80_000, maxChunk: 80_000 })
      assert.equal(chunk2.ok, true)
      assert.equal(chunk2.seq, 1)
      assert.equal(chunk2.chunk?.length, 80_000)
      pump.close()
    } finally {
      if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
      else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    }

    await client.stopRun(started.pid)
  } finally {
    await server.close()
    if (prevWorkDir === undefined) delete process.env.ANGEL_MOBILEBRIDGE_WORKDIR
    else process.env.ANGEL_MOBILEBRIDGE_WORKDIR = prevWorkDir
    if (prevRunner === undefined) delete process.env.ANGEL_MOBILEBRIDGE_RUNNER
    else process.env.ANGEL_MOBILEBRIDGE_RUNNER = prevRunner
    if (prevDevices === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DEVICES
    else process.env.ANGEL_MOBILEBRIDGE_DEVICES = prevDevices
    await rm(dir, { recursive: true, force: true })
  }
})

function stubBackend(kind: 'bridge' | 'ssh', probeImpl: () => Promise<void>): RemoteBackend {
  return {
    kind,
    label: kind,
    probe: probeImpl,
    findProjects: async () => [],
    listTargets: async () => ({ schemes: [], appSchemes: [] }),
    listConfigurations: async () => ['Debug'],
    listDevices: async () => ({ devices: [] }),
    createSimulator: async () => 'UDID',
    shutdownSimulator: async () => undefined,
    startRun: async () => ({ pid: 1, statusFile: '', logFile: '', outFile: '', followCommand: '' }),
    pollRun: async () => ({ alive: false, rawStatus: '' }),
    stopRun: async () => undefined,
    readFile: async () => ''
  }
}

test('RemoteManager prefers Bridge, falls back to SSH, and preserves RemoteAuthError', async () => {
  const env = { id: 'env-1', name: '192.0.2.10', host: '192.0.2.10' }
  const baseSettings: RemoteSettings = {
    bridgePort: 47821,
    bridgeToken: 'tok',
    sshFallback: true,
    sshUser: '',
    hosts: ''
  }

  // 1) Bridge healthy → picks bridge without probing SSH.
  let sshProbed = false
  const m1 = new RemoteManager(async () => baseSettings, {
    createBridge: () => stubBackend('bridge', async () => undefined),
    createSsh: () =>
      stubBackend('ssh', async () => {
        sshProbed = true
      })
  })
  const b1 = await m1.resolve(env)
  assert.equal(b1.kind, 'bridge')
  assert.equal(sshProbed, false)

  // 2) Bridge offline + sshFallback true → falls back to SSH.
  const m2 = new RemoteManager(async () => baseSettings, {
    createBridge: () => stubBackend('bridge', async () => { throw new Error('ECONNREFUSED') }),
    createSsh: () => stubBackend('ssh', async () => undefined)
  })
  const b2 = await m2.resolve(env)
  assert.equal(b2.kind, 'ssh')

  // 3) Bridge auth failure + SSH denied → surfaces RemoteAuthError instead of generic error.
  const m3 = new RemoteManager(async () => baseSettings, {
    createBridge: () => stubBackend('bridge', async () => { throw new RemoteAuthError('bad token') }),
    createSsh: () => stubBackend('ssh', async () => { throw new Error('Permission denied') })
  })
  await assert.rejects(() => m3.resolve(env), (e: unknown) => e instanceof RemoteAuthError)

  // 4) sshFallback false → never tries SSH.
  let sshTriedWhenDisabled = false
  const m4 = new RemoteManager(async () => ({ ...baseSettings, sshFallback: false }), {
    createBridge: () => stubBackend('bridge', async () => { throw new Error('ECONNREFUSED') }),
    createSsh: () =>
      stubBackend('ssh', async () => {
        sshTriedWhenDisabled = true
      })
  })
  await assert.rejects(() => m4.resolve(env), /Could not connect to remote host 192\.0\.2\.10/)
  assert.equal(sshTriedWhenDisabled, false)
})

test('PreviewStreamPump triggers onExpired and clears dead session on HTTP 404', async () => {
  const deadServer = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'Preview session expired' }))
  })
  await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = deadServer.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    let expiredTarget: string | undefined
    const pump = new PreviewStreamPump({
      onExpired: (target) => {
        expiredTarget = target.udid
      }
    })
    pump.setTarget({
      previewUrl: `http://127.0.0.1:${port}/preview/stale-ticket`,
      hasMjpeg: true,
      deviceName: 'iPhone Duo',
      host: '192.0.2.10',
      platform: 'ios',
      udid: 'DUO-EXPIRED',
      workspaceId: 'ws-expired'
    })
    pump.subscribe('panel-preview-expired', true, true)
    for (let i = 0; i < 40 && !expiredTarget; i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(expiredTarget, 'DUO-EXPIRED')
    assert.equal(pump.state().active, false)
    pump.close()
  } finally {
    await new Promise<void>((resolve) => deadServer.close(() => resolve()))
  }
})

test('AdaptiveStreamController steps down under WAN congestion and recovers cleanly', () => {
  const ctrl = new AdaptiveStreamController()
  assert.equal(ctrl.spec().tier, 0)
  assert.equal(ctrl.spec().scalePreset, 'auto')
  assert.equal(ctrl.spec().allowRawSharpen, true)

  // Single mild stall does not step down yet; second stall within 3s drops to tier 1 (560p).
  assert.equal(ctrl.noteCongestion(90, 2_000), false)
  assert.equal(ctrl.noteCongestion(95, 2_500), true)
  assert.equal(ctrl.spec().tier, 1)
  assert.equal(ctrl.spec().scalePreset, 'fast')
  assert.equal(ctrl.spec().allowRawSharpen, false)

  // Cooldown suppresses immediate plunge; severe drain after 1.5s drops to tier 2 (420p).
  assert.equal(ctrl.noteCongestion(200, 3_000), false)
  assert.equal(ctrl.noteCongestion(200, 4_200), true)
  assert.equal(ctrl.spec().tier, 2)
  assert.equal(ctrl.spec().scalePreset, 'low')
  assert.equal(ctrl.spec().minIntervalMs, 105)

  // Clean frames recover one tier at a time after 8s of smooth flow.
  let t = 4_500
  for (let i = 0; i < 11; i++) {
    t += 500
    assert.equal(ctrl.noteCleanFrame(t), false)
  }
  assert.equal(ctrl.noteCleanFrame(12_300), true)
  assert.equal(ctrl.spec().tier, 1)
  assert.equal(ctrl.spec().scalePreset, 'fast')

  for (let i = 0; i < 11; i++) {
    assert.equal(ctrl.noteCleanFrame(13_000 + i * 500), false)
  }
  assert.equal(ctrl.noteCleanFrame(20_500), true)
  assert.equal(ctrl.spec().tier, 0)
  assert.equal(ctrl.spec().allowRawSharpen, true)
})

test('isRelayHost and RemoteManager guide users when paired via Orca Relay', async () => {
  assert.equal(isRelayHost('relay.orca.sh'), true)
  assert.equal(isRelayHost('us-west.relay.example.com'), true)
  assert.equal(isRelayHost('ws-relay-01.orca.dev'), true)
  assert.equal(isRelayHost('mac-mini.ts.net'), false)
  assert.equal(isRelayHost('192.0.2.10'), false)

  const env = { id: 'env-relay', name: 'Office Mac', host: 'relay.orca.sh' }
  const settings: RemoteSettings = {
    bridgePort: 47821,
    bridgeToken: 'tok',
    sshFallback: true,
    sshUser: '',
    hosts: ''
  }
  const resolved = resolveRemoteTarget(env, settings)
  assert.equal(resolved.viaRelay, true)
  assert.equal(resolved.bridgeUrl, undefined)
  assert.equal(resolved.sshTarget, undefined)

  // Should fail immediately with Tailscale/HTTPS guidance without attempting a pointless probe.
  let probed = false
  const mgr = new RemoteManager(async () => settings, {
    createBridge: () =>
      stubBackend('bridge', async () => {
        probed = true
      }),
    createSsh: () =>
      stubBackend('ssh', async () => {
        probed = true
      })
  })
  await assert.rejects(() => mgr.resolve(env), /Orca Relay.*Tailscale\/WireGuard.*https:\/\//i)
  assert.equal(probed, false)

  // Explicit HTTPS bridge override bypasses relay guard and connects cleanly.
  const overridden = resolveRemoteTarget(env, {
    ...settings,
    hosts: JSON.stringify({ 'env-relay': { bridgeUrl: 'https://office-mac.ts.net' } })
  })
  assert.equal(overridden.viaRelay, undefined)
  assert.equal(overridden.bridgeUrl, 'https://office-mac.ts.net')
})

function rawHttp(
  port: number,
  opts: { method: string; path: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      }
    )
    req.on('error', rejectReq)
    if (opts.body) req.write(opts.body)
    req.end()
  })
}

test('BridgeServer hardens loopback auth, Host header, Content-Type, run.poll paths, and owned PIDs', async () => {
  // Empty tokens are rejected even on loopback binds.
  for (const bind of ['127.0.0.1', 'localhost', '::1', '0.0.0.0']) {
    await assert.rejects(() => startBridgeServer({ bind, port: 0, token: '' }), /requires a non-empty token/)
  }

  const dir = await mkdtemp(join(tmpdir(), 'mobilebridge-sec-test-'))
  const prevWorkDir = process.env.ANGEL_MOBILEBRIDGE_WORKDIR
  const prevRunner = process.env.ANGEL_MOBILEBRIDGE_RUNNER
  process.env.ANGEL_MOBILEBRIDGE_WORKDIR = join(dir, 'work')
  process.env.ANGEL_MOBILEBRIDGE_RUNNER = join(dir, 'runner.sh')
  await writeFile(process.env.ANGEL_MOBILEBRIDGE_RUNNER, 'sleep 4\n')

  const outsideSecret = join(dir, 'outside-secret.txt')
  await writeFile(outsideSecret, 'TOP_SECRET_SHOULD_NOT_BE_READ\n')

  const token = 'loopback-secret-tok'
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token })
  try {
    // 1) DNS rebinding / unexpected Host header rejected on loopback.
    const badHost = await rawHttp(server.port, {
      method: 'GET',
      path: '/health',
      headers: { host: `evil.example:${server.port}`, authorization: `Bearer ${token}` }
    })
    assert.equal(badHost.status, 403)

    // 2) Missing Bearer token rejected on loopback.
    const noAuth = await rawHttp(server.port, {
      method: 'POST',
      path: '/rpc',
      headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'devices.list', params: {} })
    })
    assert.equal(noAuth.status, 401)

    // 3) CORS-simple text/plain Content-Type rejected on POST /rpc even with valid Bearer token.
    const plainCt = await rawHttp(server.port, {
      method: 'POST',
      path: '/rpc',
      headers: {
        host: `127.0.0.1:${server.port}`,
        authorization: `Bearer ${token}`,
        'content-type': 'text/plain'
      },
      body: JSON.stringify({ method: 'devices.list', params: {} })
    })
    assert.equal(plainCt.status, 415)

    const client = new BridgeClient(server.address, token)

    // 4) run.poll refuses statusFile/logPath/outPath outside workDir.
    await assert.rejects(() => client.pollRun({ statusFile: outsideSecret }), /outside Angel MobileBridge logs/)
    await assert.rejects(
      () => client.pollRun({ statusFile: join(dir, 'work', 'status.txt'), logPath: outsideSecret }),
      /outside Angel MobileBridge logs/
    )
    await assert.rejects(
      () => client.pollRun({ statusFile: join(dir, 'work', 'status.txt'), outPath: outsideSecret }),
      /outside Angel MobileBridge logs/
    )

    // 5) run.poll never reads crashed:<detail> when detail points outside allowed log roots.
    await mkdir(join(dir, 'work'), { recursive: true, mode: 0o700 })
    const validStatus = join(dir, 'work', 'status-crash.txt')
    await writeFile(validStatus, `crashed:${outsideSecret}\n`)
    const crashPoll = await client.pollRun({ statusFile: validStatus, lastRaw: 'running' })
    assert.equal(crashPoll.crashPath, undefined)
    assert.equal(crashPoll.crashSummary, undefined)

    // 6) run.stop refuses arbitrary PIDs not started by this bridge instance.
    await assert.rejects(() => client.stopRun(999_999), /not owned by this Bridge Server/)

    // 7) log.read clamps negative maxBytes safely instead of mis-slicing the buffer.
    const bigLog = join(dir, 'work', 'big.log')
    await writeFile(bigLog, 'A'.repeat(2048))
    const negRead = await client.readFile(bigLog, -5)
    assert.equal(negRead.length, 2048)
  } finally {
    await server.close()
    if (prevWorkDir === undefined) delete process.env.ANGEL_MOBILEBRIDGE_WORKDIR
    else process.env.ANGEL_MOBILEBRIDGE_WORKDIR = prevWorkDir
    if (prevRunner === undefined) delete process.env.ANGEL_MOBILEBRIDGE_RUNNER
    else process.env.ANGEL_MOBILEBRIDGE_RUNNER = prevRunner
    await rm(dir, { recursive: true, force: true })
  }
})

test('SSH target validation and SshClient block option injection', () => {
  assert.equal(isSafeHostname('192.0.2.10'), true)
  assert.equal(isSafeHostname('mac-mini.local'), true)
  assert.equal(isSafeHostname('-oProxyCommand=id'), false)
  assert.equal(isSafeHostname('bad host'), false)

  assert.equal(isSafeSshTarget('dev@192.0.2.10'), true)
  assert.equal(isSafeSshTarget('mac-mini.ts.net'), true)
  assert.equal(isSafeSshTarget('-oProxyCommand=id'), false)
  assert.equal(isSafeSshTarget('dev@-oProxyCommand=id'), false)
  assert.equal(isSafeSshTarget('-baduser@192.0.2.10'), false)
  assert.equal(isSafeSshTarget('dev@192.0.2.10 -oProxyCommand=id'), false)
  assert.equal(isSafeSshTarget('dev@192.0.2.10\nwhoami'), false)

  const parsedLines = parseHostOverrides(`
    evil1 = -oProxyCommand=id
    evil2 = ssh://-oProxyCommand=id
    evil3 = dev@-host
    good = ssh://dev@192.0.2.10
  `)
  assert.equal(parsedLines.evil1, undefined)
  assert.equal(parsedLines.evil2, undefined)
  assert.equal(parsedLines.evil3, undefined)
  assert.deepEqual(parsedLines.good, { sshTarget: 'dev@192.0.2.10', mode: 'ssh' })

  const parsedJson = parseHostOverrides(JSON.stringify({ evil: { sshTarget: '-oProxyCommand=id', mode: 'ssh' } }))
  assert.equal(parsedJson.evil?.sshTarget, undefined)

  const baseSettings: RemoteSettings = {
    bridgePort: DEFAULT_BRIDGE_PORT,
    bridgeToken: '',
    sshFallback: false,
    sshUser: '-oProxyCommand=id',
    hosts: ''
  }
  const fromBadEnv = resolveRemoteTarget({ id: 'e1', name: '-oProxyCommand=id' }, baseSettings)
  assert.equal(fromBadEnv.sshTarget, undefined)
  assert.equal(fromBadEnv.bridgeUrl, undefined)

  const fromBadUser = resolveRemoteTarget({ id: 'e2', name: '192.0.2.10', host: '192.0.2.10' }, baseSettings)
  assert.equal(fromBadUser.sshTarget, '192.0.2.10')

  assert.throws(() => new SshClient('-oProxyCommand=id'), /Invalid SSH target/)
  assert.throws(() => new SshClient('dev@host -v'), /Invalid SSH target/)
  const validClient = new SshClient('dev@192.0.2.10')
  assert.equal(validClient.label, 'dev@192.0.2.10')
})

test('workDir creates a per-user 0700 directory', async () => {
  const prev = process.env.ANGEL_MOBILEBRIDGE_WORKDIR
  delete process.env.ANGEL_MOBILEBRIDGE_WORKDIR
  try {
    const dir = await workDir()
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
    assert.ok(dir.endsWith(`orca-angel-mobilebridge-${uid}`), `unexpected workDir: ${dir}`)
    const st = await stat(dir)
    assert.equal(st.mode & 0o777, 0o700)
  } finally {
    if (prev !== undefined) process.env.ANGEL_MOBILEBRIDGE_WORKDIR = prev
  }
})

test('installCliSymlink and removeCliSymlink only manage Angel MobileBridge symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-cli-link-test-'))
  try {
    const work = join(root, 'work')
    const binDir = join(root, 'bin')
    const cliPath = join(work, 'mobilebridge')
    const foreignTarget = join(root, 'other-tool')
    await mkdir(work, { recursive: true, mode: 0o700 })
    await writeFile(cliPath, '#!/bin/bash\n')
    await writeFile(foreignTarget, '#!/bin/bash\n')

    // 1) Clean install + idempotent re-install + clean removal.
    await installCliSymlink(cliPath, work, binDir)
    assert.equal(await readlink(join(binDir, 'mobilebridge')), cliPath)
    await installCliSymlink(cliPath, work, binDir)
    await removeCliSymlink(work, binDir)

    // 2) Refuses to overwrite or remove a regular file.
    await writeFile(join(binDir, 'mobilebridge'), 'regular file')
    await assert.rejects(() => installCliSymlink(cliPath, work, binDir), /not a symlink/)
    await assert.rejects(() => removeCliSymlink(work, binDir), /not managed/)
    await rm(join(binDir, 'mobilebridge'))

    // 3) Refuses to overwrite or remove a foreign symlink.
    await symlink(foreignTarget, join(binDir, 'mobilebridge'))
    await assert.rejects(() => installCliSymlink(cliPath, work, binDir), /refusing to overwrite/)
    await assert.rejects(() => removeCliSymlink(work, binDir), /not managed/)
    assert.equal(await readlink(join(binDir, 'mobilebridge')), foreignTarget)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('CLI parseRequest rejects duplicate fields and REMOTE_BRIDGE_ENABLE_CMD + SSH script pass shell syntax checks', async () => {
  assert.deepEqual(parseRequest('cmd\tstatus\ncwd\t/Users/dev/App\n'), { cmd: 'status', cwd: '/Users/dev/App' })
  assert.equal(parseRequest('cmd\tstatus\ncmd\tbridge\n'), null)
  assert.equal(parseRequest('cmd\tstatus\nbad-line-without-tab\n'), null)

  // Verify REMOTE_BRIDGE_ENABLE_CMD parses cleanly under /bin/sh and never runs a relative path.
  execFileSync('/bin/sh', ['-n', '-c', REMOTE_BRIDGE_ENABLE_CMD])
  assert.ok(REMOTE_BRIDGE_ENABLE_CMD.includes('case "$P" in /*)'))

  // Verify the rendered SSH findProjects bash script passes `bash -n` and extracts Gradle rootProject.name.
  const sshSrc = await readFile(join(process.cwd(), 'src/remote/ssh-client.ts'), 'utf8')
  const match = sshSrc.match(/async findProjects\(root: string\)[\s\S]*?const script = `([\s\S]*?)`\n/)
  assert.ok(match?.[1], 'findProjects script not found')
  const rendered = new Function(`return \`${match[1].replace(/\$\{qRoot\}/g, "'/tmp'")}\``)() as string
  execFileSync('/bin/bash', ['-n'], { input: rendered })
  const sedLine = rendered.split('\n').find((l) => l.includes('rootProject'))
  assert.ok(sedLine, 'rootProject sed line not found')
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-sed-test-'))
  try {
    const f1 = join(root, 'settings.gradle.kts')
    const f2 = join(root, 'settings.gradle')
    await writeFile(f1, 'rootProject.name = "DemoApp"\n')
    await writeFile(f2, "rootProject.name = 'Brewlog'\n")
    const n1 = execFileSync('/bin/bash', ['-c', `settings="$1"; ${sedLine}; printf '%s' "$name"`, '_', f1]).toString()
    const n2 = execFileSync('/bin/bash', ['-c', `settings="$1"; ${sedLine}; printf '%s' "$name"`, '_', f2]).toString()
    assert.equal(n1, 'DemoApp')
    assert.equal(n2, 'Brewlog')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('H264AnnexBParser and wire framing assemble keyframes with SPS/PPS and parse codec string', () => {
  const sps = Buffer.from([0x67, 0x64, 0x00, 0x28, 0xac, 0xd9, 0x40])
  const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80])
  const orphanP = Buffer.from([0x41, 0x9a, 0x01, 0x02])
  const idr = Buffer.from([0x65, 0x88, 0x84, 0x21, 0xaa])
  const p1 = Buffer.from([0x41, 0x9a, 0x11, 0x22])
  const sc4 = Buffer.from([0x00, 0x00, 0x00, 0x01])
  const sc3 = Buffer.from([0x00, 0x00, 0x01])

  assert.equal(avcCodecFromSps(sps), 'avc1.640028')

  const parser = new H264AnnexBParser()
  const rawStream = Buffer.concat([sc4, orphanP, sc4, sps, sc3, pps, sc4, idr, sc4, p1])
  // Feed in tiny 5-byte chunks to stress incremental boundary splitting.
  const units = []
  for (let i = 0; i < rawStream.length; i += 5) {
    units.push(...parser.push(rawStream.subarray(i, i + 5)))
  }
  units.push(...parser.flushIdleTail())

  // Orphan P-frame before first IDR is dropped; IDR gets SPS+PPS prepended; trailing P-frame flushes cleanly.
  assert.equal(units.length, 2)
  assert.equal(units[0]!.keyframe, true)
  assert.equal(units[0]!.codec, 'avc1.640028')
  assert.ok(units[0]!.data.includes(sps))
  assert.ok(units[0]!.data.includes(pps))
  assert.ok(units[0]!.data.includes(idr))
  assert.equal(units[1]!.keyframe, false)
  assert.ok(units[1]!.data.includes(p1))

  // Wire framing round-trip across fragmented chunks.
  const wire = Buffer.concat([
    encodeH264Packet(units[0]!.data, { keyframe: true, timestampMs: 120 }),
    encodeH264Packet(units[1]!.data, { keyframe: false, duoInner: true, timestampMs: 136 })
  ])
  const dec = new H264PacketDecoder()
  const decoded = []
  for (let i = 0; i < wire.length; i += 7) {
    decoded.push(...dec.push(wire.subarray(i, i + 7)))
  }
  assert.equal(decoded.length, 2)
  assert.equal(decoded[0]!.keyframe, true)
  assert.equal(decoded[0]!.timestampMs, 120)
  assert.ok(decoded[0]!.data.equals(units[0]!.data))
  assert.equal(decoded[1]!.keyframe, false)
  assert.equal(decoded[1]!.duoInner, true)
  assert.equal(decoded[1]!.timestampMs, 136)
  assert.ok(decoded[1]!.data.equals(units[1]!.data))
})

test('PreviewStreamPump micro-batches high-FPS MJPEG frames into a single panels.post', async () => {
  const makeJpeg = (tag: number) => {
    const body = Buffer.alloc(140, tag)
    body[0] = 0xff
    body[1] = 0xd8
    body[body.length - 2] = 0xff
    body[body.length - 1] = 0xd9
    return body
  }
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/preview/t1/stream')) {
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' })
      // Frame 1 immediately, then frames 2-4 in a rapid burst (10ms apart) inside one 54ms pacing window.
      const send = (tag: number) => {
        const jpg = makeJpeg(tag)
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\nX-Scaled: 1\r\n\r\n`)
        res.write(jpg)
        res.write('\r\n')
      }
      send(1)
      setTimeout(() => send(2), 10)
      setTimeout(() => send(3), 20)
      setTimeout(() => send(4), 30)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const posts: PreviewFrameChunk[] = []
  const pump = new PreviewStreamPump({
    onChunk: (_panel, pkt) => posts.push(pkt)
  })
  try {
    pump.setTarget({
      previewUrl: `http://127.0.0.1:${port}/preview/t1`,
      hasMjpeg: true,
      deviceName: 'iPhone 18 Pro',
      host: 'Local Mac',
      platform: 'ios',
      udid: 'SIM-BATCH',
      workspaceId: 'ws-batch'
    })
    pump.subscribe('panel-batch', true, true)
    for (let i = 0; i < 40 && posts.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const totalFrames = posts.reduce((n, p) => n + (p.batch ? p.batch.length : 1), 0)
    assert.equal(totalFrames, 4, `expected 4 total frames delivered across ${posts.length} posts`)
    assert.ok(posts.length <= 2, `expected <= 2 panels.post calls via micro-batching, got ${posts.length}`)
    assert.ok(
      posts.some((p) => Array.isArray(p.batch) && p.batch.length >= 2),
      'expected at least one micro-batched MJPEG post'
    )
  } finally {
    pump.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('PreviewStreamPump streams H.264 batches for WebCodecs subscribers and falls back cleanly to MJPEG', async () => {
  const sps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1f])
  const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80])
  const idr = Buffer.concat([sps, pps, Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x99, 0x01])])
  const p1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x01, 0x02])
  const p2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x03, 0x04])
  const mjpegFrame = Buffer.alloc(140, 7)
  mjpegFrame[0] = 0xff
  mjpegFrame[1] = 0xd8
  mjpegFrame[mjpegFrame.length - 2] = 0xff
  mjpegFrame[mjpegFrame.length - 1] = 0xd9

  let mjpegHits = 0
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/preview/t2/h264')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-stream-codec': 'h264' })
      res.write(encodeH264Packet(idr, { keyframe: true, timestampMs: 10 }))
      setTimeout(() => res.write(encodeH264Packet(p1, { keyframe: false, timestampMs: 26 })), 10)
      setTimeout(() => res.write(encodeH264Packet(p2, { keyframe: false, timestampMs: 42 })), 20)
      return
    }
    if (req.url?.startsWith('/preview/t2/stream')) {
      mjpegHits++
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' })
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${mjpegFrame.length}\r\nX-Scaled: 1\r\n\r\n`)
      res.write(mjpegFrame)
      res.write('\r\n')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const posts: PreviewFrameChunk[] = []
  const pump = new PreviewStreamPump({
    onChunk: (_panel, pkt) => posts.push(pkt)
  })
  try {
    pump.setTarget({
      previewUrl: `http://127.0.0.1:${port}/preview/t2`,
      hasMjpeg: true,
      hasH264: true,
      deviceName: 'Pixel 9',
      host: 'Local Mac',
      platform: 'android',
      udid: 'Pixel_9',
      workspaceId: 'ws-h264'
    })
    const st = pump.subscribe('panel-h264', true, true, { webCodecs: true })
    assert.equal(st.mode, 'h264')
    for (let i = 0; i < 40 && posts.reduce((n, p) => n + (p.h264Batch?.length ?? 0), 0) < 3; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const h264Units = posts.flatMap((p) => p.h264Batch ?? [])
    assert.equal(h264Units.length, 3)
    assert.equal(h264Units[0]!.key, true)
    assert.equal(h264Units[1]!.key, false)
    assert.equal(h264Units[2]!.key, false)

    // Signaling h264Fallback switches seamlessly to MJPEG.
    const fb = pump.subscribe('panel-h264', true, true, { webCodecs: false, h264Fallback: true })
    assert.equal(fb.mode, 'mjpeg')
    for (let i = 0; i < 40 && mjpegHits === 0; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.ok(mjpegHits >= 1)
    assert.ok(posts.every((p) => p.udid === 'Pixel_9'), 'every pushed chunk should tag its target udid')
  } finally {
    pump.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('isSafeDeviceId, simulator.shutdown validation, and evictPreviewUdid work safely', async () => {
  assert.equal(isSafeDeviceId('98641B1C-52B9-4D69-96EC-67BC6F420E50'), true)
  assert.equal(isSafeDeviceId('Medium_Phone_API_35'), true)
  assert.equal(isSafeDeviceId('emulator-5554'), true)
  assert.equal(isSafeDeviceId('192.0.2.10:5555'), true)
  assert.equal(isSafeDeviceId(''), false)
  assert.equal(isSafeDeviceId('-bad-flag'), false)
  assert.equal(isSafeDeviceId('id; rm -rf /'), false)
  assert.equal(isSafeDeviceId('id\nwhoami'), false)

  const prevDisable = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'shutdown-test-tok' })
  try {
    const client = new BridgeClient(server.address, 'shutdown-test-tok')
    const prep = await client.preparePreview({
      udid: 'SIM-SHUTDOWN-1',
      workspaceId: 'ws-shutdown',
      name: 'iPhone 18 Pro',
      platform: 'ios'
    })
    assert.equal(prep.attached, true)
    const alivePage = await fetch(prep.previewUrl)
    assert.equal(alivePage.status, 200)

    // Invalid udid / option injection is rejected cleanly before invoking simctl/adb.
    await assert.rejects(() => client.shutdownSimulator('ios', '-evil'), /Valid platform and udid/)
    await assert.rejects(() => client.shutdownSimulator('android', 'bad;id'), /Valid platform and udid/)

    // Evicting the UDID immediately invalidates its active preview ticket.
    server.evictPreviewUdid('SIM-SHUTDOWN-1')
    const gonePage = await fetch(prep.previewUrl)
    assert.equal(gonePage.status, 404)
  } finally {
    await server.close()
    if (prevDisable === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisable
  }
})

test('PreviewStreamPump preserves Partially Open (120°) when folding from Closed (0°) across in-flight outer frames', async () => {
  const makeJpeg = (seed: number) => {
    const b = Buffer.alloc(140, seed)
    b[0] = 0xff
    b[1] = 0xd8
    b[b.length - 2] = 0xff
    b[b.length - 1] = 0xd9
    return b
  }
  let streamRes: import('node:http').ServerResponse | null = null
  const emitPart = (duoInner: 0 | 1, seed: number) => {
    if (!streamRes) return
    const jpg = makeJpeg(seed)
    streamRes.write(
      `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\nX-Scaled: 1\r\nX-Duo-Inner: ${duoInner}\r\n\r\n`
    )
    streamRes.write(jpg)
    streamRes.write('\r\n')
  }
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/preview/duo/stream')) {
      streamRes = res
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' })
      // Start closed on outer display.
      emitPart(0, 11)
      return
    }
    if (req.url === '/preview/duo/input' && req.method === 'POST') {
      req.resume()
      // Simulate an in-flight outer display frame arriving while fold 120 is running,
      // followed by the inner display waking up.
      setTimeout(() => emitPart(0, 12), 15)
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        emitPart(1, 13)
      }, 45)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const pump = new PreviewStreamPump({ onChunk: () => undefined })
  try {
    pump.setTarget({
      previewUrl: `http://127.0.0.1:${port}/preview/duo`,
      hasMjpeg: true,
      deviceName: 'iPhone Duo',
      host: 'Local Mac',
      platform: 'ios',
      udid: 'DUO-HALF-TEST',
      workspaceId: 'ws-duo'
    })
    pump.subscribe('panel-duo', true, true)
    // Wait for initial outer frame to sync hingeAngle -> 0 (Closed).
    for (let i = 0; i < 30 && pump.state().hingeAngle !== 0; i++) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(pump.state().hingeAngle, 0)

    const foldRes = await pump.sendInput({ action: 'fold', angle: 120 })
    assert.equal(foldRes.ok, true)
    await new Promise((r) => setTimeout(r, 40))
    // Must stay at 120° (Partially Open), never snapped to 0° then jumped to 180°!
    assert.equal(pump.state().hingeAngle, 120)
  } finally {
    pump.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('BridgeServer run.signal enforces ownership and log confinement while signaling owned Flutter runs', async () => {
  const prevRunner = process.env.ANGEL_MOBILEBRIDGE_RUNNER
  const prevWorkDir = process.env.ANGEL_MOBILEBRIDGE_WORKDIR
  const tempRoot = await mkdtemp(join(tmpdir(), 'mobilebridge-bridge-flutter-'))
  const workRoot = join(tempRoot, 'work')
  const sigRunner = join(tempRoot, 'sig-runner.sh')
  await writeFile(
    sigRunner,
    `#!/bin/bash
STATUS="$1"
echo "$$" > "$STATUS.flutter.pid"
trap 'echo USR1 >> "$STATUS.signals"' USR1
trap 'echo USR2 >> "$STATUS.signals"' USR2
trap 'exit 0' INT TERM
echo running > "$STATUS"
while true; do sleep 0.1; done
`,
    { mode: 0o755 }
  )
  process.env.ANGEL_MOBILEBRIDGE_RUNNER = sigRunner
  process.env.ANGEL_MOBILEBRIDGE_WORKDIR = workRoot

  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'flutter-bridge-tok' })
  const client = new BridgeClient(server.address, 'flutter-bridge-tok')
  let startedPid = 0
  try {
    // Rejects unowned PIDs and paths outside workDir.
    await assert.rejects(
      () => client.signalFlutter({ pid: 999999, statusFile: '/etc/passwd', signal: 'hotReload' }),
      /PID is not owned/
    )

    const started = await client.startRun({
      workspaceId: 'ws-fl',
      workspacePath: tempRoot,
      platform: 'flutter',
      config: {
        project: tempRoot,
        scheme: 'lib/main.dart',
        configuration: 'debug',
        destination: { platform: 'ios', kind: 'simulator', udid: 'SIM-1', name: 'iPhone 18' }
      },
      openEmulator: false
    })
    startedPid = started.pid
    // Wait until runner writes its flutter pid file.
    for (let i = 0; i < 40; i++) {
      const poll = await client.pollRun({ pid: started.pid, statusFile: started.statusFile })
      if (poll.rawStatus === 'running') break
      await new Promise((r) => setTimeout(r, 50))
    }

    await assert.rejects(
      () => client.signalFlutter({ pid: started.pid, statusFile: '/etc/passwd', signal: 'hotReload' }),
      /outside Angel MobileBridge logs/
    )

    const r1 = await client.signalFlutter({ pid: started.pid, statusFile: started.statusFile, signal: 'hotReload' })
    assert.equal(r1.ok, true)
    const r2 = await client.signalFlutter({ pid: started.pid, statusFile: started.statusFile, signal: 'hotRestart' })
    assert.equal(r2.ok, true)

    let sigs = ''
    for (let i = 0; i < 40; i++) {
      sigs = await (await import('node:fs/promises')).readFile(`${started.statusFile}.signals`, 'utf8').catch(() => '')
      if (sigs.includes('USR1') && sigs.includes('USR2')) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(sigs.includes('USR1') && sigs.includes('USR2'), `expected USR1 & USR2, got: ${sigs}`)
    await client.stopRun(started.pid)
    startedPid = 0
  } finally {
    if (startedPid) await client.stopRun(startedPid).catch(() => undefined)
    await server.close()
    if (prevRunner === undefined) delete process.env.ANGEL_MOBILEBRIDGE_RUNNER
    else process.env.ANGEL_MOBILEBRIDGE_RUNNER = prevRunner
    if (prevWorkDir === undefined) delete process.env.ANGEL_MOBILEBRIDGE_WORKDIR
    else process.env.ANGEL_MOBILEBRIDGE_WORKDIR = prevWorkDir
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('live keyboard helpers: Android shell escaping, serve-sim ASCII check, and safe iOS soft Delete detection', () => {
  assert.deepEqual(buildAndroidTextShellCommands('hello world'), [
    "input text 'hello'",
    'input keyevent 62',
    "input text 'world'"
  ])
  assert.deepEqual(buildAndroidTextShellCommands("it's\t100\nok"), [
    "input text 'it'\\''s'",
    'input keyevent 61',
    "input text '100'",
    'input keyevent 66',
    "input text 'ok'"
  ])
  assert.deepEqual(buildAndroidTextShellCommands('$(rm -rf /);echo'), ["input text '$(rm'", 'input keyevent 62', "input text '-rf'", 'input keyevent 62', "input text '/);echo'"])
  assert.equal(buildAndroidTextShellCommands(''), null)
  assert.equal(buildAndroidTextShellCommands('50% off'), null)
  assert.equal(buildAndroidTextShellCommands('你好'), null)
  assert.equal(buildAndroidTextShellCommands('a\bb'), null)
  assert.equal(buildAndroidTextShellCommands('a'.repeat(257)), null)

  assert.equal(isServeSimAscii('Hello, world!\n\t'), true)
  assert.equal(isServeSimAscii('你好'), false)
  assert.equal(isServeSimAscii('abc\b'), false)
  assert.equal(isServeSimAscii(''), false)

  // Real iOS soft keyboard in bottom half (Delete + space/return siblings) -> returns center coords.
  const validAx = {
    ok: true,
    result: {
      children: [
        { label: 'space', frame: { x: 0.25, y: 0.88, width: 0.5, height: 0.06 } },
        { label: 'return', frame: { x: 0.76, y: 0.88, width: 0.22, height: 0.06 } },
        { label: 'delete', frame: { x: 0.84, y: 0.8, width: 0.14, height: 0.06 } }
      ]
    }
  }
  assert.deepEqual(findIosKeyboardDeleteCoords(validAx), { x: 0.91, y: 0.83 })

  // Chinese soft keyboard works too.
  const zhAx = {
    result: [
      { title: '空格', frame: { x: 0.26, y: 0.89, width: 0.48, height: 0.055 } },
      { title: '删除', frame: { x: 0.85, y: 0.81, width: 0.13, height: 0.055 } }
    ]
  }
  assert.deepEqual(findIosKeyboardDeleteCoords(zhAx), { x: 0.915, y: 0.8375 })

  // In-app "Delete" button without keyboard siblings MUST be rejected so we never tap app buttons!
  const appDeleteOnlyAx = {
    result: [
      { label: 'Save', frame: { x: 0.1, y: 0.82, width: 0.35, height: 0.06 } },
      { label: 'Delete', frame: { x: 0.55, y: 0.82, width: 0.35, height: 0.06 } }
    ]
  }
  assert.equal(findIosKeyboardDeleteCoords(appDeleteOnlyAx), null)

  // Top-half delete button even with keyboard-like labels is rejected.
  const topHalfAx = {
    result: [
      { label: 'space', frame: { x: 0.2, y: 0.2, width: 0.4, height: 0.06 } },
      { label: 'delete', frame: { x: 0.8, y: 0.2, width: 0.15, height: 0.06 } }
    ]
  }
  assert.equal(findIosKeyboardDeleteCoords(topHalfAx), null)
})

test('Bridge preview /input handles live key actions across Android, iOS, and tvOS', async () => {
  const prevDisable = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
  const token = 'key-input-test-tok'
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token })
  const client = new BridgeClient(server.address, token)
  const postInput = async (previewUrl: string, body: Record<string, unknown>) =>
    rawHttp(server.port, {
      method: 'POST',
      path: `${new URL(previewUrl).pathname}/input`,
      headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  try {
    const androidPrep = await client.preparePreview({
      udid: 'emulator-5554',
      workspaceId: 'ws-a',
      name: 'Pixel 9',
      platform: 'android'
    })
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'Backspace', count: 3 })).status, 200)
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'Enter' })).status, 200)
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'ArrowLeft' })).status, 200)
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'PageUp' })).status, 200)
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'PageDown' })).status, 200)
    assert.equal((await postInput(androidPrep.previewUrl, { action: 'key', key: 'BadKey' })).status, 400)

    const iosPrep = await client.preparePreview({
      udid: 'SIM-IOS-1',
      workspaceId: 'ws-i',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    assert.equal((await postInput(iosPrep.previewUrl, { action: 'key', key: 'Enter' })).status, 200)
    assert.equal((await postInput(iosPrep.previewUrl, { action: 'key', key: 'Tab' })).status, 200)
    assert.equal((await postInput(iosPrep.previewUrl, { action: 'key', key: 'Space' })).status, 200)
    const iosBksp = await postInput(iosPrep.previewUrl, { action: 'key', key: 'Backspace' })
    assert.equal(iosBksp.status, 422)
    assert.equal(JSON.parse(iosBksp.body).code, 'ios_key_unsupported')

    const tvPrep = await client.preparePreview({
      udid: 'SIM-TV-1',
      workspaceId: 'ws-t',
      name: 'Apple TV 4K',
      platform: 'ios',
      osFamily: 'tvos'
    })
    assert.equal((await postInput(tvPrep.previewUrl, { action: 'key', key: 'ArrowUp' })).status, 200)
    assert.equal((await postInput(tvPrep.previewUrl, { action: 'key', key: 'Escape' })).status, 200)

    const pageHtml = renderPreviewHtml({
      ticket: 'tok-123',
      name: 'Pixel 9',
      host: 'localhost',
      platform: 'android',
      hasMjpeg: true
    })
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(pageHtml)
    assert.ok(scriptMatch?.[1], 'preview page should contain inline script')
    new vm.Script(scriptMatch[1], { filename: 'preview-page.inline.js' })
  } finally {
    await server.close()
    if (prevDisable === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisable
  }
})

test('Bridge preview strips synthetic workspaceId, omits --worktree on device input, and retries attach without --worktree', async () => {
  assert.equal(isSyntheticWorkspaceId(''), true)
  assert.equal(isSyntheticWorkspaceId('local:preview'), true)
  assert.equal(isSyntheticWorkspaceId('remote:00000000-0000-4000-8000-000000000001'), true)
  assert.equal(isSyntheticWorkspaceId('real-wt-123'), false)
  assert.deepEqual(buildEmulatorDeviceScope('SIM-123'), ['--device', 'SIM-123', '--json'])

  const tempRoot = await mkdtemp(join(tmpdir(), 'mobilebridge-orca-cli-mock-'))
  const logFile = join(tempRoot, 'orca-args.log')
  const mockOrca = join(tempRoot, 'mock-orca.sh')
  await writeFile(
    mockOrca,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(logFile)}
case "$*" in
  *"--worktree id:stale-wt"*)
    echo '{"ok":false,"error":{"code":"selector_not_found","message":"Worktree not found"}}'
    exit 1
    ;;
  *"emulator attach"*)
    echo '{"ok":true,"result":{"attached":true,"info":{"streamUrl":"http://127.0.0.1:3100/helper/SIM-CROSS/stream.mjpeg"}}}'
    exit 0
    ;;
  *"emulator tap"*)
    echo '{"ok":true,"result":{"ok":true}}'
    exit 0
    ;;
  *)
    echo '{"ok":true,"result":{}}'
    exit 0
    ;;
esac
`,
    { mode: 0o755 }
  )
  const prevDisable = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  const prevCli = process.env.ORCA_CLI_COMMAND
  delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  process.env.ORCA_CLI_COMMAND = mockOrca
  const token = 'cross-host-preview-tok'
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token })
  const client = new BridgeClient(server.address, token)
  try {
    // 1) Synthetic cross-host workspaceId (`remote:...`) attaches and taps without passing `--worktree`.
    const synthPrep = await client.preparePreview({
      udid: 'SIM-CROSS',
      workspaceId: 'remote:env-remote-1',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    assert.equal(synthPrep.attached, true)
    assert.equal(synthPrep.hasMjpeg, true)

    const tapRes = await rawHttp(server.port, {
      method: 'POST',
      path: `${new URL(synthPrep.previewUrl).pathname}/input`,
      headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'tap', x: 0.5, y: 0.5 })
    })
    assert.equal(tapRes.status, 200)

    // 2) Stale real workspaceId retries attach without `--worktree` and still returns live MJPEG.
    const stalePrep = await client.preparePreview({
      udid: 'SIM-STALE',
      workspaceId: 'stale-wt',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    assert.equal(stalePrep.attached, true)
    assert.equal(stalePrep.hasMjpeg, true)

    // 3) Empty workspaceId is accepted too.
    const emptyPrep = await client.preparePreview({
      udid: 'SIM-EMPTY',
      workspaceId: '',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    assert.equal(emptyPrep.attached, true)

    const lines = (await readFile(logFile, 'utf8')).trim().split('\n')
    assert.ok(lines.some((l) => l === 'emulator attach SIM-CROSS --json'), `unexpected attach args: ${lines.join(' | ')}`)
    assert.ok(lines.some((l) => l === 'emulator tap 0.5 0.5 --device SIM-CROSS --json'), `unexpected tap args: ${lines.join(' | ')}`)
    assert.ok(lines.some((l) => l === 'emulator attach SIM-STALE --worktree id:stale-wt --json'))
    assert.ok(lines.some((l) => l === 'emulator attach SIM-STALE --json'))
    assert.ok(!lines.some((l) => l.includes('remote:env-remote-1')), 'synthetic workspaceId must never reach orca CLI')
  } finally {
    await server.close()
    if (prevDisable === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisable
    if (prevCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCli
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('PreviewStreamPump recovers MJPEG from snapshot fallback and detects Duo inner PNG snapshots', async () => {
  const makePng = (width: number, height: number, fill: number) => {
    const buf = Buffer.alloc(128, fill)
    buf[0] = 0x89
    buf[1] = 0x50
    buf[2] = 0x4e
    buf[3] = 0x47
    buf[4] = 0x0d
    buf[5] = 0x0a
    buf[6] = 0x1a
    buf[7] = 0x0a
    buf.writeUInt32BE(width, 16)
    buf.writeUInt32BE(height, 20)
    return buf
  }
  const makeJpeg = (seed: number) => {
    const b = Buffer.alloc(140, seed)
    b[0] = 0xff
    b[1] = 0xd8
    b[b.length - 2] = 0xff
    b[b.length - 1] = 0xd9
    return b
  }

  let streamAttempts = 0
  let snapshotHits = 0
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/preview/recover/stream')) {
      streamAttempts++
      if (streamAttempts === 1) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'transient upstream blip' }))
        return
      }
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' })
      const jpg = makeJpeg(22)
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\nX-Scaled: 1\r\nX-Duo-Inner: 1\r\n\r\n`)
      res.write(jpg)
      res.write('\r\n')
      return
    }
    if (req.url?.startsWith('/preview/recover/frame.png')) {
      snapshotHits++
      // Unfolded iPhone Duo inner screen PNG (2853x2007) without X-Duo-Inner header (tests IHDR fallback).
      const png = makePng(2853, 2007, snapshotHits)
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length })
      res.end(png)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  const chunks: PreviewFrameChunk[] = []
  const states: string[] = []
  const pump = new PreviewStreamPump({
    mjpegRetryBaseMs: 120,
    onChunk: (_p, c) => chunks.push(c),
    onState: (_p, s) => {
      if (s.mode) states.push(s.mode)
    }
  })
  try {
    pump.setTarget({
      previewUrl: `http://127.0.0.1:${port}/preview/recover`,
      hasMjpeg: true,
      deviceName: 'iPhone Duo',
      host: '192.0.2.10',
      platform: 'ios',
      udid: 'DUO-RECOVER',
      workspaceId: ''
    })
    pump.subscribe('panel-rec', true, true)
    // Wait until snapshot frame arrives first, then automatic MJPEG retry recovers the live stream.
    for (let i = 0; i < 60 && !chunks.some((c) => c.mode === 'mjpeg'); i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    const snapChunk = chunks.find((c) => c.mode === 'snapshot')
    const mjpegChunk = chunks.find((c) => c.mode === 'mjpeg')
    assert.ok(snapChunk, 'expected initial snapshot fallback frame')
    assert.equal(snapChunk.duoInner, true, 'iPhone Duo inner PNG dimensions should set duoInner=true')
    assert.ok(mjpegChunk, `expected automatic recovery back to MJPEG (attempts=${streamAttempts}, states=${states.join(',')})`)
    assert.equal(pump.state().mode, 'mjpeg')
    assert.equal(pump.state().hingeAngle, 180)
    assert.ok(streamAttempts >= 2)
  } finally {
    pump.close()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('Bridge preview /input uses native `orca emulator key` on Orca 1.4.324+ and falls back cleanly on older hosts', async () => {
  assert.equal(isOrcaEmulatorKeyUnsupportedError({ code: 'incompatible_runtime', message: 'too old' }), true)
  assert.equal(isOrcaEmulatorKeyUnsupportedError({ message: 'Unknown command: key' }), true)
  assert.equal(isOrcaEmulatorKeyUnsupportedError({ message: 'The Orca running these emulators is too old for `emulator key`.' }), true)
  assert.equal(isOrcaEmulatorKeyUnsupportedError({ code: 'emulator_input_blocked', status: 409, message: 'blocked' }), false)
  assert.equal(isOrcaEmulatorKeyUnsupportedError({ code: 'emulator_no_active', message: 'No active emulator stream' }), false)

  const tempRoot = await mkdtemp(join(tmpdir(), 'mobilebridge-native-key-'))
  const logNew = join(tempRoot, 'orca-new.log')
  const flagFile = join(tempRoot, 'reattached.flag')
  const mockNewOrca = join(tempRoot, 'mock-orca-new.sh')
  await writeFile(
    mockNewOrca,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(logNew)}
case "$*" in
  *"emulator attach"*)
    touch ${JSON.stringify(flagFile)}
    echo '{"ok":true,"result":{"attached":true,"info":{"streamUrl":"http://127.0.0.1:3100/helper/SIM-KEY/stream.mjpeg"}}}'
    exit 0
    ;;
  *"emulator key Backspace --device SIM-REATTACH"*)
    if [ ! -f ${JSON.stringify(flagFile)} ]; then
      echo '{"ok":false,"error":{"code":"emulator_no_active","message":"No active emulator stream for key input"}}'
      exit 1
    fi
    echo '{"ok":true,"result":{"ok":true}}'
    exit 0
    ;;
  *"emulator key Escape --device SIM-BLOCKED"*)
    echo '{"ok":false,"error":{"code":"emulator_input_blocked","message":"Touch blocked by Device Hub"}}'
    exit 1
    ;;
  *"emulator key"*)
    echo '{"ok":true,"result":{"ok":true}}'
    exit 0
    ;;
  *)
    echo '{"ok":true,"result":{}}'
    exit 0
    ;;
esac
`,
    { mode: 0o755 }
  )

  const logOld = join(tempRoot, 'orca-old.log')
  const mockOldOrca = join(tempRoot, 'mock-orca-old.sh')
  await writeFile(
    mockOldOrca,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(logOld)}
case "$*" in
  *"emulator attach"*)
    echo '{"ok":true,"result":{"attached":true,"info":{"streamUrl":"http://127.0.0.1:3100/helper/SIM-OLD/stream.mjpeg"}}}'
    exit 0
    ;;
  *"emulator key"*)
    echo '{"ok":false,"error":{"code":"incompatible_runtime","message":"The Orca running these emulators is too old for \`emulator key\`."}}'
    exit 1
    ;;
  *"emulator exec --command type --file"*)
    echo '{"ok":true,"result":{"ok":true}}'
    exit 0
    ;;
  *"emulator ax"*)
    echo '{"ok":true,"result":[]}'
    exit 0
    ;;
  *)
    echo '{"ok":true,"result":{}}'
    exit 0
    ;;
esac
`,
    { mode: 0o755 }
  )

  const prevDisable = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  const prevCli = process.env.ORCA_CLI_COMMAND
  delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  clearOrcaEmulatorKeySupportCache()
  const token = 'native-key-test-tok'
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token })
  const client = new BridgeClient(server.address, token)
  const postInput = async (previewUrl: string, body: Record<string, unknown>) =>
    rawHttp(server.port, {
      method: 'POST',
      path: `${new URL(previewUrl).pathname}/input`,
      headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })

  try {
    // 1) Modern Orca host (1.4.324+): native `orca emulator key` delivers all 14 keys on iOS directly.
    process.env.ORCA_CLI_COMMAND = mockNewOrca
    const iosNew = await client.preparePreview({
      udid: 'SIM-KEY',
      workspaceId: '',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'Backspace' })).status, 200)
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'Delete' })).status, 200)
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'Escape' })).status, 200)
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'ArrowLeft' })).status, 200)
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'PageUp', count: 2 })).status, 200)
    assert.equal((await postInput(iosNew.previewUrl, { action: 'key', key: 'PageDown' })).status, 200)

    // Re-attaches automatically once if `emulator_no_active` occurs, then delivers the key.
    await rm(flagFile, { force: true })
    const iosReattach = await client.preparePreview({
      udid: 'SIM-REATTACH',
      workspaceId: '',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    await rm(flagFile, { force: true })
    assert.equal((await postInput(iosReattach.previewUrl, { action: 'key', key: 'Backspace' })).status, 200)

    // `emulator_input_blocked` (409) is preserved and never misclassified as unsupported.
    const iosBlocked = await client.preparePreview({
      udid: 'SIM-BLOCKED',
      workspaceId: '',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    const blockedRes = await postInput(iosBlocked.previewUrl, { action: 'key', key: 'Escape' })
    assert.equal(blockedRes.status, 409)
    assert.equal(JSON.parse(blockedRes.body).code, 'emulator_input_blocked')

    const newLines = (await readFile(logNew, 'utf8')).trim().split('\n')
    assert.ok(newLines.includes('emulator key Backspace --device SIM-KEY --json'))
    assert.ok(newLines.includes('emulator key Delete --device SIM-KEY --json'))
    assert.ok(newLines.includes('emulator key Escape --device SIM-KEY --json'))
    assert.ok(newLines.includes('emulator key ArrowLeft --device SIM-KEY --json'))
    assert.equal(newLines.filter((l) => l === 'emulator key PageUp --device SIM-KEY --json').length, 2)
    assert.ok(newLines.includes('emulator key PageDown --device SIM-KEY --json'))
    assert.equal(newLines.filter((l) => l === 'emulator key Backspace --device SIM-REATTACH --json').length, 2)

    // 2) Older Orca host (< 1.4.324): detects `incompatible_runtime`, caches negative support, and falls back.
    process.env.ORCA_CLI_COMMAND = mockOldOrca
    const iosOld = await client.preparePreview({
      udid: 'SIM-OLD',
      workspaceId: '',
      name: 'iPhone 18 Pro',
      platform: 'ios',
      osFamily: 'ios'
    })
    const oldDel = await postInput(iosOld.previewUrl, { action: 'key', key: 'Delete' })
    assert.equal(oldDel.status, 422)
    assert.equal(JSON.parse(oldDel.body).code, 'ios_key_unsupported')

    // Second unsupported key hits the negative host cache without respawning `emulator key`.
    const oldArrow = await postInput(iosOld.previewUrl, { action: 'key', key: 'ArrowLeft' })
    assert.equal(oldArrow.status, 422)
    assert.equal(JSON.parse(oldArrow.body).code, 'ios_key_unsupported')

    // Enter still succeeds via legacy serve-sim type fallback on older hosts.
    assert.equal((await postInput(iosOld.previewUrl, { action: 'key', key: 'Enter' })).status, 200)

    const oldLines = (await readFile(logOld, 'utf8')).trim().split('\n')
    assert.equal(oldLines.filter((l) => l.startsWith('emulator key ')).length, 1, 'old host negative cache should prevent repeated emulator key spawns')
    assert.ok(oldLines.some((l) => l.includes('emulator exec --command type --file')))
  } finally {
    clearOrcaEmulatorKeySupportCache()
    await server.close()
    if (prevDisable === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisable
    if (prevCli === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = prevCli
    await rm(tempRoot, { recursive: true, force: true })
  }
})
