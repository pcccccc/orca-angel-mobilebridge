import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { BridgeClient } from './bridge-client'
import { startBridgeServer } from './bridge-server'
import { AdaptiveStreamController } from './jpeg-scaler'
import { RemoteManager } from './manager'
import { PreviewStreamPump } from './preview-pump'
import {
  DEFAULT_BRIDGE_PORT,
  RemoteAuthError,
  isRelayHost,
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
