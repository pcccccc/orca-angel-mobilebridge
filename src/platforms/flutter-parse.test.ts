import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { exec } from '../exec'
import type { Device } from '../types'
import { FLUTTER_RUN_SCRIPT, listFlutterConfigurations, listFlutterTargets } from './flutter'
import {
  formatFlutterConfiguration,
  formatFlutterTargetLabel,
  isSafeFlutterFlavor,
  isSafeFlutterTarget,
  parseFlutterConfiguration,
  parseFlutterFlavorsFromGradle,
  parsePubspec,
  preferredFlutterDestination,
  preferredFlutterTarget
} from './flutter-parse'
import { chooseDestination, findProjects, platformOf } from './index'
import { extractBuildErrors } from './ios-parse'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

test('parsePubspec identifies Flutter apps, plugins, default-flavor, and rejects pure Dart packages', () => {
  const app = parsePubspec(`
name: my_counter # inline comment
description: A Flutter app
dependencies:
  flutter:
    sdk: flutter
  cupertino_icons: ^1.0.8
flutter:
  uses-material-design: true
  default-flavor: dev
`)
  assert.deepEqual(app, { name: 'my_counter', hasFlutterSdk: true, isPlugin: false, defaultFlavor: 'dev' })

  const plugin = parsePubspec(`
name: cool_plugin
dependencies:
  flutter:
    sdk: flutter
flutter:
  plugin:
    platforms:
      ios:
        pluginClass: CoolPlugin
`)
  assert.equal(plugin.hasFlutterSdk, true)
  assert.equal(plugin.isPlugin, true)

  const pureDart = parsePubspec(`
name: cli_tool
dependencies:
  args: ^2.4.0
`)
  assert.equal(pureDart.hasFlutterSdk, false)
})

test('parseFlutterConfiguration, validation, and Gradle flavor parsing work for Groovy & Kotlin DSL', () => {
  assert.deepEqual(parseFlutterConfiguration('debug'), { mode: 'debug' })
  assert.deepEqual(parseFlutterConfiguration('profile'), { mode: 'profile' })
  assert.deepEqual(parseFlutterConfiguration('release'), { mode: 'release' })
  assert.deepEqual(parseFlutterConfiguration('staging:profile'), { mode: 'profile', flavor: 'staging' })
  assert.deepEqual(parseFlutterConfiguration('prodRelease'), { mode: 'release', flavor: 'prod' })
  assert.equal(formatFlutterConfiguration('debug', 'dev'), 'dev:debug')
  assert.equal(formatFlutterConfiguration('release'), 'release')

  assert.equal(isSafeFlutterFlavor('dev_1'), true)
  assert.equal(isSafeFlutterFlavor('-evil'), false)
  assert.equal(isSafeFlutterFlavor('a;rm'), false)

  assert.equal(isSafeFlutterTarget('lib/main.dart'), true)
  assert.equal(isSafeFlutterTarget('lib/main_dev.dart'), true)
  assert.equal(isSafeFlutterTarget('../escape.dart'), false)
  assert.equal(isSafeFlutterTarget('/abs/main.dart'), false)
  assert.equal(isSafeFlutterTarget('-lib/main.dart'), false)

  const groovy = `
android {
  flavorDimensions "env"
  productFlavors {
    dev {
      dimension "env"
      applicationIdSuffix ".dev"
    }
    prod {
      dimension "env"
    }
  }
}
`
  assert.deepEqual(parseFlutterFlavorsFromGradle(groovy), ['dev', 'prod'])

  const kts = `
android {
  productFlavors {
    create("alpha") {
      dimension = "tier"
    }
    register("beta") {
      dimension = "tier"
    }
  }
}
`
  assert.deepEqual(parseFlutterFlavorsFromGradle(kts), ['alpha', 'beta'])
})

test('formatFlutterTargetLabel, preferredFlutterTarget, and preferredFlutterDestination work cleanly', () => {
  assert.equal(preferredFlutterTarget(['lib/main_dev.dart', 'lib/main.dart']), 'lib/main.dart')
  assert.equal(formatFlutterTargetLabel('lib/main.dart', 'ShopApp'), 'ShopApp')
  assert.equal(formatFlutterTargetLabel('lib/main_dev.dart', 'ShopApp'), 'ShopApp (dev)')
  assert.equal(formatFlutterTargetLabel('lib/app.dart', 'ShopApp'), 'app.dart')

  const iosSim: Device = { platform: 'ios', kind: 'simulator', udid: 'IOS-1', name: 'iPhone 18', state: 'shutdown', os: '27.2' }
  const tvSim: Device = { platform: 'ios', kind: 'simulator', udid: 'TV-1', name: 'Apple TV 4K', state: 'booted', os: '27.2', osFamily: 'tvos' }
  const androidEmu: Device = { platform: 'android', kind: 'simulator', udid: 'Pixel_9', name: 'Pixel 9', state: 'booted', os: '16' }

  // Prefers already-booted Android emulator over shutdown iPhone, and always ignores tvOS.
  assert.equal(preferredFlutterDestination([tvSim, iosSim, androidEmu], ['ios', 'android'], 'wt'), androidEmu)
  // When only iOS runner exists, skips Android emulator and tvOS.
  assert.equal(preferredFlutterDestination([tvSim, iosSim, androidEmu], ['ios'], 'wt'), iosSim)
  assert.equal(chooseDestination('flutter', [tvSim, iosSim, androidEmu], 'wt', androidEmu, undefined, 'lib/main.dart', ['ios']), iosSim)
  assert.equal(chooseDestination('flutter', [tvSim, iosSim, androidEmu], 'wt', androidEmu, undefined, 'lib/main.dart', ['ios', 'android']), androidEmu)
})

test('findProjects discovers Flutter app, suppresses embedded ios/android host wrappers, and finds plugin example/', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mobilebridge-flutter-proj-'))
  try {
    await writeFile(
      join(root, 'pubspec.yaml'),
      'name: sky_flutter\ndependencies:\n  flutter:\n    sdk: flutter\n'
    )
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib', 'main.dart'), 'void main() {}\n')
    await writeFile(join(root, 'lib', 'main_dev.dart'), 'void main() {}\n')
    await mkdir(join(root, 'ios', 'Runner.xcodeproj'), { recursive: true })
    await mkdir(join(root, 'ios', 'Runner.xcworkspace'), { recursive: true })
    await mkdir(join(root, 'android', 'app', 'src', 'main', 'res', 'mipmap-xxhdpi'), { recursive: true })
    await writeFile(join(root, 'android', 'settings.gradle'), 'rootProject.name = "android"\ninclude(":app")\n')
    await writeFile(
      join(root, 'android', 'app', 'build.gradle'),
      'plugins { id "com.android.application" }\nandroid { productFlavors { dev {} prod {} } }\n'
    )
    await writeFile(join(root, 'android', 'app', 'src', 'main', 'res', 'mipmap-xxhdpi', 'ic_launcher.png'), TINY_PNG)

    const projects = await findProjects(root)
    assert.equal(projects.length, 1)
    assert.equal(projects[0]!.platform, 'flutter')
    assert.equal(projects[0]!.kind, 'flutter')
    assert.equal(projects[0]!.name, 'sky_flutter')
    assert.deepEqual(projects[0]!.flutterPlatforms, ['ios', 'android'])
    assert.ok(projects[0]!.icon?.startsWith('data:image/png;base64,'))
    assert.equal(platformOf(root, projects), 'flutter')

    const targets = await listFlutterTargets(root)
    assert.deepEqual(targets.appSchemes, ['lib/main.dart', 'lib/main_dev.dart'])

    const configs = await listFlutterConfigurations(root)
    assert.deepEqual(configs, ['debug', 'profile', 'release', 'dev:debug', 'dev:profile', 'dev:release', 'prod:debug', 'prod:profile', 'prod:release'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // Flutter plugin repo: root has `flutter.plugin:` without `lib/main.dart`, runnable app lives in `example/`.
  const pluginRoot = await mkdtemp(join(tmpdir(), 'mobilebridge-flutter-plugin-'))
  try {
    await writeFile(
      join(pluginRoot, 'pubspec.yaml'),
      'name: my_plugin\ndependencies:\n  flutter:\n    sdk: flutter\nflutter:\n  plugin:\n    platforms:\n      ios:\n        pluginClass: MyPlugin\n'
    )
    await mkdir(join(pluginRoot, 'example', 'lib'), { recursive: true })
    await mkdir(join(pluginRoot, 'example', 'ios', 'Runner.xcodeproj'), { recursive: true })
    await writeFile(
      join(pluginRoot, 'example', 'pubspec.yaml'),
      'name: my_plugin_example\ndependencies:\n  flutter:\n    sdk: flutter\n'
    )
    await writeFile(join(pluginRoot, 'example', 'lib', 'main.dart'), 'void main() {}\n')

    const projects = await findProjects(pluginRoot)
    assert.equal(projects.length, 1)
    assert.equal(projects[0]!.platform, 'flutter')
    assert.equal(projects[0]!.label, 'example')
    assert.equal(projects[0]!.name, 'my_plugin_example')
    assert.deepEqual(projects[0]!.flutterPlatforms, ['ios'])
  } finally {
    await rm(pluginRoot, { recursive: true, force: true })
  }
})

test('FLUTTER_RUN_SCRIPT passes bash syntax check and extractBuildErrors captures Dart/Flutter errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mobilebridge-flutter-syntax-'))
  try {
    const scriptPath = join(dir, 'flutter-run.sh')
    await writeFile(scriptPath, FLUTTER_RUN_SCRIPT, 'utf8')
    await exec('/bin/bash', ['-n', scriptPath], { timeoutMs: 5_000 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const dartLog = `
Launching lib/main.dart on iPhone 18 in debug mode...
lib/main.dart:42:15: Error: The method 'incremented' isn't defined for the class '_MyHomePageState'.
Target kernel_snapshot_program failed: Exception
Could not build the application for the simulator.
Target Integrity (Xcode): The iOS Simulator deployment target 'IPHONEOS_DEPLOYMENT_TARGET' is set to 13.0
[!] CocoaPods could not find compatible versions for pod "Firebase/Core":
  In Podfile:
    Firebase/Core (~> 10.0)
Because app depends on http >=1.0.0 which doesn't match any versions, version solving failed.
pub get failed
Could not resolve all dependencies for configuration ':app:debugCompileClasspath'.
`
  const errs = extractBuildErrors(dartLog)
  assert.ok(errs.some((e) => e.includes("main.dart:42:15: Error: The method 'incremented'")))
  assert.ok(errs.some((e) => e.includes('Target kernel_snapshot_program failed')))
  assert.ok(errs.some((e) => e.includes('Could not build the application for the simulator')))
  assert.ok(errs.some((e) => e.includes('Target Integrity (Xcode):')))
  assert.ok(errs.some((e) => e.includes('[!] CocoaPods could not find compatible versions')))
  assert.ok(errs.some((e) => e.includes('version solving failed')))
  assert.ok(errs.some((e) => e.includes('pub get failed')))
  assert.ok(errs.some((e) => e.includes('Could not resolve all dependencies')))
})
