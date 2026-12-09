import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { Device } from '../types'
import { availableDevice, chooseDestination, listTargets, platformOf } from './index'

const sim: Device = { platform: 'ios', kind: 'simulator', udid: 'A', name: 'iPhone 18', state: 'booted', os: '27.0' }
const shutSim: Device = { ...sim, udid: 'B', name: 'iPhone 17', state: 'shutdown' }
const phone: Device = { platform: 'ios', kind: 'device', udid: 'P', name: 'Test iPhone', state: 'connected', os: '27.0', transport: 'wifi' }
const offline: Device = { ...phone, udid: 'Q', name: 'Old iPhone', state: 'unavailable' }
const emulator: Device = { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9', state: 'booted', os: '16' }
const devices = [sim, shutSim, phone, offline, emulator]

test('a destination is available when listed, and connected if it is a phone', () => {
  assert.equal(availableDevice(shutSim, devices), shutSim)
  assert.equal(availableDevice(phone, devices), phone)
  assert.equal(availableDevice(offline, devices), undefined)
  assert.equal(availableDevice({ ...sim, udid: 'gone' }, devices), undefined)
  assert.equal(availableDevice({ ...emulator, platform: 'ios' }, devices), undefined)
})

test('the worktree destination first, then the last used one, then the first sensible one', () => {
  assert.equal(chooseDestination('ios', devices, 'web', shutSim, phone), shutSim)
  assert.equal(chooseDestination('ios', devices, 'web', undefined, phone), phone)
  assert.equal(chooseDestination('ios', devices, 'web', offline, phone), phone)
  assert.equal(chooseDestination('ios', devices, 'web', offline, offline), sim)
  assert.equal(chooseDestination('ios', devices, 'web', undefined, undefined), sim)
  // The last used device of the other platform does not count.
  assert.equal(chooseDestination('android', devices, 'web', undefined, phone), emulator)
  assert.equal(chooseDestination('android', [sim], 'web', undefined, emulator), undefined)

  // Switching between iOS and tvOS targets rejects an incompatible OS family saved/last-used destination.
  const tvSim: Device = { platform: 'ios', kind: 'simulator', udid: 'TV-1', name: 'Apple TV 4K', state: 'shutdown', os: '27.2', osFamily: 'tvos' }
  const mixed = [...devices, tvSim]
  assert.equal(chooseDestination('ios', mixed, 'ribbonworm', sim, sim, 'SkyStreamTVOS'), tvSim)
  assert.equal(chooseDestination('ios', mixed, 'ribbonworm', tvSim, tvSim, 'SkyStream'), sim)
})

test('platformOf defaults empty/unknown project path to first discovered project or ios (never android)', () => {
  assert.equal(platformOf(undefined, []), 'ios')
  assert.equal(platformOf(undefined, [{ platform: 'android', kind: 'gradle', path: '/app', label: 'app' }]), 'android')
  assert.equal(platformOf('/app/MyApp.xcworkspace', []), 'ios')
  assert.equal(platformOf('/app/android', []), 'android')
})

test('listTargets discovers iOS workspace schemes from disk without invoking xcodebuild', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-schemes-'))
  try {
    const ws = join(root, 'App.xcworkspace')
    const iosProj = join(root, 'iOS', 'App.xcodeproj')
    const tvProj = join(root, 'TV', 'AppTV.xcodeproj')
    await mkdir(ws, { recursive: true })
    await mkdir(join(iosProj, 'xcshareddata', 'xcschemes'), { recursive: true })
    await mkdir(join(tvProj, 'xcshareddata', 'xcschemes'), { recursive: true })
    await writeFile(
      join(ws, 'contents.xcworkspacedata'),
      `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="1.0">
  <FileRef location="group:iOS/App.xcodeproj"></FileRef>
  <FileRef location="group:TV/AppTV.xcodeproj"></FileRef>
</Workspace>`
    )
    await writeFile(
      join(iosProj, 'xcshareddata', 'xcschemes', 'App.xcscheme'),
      '<Scheme><BuildableReference BuildableName="App.app"/></Scheme>'
    )
    await writeFile(
      join(iosProj, 'xcshareddata', 'xcschemes', 'AppKit.xcscheme'),
      '<Scheme><BuildableReference BuildableName="AppKit.framework"/></Scheme>'
    )
    await writeFile(
      join(tvProj, 'xcshareddata', 'xcschemes', 'AppTV.xcscheme'),
      '<Scheme><BuildableReference BuildableName="AppTV.app"/></Scheme>'
    )
    const result = await listTargets('ios', ws)
    assert.deepEqual(result, {
      schemes: ['App', 'AppKit', 'AppTV'],
      appSchemes: ['App', 'AppTV']
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
