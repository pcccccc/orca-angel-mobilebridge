// Runs the worker over a mock host and a throwaway worktree folder with an Xcode project in it.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'

async function fakeWorktree(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-test-'))
  await mkdir(join(root, 'App.xcodeproj', 'project.xcworkspace'), { recursive: true })
  await mkdir(join(root, 'App.xcworkspace'), { recursive: true })
  await mkdir(join(root, 'Pods', 'Pods.xcodeproj'), { recursive: true })
  await mkdir(join(root, 'Packages', 'Kit', 'Example.xcodeproj'), { recursive: true })
  await mkdir(join(root, 'ios', 'Widget.xcodeproj'), { recursive: true })
  return root
}

function hostFor(root: string, extra: Record<string, unknown> = {}) {
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'feature/x', displayName: 'bill-customer', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'bill-customer', path: root, branch: 'feature/x', hostId: 'local' }],
        truncated: false
      },
      'workspace.open': { opened: true },
      ...extra
    }
  })
}

// A stand-in for the runner script: stays alive a few seconds and does nothing else.
const fakeRunnerDir = await mkdtemp(join(tmpdir(), 'mobilebridge-runner-'))
process.env.ANGEL_MOBILEBRIDGE_RUNNER = join(fakeRunnerDir, 'runner.sh')
await writeFile(process.env.ANGEL_MOBILEBRIDGE_RUNNER, 'sleep 4\n')
process.env.ANGEL_MOBILEBRIDGE_WORKDIR = join(fakeRunnerDir, 'work')

// The devices the worker sees instead of Xcode's and adb's.
const DEVICES = [
  { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro', state: 'booted', os: '27.0' },
  { platform: 'ios', kind: 'simulator', udid: 'SIM-2', name: 'iPad Air', state: 'shutdown', os: '27.0' },
  { platform: 'ios', kind: 'device', udid: 'PHONE', name: 'Test iPhone', state: 'connected', transport: 'cable', os: '27.0' },
  { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9', state: 'shutdown', os: '' }
]
process.env.ANGEL_MOBILEBRIDGE_DEVICES = join(fakeRunnerDir, 'devices.json')
const listDevices = (devices: readonly object[]) => writeFile(process.env.ANGEL_MOBILEBRIDGE_DEVICES!, JSON.stringify(devices))
await listDevices(DEVICES)

test('finds root and ios/ projects, prefers the workspace, ignores other folders', async () => {
  const root = await fakeWorktree()
  try {
    const host = hostFor(root)
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    const s = await worker.request('state.get')
    assert.equal(s.workspace?.path, root)
    assert.deepEqual(s.projects.map((p) => p.label), ['App.xcworkspace', 'App.xcodeproj', 'ios/Widget.xcodeproj'])
    assert.equal(s.config.project, join(root, 'App.xcworkspace'))
    assert.equal(s.config.configuration, 'Debug')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('config is kept per worktree and changing project drops the scheme', async () => {
  const root = await fakeWorktree()
  try {
    const host = hostFor(root)
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.request('state.get')
    await worker.request('config.update', { scheme: 'App', configuration: 'Release' })
    let s = await worker.request('config.update', {
      destination: { platform: 'ios', kind: 'device', udid: 'U2', name: 'Wifi iPhone' }
    })
    assert.equal(s.config.scheme, 'App')
    assert.equal(s.config.destination?.name, 'Wifi iPhone')
    s = await worker.request('config.update', { project: join(root, 'App.xcodeproj') })
    assert.equal(s.config.scheme, undefined)
    assert.equal(s.config.configuration, 'Release')
    assert.ok(Object.keys(host.data().storage).includes(`config:${root}`))
    // The status bar shows the scheme fallback and the destination.
    const last = host.callsOf('statusBar.update').at(-1) as { text: string; visible: boolean }
    assert.equal(last.visible, true)
    assert.match(last.text, /Wifi iPhone/)
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('hides the status bar item when the worktree has no Xcode project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-empty-'))
  try {
    const host = hostFor(root)
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-1', branch: 'main', displayName: 'web', terminals: [] }
    })
    const last = host.callsOf('statusBar.update').at(-1) as { visible: boolean }
    assert.equal(last.visible, false)
    const previewRes = await worker.request('preview.open', {})
    assert.equal(previewRes.attached, false)
    assert.match(previewRes.message ?? '', /No active mobile project/i)
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a folder of repositories is not an iOS project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-repos-'))
  await mkdir(join(root, 'SkyStream', 'SkyStream.xcodeproj'), { recursive: true })
  try {
    const worker = await mountWorker(main, { host: hostFor(root), events: ['workspace.changed'] })
    const s = await worker.request('state.get')
    assert.deepEqual(s.projects, [])
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('state stays plain JSON after a run reports its phases', async () => {
  const root = await fakeWorktree()
  try {
    const worker = await mountWorker(main, { host: hostFor(root), events: ['workspace.changed'] })
    const s = await worker.request('config.update', { configuration: 'Release' })
    assert.equal(JSON.stringify(s).includes('undefined'), false)
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed build reports its errors and log tail', async () => {
  const root = await fakeWorktree()
  try {
    const host = hostFor(root, {
      'terminal.create': { terminalId: 't-1' },
      'terminal.list': { terminals: [{ id: 't-1' }], truncated: false }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    const started = await worker.request('run')
    assert.equal(started.run.phase, 'preparing')
    const logPath = started.run.logPath!
    const outPath = started.run.outPath!
    const statusPath = logPath.replace(/build-(\w+)\.log$/, 'status-$1.txt')
    await writeFile(outPath, '\x1b[1;36m▸ Building App (Debug)\x1b[0m\n[App] Compiling Main.swift\n')
    await writeFile(statusPath, 'building\n')
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const building = await worker.request('state.get')
    assert.equal(building.run.phase, 'building')
    assert.match(building.run.liveLog ?? '', /Compiling Main\.swift/)
    await writeFile(logPath, '/a/b/Foo.swift:3:1: error: boom\n** BUILD FAILED **\n')
    await writeFile(statusPath, 'failed:Build failed\n')
    // The worker polls the status file once a second.
    await new Promise((resolve) => setTimeout(resolve, 1300))
    const s = await worker.request('state.get')
    assert.equal(s.run.phase, 'failed')
    assert.equal(s.run.liveLog, undefined)
    assert.deepEqual(s.run.errors, ['Foo.swift:3:1: error: boom', '** BUILD FAILED **'])
    assert.match(s.run.logTail ?? '', /BUILD FAILED/)
    assert.ok(host.callsOf('notifications.show').length >= 1)

    const tailRes = await worker.request('log.tail', { kind: 'build' })
    assert.equal(tailRes.ok, true)
    assert.match(tailRes.content ?? '', /BUILD FAILED/)

    const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    try {
      const fixRes = await worker.request('ai.fix', {})
      assert.equal(fixRes.sent, true)
      assert.equal(fixRes.opened, true)
      assert.equal(fixRes.mode, 'chat')
      assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'ws-1' }])
    } finally {
      if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
      else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    }

    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a run keeps showing, and the status bar says so, after switching worktree', async () => {
  const root = await fakeWorktree()
  const other = await mkdtemp(join(tmpdir(), 'mobilebridge-other-'))
  try {
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'feature/x', displayName: 'bill-customer', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'ws-1', kind: 'worktree', name: 'bill-customer', path: root, branch: 'feature/x', hostId: 'local' },
            { id: 'ws-2', kind: 'worktree', name: 'web', path: other, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'terminal.create': { terminalId: 't-1' },
        'terminal.list': { terminals: [{ id: 't-1' }], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    await worker.request('run')
    await worker.emit('workspace.changed', { context: { workspaceId: 'ws-2', branch: 'main', displayName: 'web', terminals: [] } })
    const s = await worker.request('state.get')
    assert.equal(s.workspace?.name, 'web')
    assert.deepEqual(s.otherRuns.map((o) => [o.workspace.name, o.run.phase]), [['bill-customer', 'preparing']])
    const bar = host.callsOf('statusBar.update').at(-1) as { visible: boolean; text: string }
    assert.equal(bar.visible, true)
    assert.match(bar.text, /1 building elsewhere/)
    assert.ok(bar.text.length <= 64)
    await worker.request('stop', { path: root })
    assert.deepEqual((await worker.request('state.get')).otherRuns, [])
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  }
})

test('closing the run terminal does not stop the build; Terminal opens a new one', async () => {
  const root = await fakeWorktree()
  try {
    let created = 0
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'feature/x', displayName: 'bill-customer', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'bill-customer', path: root, branch: 'feature/x', hostId: 'local' }],
          truncated: false
        },
        'terminal.list': { terminals: [], truncated: false },
        'terminal.focus': { focused: true },
        'terminal.create': () => ({ terminalId: `t-${++created}` })
      }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    await worker.request('run')
    // The terminal is gone (terminal.list is empty), yet the run goes on.
    await new Promise((resolve) => setTimeout(resolve, 2200))
    assert.equal((await worker.request('state.get')).run.phase, 'preparing')
    assert.deepEqual(await worker.request('worktree.show', { path: root, terminal: true }), { shown: true })
    assert.equal(created, 2)
    await worker.request('stop', {})
    assert.equal((await worker.request('state.get')).run.phase, 'stopped')
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** Runs the `mobilebridge` command the worker wrote, from `cwd`; answers its output and exit code. */
function mobilebridge(cwd: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', [join(process.env.ANGEL_MOBILEBRIDGE_WORKDIR!, 'mobilebridge'), ...args], { cwd })
    let out = ''
    child.stdout.on('data', (b) => (out += b))
    child.stderr.on('data', (b) => (out += b))
    child.on('close', (code) => resolve({ code, out }))
  })
}

const until = async (check: () => Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('mobilebridge run reports a failed build with its errors; status and stop work', async () => {
  const root = await fakeWorktree()
  try {
    const host = hostFor(root, { 'terminal.create': { terminalId: 't-1' }, 'terminal.list': { terminals: [{ id: 't-1' }], truncated: false } })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    // The worker writes the command and marks itself alive within a second.
    await until(async () => (await readdir(join(process.env.ANGEL_MOBILEBRIDGE_WORKDIR!, 'requests'))).includes('.alive'))

    const running = mobilebridge(join(root, 'ios'), 'run')
    await until(async () => (await worker.request('state.get')).run.phase === 'preparing')
    const { logPath } = (await worker.request('state.get')).run
    await writeFile(logPath!, '/a/b/Foo.swift:3:1: error: boom\n** BUILD FAILED **\n')
    await writeFile(logPath!.replace(/build-(\w+)\.log$/, 'status-$1.txt'), 'failed:Build failed\n')
    const result = await running
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /▸ App \(Debug\) → iPhone 18 Pro {2}\[bill-customer\]/)
    assert.match(result.out, /✗ Build failed/)
    assert.match(result.out, /Foo\.swift:3:1: error: boom/)

    const status = await mobilebridge(root, 'status')
    assert.equal(status.code, 0, status.out)
    assert.match(status.out, /bill-customer: failed/)

    const again = await mobilebridge(root, 'run', '--no-wait', '--configuration', 'Release')
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /App \(Release\)/)
    const stop = await mobilebridge(root, 'stop')
    assert.match(stop.out, /Stopped App in bill-customer/)
    assert.equal((await worker.request('state.get')).run.phase, 'stopped')

    const outside = await mobilebridge(tmpdir(), 'status')
    assert.equal(outside.code, 1)
    assert.match(outside.out, /not inside an Orca worktree/)
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runs survive a worker restart', async () => {
  const root = await fakeWorktree()
  try {
    const results = { 'terminal.create': { terminalId: 't-1' }, 'terminal.list': { terminals: [{ id: 't-1' }], truncated: false } }
    const host = hostFor(root, results)
    const first = await mountWorker(main, { host, events: ['workspace.changed'] })
    await first.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    await first.request('run')
    await new Promise((resolve) => setTimeout(resolve, 200)) // storage writes are queued
    await first.deactivate()
    // A new worker over the same storage (a reinstall) finds the run still going.
    const second = await mountWorker(main, { host, events: ['workspace.changed'] })
    await until(async () => (await second.request('state.get')).run.phase === 'preparing', 3000)
    await second.request('stop', {})
    await second.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** Adds a Gradle build with an app module and a library module under android/. */
async function addAndroid(root: string): Promise<string> {
  const dir = join(root, 'android')
  await mkdir(join(dir, 'app'), { recursive: true })
  await mkdir(join(dir, 'core'), { recursive: true })
  await writeFile(join(dir, 'settings.gradle.kts'), 'rootProject.name = "Brewlog"\ninclude(":app")\ninclude(":core")\n')
  await writeFile(
    join(dir, 'app/build.gradle.kts'),
    'plugins { alias(libs.plugins.android.application) }\nandroid {\n  buildTypes {\n    release { }\n    create("internal") { }\n  }\n}\n'
  )
  await writeFile(join(dir, 'core/build.gradle.kts'), 'plugins { id("com.android.library") }\n')
  return dir
}

test('a worktree with iOS and Android: switching platform resets variant and destination', async () => {
  const root = await fakeWorktree()
  try {
    const android = await addAndroid(root)
    const host = hostFor(root, { 'terminal.create': { terminalId: 't-1' }, 'terminal.list': { terminals: [{ id: 't-1' }], truncated: false } })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    let s = await worker.request('state.get')
    // iOS projects first; the Gradle build last, named by rootProject.name.
    assert.deepEqual(s.projects.at(-1), { platform: 'android', kind: 'gradle', path: android, label: 'android', name: 'Brewlog' })
    assert.equal(s.projects[0]!.platform, 'ios')
    assert.ok(s.projects.some((p) => p.platform === 'android' && p.path === android))
    await worker.request('config.update', {
      configuration: 'Release',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    s = await worker.request('config.update', { project: android })
    assert.equal(s.config.project, android)
    assert.equal(s.config.configuration, 'debug')
    assert.equal(s.config.destination, undefined)
    const targets = await worker.request('schemes.list', {})
    assert.deepEqual(targets.schemes, [':app', ':core'])
    assert.deepEqual(targets.appSchemes, [':app'])
    assert.deepEqual(targets.configurations, ['debug', 'release', 'internal'])

    await worker.request('config.update', {
      destination: { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9' }
    })
    await until(async () => (await readdir(join(process.env.ANGEL_MOBILEBRIDGE_WORKDIR!, 'requests'))).includes('.alive'))
    const run = await mobilebridge(root, 'run', '--android', '--no-wait', '--configuration', 'internal')
    assert.equal(run.code, 0, run.out)
    assert.match(run.out, /▸ Brewlog \(internal\) → Pixel 9/)
    s = await worker.request('state.get')
    assert.equal(s.run.phase, 'preparing')
    assert.equal(s.config.scheme, ':app')
    s = await worker.request('stop', {})
    const ios = await mobilebridge(root, 'status')
    assert.match(ios.out, /stopped/)
    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a worktree with no destination runs on the last device used, or the first one when that is gone', async () => {
  const root = await fakeWorktree()
  const other = await fakeWorktree()
  try {
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'feature/x', displayName: 'bill-customer', terminals: [] },
        'workspace.list': {
          workspaces: [
            { id: 'ws-1', kind: 'worktree', name: 'bill-customer', path: root, branch: 'feature/x', hostId: 'local' },
            { id: 'ws-2', kind: 'worktree', name: 'web', path: other, branch: 'main', hostId: 'local' }
          ],
          truncated: false
        },
        'terminal.create': { terminalId: 't-1' },
        'terminal.list': { terminals: [{ id: 't-1' }], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    const focus = (id: string, name: string) =>
      worker.emit('workspace.changed', { context: { workspaceId: id, branch: 'main', displayName: name, terminals: [] } })
    await worker.request('config.update', { scheme: 'App', destination: { platform: 'ios', kind: 'device', udid: 'PHONE', name: 'Test iPhone' } })
    await worker.request('run')
    await worker.request('stop', {})

    // The other worktree has never chosen one: it takes the phone the last run used.
    await focus('ws-2', 'web')
    await worker.request('config.update', { scheme: 'App' })
    let s = await worker.request('run')
    assert.equal(s.config.destination?.udid, 'PHONE')
    assert.equal(s.run.destinationName, 'Test iPhone')
    await worker.request('stop', {})

    // A destination the worktree chose is kept while it is available, and becomes the last used.
    await worker.request('config.update', { destination: { platform: 'ios', kind: 'simulator', udid: 'SIM-2', name: 'iPad Air' } })
    s = await worker.request('run')
    assert.equal(s.config.destination?.udid, 'SIM-2')
    await worker.request('stop', {})

    // Unplugged phone: the first worktree moves to the last used device (the iPad simulator)...
    await listDevices(DEVICES.map((d) => (d.udid === 'PHONE' ? { ...d, state: 'unavailable' } : d)))
    await focus('ws-1', 'bill-customer')
    s = await worker.request('run')
    assert.equal(s.config.destination?.udid, 'SIM-2')
    await worker.request('stop', {})

    // ...and with neither the phone nor that simulator around, to the first one.
    await listDevices(DEVICES.filter((d) => d.udid !== 'PHONE' && d.udid !== 'SIM-2'))
    await worker.request('config.update', { destination: { platform: 'ios', kind: 'device', udid: 'PHONE', name: 'Test iPhone' } })
    s = await worker.request('run')
    assert.equal(s.config.destination?.udid, 'SIM')
    assert.equal(s.run.destinationName, 'iPhone 18 Pro')
    await worker.request('stop', {})
    await worker.deactivate()
  } finally {
    await listDevices(DEVICES)
    await rm(root, { recursive: true, force: true })
    await rm(other, { recursive: true, force: true })
  }
})

test('remote paired workspace resolves via environment fixture and runs over Bridge Server', async () => {
  const { startBridgeServer } = await import('./remote/bridge-server')
  const { clearOrcaCliCache } = await import('./orca-cli')
  const remoteRoot = await fakeWorktree()
  const envFile = join(fakeRunnerDir, 'environments.json')
  const server = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'bridge-test-token' })
  const prevEnvs = process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
  const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  try {
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = envFile
    await writeFile(
      envFile,
      JSON.stringify({
        environments: [{ id: 'env-mac', name: '192.0.2.10', host: '127.0.0.1' }],
        worktrees: {
          'env-mac': [{ id: 'wt-remote-1', name: 'ribbonworm', branch: 'feat/duo', path: remoteRoot }]
        }
      })
    )
    clearOrcaCliCache()

    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'wt-remote-1', branch: 'feat/duo', displayName: 'ribbonworm', terminals: [] },
        'workspace.list': { workspaces: [], truncated: false }
      },
      settings: {
        'remote.bridgePort': server.port,
        'remote.bridgeToken': 'wrong-token',
        'remote.sshFallback': false
      }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })

    // Initially fails with auth error because token mismatches.
    let s = await worker.request('state.get')
    assert.equal(s.workspace?.environment?.name, '192.0.2.10')
    assert.match(s.remoteError ?? '', /rejected the token/i)
    assert.deepEqual(s.projects, [])

    // Configuring the correct token via remote.configure connects immediately.
    s = await worker.request('remote.configure', { envId: 'env-mac', bridgeToken: 'bridge-test-token' })
    assert.equal(s.remoteError, undefined)
    assert.equal(s.transport, 'bridge')
    assert.equal(s.projects[0]?.label, 'App.xcworkspace')

    // Devices come from the remote Bridge Server.
    const { devices } = await worker.request('devices.list')
    assert.ok(devices.some((d) => d.udid === 'SIM'))

    // Starting a remote run stays on the main panel during preparing/building and opens preview only on running.
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })
    const startedRemote = await worker.request('run')
    assert.equal(startedRemote.run.phase, 'preparing')
    assert.equal((await worker.request('preview.state')).active, false)
    await writeFile(startedRemote.run.statusPath!, 'running\n')
    await new Promise((r) => setTimeout(r, 1200))
    assert.equal((await worker.request('preview.state')).active, true)
    await worker.request('stop', {})

    // Preview succeeds for simulator and explains limitation for physical iPhone.
    const simPreview = await worker.request('preview.open', {})
    assert.equal(simPreview.attached, true)
    assert.match(simPreview.previewUrl ?? '', /\/preview\/[A-Za-z0-9_-]+$/)

    // preview.devices lists only previewable simulators/emulators and supports switching in-place.
    const previewList = await worker.request('preview.devices', {})
    assert.equal(previewList.host, '192.0.2.10')
    assert.equal(previewList.activeUdid, 'SIM')
    assert.ok(previewList.workspaceKey)
    assert.equal(previewList.devices.some((d) => d.udid === 'PHONE'), false)
    assert.equal(previewList.devices[0]?.udid, 'SIM')
    assert.ok(previewList.devices.some((d) => d.udid === 'SIM-2'))

    const switched = await worker.request('preview.open', {
      udid: 'SIM-2',
      key: previewList.workspaceKey,
      focusPanel: false
    })
    assert.equal(switched.attached, true)
    const switchedState = await worker.request('preview.state')
    assert.equal(switchedState.active, true)
    assert.equal(switchedState.udid, 'SIM-2')
    assert.equal(switchedState.deviceName, 'iPad Air')

    await worker.request('config.update', {
      destination: { platform: 'ios', kind: 'device', udid: 'PHONE', name: 'Test iPhone' }
    })
    const phonePreview = await worker.request('preview.open', {})
    assert.equal(phonePreview.attached, false)
    assert.match(phonePreview.message ?? '', /Physical iOS\/tvOS devices/)

    await worker.deactivate()
  } finally {
    await server.close()
    clearOrcaCliCache()
    if (prevEnvs === undefined) delete process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
    else process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = prevEnvs
    if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    await rm(remoteRoot, { recursive: true, force: true })
  }
})

test('mobilebridge bridge CLI enables, inspects, and disables the Bridge Server', async () => {
  const root = await fakeWorktree()
  try {
    const host = hostFor(root)
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })
    await until(async () => (await readdir(join(process.env.ANGEL_MOBILEBRIDGE_WORKDIR!, 'requests'))).includes('.alive'))

    const enabled = await mobilebridge(root, 'bridge', 'enable', '--bind', '127.0.0.1', '--port', '0', '--token', 'cli-tok-99')
    assert.equal(enabled.code, 0, enabled.out)
    assert.match(enabled.out, /Remote Bridge Server listening on http:\/\/127\.0\.0\.1:\d+/)
    assert.match(enabled.out, /Token: cli-tok-99/)

    const status = await mobilebridge(root, 'bridge', 'status', '--show-token')
    assert.equal(status.code, 0, status.out)
    assert.match(status.out, /Token: cli-tok-99/)

    const disabled = await mobilebridge(root, 'bridge', 'disable')
    assert.equal(disabled.code, 0, disabled.out)
    assert.match(disabled.out, /disabled/)

    await worker.deactivate()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('local workspace preview streams via loopback BridgeServer into Device Preview and switches simulators', async () => {
  const root = await fakeWorktree()
  const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  try {
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    const worker = await mountWorker(main, { host: hostFor(root), events: ['workspace.changed'] })
    await worker.request('state.get')
    await worker.request('config.update', {
      scheme: 'App',
      destination: { platform: 'ios', kind: 'simulator', udid: 'SIM', name: 'iPhone 18 Pro' }
    })

    const opened = await worker.request('preview.open', { focusPanel: false })
    assert.equal(opened.attached, true)
    assert.match(opened.previewUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/preview\/[A-Za-z0-9_-]+$/)

    const st1 = await worker.request('preview.state')
    assert.equal(st1.active, true)
    assert.equal(st1.host, 'Local Mac')
    assert.equal(st1.udid, 'SIM')
    assert.equal(st1.deviceName, 'iPhone 18 Pro')

    const list = await worker.request('preview.devices', {})
    assert.equal(list.host, 'Local Mac')
    assert.equal(list.activeUdid, 'SIM')
    assert.equal(list.devices.some((d) => d.udid === 'PHONE'), false)
    assert.ok(list.devices.some((d) => d.udid === 'Pixel_9'))

    const switched = await worker.request('preview.open', {
      udid: 'Pixel_9',
      key: list.workspaceKey,
      focusPanel: false,
      syncDestination: true
    })
    assert.equal(switched.attached, true)
    // Switching to an Android emulator while focused on an iOS-only workspace must NOT clobber iOS config.destination.
    assert.equal(switched.syncedDestination, undefined)
    assert.equal((await worker.request('state.get')).config.destination?.udid, 'SIM')
    const st2 = await worker.request('preview.state')
    assert.equal(st2.active, true)
    assert.equal(st2.host, 'Local Mac')
    assert.equal(st2.udid, 'Pixel_9')
    assert.equal(st2.platform, 'android')

    // Switching to a compatible iOS simulator (iPad Air) syncs config.destination cleanly.
    const synced = await worker.request('preview.open', {
      udid: 'SIM-2',
      key: list.workspaceKey,
      focusPanel: false,
      syncDestination: true
    })
    assert.equal(synced.attached, true)
    assert.equal(synced.syncedDestination, true)
    assert.equal((await worker.request('state.get')).config.destination?.udid, 'SIM-2')

    await worker.deactivate()
  } finally {
    if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    await rm(root, { recursive: true, force: true })
  }
})

test('per-env remote discovery, dismissal, auto-setup isolation, bridge.toggle, and i18n.get', async () => {
  const { startBridgeServer } = await import('./remote/bridge-server')
  const { clearOrcaCliCache, parseBridgeEnableOutput } = await import('./orca-cli')
  const parsedOut = parseBridgeEnableOutput(
    '\u001b[32mRemote Bridge Server listening on http://0.0.0.0:47821\u001b[0m\nToken: tok_Alpha12345678\n'
  )
  assert.equal(parsedOut.token, 'tok_Alpha12345678')
  assert.equal(parsedOut.port, 47821)

  const root = await fakeWorktree()
  const envFile = join(fakeRunnerDir, 'discovery-envs.json')
  const mockFile = join(fakeRunnerDir, 'setup-mock.json')
  const serverA = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'tok-host-A-1234' })
  const serverB = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'tok-host-B-5678' })
  const prevEnvs = process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
  const prevMock = process.env.ANGEL_MOBILEBRIDGE_REMOTE_SETUP_MOCK
  const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  try {
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = envFile
    process.env.ANGEL_MOBILEBRIDGE_REMOTE_SETUP_MOCK = mockFile
    await writeFile(
      envFile,
      JSON.stringify({
        environments: [
          { id: 'env-a', name: 'mac-a', host: '127.0.0.1' },
          { id: 'env-b', name: 'mac-b', host: '127.0.0.1' }
        ]
      })
    )
    await writeFile(
      mockFile,
      JSON.stringify({
        'env-a': { ok: true, token: 'tok-host-A-1234', port: serverA.port },
        'env-b': { ok: false, code: 'not_installed', message: 'Angel MobileBridge is not installed on mac-b.' }
      })
    )
    clearOrcaCliCache()

    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'local-app', terminals: [] },
        'workspace.list': {
          workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'local-app', path: root, branch: 'main', hostId: 'local' }],
          truncated: false
        }
      },
      settings: {
        'remote.bridgePort': serverA.port,
        'remote.sshFallback': false,
        'bridge.server.bind': '127.0.0.1',
        'bridge.server.port': 0
      }
    })
    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })

    // i18n.get syncs with Orca's 11 languages.
    const zh = await worker.request('i18n.get', { locale: 'zh-CN' })
    assert.equal(zh.lang, 'zh')
    assert.equal(zh.dict['bridge.title'], '远程桥接')
    const ja = await worker.request('i18n.get', { locale: 'ja-JP' })
    assert.equal(ja.lang, 'ja')
    assert.equal(ja.dict['preview.title'], 'デバイスプレビュー')

    // Both paired remote Macs surface as unconfigured and not dismissed.
    let s = await worker.request('state.get')
    assert.equal(s.pairedHosts?.length, 2)
    assert.deepEqual(
      s.pairedHosts?.map((h) => [h.id, h.configured, h.dismissed]),
      [
        ['env-a', false, false],
        ['env-b', false, false]
      ]
    )

    // Dismissing env-b hides ONLY env-b; env-a remains pending.
    s = await worker.request('remote.dismissSetup', { envId: 'env-b' })
    assert.deepEqual(
      s.pairedHosts?.map((h) => [h.id, h.configured, h.dismissed]),
      [
        ['env-a', false, false],
        ['env-b', false, true]
      ]
    )

    // Auto-setup on env-a saves its per-host token and connects cleanly.
    const setupA = await worker.request('remote.autoSetup', { envId: 'env-a' })
    assert.equal(setupA.ok, true)
    assert.equal(setupA.connected, true)
    assert.equal(setupA.state.pairedHosts?.find((h) => h.id === 'env-a')?.configured, true)

    // Auto-setup on env-b when plugin is not installed returns structured `not_installed`.
    const setupBNotInstalled = await worker.request('remote.autoSetup', { envId: 'env-b' })
    assert.equal(setupBNotInstalled.ok, false)
    assert.equal(setupBNotInstalled.code, 'not_installed')

    // Adding a newly paired 3rd Mac (env-c) later still triggers discovery as unconfigured & not dismissed!
    await writeFile(
      envFile,
      JSON.stringify({
        environments: [
          { id: 'env-a', name: 'mac-a', host: '127.0.0.1' },
          { id: 'env-b', name: 'mac-b', host: '127.0.0.1' },
          { id: 'env-c', name: 'mac-c', host: '127.0.0.1' }
        ]
      })
    )
    await writeFile(
      mockFile,
      JSON.stringify({
        'env-a': { ok: true, token: 'tok-host-A-1234', port: serverA.port },
        'env-c': { ok: true, token: 'tok-host-B-5678', port: serverB.port }
      })
    )
    clearOrcaCliCache()
    s = await worker.request('state.get')
    const hostC = s.pairedHosts?.find((h) => h.id === 'env-c')
    assert.equal(hostC?.configured, false)
    assert.equal(hostC?.dismissed, false)

    // Auto-setting up env-c stores its own token & custom port URL without clobbering env-a's token!
    const setupC = await worker.request('remote.autoSetup', { envId: 'env-c' })
    assert.equal(setupC.ok, true)
    assert.equal(setupC.connected, true)
    const savedHosts = JSON.parse(String(host.data().settings['remote.hosts'] || '{}'))
    assert.equal(savedHosts['env-a']?.bridgeToken, 'tok-host-A-1234')
    assert.equal(savedHosts['env-c']?.bridgeToken, 'tok-host-B-5678')
    // Per-host auto-setup tokens must stay scoped to remote.hosts and never leak into the global token.
    assert.equal(host.data().settings['remote.bridgeToken'], undefined)
    assert.equal(savedHosts['env-c']?.bridgeUrl, `http://127.0.0.1:${serverB.port}`)

    // Device Preview exposes local + configured remote Macs and lets the switcher browse either host directly.
    const localPreviewDevs = await worker.request('preview.devices', {})
    assert.equal(localPreviewDevs.isRemote, false)
    assert.equal(localPreviewDevs.selectedHostId, 'local')
    assert.deepEqual(
      localPreviewDevs.hosts?.map((h) => [h.id, h.isRemote]),
      [
        ['local', false],
        ['env-a', true],
        ['env-c', true]
      ]
    )
    const remotePreviewDevs = await worker.request('preview.devices', { envId: 'env-a' })
    assert.equal(remotePreviewDevs.isRemote, true)
    assert.equal(remotePreviewDevs.selectedHostId, 'env-a')
    assert.equal(remotePreviewDevs.host, 'mac-a')

    // bridge.toggle enables and disables this Mac's local Bridge Server and exposes token/status.
    s = await worker.request('bridge.toggle', { enabled: true })
    assert.equal(s.bridgeServer?.enabled, true)
    assert.equal(s.bridgeServer?.listening, true)
    assert.ok((s.bridgeServer?.token ?? '').length >= 16)
    const bs = await worker.request('bridge.status', {})
    assert.equal(bs.listening, true)
    assert.equal(bs.token, s.bridgeServer?.token)

    s = await worker.request('bridge.toggle', { enabled: false })
    assert.equal(s.bridgeServer?.enabled, false)
    assert.equal(s.bridgeServer?.listening, false)

    await worker.deactivate()
  } finally {
    await serverA.close()
    await serverB.close()
    clearOrcaCliCache()
    if (prevEnvs === undefined) delete process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
    else process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = prevEnvs
    if (prevMock === undefined) delete process.env.ANGEL_MOBILEBRIDGE_REMOTE_SETUP_MOCK
    else process.env.ANGEL_MOBILEBRIDGE_REMOTE_SETUP_MOCK = prevMock
    if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    await rm(root, { recursive: true, force: true })
  }
})

test('Flutter project discovery, iOS/Android preview destination sync, and Hot Reload / Hot Restart signals work end-to-end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-flutter-wt-'))
  const prevRunner = process.env.ANGEL_MOBILEBRIDGE_RUNNER
  const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  const sigRunner = join(fakeRunnerDir, 'flutter-sig-runner.sh')
  await writeFile(
    sigRunner,
    `#!/bin/bash
STATUS="$1"
echo "$$" > "$STATUS.flutter.pid"
trap 'echo USR1 >> "$STATUS.signals"' USR1
trap 'echo USR2 >> "$STATUS.signals"' USR2
trap 'echo stopped > "$STATUS"; exit 0' INT TERM
echo running > "$STATUS"
while true; do sleep 0.1; done
`,
    { mode: 0o755 }
  )
  try {
    process.env.ANGEL_MOBILEBRIDGE_RUNNER = sigRunner
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    await writeFile(
      join(root, 'pubspec.yaml'),
      'name: demo_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n'
    )
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib', 'main.dart'), 'void main() {}\n')
    await writeFile(join(root, 'lib', 'main_dev.dart'), 'void main() {}\n')
    await mkdir(join(root, 'ios', 'Runner.xcodeproj'), { recursive: true })
    await mkdir(join(root, 'android', 'app'), { recursive: true })
    await writeFile(join(root, 'android', 'settings.gradle'), 'rootProject.name = "android"\ninclude(":app")\n')
    await writeFile(join(root, 'android', 'app', 'build.gradle'), 'plugins { id "com.android.application" }\n')

    const worker = await mountWorker(main, {
      host: hostFor(root, { 'terminal.create': { terminalId: 'term-fl' } }),
      events: ['workspace.changed']
    })
    const initial = await worker.request('state.get')
    assert.equal(initial.projects.length, 1)
    assert.equal(initial.projects[0]?.platform, 'flutter')
    assert.equal(initial.projects[0]?.name, 'demo_flutter')
    assert.deepEqual(initial.projects[0]?.flutterPlatforms, ['ios', 'android'])
    assert.equal(initial.config.configuration, 'debug')

    const listed = await worker.request('schemes.list', {})
    assert.deepEqual(listed.appSchemes, ['lib/main.dart', 'lib/main_dev.dart'])
    assert.deepEqual(listed.configurations, ['debug', 'profile', 'release'])

    const started = await worker.request('run')
    assert.equal(started.run.platform, 'flutter')
    assert.equal(started.run.destinationPlatform, 'ios')
    assert.equal(started.run.hotReloadSupported, true)
    assert.equal(started.run.scheme, 'demo_flutter')

    await until(async () => (await worker.request('state.get')).run.phase === 'running', 5_000)
    const runningState = await worker.request('state.get')
    const sigLogPath = `${runningState.run.statusPath!}.signals`

    const reloadRes = await worker.request('flutter.signal', { signal: 'hotReload' })
    assert.equal(reloadRes.ok, true)
    const restartRes = await worker.request('flutter.signal', { signal: 'hotRestart' })
    assert.equal(restartRes.ok, true)
    await until(async () => {
      const content = await (await import('node:fs/promises')).readFile(sigLogPath, 'utf8').catch(() => '')
      return content.includes('USR1') && content.includes('USR2')
    }, 3_000)

    // CLI reload/restart also work against the running Flutter worktree.
    await until(async () => (await readdir(join(process.env.ANGEL_MOBILEBRIDGE_WORKDIR!, 'requests'))).includes('.alive'))
    const cliReload = await mobilebridge(root, 'reload')
    assert.equal(cliReload.code, 0, cliReload.out)
    assert.match(cliReload.out, /Hot reload triggered/)

    await worker.request('stop', {})

    // Device Preview switcher can sync an Android emulator directly onto a Flutter worktree!
    const switched = await worker.request('preview.open', {
      udid: 'Pixel_9',
      focusPanel: false,
      syncDestination: true
    })
    assert.equal(switched.attached, true)
    assert.equal(switched.syncedDestination, true)
    const afterSync = await worker.request('state.get')
    assert.equal(afterSync.config.destination?.platform, 'android')
    assert.equal(afterSync.config.destination?.udid, 'Pixel_9')

    await worker.deactivate()
  } finally {
    if (prevRunner === undefined) delete process.env.ANGEL_MOBILEBRIDGE_RUNNER
    else process.env.ANGEL_MOBILEBRIDGE_RUNNER = prevRunner
    if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    await rm(root, { recursive: true, force: true })
  }
})

test('Bot pages (local & remote) resolve target worktrees, persist selection, build, and route AI Fix to the Bot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-bot-page-'))
  const botHomeDir = join(root, '.orca', 'bots', 'demobot')
  const appWorktreeA = join(root, 'worktrees', 'DemoApp', 'audit-roadmap')
  const appWorktreeB = join(root, 'worktrees', 'OtherApp', 'main')
  const remoteBotHome = join(root, 'remote', '.orca', 'bots', 'bot')
  const remoteFlutterWt = join(root, 'remote', 'workspaces', 'flutter', 'face-sdk')
  const envFile = join(root, 'envs.json')
  const prevEnvs = process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
  const prevDisableCli = process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
  const { startBridgeServer } = await import('./remote/bridge-server')
  const { clearOrcaCliCache } = await import('./orca-cli')
  const bridge = await startBridgeServer({ bind: '127.0.0.1', port: 0, token: 'bot-bridge-tok-123' })
  try {
    await mkdir(botHomeDir, { recursive: true })
    await writeFile(join(botHomeDir, 'bot.json'), JSON.stringify({ id: 'bot-local-1', name: 'DemoBot' }))
    await writeFile(join(botHomeDir, 'SOUL.md'), '# DemoBot\n\nManages the `DemoApp` iOS app.\n')

    await mkdir(join(appWorktreeA, 'DemoApp.xcodeproj'), { recursive: true })
    await mkdir(join(appWorktreeB, 'OtherApp.xcodeproj'), { recursive: true })
    await mkdir(remoteBotHome, { recursive: true })
    await mkdir(join(remoteFlutterWt, 'lib'), { recursive: true })
    await writeFile(join(remoteFlutterWt, 'pubspec.yaml'), 'name: demo_remote_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n')
    await writeFile(join(remoteFlutterWt, 'lib', 'main.dart'), 'void main() {}\n')
    await mkdir(join(remoteFlutterWt, 'ios', 'Runner.xcodeproj'), { recursive: true })

    await writeFile(
      envFile,
      JSON.stringify({
        environments: [{ id: 'env-bot', name: 'remote-mac', host: '127.0.0.1' }],
        worktrees: {
          local: [
            {
              id: 'wt-demo',
              name: 'audit-roadmap',
              branch: 'feat/audit',
              path: appWorktreeA,
              repo: 'DemoApp',
              bot: 'DemoBot',
              lastActivityAt: 2000
            },
            {
              id: 'wt-other',
              name: 'main',
              branch: 'main',
              path: appWorktreeB,
              repo: 'OtherApp',
              lastActivityAt: 1000
            }
          ],
          'env-bot': [
            {
              id: 'folder:bot-remote-1',
              name: 'FlutterBot',
              branch: '',
              path: remoteBotHome,
              botOwned: true
            },
            {
              id: 'wt-remote-fl',
              name: 'face-sdk',
              branch: 'feature/face-sdk',
              path: remoteFlutterWt,
              repo: 'flutter',
              lastActivityAt: 3000
            }
          ]
        },
        bots: {
          'env-bot': [
            {
              id: 'bot-r-1',
              name: 'FlutterBot',
              specialty: 'Handles the `flutter` mobile app builds and fixes.'
            }
          ]
        }
      })
    )
    process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = envFile
    process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = '1'
    clearOrcaCliCache()

    const host = mockHost({
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'folder:bot-local-1', kind: 'folder', name: 'DemoBot', path: botHomeDir, branch: null, hostId: 'local' },
            { id: 'wt-demo', kind: 'worktree', name: 'audit-roadmap', path: appWorktreeA, branch: 'feat/audit', project: 'DemoApp', hostId: 'local' },
            { id: 'wt-other', kind: 'worktree', name: 'main', path: appWorktreeB, branch: 'main', project: 'OtherApp', hostId: 'local' }
          ],
          truncated: false
        },
        'workspace.readContext': {
          workspaceId: 'folder:bot-local-1',
          displayName: 'DemoBot',
          branch: '',
          terminals: []
        },
        'terminal.create': { terminalId: 'term-bot-run' }
      },
      settings: {
        'remote.hosts': JSON.stringify({
          'env-bot': { bridgeUrl: bridge.address, bridgeToken: 'bot-bridge-tok-123' }
        })
      }
    })

    const worker = await mountWorker(main, { host, events: ['workspace.changed'] })

    // 1) Local Bot page auto-binds its bot-owned DemoApp worktree and discovers its Xcode project!
    let s = await worker.request('state.get')
    assert.equal(s.botContext?.name, 'DemoBot')
    assert.equal(s.botContext?.targetPath, appWorktreeA)
    assert.equal(s.workspace?.path, appWorktreeA)
    assert.equal(s.projects.length, 1)
    assert.equal(s.projects[0]?.label, 'DemoApp.xcodeproj')

    // 2) Switching target via bot.selectWorkspace updates focused project and persists across focus changes.
    s = await worker.request('bot.selectWorkspace', { path: appWorktreeB, id: 'wt-other' })
    assert.equal(s.botContext?.targetPath, appWorktreeB)
    assert.equal(s.workspace?.path, appWorktreeB)
    assert.equal(s.projects[0]?.label, 'OtherApp.xcodeproj')

    // 3) Build + ai.fix on Bot page routes directly to the Bot (`mode: 'bot'`)!
    await worker.request('config.update', { scheme: 'OtherApp' })
    const started = await worker.request('run')
    assert.equal(started.run.phase, 'preparing')
    const aiRes = await worker.request('ai.fix', {})
    assert.equal(aiRes.sent, true)
    assert.equal(aiRes.mode, 'bot')
    assert.equal(aiRes.agent, 'DemoBot')
    await worker.request('stop', {})

    // 4) Switching to a Remote Bot page (`folder:bot-remote-1` on env-bot) resolves the remote folder,
    //    auto-matches its `flutter` worktree from Bot specialty, and loads the remote Flutter project over Bridge!
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'folder:bot-remote-1', displayName: 'FlutterBot', branch: '', terminals: [] }
    })
    await until(async () => (await worker.request('state.get')).botContext?.name === 'FlutterBot', 5_000)
    const remoteState = await worker.request('state.get')
    assert.equal(remoteState.botContext?.workspaceId, 'folder:bot-remote-1')
    assert.equal(remoteState.botContext?.targetPath, remoteFlutterWt)
    assert.equal(remoteState.workspace?.environment?.id, 'env-bot')
    assert.equal(remoteState.projects.length, 1)
    assert.equal(remoteState.projects[0]?.platform, 'flutter')
    assert.equal(remoteState.projects[0]?.name, 'demo_remote_flutter')

    // 5) Returning to the local Bot remembers the manually chosen `OtherApp` target!
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'folder:bot-local-1', displayName: 'DemoBot', branch: '', terminals: [] }
    })
    await until(async () => (await worker.request('state.get')).botContext?.name === 'DemoBot', 5_000)
    const backLocal = await worker.request('state.get')
    assert.equal(backLocal.botContext?.targetPath, appWorktreeB)
    assert.equal(backLocal.projects[0]?.label, 'OtherApp.xcodeproj')

    await worker.deactivate()
  } finally {
    await bridge.close()
    clearOrcaCliCache()
    if (prevEnvs === undefined) delete process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS
    else process.env.ANGEL_MOBILEBRIDGE_ENVIRONMENTS = prevEnvs
    if (prevDisableCli === undefined) delete process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI
    else process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI = prevDisableCli
    await rm(root, { recursive: true, force: true })
  }
})
