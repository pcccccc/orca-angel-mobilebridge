import { execFileSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { RUN_SCRIPT } from './ios'
import {
  compareVersions,
  extractBuildErrors,
  formatLiveLog,
  inferAppleOsFamily,
  logTail,
  schemeBuildsApp,
  summarizeCrash,
  parseDevicectlDevices,
  parsePbxprojTargets,
  parseSchemes,
  parseSimctlDevices,
  parseWorkspaceProjects,
  preferredDestination,
  preferredScheme
} from './ios-parse'

const SIMCTL = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-27-0': [
      { udid: 'A', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'dt.iPhone-18-Pro' },
      { udid: 'B', name: 'bill-customer iPhone', state: 'Booted', isAvailable: true, deviceTypeIdentifier: 'dt.iPhone-18-Pro' }
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-27-1': [
      { udid: 'C', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'dt.iPhone-18-Pro' }
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-12-0': [
      { udid: 'W', name: 'Apple Watch', state: 'Shutdown', isAvailable: true }
    ]
  }
})

const DEVICECTL = JSON.stringify({
  result: {
    devices: [
      { identifier: 'S', hardwareProperties: { udid: 'S', reality: 'simulated', platform: 'iOS' }, deviceProperties: { name: 'Sim' } },
      { identifier: 'X1', connectionProperties: { tunnelState: 'unavailable' }, deviceProperties: { name: 'Old iPhone', osVersionNumber: '26.0' }, hardwareProperties: { udid: 'U1', reality: 'physical', platform: 'iOS' } },
      { identifier: 'X2', connectionProperties: { transportType: 'localNetwork', tunnelState: 'connected' }, deviceProperties: { name: 'Wifi iPhone', osVersionNumber: '27.2.1' }, hardwareProperties: { udid: 'U2', reality: 'physical', platform: 'iOS' } },
      { identifier: 'X3', connectionProperties: { transportType: 'wired', tunnelState: 'connected' }, deviceProperties: { name: 'Cable iPhone', osVersionNumber: '27.0' }, hardwareProperties: { udid: 'U3', reality: 'physical', platform: 'iOS' } },
      { identifier: 'X4', deviceProperties: { name: 'Watch' }, hardwareProperties: { udid: 'U4', reality: 'physical', platform: 'watchOS' } }
    ]
  }
})

test('simctl: iOS only, booted first, newest OS first for equal names', () => {
  const sims = parseSimctlDevices(SIMCTL)
  assert.deepEqual(sims.map((d) => `${d.udid}:${d.os}:${d.state}`), ['B:27.0:booted', 'C:27.1:shutdown', 'A:27.0:shutdown'])
  assert.equal(sims[0]!.runtimeId, 'com.apple.CoreSimulator.SimRuntime.iOS-27-0')
  assert.equal(sims[0]!.deviceTypeId, 'dt.iPhone-18-Pro')
})

test('devicectl: physical iOS only, with Wi-Fi or cable transport', () => {
  const devices = parseDevicectlDevices(DEVICECTL)
  assert.deepEqual(
    devices.map((d) => [d.udid, d.state, d.transport ?? null]),
    [
      ['U3', 'connected', 'cable'],
      ['U2', 'connected', 'wifi'],
      ['U1', 'unavailable', null]
    ]
  )
})

test('schemes: tolerates warnings before the JSON', () => {
  const out = 'warning: something\n' + JSON.stringify({ workspace: { name: 'App', schemes: ['App', 'AppTests'] } })
  assert.deepEqual(parseSchemes(out), ['App', 'AppTests'])
  assert.deepEqual(parseSchemes(JSON.stringify({ project: { schemes: ['Lib'] } })), ['Lib'])
})

test('preferred scheme: named like the project, else not a test scheme', () => {
  assert.equal(preferredScheme(['AppTests', 'App'], '/x/App.xcworkspace'), 'App')
  assert.equal(preferredScheme(['CoreTests', 'Brewlog', 'Pkg-Package'], '/x/Other.xcodeproj'), 'Brewlog')
})

test('preferred destination: worktree simulator, then booted iPhone, then newest iPhone', () => {
  const sims = parseSimctlDevices(SIMCTL)
  assert.equal(preferredDestination(sims, 'bill-customer iPhone')?.udid, 'B')
  assert.equal(preferredDestination(sims, 'nope iPhone')?.udid, 'B')
  const shutdown = sims.filter((d) => d.state !== 'booted')
  assert.equal(preferredDestination(shutdown, 'nope iPhone')?.udid, 'C')
})

test('compareVersions', () => {
  assert.ok(compareVersions('27.1', '27.0.5') > 0)
  assert.equal(compareVersions('27.0', '27.0.0'), 0)
})

test('preferred scheme: an app scheme beats a package scheme', () => {
  assert.equal(
    preferredScheme(['BrewlogAPI', 'BrewlogBarista', 'BrewlogBaristaApp'], '/x/Brewlog.xcworkspace', ['BrewlogBarista']),
    'BrewlogBarista'
  )
})

test('schemeBuildsApp reads BuildableName', () => {
  assert.equal(schemeBuildsApp('<BuildableReference BuildableName = "Barista.app" />'), true)
  assert.equal(schemeBuildsApp('<BuildableReference BuildableName = "BrewlogAPI" />'), false)
})

test('build errors: compiler errors, shortened paths, no duplicates', () => {
  const log = [
    'CompileSwift normal arm64 /Users/me/app/Sources/Foo.swift',
    '/Users/me/app/Sources/Foo.swift:12:5: error: cannot find Bar in scope',
    '/Users/me/app/Sources/Foo.swift:12:5: error: cannot find Bar in scope',
    'warning: something harmless',
    '** BUILD FAILED **'
  ].join('\n')
  assert.deepEqual(extractBuildErrors(log), ['Foo.swift:12:5: error: cannot find Bar in scope', '** BUILD FAILED **'])
})

test('log tail keeps whole lines within the limit', () => {
  const log = Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n')
  const tail = logTail(log, 10)
  assert.equal(tail.split('\n').length, 10)
  assert.ok(tail.endsWith('line 499'))
})

test('crash summary: exception, reason and the crashed thread', () => {
  const header = JSON.stringify({ app_name: 'Barista', timestamp: 'now' })
  const body = JSON.stringify({
    exception: { type: 'EXC_BREAKPOINT', signal: 'SIGTRAP' },
    asi: { libswiftCore: ['Fatal error: Index out of range'] },
    faultingThread: 1,
    threads: [{ frames: [] }, { queue: 'com.apple.main-thread', frames: [{ symbol: 'CartView.total', imageIndex: 0 }] }],
    usedImages: [{ name: 'Barista' }]
  })
  const { title, summary } = summarizeCrash(`${header}\n${body}`)
  assert.equal(title, 'EXC_BREAKPOINT (SIGTRAP)')
  assert.match(summary, /Fatal error: Index out of range/)
  assert.match(summary, /Thread 1 crashed \(com.apple.main-thread\)/)
  assert.match(summary, /Barista\s+CartView.total/)
})

test('simctl: parses iPhone Duo specialized runtime and tvOS simulators', () => {
  const json = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4': [
        { udid: 'DUO', name: 'iPhone Duo', state: 'Booted', isAvailable: true, deviceTypeIdentifier: 'dt.iPhone-Duo' }
      ],
      'com.apple.CoreSimulator.SimRuntime.tvOS-27-2': [
        { udid: 'ATV', name: 'Apple TV 4K (4th generation)', state: 'Shutdown', isAvailable: true, deviceTypeIdentifier: 'dt.Apple-TV-4K' }
      ],
      'com.apple.CoreSimulator.SimRuntime.xrOS-3-0': [
        { udid: 'VP', name: 'Apple Vision Pro', state: 'Shutdown', isAvailable: true }
      ]
    }
  })
  const sims = parseSimctlDevices(json)
  assert.deepEqual(
    sims.map((d) => ({ udid: d.udid, name: d.name, os: d.os, state: d.state, osFamily: d.osFamily ?? 'ios' })),
    [
      { udid: 'DUO', name: 'iPhone Duo', os: '27.2', state: 'booted', osFamily: 'ios' },
      { udid: 'ATV', name: 'Apple TV 4K (4th generation)', os: '27.2', state: 'shutdown', osFamily: 'tvos' }
    ]
  )
  assert.equal(preferredDestination(sims, 'ribbonworm Apple TV', 'tvos')?.udid, 'ATV')
  assert.equal(preferredDestination(sims, 'ribbonworm iPhone', 'ios')?.udid, 'DUO')
})

test('devicectl: includes physical Apple TV (tvOS) devices', () => {
  const json = JSON.stringify({
    result: {
      devices: [
        {
          identifier: 'ATV-1',
          connectionProperties: { transportType: 'localNetwork', tunnelState: 'connected' },
          deviceProperties: { name: 'Living Room Apple TV', osVersionNumber: '27.2' },
          hardwareProperties: { udid: 'ATV-UDID', reality: 'physical', platform: 'tvOS' }
        }
      ]
    }
  })
  const devices = parseDevicectlDevices(json)
  assert.deepEqual(devices, [
    {
      platform: 'ios',
      kind: 'device',
      udid: 'ATV-UDID',
      name: 'Living Room Apple TV',
      state: 'connected',
      osFamily: 'tvos',
      transport: 'wifi',
      os: '27.2'
    }
  ])
})

test('inferAppleOsFamily detects tvOS scheme naming patterns', () => {
  assert.equal(inferAppleOsFamily('SkyStream'), 'ios')
  assert.equal(inferAppleOsFamily('SkyStreamTV'), 'tvos')
  assert.equal(inferAppleOsFamily('SkyStreamTVOS'), 'tvos')
  assert.equal(inferAppleOsFamily('SkyStream-tvOS'), 'tvos')
  assert.equal(inferAppleOsFamily('TVPlayer'), 'tvos')
  assert.equal(inferAppleOsFamily('AppleTV'), 'tvos')
  assert.equal(inferAppleOsFamily('ActivityApp'), 'ios')
  assert.equal(preferredScheme(['SkyStreamMacOS', 'SkyStreamTVOS', 'SkyStream'], '/repo/App.xcworkspace', ['SkyStreamMacOS', 'SkyStreamTVOS', 'SkyStream']), 'SkyStreamTVOS')
  assert.equal(preferredScheme(['SkyStreamMacOS', 'SkyStream'], '/repo/SkyStream.xcworkspace', ['SkyStreamMacOS', 'SkyStream']), 'SkyStream')
})

test('formatLiveLog strips ANSI escapes, resolves CR progress overwrites, and keeps tail', () => {
  const raw = [
    '\x1b[1;36m▸ Building SkyStream (Debug)\x1b[0m',
    'Downloading 10%\rDownloading 50%\rDownloading 100%',
    '\x1b[32m[SkyStream]\x1b[0m Compiling PlayerView.swift',
    '',
    '',
    '  '
  ].join('\n')
  assert.equal(
    formatLiveLog(raw),
    ['▸ Building SkyStream (Debug)', 'Downloading 100%', '[SkyStream] Compiling PlayerView.swift'].join('\n')
  )
})

test('iOS RUN_SCRIPT has valid bash syntax and picks the .app target over Pods frameworks', () => {
  execFileSync('/bin/bash', ['-n'], { input: RUN_SCRIPT })
  const awkMatch = /awk -v scheme="\$SCHEME" '([\s\S]*?)'\)/.exec(RUN_SCRIPT)
  assert.ok(awkMatch, 'expected embedded awk product selector in RUN_SCRIPT')
  const fixture = [
    'Build settings for action build and target Pods-NPOnline-NPBaseKit:',
    '    BUILT_PRODUCTS_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    FULL_PRODUCT_NAME = Pods_NPOnline_NPBaseKit.framework',
    '    PRODUCT_NAME = Pods_NPOnline_NPBaseKit',
    '    PRODUCT_TYPE = com.apple.product-type.framework',
    '    TARGET_BUILD_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    WRAPPER_EXTENSION = framework',
    'Build settings for action build and target NPWatch:',
    '    BUILT_PRODUCTS_DIR = /Users/me/Build/Products/Debug-watchsimulator',
    '    FULL_PRODUCT_NAME = NPWatch.app',
    '    PRODUCT_NAME = NPWatch',
    '    PRODUCT_TYPE = com.apple.product-type.application.watchapp2',
    '    TARGET_BUILD_DIR = /Users/me/Build/Products/Debug-watchsimulator',
    '    WRAPPER_EXTENSION = app',
    'Build settings for action build and target Brewlog:',
    '    BUILT_PRODUCTS_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    FULL_PRODUCT_NAME = Brewlog.app',
    '    PRODUCT_NAME = Brewlog',
    '    PRODUCT_TYPE = com.apple.product-type.application',
    '    TARGET_BUILD_DIR = /Users/me/Build/Products/Debug-iphonesimulator',
    '    WRAPPER_EXTENSION = app'
  ].join('\n')
  const out = execFileSync('/usr/bin/awk', ['-v', 'scheme=Brewlog', awkMatch[1]!], {
    input: fixture,
    encoding: 'utf8'
  }).trim()
  assert.equal(out, '/Users/me/Build/Products/Debug-iphonesimulator\tBrewlog.app')
})

test('devicectl: Xcode 27 properties schema detects Developer Mode, pairing, model, iPad type, and cable priority', () => {
  const json = JSON.stringify({
    result: {
      devices: [
        {
          identifier: 'ID-WIFI-DEVOFF',
          properties: {
            connection: { transportType: 'localNetwork', state: 'disconnected', pairingState: 'paired' },
            hardware: { udid: 'U-DEVOFF', reality: 'physical', platform: 'iOS', deviceType: 'iPhone', marketingName: 'iPhone 17 Pro Max' },
            software: { osVersionNumber: { stringValue: '27.2.1' } },
            state: { name: 'Secondary iPhone', developerModeStatus: { disabled: {} } }
          }
        },
        {
          identifier: 'ID-UNPAIRED',
          properties: {
            connection: { transportType: 'wired', state: 'connected', pairingState: 'unpaired' },
            hardware: { udid: 'U-UNPAIRED', reality: 'physical', platform: 'iOS', deviceType: 'iPhone', marketingName: 'iPhone 16' },
            software: { osVersionNumber: { stringValue: '27.0' } },
            state: { name: 'New iPhone', developerModeStatus: { enabled: { mode: 1 } } }
          }
        },
        {
          identifier: 'ID-IPAD',
          properties: {
            connection: { transportType: 'localNetwork', state: 'disconnected', pairingState: 'paired' },
            hardware: { udid: 'U-IPAD', reality: 'physical', platform: 'iOS', deviceType: 'iPad', marketingName: 'iPad Air 11-inch (M3)' },
            software: { osVersionNumber: { stringValue: '27.2' } },
            state: { name: 'My Tablet', developerModeStatus: { enabled: { mode: 1 } } }
          }
        },
        {
          identifier: 'ID-USB',
          properties: {
            connection: { transportType: 'wired', state: 'connected', pairingState: 'paired' },
            hardware: { udid: 'U-USB', reality: 'physical', platform: 'iOS', deviceType: 'iPhone', marketingName: 'iPhone 14 Pro Max' },
            software: { osVersionNumber: { stringValue: '27.2.1' } },
            state: { name: 'Test iPhone', developerModeStatus: { enabled: { mode: 1 } } }
          }
        }
      ]
    }
  })
  const devs = parseDevicectlDevices(json)
  assert.deepEqual(
    devs.map((d) => [d.udid, d.state, d.transport ?? null, d.deviceType, d.model, d.unavailableReason ?? null]),
    [
      ['U-USB', 'connected', 'cable', 'iphone', 'iPhone 14 Pro Max', null],
      ['U-IPAD', 'connected', 'wifi', 'ipad', 'iPad Air 11-inch (M3)', null],
      ['U-UNPAIRED', 'unavailable', 'cable', 'iphone', 'iPhone 16', 'Trust this Mac'],
      ['U-DEVOFF', 'unavailable', 'wifi', 'iphone', 'iPhone 17 Pro Max', 'Enable Developer Mode']
    ]
  )
  assert.deepEqual(
    extractBuildErrors('ERROR: Unable to launch\nUnderlying Error: The device is locked.\n'),
    ['ERROR: Unable to launch', 'Underlying Error: The device is locked.']
  )
})

test('iOS RUN_SCRIPT diagnose_device_err maps real devicectl errors cleanly', () => {
  const fnMatch = /(diagnose_device_err\(\) \{[\s\S]*?\n\})/.exec(RUN_SCRIPT)
  assert.ok(fnMatch, 'diagnose_device_err helper must exist in RUN_SCRIPT')
  const runCase = (sample: string) =>
    execFileSync(
      '/bin/bash',
      ['-c', `${fnMatch[1]!}\ntmp=$(mktemp)\nprintf '%s' "$1" > "$tmp"\ndiagnose_device_err "$tmp" "Fallback"\nrm -f "$tmp"`, '--', sample],
      { encoding: 'utf8' }
    ).trim()
  assert.match(runCase('ERROR: The operation couldn’t be completed. Device is locked.'), /unlock your device/i)
  assert.match(runCase('ERROR: Developer Mode is disabled on this device.'), /Developer Mode is off/i)
  assert.match(runCase('ERROR: The application could not be verified. Untrusted developer.'), /signing or developer certificate/i)
  assert.match(runCase('ERROR: Command timeout of 180.0 seconds exceeded.'), /Could not reach the device/i)
})

test('parseWorkspaceProjects resolves flat, grouped, and absolute .xcodeproj references', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="1.0">
  <FileRef location="group:iOS/SkyStream.xcodeproj"></FileRef>
  <Group location="group:Apps" name="Apps">
    <FileRef location="group:TV/SkyStreamTVOS.xcodeproj"/>
    <FileRef location="container:macOS/SkyStreamMacOS.xcodeproj"/>
  </Group>
  <FileRef location="absolute:/opt/Shared/Extra.xcodeproj"/>
  <FileRef location="group:Shared/SkyStreamCore"/>
</Workspace>`
  assert.deepEqual(parseWorkspaceProjects(xml, '/repo/SkyStream.xcworkspace'), [
    '/repo/iOS/SkyStream.xcodeproj',
    '/repo/Apps/TV/SkyStreamTVOS.xcodeproj',
    '/repo/macOS/SkyStreamMacOS.xcodeproj',
    '/opt/Shared/Extra.xcodeproj'
  ])
})

test('parsePbxprojTargets extracts native app and library targets', () => {
  const pbx = `
/* Begin PBXNativeTarget section */
		AA01 /* SkyStream */ = {
			isa = PBXNativeTarget;
			name = "SkyStream";
			productType = "com.apple.product-type.application";
		};
		AA02 /* SkyStreamKit */ = {
			isa = PBXNativeTarget;
			name = SkyStreamKit;
			productType = "com.apple.product-type.framework";
		};
/* End PBXNativeTarget section */
`
  assert.deepEqual(parsePbxprojTargets(pbx), {
    schemes: ['SkyStream', 'SkyStreamKit'],
    appSchemes: ['SkyStream']
  })
})

test('extractBuildErrors keeps indented detail lines beneath multi-line xcodebuild errors', () => {
  const log = [
    'xcodebuild: error: Could not resolve package dependencies:',
    "  the package manifest at '/Users/dev/Library/Developer/Xcode/DerivedData/SkyStream/SourcePackages/checkouts/FFmpegKit/Package.swift' cannot be accessed",
    "  the package manifest at '/Users/dev/Library/Developer/Xcode/DerivedData/SkyStream/SourcePackages/checkouts/FFmpegKit/Package.swift' cannot be accessed",
    '',
    '✗ Build failed'
  ].join('\n')
  assert.deepEqual(extractBuildErrors(log), [
    'xcodebuild: error: Could not resolve package dependencies:',
    "the package manifest at '/Users/dev/Library/Developer/Xcode/DerivedData/SkyStream/SourcePackages/checkouts/FFmpegKit/Package.swift' cannot be accessed",
    '✗ Build failed'
  ])
})
