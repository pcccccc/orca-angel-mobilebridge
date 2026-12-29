import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { BridgeClient } from '../remote/bridge-client'
import { startBridgeServer } from '../remote/bridge-server'
import {
  cleanXcodeStorage,
  formatAndroidApiLabel,
  formatAndroidImageTag,
  formatDerivedDataName,
  isSafeStorageSegment,
  normalizeAndroidSysdirKey,
  parseDuOutput,
  parseRuntimePlatform,
  parseSimRuntimeKey,
  parseStorageCleanRequest,
  scanXcodeStorage
} from './xcode-storage'

test('xcode-storage parsers and segment validation handle edge cases safely', () => {
  assert.equal(isSafeStorageSegment('DemoApp-abc'), true)
  assert.equal(isSafeStorageSegment('18.2 (22C150)'), true)
  assert.equal(isSafeStorageSegment(''), false)
  assert.equal(isSafeStorageSegment('.'), false)
  assert.equal(isSafeStorageSegment('..'), false)
  assert.equal(isSafeStorageSegment('.DS_Store'), false)
  assert.equal(isSafeStorageSegment('a/b'), false)
  assert.equal(isSafeStorageSegment('a\\b'), false)

  assert.deepEqual(formatDerivedDataName('Runner-abcdefghijklmnopqrstuvwxyzab'), {
    name: 'Runner',
    detail: 'abcdefgh…'
  })
  assert.deepEqual(formatDerivedDataName('ModuleCache.noindex'), { name: 'ModuleCache.noindex' })

  assert.deepEqual(parseSimRuntimeKey('com.apple.CoreSimulator.SimRuntime.iOS-27-2'), {
    label: 'iOS 27.2',
    badge: 'ios'
  })
  assert.deepEqual(parseSimRuntimeKey('com.apple.CoreSimulator.SimRuntime.tvOS-18-5'), {
    label: 'tvOS 18.5',
    badge: 'tvos'
  })
  assert.deepEqual(parseRuntimePlatform('com.apple.platform.watchsimulator'), {
    label: 'watchOS',
    badge: 'watchos'
  })

  const du = parseDuOutput('120\t/tmp/a\n48\t/tmp/b with spaces\nbadline\n')
  assert.equal(du.get('/tmp/a'), 120 * 1024)
  assert.equal(du.get('/tmp/b with spaces'), 48 * 1024)

  assert.equal(formatAndroidApiLabel('android-35'), 'Android 15 (API 35)')
  assert.equal(formatAndroidApiLabel('android-39'), 'Android API 39')
  assert.equal(formatAndroidImageTag('google_apis_playstore'), 'Google Play')
  assert.equal(formatAndroidImageTag('google_apis'), 'Google APIs')
  assert.equal(formatAndroidImageTag('default'), 'AOSP')
  assert.equal(
    normalizeAndroidSysdirKey('system-images/android-35/google_apis_playstore/arm64-v8a/'),
    'android-35/google_apis_playstore/arm64-v8a'
  )
  assert.equal(normalizeAndroidSysdirKey('../outside/a/b'), null)

  assert.deepEqual(parseStorageCleanRequest({ action: 'cleanCategory', categoryId: 'safeAll' }), {
    action: 'cleanCategory',
    categoryId: 'safeAll'
  })
  assert.deepEqual(parseStorageCleanRequest({ action: 'cleanCategory', categoryId: 'androidCaches' }), {
    action: 'cleanCategory',
    categoryId: 'androidCaches'
  })
  assert.equal(parseStorageCleanRequest({ action: 'cleanCategory', categoryId: 'archives' }), null)
  assert.deepEqual(
    parseStorageCleanRequest({
      action: 'deleteItem',
      categoryId: 'androidEmulators',
      itemId: 'Medium_Phone.avd',
      subAction: 'erase'
    }),
    { action: 'deleteItem', categoryId: 'androidEmulators', itemId: 'Medium_Phone.avd', subAction: 'erase' }
  )
  assert.deepEqual(
    parseStorageCleanRequest({ action: 'deleteItem', categoryId: 'simulators', itemId: 'SIM-1', subAction: 'erase' }),
    { action: 'deleteItem', categoryId: 'simulators', itemId: 'SIM-1', subAction: 'erase' }
  )
  assert.equal(parseStorageCleanRequest({ action: 'deleteItem', categoryId: 'unknown', itemId: 'x' }), null)
  assert.equal(parseStorageCleanRequest({ action: 'rm', path: '/etc/passwd' }), null)
})

test('scanXcodeStorage supports Linux (Android-only) and returns unsupported cleanly on Windows', async () => {
  const winReport = await scanXcodeStorage({ platform: 'win32', hostName: 'win-box' })
  assert.equal(winReport.supported, false)
  assert.equal(winReport.hostName, 'win-box')
  assert.deepEqual(winReport.categories, [])

  const winClean = await cleanXcodeStorage({ action: 'cleanCategory', categoryId: 'safeAll' }, { platform: 'win32' })
  assert.equal(winClean.ok, false)

  const tempHome = await mkdtemp(join(tmpdir(), 'mobilebridge-linux-storage-'))
  try {
    const linuxReport = await scanXcodeStorage({ platform: 'linux', homeDir: tempHome, hostName: 'linux-ci' })
    assert.equal(linuxReport.supported, true)
    assert.deepEqual(
      linuxReport.categories.map((c) => c.id),
      ['androidCaches', 'androidEmulators', 'androidImages']
    )
    const macOnlyClean = await cleanXcodeStorage(
      { action: 'cleanCategory', categoryId: 'derivedData' },
      { platform: 'linux', homeDir: tempHome }
    )
    assert.equal(macOnlyClean.ok, false)
  } finally {
    await rm(tempHome, { recursive: true, force: true })
  }
})

async function createSandboxFixture() {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-xcode-storage-'))
  const fakeHome = join(root, 'home')
  const outsideDir = join(root, 'outside')
  const xcrunLog = join(root, 'xcrun.log')
  const mockXcrun = join(root, 'mock-xcrun.sh')

  const writeSized = async (rel: string, kb: number) => {
    const full = join(fakeHome, rel)
    await mkdir(join(full, '..'), { recursive: true })
    await writeFile(full, Buffer.alloc(kb * 1024, 65))
  }

  // DerivedData: two projects + module cache
  await writeSized('Library/Developer/Xcode/DerivedData/BigApp-abcdefghijklmnopqrstuvwxyzab/build.bin', 64)
  await writeSized('Library/Developer/Xcode/DerivedData/ModuleCache.noindex/cache.pcm', 16)

  // DeviceSupport: iOS + tvOS
  await writeSized('Library/Developer/Xcode/iOS DeviceSupport/18.2 (22C150)/Symbols/lib.bin', 48)
  await writeSized('Library/Developer/Xcode/tvOS DeviceSupport/18.5 (22L572)/Symbols/lib.bin', 24)

  // Developer Caches
  await writeSized('Library/Caches/com.apple.dt.Xcode/cache.dat', 12)
  await writeSized('Library/Caches/org.swift.swiftpm/pkg.bin', 32)

  // Archives (must NEVER be deleted by safeAll)
  await writeSized('Library/Developer/Xcode/Archives/2026-05-11/ReleaseApp.xcarchive/Info.plist', 40)

  // Outside secret directory + symlink escape trap inside Archives
  await mkdir(outsideDir, { recursive: true })
  await writeFile(join(outsideDir, 'keep.txt'), 'do-not-delete', 'utf8')
  await symlink(outsideDir, join(fakeHome, 'Library/Developer/Xcode/Archives/escape-link'))

  await writeFile(
    mockXcrun,
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(xcrunLog)}
case "$*" in
  "simctl list devices -j")
    cat <<'JSON'
{
  "devices": {
    "com.apple.CoreSimulator.SimRuntime.iOS-27-2": [
      {
        "udid": "SIM-BOOTED-1",
        "name": "iPhone 18 Pro",
        "state": "Booted",
        "isAvailable": true,
        "dataPathSize": 2000000000,
        "logPathSize": 500000,
        "lastUsedAt": "2026-12-28T10:00:00Z"
      },
      {
        "udid": "SIM-SHUTDOWN-1",
        "name": "iPhone 17",
        "state": "Shutdown",
        "isAvailable": true,
        "dataPathSize": 1000000000,
        "logPathSize": 100000,
        "lastUsedAt": "2026-12-20T10:00:00Z"
      },
      {
        "udid": "SIM-UNAVAIL-1",
        "name": "Old iPhone 14",
        "state": "Shutdown",
        "isAvailable": false,
        "dataPathSize": 500000000,
        "logPathSize": 0
      }
    ]
  }
}
JSON
    exit 0
    ;;
  "simctl runtime list -j")
    cat <<'JSON'
{
  "RT-DELETABLE-1": {
    "identifier": "RT-DELETABLE-1",
    "version": "18.5",
    "build": "22L572",
    "platformIdentifier": "com.apple.platform.appletvsimulator",
    "sizeBytes": 4000000000,
    "deletable": true,
    "lastUsedAt": "2026-12-16T07:57:10Z",
    "state": "Ready"
  },
  "RT-SYSTEM-1": {
    "identifier": "RT-SYSTEM-1",
    "version": "27.2",
    "build": "24A100",
    "platformIdentifier": "com.apple.platform.iphonesimulator",
    "sizeBytes": 7000000000,
    "deletable": false,
    "state": "Ready"
  }
}
JSON
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
    { mode: 0o755 }
  )

  return { root, fakeHome, outsideDir, xcrunLog, mockXcrun }
}

test('scanXcodeStorage and cleanXcodeStorage enforce strict confinement, booted/runtime guards, and safeAll boundaries', async () => {
  const { root, fakeHome, outsideDir, xcrunLog, mockXcrun } = await createSandboxFixture()
  const opts = { homeDir: fakeHome, platform: 'darwin' as const, xcrunBin: mockXcrun, hostName: 'test-mac' }
  try {
    const report = await scanXcodeStorage(opts)
    assert.equal(report.supported, true)
    assert.equal(report.hostName, 'test-mac')
    assert.ok(report.volume && report.volume.totalBytes > 0)

    const byId = new Map(report.categories.map((c) => [c.id, c]))
    const dd = byId.get('derivedData')!
    assert.equal(dd.safe, true)
    assert.equal(dd.count, 2)
    assert.equal(dd.items[0]!.name, 'BigApp')
    assert.equal(dd.items[0]!.id, 'BigApp-abcdefghijklmnopqrstuvwxyzab')

    const ds = byId.get('deviceSupport')!
    assert.equal(ds.count, 2)
    assert.ok(ds.items.some((i) => i.badge === 'ios' && i.id === 'iOS DeviceSupport/18.2 (22C150)'))
    assert.ok(ds.items.some((i) => i.badge === 'tvos' && i.id === 'tvOS DeviceSupport/18.5 (22L572)'))

    const caches = byId.get('caches')!
    assert.equal(caches.count, 2)
    assert.ok(caches.items.some((i) => i.id === 'swiftpm'))
    assert.ok(caches.items.some((i) => i.id === 'xcode'))

    const sims = byId.get('simulators')!
    assert.equal(sims.count, 3)
    assert.equal(sims.unavailableCount, 1)
    assert.equal(sims.safeBytes, 500_000_000)
    const booted = sims.items.find((i) => i.id === 'SIM-BOOTED-1')!
    assert.equal(booted.active, true)
    assert.equal(booted.deletable, false)
    assert.equal(booted.erasable, false)
    const shut = sims.items.find((i) => i.id === 'SIM-SHUTDOWN-1')!
    assert.equal(shut.deletable, true)
    assert.equal(shut.erasable, true)

    const runtimes = byId.get('runtimes')!
    assert.equal(runtimes.safe, false)
    assert.equal(runtimes.safeBytes, 0)
    assert.equal(runtimes.count, 2)
    assert.equal(runtimes.items.find((i) => i.id === 'RT-SYSTEM-1')?.deletable, false)

    const archives = byId.get('archives')!
    assert.equal(archives.safe, false)
    assert.equal(archives.safeBytes, 0)
    assert.equal(archives.count, 1)
    assert.equal(archives.items[0]!.id, '2026-05-11/ReleaseApp.xcarchive')
    assert.equal(archives.items[0]!.name, 'ReleaseApp')

    // Security: path traversal & symlink escape are strictly refused without touching outside files.
    const trav1 = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'derivedData', itemId: '../outside' },
      opts
    )
    assert.equal(trav1.ok, false)
    const trav2 = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'archives', itemId: 'escape-link/keep.txt' },
      opts
    )
    assert.equal(trav2.ok, false)
    assert.equal(existsSync(join(outsideDir, 'keep.txt')), true)

    // Booted simulator and non-deletable runtime are protected.
    const bootedDel = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'simulators', itemId: 'SIM-BOOTED-1', subAction: 'delete' },
      opts
    )
    assert.equal(bootedDel.ok, false)
    const sysRtDel = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'runtimes', itemId: 'RT-SYSTEM-1' },
      opts
    )
    assert.equal(sysRtDel.ok, false)

    // Individual shutdown simulator erase + deletable runtime delete invoke exact simctl commands.
    const eraseRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'simulators', itemId: 'SIM-SHUTDOWN-1', subAction: 'erase' },
      opts
    )
    assert.equal(eraseRes.ok, true)
    assert.equal(eraseRes.freedBytes, 1_000_100_000)

    const rtDelRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'runtimes', itemId: 'RT-DELETABLE-1' },
      opts
    )
    assert.equal(rtDelRes.ok, true)
    assert.equal(rtDelRes.freedBytes, 4_000_000_000)

    // safeAll cleans DerivedData, DeviceSupport, Caches, and Unavailable Simulators — NEVER Archives.
    const safeRes = await cleanXcodeStorage({ action: 'cleanCategory', categoryId: 'safeAll' }, opts)
    assert.equal(safeRes.ok, true)
    assert.ok(safeRes.freedBytes >= 500_000_000)
    assert.equal(existsSync(join(fakeHome, 'Library/Developer/Xcode/DerivedData')), true, 'root dir preserved')
    assert.equal(
      existsSync(join(fakeHome, 'Library/Developer/Xcode/DerivedData/BigApp-abcdefghijklmnopqrstuvwxyzab')),
      false
    )
    assert.equal(existsSync(join(fakeHome, 'Library/Caches/org.swift.swiftpm/pkg.bin')), false)
    assert.equal(
      existsSync(join(fakeHome, 'Library/Developer/Xcode/Archives/2026-05-11/ReleaseApp.xcarchive')),
      true,
      'Archives must survive safeAll'
    )

    // Explicit individual archive deletion removes the bundle AND cleans up the empty date folder.
    const archRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'archives', itemId: '2026-05-11/ReleaseApp.xcarchive' },
      opts
    )
    assert.equal(archRes.ok, true)
    assert.equal(existsSync(join(fakeHome, 'Library/Developer/Xcode/Archives/2026-05-11')), false)

    const xcrunLines = (await readFile(xcrunLog, 'utf8')).trim().split('\n')
    assert.ok(xcrunLines.includes('simctl erase SIM-SHUTDOWN-1'))
    assert.ok(xcrunLines.includes('simctl runtime delete RT-DELETABLE-1'))
    assert.ok(xcrunLines.includes('simctl delete unavailable'))
    assert.ok(!xcrunLines.some((l) => l.includes('SIM-BOOTED-1')))
    assert.ok(!xcrunLines.some((l) => l.includes('RT-SYSTEM-1')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('BridgeServer exposes storage.scan and storage.clean RPCs over BridgeClient', async () => {
  const { root, fakeHome, mockXcrun } = await createSandboxFixture()
  const token = 'storage-rpc-tok'
  const server = await startBridgeServer({
    bind: '127.0.0.1',
    port: 0,
    token,
    xcodeStorageOptions: {
      homeDir: fakeHome,
      platform: 'darwin',
      xcrunBin: mockXcrun,
      hostName: 'remote-mac'
    }
  })
  const client = new BridgeClient(server.address, token)
  try {
    const report = await client.scanXcodeStorage()
    assert.equal(report.supported, true)
    assert.equal(report.hostName, 'remote-mac')
    assert.equal(report.categories.find((c) => c.id === 'derivedData')?.count, 2)

    const del = await client.cleanXcodeStorage({
      action: 'deleteItem',
      categoryId: 'derivedData',
      itemId: 'ModuleCache.noindex'
    })
    assert.equal(del.ok, true)
    assert.ok(del.freedBytes > 0)

    const after = await client.scanXcodeStorage()
    assert.equal(after.categories.find((c) => c.id === 'derivedData')?.count, 1)

    await assert.rejects(
      client.cleanXcodeStorage({ action: 'cleanCategory', categoryId: 'archives' as never }),
      /Invalid storage cleanup request/
    )
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Android AVDs, System Images, and Gradle caches scan, erase, delete, and protect running emulators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-android-storage-'))
  const fakeHome = join(root, 'home')
  const fakeSdk = join(fakeHome, 'Library/Android/sdk')
  const mockAdb = join(root, 'mock-adb.sh')

  const writeSized = async (fullPath: string, kb: number) => {
    await mkdir(join(fullPath, '..'), { recursive: true })
    await writeFile(fullPath, Buffer.alloc(kb * 1024, 66))
  }

  try {
    // 1) Stopped AVD whose .ini filename differs from its .avd directory (common in Android Studio!)
    await mkdir(join(fakeHome, '.android/avd/Medium_Phone.avd/snapshots/default_boot'), { recursive: true })
    await writeFile(
      join(fakeHome, '.android/avd/Medium_Phone_API_35.ini'),
      `avd.ini.encoding=UTF-8\npath=${join(fakeHome, '.android/avd/Medium_Phone.avd')}\npath.rel=avd/Medium_Phone.avd\ntarget=android-35\n`,
      'utf8'
    )
    await writeFile(
      join(fakeHome, '.android/avd/Medium_Phone.avd/config.ini'),
      'abi.type = arm64-v8a\navd.ini.displayname = Medium Phone API 35\nimage.sysdir.1 = system-images/android-35/google_apis_playstore/arm64-v8a/\ntag.display = Google Play\n',
      'utf8'
    )
    await writeSized(join(fakeHome, '.android/avd/Medium_Phone.avd/userdata-qemu.img.qcow2'), 96)
    await writeSized(join(fakeHome, '.android/avd/Medium_Phone.avd/cache.img'), 16)
    await writeSized(join(fakeHome, '.android/avd/Medium_Phone.avd/snapshots/default_boot/ram.bin'), 24)
    await writeSized(join(fakeHome, '.android/avd/Medium_Phone.avd/sdcard.img'), 32)

    // 2) Running AVD using android-34 system image
    await mkdir(join(fakeHome, '.android/avd/Pixel_Running.avd'), { recursive: true })
    await writeFile(
      join(fakeHome, '.android/avd/Pixel_Running_API_34.ini'),
      'path.rel=avd/Pixel_Running.avd\ntarget=android-34\n',
      'utf8'
    )
    await writeFile(
      join(fakeHome, '.android/avd/Pixel_Running.avd/config.ini'),
      'abi.type = arm64-v8a\navd.ini.displayname = Pixel Running\nimage.sysdir.1 = system-images/android-34/google_apis/arm64-v8a/\ntag.display = Google APIs\n',
      'utf8'
    )
    await writeSized(join(fakeHome, '.android/avd/Pixel_Running.avd/userdata-qemu.img.qcow2'), 48)

    // 3) Android System Images (one used by running AVD, one used only by stopped AVD)
    await writeSized(join(fakeSdk, 'system-images/android-35/google_apis_playstore/arm64-v8a/system.img'), 80)
    await writeSized(join(fakeSdk, 'system-images/android-34/google_apis/arm64-v8a/system.img'), 64)

    // 4) Android / Gradle Caches
    await writeSized(join(fakeHome, '.gradle/caches/modules-2/a.jar'), 40)
    await writeSized(join(fakeHome, '.android/build-cache/entry.bin'), 20)
    await writeSized(join(fakeSdk, '.temp/download.tmp'), 12)

    // Mock adb reporting `Pixel_Running_API_34` as currently booted on emulator-5554
    await writeFile(
      mockAdb,
      `#!/bin/sh
case "$*" in
  "devices")
    printf "List of devices attached\\nemulator-5554\\tdevice\\n"
    exit 0
    ;;
  "-s emulator-5554 emu avd name")
    printf "Pixel_Running_API_34\\nOK\\n"
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`,
      { mode: 0o755 }
    )

    const opts = {
      homeDir: fakeHome,
      androidSdkDir: fakeSdk,
      adbBin: mockAdb,
      platform: 'linux' as const,
      hostName: 'android-host'
    }

    const report = await scanXcodeStorage(opts)
    assert.equal(report.supported, true)
    const byId = new Map(report.categories.map((c) => [c.id, c]))

    const avds = byId.get('androidEmulators')!
    assert.equal(avds.count, 2)
    assert.equal(avds.safe, false)
    const stoppedAvd = avds.items.find((i) => i.id === 'Medium_Phone.avd')!
    assert.equal(stoppedAvd.name, 'Medium Phone API 35')
    assert.ok(stoppedAvd.detail?.includes('Android 15 (API 35)'))
    assert.equal(stoppedAvd.deletable, true)
    assert.equal(stoppedAvd.erasable, true)

    const runningAvd = avds.items.find((i) => i.id === 'Pixel_Running.avd')!
    assert.equal(runningAvd.active, true)
    assert.equal(runningAvd.deletable, false)
    assert.equal(runningAvd.erasable, false)
    assert.equal(runningAvd.badge, 'booted')

    const imgs = byId.get('androidImages')!
    assert.equal(imgs.count, 2)
    assert.equal(imgs.safe, false)
    const img34 = imgs.items.find((i) => i.id === 'android-34/google_apis/arm64-v8a')!
    assert.equal(img34.active, true)
    assert.equal(img34.deletable, false)
    const img35 = imgs.items.find((i) => i.id === 'android-35/google_apis_playstore/arm64-v8a')!
    assert.equal(img35.deletable, true)
    assert.ok(img35.detail?.includes('1 AVD'))

    const caches = byId.get('androidCaches')!
    assert.equal(caches.safe, true)
    assert.equal(caches.count, 3)

    // Running AVD & its system image are strictly protected from erase/delete.
    assert.equal(
      (
        await cleanXcodeStorage(
          { action: 'deleteItem', categoryId: 'androidEmulators', itemId: 'Pixel_Running.avd', subAction: 'delete' },
          opts
        )
      ).ok,
      false
    )
    assert.equal(
      (
        await cleanXcodeStorage(
          { action: 'deleteItem', categoryId: 'androidImages', itemId: 'android-34/google_apis/arm64-v8a' },
          opts
        )
      ).ok,
      false
    )

    // Erasing stopped AVD wipes userdata/cache/snapshots while preserving config.ini, sdcard.img, and .ini!
    const eraseRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'androidEmulators', itemId: 'Medium_Phone.avd', subAction: 'erase' },
      opts
    )
    assert.equal(eraseRes.ok, true)
    assert.ok(eraseRes.freedBytes > 0)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone.avd/userdata-qemu.img.qcow2')), false)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone.avd/snapshots')), false)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone.avd/config.ini')), true)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone.avd/sdcard.img')), true)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone_API_35.ini')), true)

    // Deleting stopped AVD removes BOTH the .avd folder AND its mismatched companion .ini file!
    const delAvdRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'androidEmulators', itemId: 'Medium_Phone.avd', subAction: 'delete' },
      opts
    )
    assert.equal(delAvdRes.ok, true)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone.avd')), false)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Medium_Phone_API_35.ini')), false)

    // Deleting non-running Android System Image removes it AND prunes empty <tag>/<api> parent dirs!
    const delImgRes = await cleanXcodeStorage(
      { action: 'deleteItem', categoryId: 'androidImages', itemId: 'android-35/google_apis_playstore/arm64-v8a' },
      opts
    )
    assert.equal(delImgRes.ok, true)
    assert.equal(existsSync(join(fakeSdk, 'system-images/android-35')), false)

    // safeAll clears Gradle/Android caches while leaving running AVD and remaining system image intact!
    const safeRes = await cleanXcodeStorage({ action: 'cleanCategory', categoryId: 'safeAll' }, opts)
    assert.equal(safeRes.ok, true)
    assert.ok(safeRes.freedBytes > 0)
    assert.equal(existsSync(join(fakeHome, '.gradle/caches/modules-2/a.jar')), false)
    assert.equal(existsSync(join(fakeHome, '.android/build-cache/entry.bin')), false)
    assert.equal(existsSync(join(fakeSdk, '.temp/download.tmp')), false)
    assert.equal(existsSync(join(fakeHome, '.android/avd/Pixel_Running.avd')), true)
    assert.equal(existsSync(join(fakeSdk, 'system-images/android-34/google_apis/arm64-v8a/system.img')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
