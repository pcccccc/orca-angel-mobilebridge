// SSH ControlMaster fallback backend: runs Angel MobileBridge discovery, device listing and build
// scripts on a remote macOS or Linux host over a multiplexed SSH connection (no visible terminal
// tabs spawned for polling). Used automatically when the remote Bridge Server isn't reachable and
// `remote.sshFallback` is enabled.
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { exec, shellQuote } from '../exec'
import { ANDROID_RUN_SCRIPT } from '../platforms/android'
import { adbTransport, parseAdbDevices, parseIncludedModules, parseVariants } from '../platforms/android-parse'
import { FLUTTER_RUN_SCRIPT } from '../platforms/flutter'
import {
  formatFlutterConfiguration,
  isSafeFlutterTarget,
  parseFlutterConfiguration,
  parseFlutterFlavorsFromGradle,
  parsePubspec
} from '../platforms/flutter-parse'
import { RUN_SCRIPT as IOS_RUN_SCRIPT, containerFlag } from '../platforms/ios'
import {
  extractBuildErrors,
  formatLiveLog,
  logTail,
  parseDevicectlDevices,
  parseSchemes,
  parseSimctlDevices,
  schemeBuildsApp
} from '../platforms/ios-parse'
import { summarizeCrashFile } from '../platforms'
import type { Device, DevicePlatform, Platform, ProjectRef, RunPhase } from '../types'
import { isSafeSshTarget, type RemoteBackend, type RemoteRunPollResult, type RemoteRunStartRequest, type RemoteRunStartResult } from './types'

const SSH_UID = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
// Short folder + socket name keeps ControlPath well under Darwin's 104-byte sun_path limit
// (leaving room for OpenSSH's 17-byte temporary mux suffix).
const SSH_CONTROL_DIR = join(tmpdir(), `mb-ssh-${SSH_UID}`)

async function controlPathFor(target: string): Promise<string> {
  await mkdir(SSH_CONTROL_DIR, { recursive: true, mode: 0o700 })
  const st = await lstat(SSH_CONTROL_DIR)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Unsafe SSH control directory: ${SSH_CONTROL_DIR}`)
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`SSH control directory is not owned by current user: ${SSH_CONTROL_DIR}`)
  }
  await chmod(SSH_CONTROL_DIR, 0o700)
  const hash = createHash('sha1').update(target).digest('hex').slice(0, 10)
  return join(SSH_CONTROL_DIR, `c-${hash}.sock`)
}

/** Wraps a bash snippet so it runs with the remote user's login PATH (Homebrew, Xcode, Android SDK). */
function remoteBashCommand(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64')
  return `sh -c 'SHELL_BIN=/bin/bash; [ -x /bin/zsh ] && SHELL_BIN=/bin/zsh; exec "$SHELL_BIN" -lc "printf %s ${b64} | base64 -d | /bin/bash"'`
}

export class SshClient implements RemoteBackend {
  readonly kind = 'ssh' as const
  readonly label: string
  private controlPathPromise: Promise<string> | undefined

  constructor(private readonly target: string, label?: string) {
    if (!isSafeSshTarget(target)) {
      throw new Error(`Invalid SSH target: ${target}`)
    }
    this.label = label ?? target
  }

  private controlPath(): Promise<string> {
    if (!this.controlPathPromise) this.controlPathPromise = controlPathFor(this.target)
    return this.controlPathPromise
  }

  private async sshArgs(): Promise<string[]> {
    const sock = await this.controlPath()
    return [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=5',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ControlMaster=auto',
      '-o', 'ControlPersist=120',
      '-o', `ControlPath=${sock}`,
      '--',
      this.target
    ]
  }

  private async runRemote(script: string, timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
    const args = await this.sshArgs()
    return exec('ssh', [...args, remoteBashCommand(script)], { timeoutMs })
  }

  async probe(): Promise<void> {
    const { stdout } = await this.runRemote('printf "orca-angel-mobilebridge-ok\\n"', 8_000)
    if (!stdout.includes('orca-angel-mobilebridge-ok')) {
      throw new Error(`Unexpected SSH response from ${this.target}`)
    }
  }

  async close(): Promise<void> {
    if (!this.controlPathPromise) return
    const sock = await this.controlPathPromise
    await exec('ssh', ['-O', 'exit', '-o', `ControlPath=${sock}`, '--', this.target], { timeoutMs: 3_000 }).catch(
      () => undefined
    )
  }

  async findProjects(root: string): Promise<ProjectRef[]> {
    const qRoot = shellQuote(root)
    const script = `
set -e
ROOT=${qRoot}
[ -d "$ROOT" ] || exit 0
# Flutter apps in conventional folders
for sub in "" app App mobile client flutter frontend apps/mobile apps/flutter packages/app example; do
  dir="$ROOT"
  [ -n "$sub" ] && dir="$ROOT/$sub"
  [ -f "$dir/pubspec.yaml" ] || continue
  has_main=0
  for mf in "$dir"/lib/main.dart "$dir"/lib/main_*.dart "$dir"/lib/main-*.dart; do
    if [ -f "$mf" ]; then has_main=1; break; fi
  done
  [ "$has_main" = 1 ] || continue
  fplats=""
  if [ -d "$dir/ios/Runner.xcodeproj" ] || [ -d "$dir/ios/Runner.xcworkspace" ] || [ -f "$dir/ios/Podfile" ]; then
    fplats="ios"
  fi
  if [ -f "$dir/android/settings.gradle.kts" ] || [ -f "$dir/android/settings.gradle" ] || [ -f "$dir/android/app/build.gradle.kts" ] || [ -f "$dir/android/app/build.gradle" ]; then
    if [ -n "$fplats" ]; then fplats="$fplats,android"; else fplats="android"; fi
  fi
  [ -n "$fplats" ] || continue
  pub_b64=$(base64 < "$dir/pubspec.yaml" | tr -d '\\r\\n')
  rel="."
  [ -n "$sub" ] && rel="$sub"
  printf 'FLUTTER\\t%s\\t%s\\t%s\\t%s\\n' "$dir" "$rel" "$fplats" "$pub_b64"
done
# iOS/tvOS workspaces and projects in conventional folders
for sub in "" ios iOS iosApp iOSApp tvos tvOS apple app App mobile/ios apps/ios app/ios client/ios; do
  dir="$ROOT"
  [ -n "$sub" ] && dir="$ROOT/$sub"
  [ -d "$dir" ] || continue
  for entry in "$dir"/*.xcworkspace "$dir"/*.xcodeproj; do
    [ -d "$entry" ] || continue
    rel="\${entry#$ROOT/}"
    case "$entry" in
      *.xcworkspace) printf 'IOS_WS\\t%s\\t%s\\n' "$entry" "$rel" ;;
      *.xcodeproj) printf 'IOS_PRJ\\t%s\\t%s\\n' "$entry" "$rel" ;;
    esac
  done
done
# Gradle builds in conventional folders
for sub in "" android Android androidApp app App mobile mobile/android apps/android app/android client/android; do
  dir="$ROOT"
  [ -n "$sub" ] && dir="$ROOT/$sub"
  [ -d "$dir" ] || continue
  settings=""
  if [ -f "$dir/settings.gradle.kts" ]; then settings="$dir/settings.gradle.kts"
  elif [ -f "$dir/settings.gradle" ]; then settings="$dir/settings.gradle"
  fi
  [ -n "$settings" ] || continue
  has_app=0
  for bf in "$dir"/build.gradle "$dir"/build.gradle.kts "$dir"/*/build.gradle "$dir"/*/build.gradle.kts "$dir"/*/*/build.gradle "$dir"/*/*/build.gradle.kts; do
    [ -f "$bf" ] || continue
    if grep -Eq 'com\\.android\\.application|alias\\([^)]*android[^)]*application' "$bf" 2>/dev/null; then
      has_app=1; break
    fi
  done
  [ "$has_app" = 1 ] || continue
  name=$(sed -nE "s/.*rootProject\\.name[[:space:]]*=[[:space:]]*[\\\"']([^\\\"']+)[\\\"'].*/\\1/p" "$settings" | head -1)
  rel="."
  [ -n "$sub" ] && rel="$sub"
  printf 'ANDROID\\t%s\\t%s\\t%s\\n' "$dir" "$rel" "$name"
done
`
    const { stdout } = await this.runRemote(script, 20_000)
    const flutter: ProjectRef[] = []
    const rawIos: ProjectRef[] = []
    const rawAndroid: ProjectRef[] = []
    const seen = new Set<string>()
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue
      const [kind, path, label, col4, col5] = line.split('\t')
      if (!path || !label) continue
      const key = `${kind}:${path.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      if (kind === 'FLUTTER') {
        const yaml = col5 ? Buffer.from(col5, 'base64').toString('utf8') : ''
        const parsed = parsePubspec(yaml)
        if (!parsed.hasFlutterSdk) continue
        const flutterPlatforms = (col4 ?? '')
          .split(',')
          .filter((p): p is DevicePlatform => p === 'ios' || p === 'android')
        if (!flutterPlatforms.length) continue
        flutter.push({
          platform: 'flutter',
          kind: 'flutter',
          path,
          label,
          ...(parsed.name ? { name: parsed.name } : {}),
          flutterPlatforms
        })
      } else if (kind === 'IOS_WS' || kind === 'IOS_PRJ') {
        rawIos.push({
          platform: 'ios',
          kind: kind === 'IOS_WS' ? 'workspace' : 'project',
          path,
          label
        })
      } else if (kind === 'ANDROID') {
        rawAndroid.push({
          platform: 'android',
          kind: 'gradle',
          path,
          label,
          ...(col4 ? { name: col4 } : {})
        })
      }
    }
    const insideFlutter = (p: string, sub: 'ios' | 'android') =>
      flutter.some((f) => {
        const host = `${f.path}/${sub}`.toLowerCase()
        const norm = p.toLowerCase()
        return norm === host || norm.startsWith(`${host}/`)
      })
    const ios = rawIos.filter((p) => !insideFlutter(p.path, 'ios'))
    const android = rawAndroid.filter((p) => !insideFlutter(p.path, 'android'))
    const depthOf = (p: ProjectRef) => (p.label === '.' ? 0 : p.label.split('/').length)
    flutter.sort((a, b) => depthOf(a) - depthOf(b) || a.label.localeCompare(b.label))
    ios.sort(
      (a, b) =>
        depthOf(a) - depthOf(b) ||
        Number(b.kind === 'workspace') - Number(a.kind === 'workspace') ||
        a.label.localeCompare(b.label)
    )
    android.sort((a, b) => depthOf(a) - depthOf(b) || a.label.localeCompare(b.label))
    return [...flutter, ...ios, ...android]
  }

  async listTargets(platform: Platform, project: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
    if (platform === 'flutter') {
      const qProj = shellQuote(project)
      const script = `
PROJ=${qProj}
for f in "$PROJ"/lib/main.dart "$PROJ"/lib/main_*.dart "$PROJ"/lib/main-*.dart; do
  [ -f "$f" ] || continue
  printf 'lib/%s\\n' "$(basename "$f")"
done
`
      const { stdout } = await this.runRemote(script, 15_000)
      const targets = [...new Set(stdout.split('\n').map((l) => l.trim()).filter((t) => isSafeFlutterTarget(t)))].sort(
        (a, b) => Number(b === 'lib/main.dart') - Number(a === 'lib/main.dart') || a.localeCompare(b)
      )
      return { schemes: targets, appSchemes: targets }
    }
    if (platform === 'android') {
      const qProj = shellQuote(project)
      const script = `
PROJ=${qProj}
SETTINGS=""
[ -f "$PROJ/settings.gradle.kts" ] && SETTINGS="$PROJ/settings.gradle.kts"
[ -z "$SETTINGS" ] && [ -f "$PROJ/settings.gradle" ] && SETTINGS="$PROJ/settings.gradle"
printf '===SETTINGS===\\n'
[ -n "$SETTINGS" ] && cat "$SETTINGS"
printf '\\n===APP_MODULES===\\n'
for bf in "$PROJ"/build.gradle "$PROJ"/build.gradle.kts "$PROJ"/*/build.gradle "$PROJ"/*/build.gradle.kts "$PROJ"/*/*/build.gradle "$PROJ"/*/*/build.gradle.kts; do
  [ -f "$bf" ] || continue
  if grep -Eq 'com\\.android\\.application|alias\\([^)]*android[^)]*application' "$bf" 2>/dev/null; then
    dir="\${bf%/build.gradle*}"
    if [ "$dir" = "$PROJ" ]; then printf ':\\n'
    else
      rel="\${dir#$PROJ/}"
      printf ':%s\\n' "$(printf '%s' "$rel" | tr '/' ':')"
    fi
  fi
done
`
      const { stdout } = await this.runRemote(script, 20_000)
      const [settingsPart = '', appPart = ''] = stdout.split('===APP_MODULES===')
      const settingsText = settingsPart.replace(/^[\s\S]*?===SETTINGS===\n?/, '')
      const schemes = parseIncludedModules(settingsText)
      const appSchemes = [...new Set(appPart.split('\n').map((l) => l.trim()).filter(Boolean))].sort()
      return { schemes: schemes.length ? schemes : appSchemes, appSchemes }
    }

    const flag = containerFlag(project)
    const qProj = shellQuote(project)
    const qDir = shellQuote(dirname(project))
    const script = `
PROJ=${qProj}
DIR=${qDir}
containers=("$PROJ")
if [[ "$PROJ" == *.xcworkspace ]] && [ -f "$PROJ/contents.xcworkspacedata" ]; then
  while IFS= read -r rel; do
    [ -n "$rel" ] && containers+=("$DIR/$rel")
  done < <(grep -oE 'location[[:space:]]*=[[:space:]]*"(group|container):[^"]+\\.xcodeproj"' "$PROJ/contents.xcworkspacedata" | sed -E 's/.*"[^:]+:([^"]+)"/\\1/')
fi
all_schemes=()
app_schemes=()
for c in "\${containers[@]}"; do
  for sd in "$c/xcshareddata/xcschemes" "$c"/xcuserdata/*/xcschemes; do
    [ -d "$sd" ] || continue
    for f in "$sd"/*.xcscheme; do
      [ -f "$f" ] || continue
      name=$(basename "$f" .xcscheme)
      all_schemes+=("$name")
      if grep -qE 'BuildableName[[:space:]]*=[[:space:]]*"[^"]+\\.app"' "$f" 2>/dev/null; then
        app_schemes+=("$name")
      fi
    done
  done
done
printf '===DISK_SCHEMES===\\n'
for s in "\${all_schemes[@]}"; do printf '%s\\n' "$s"; done
printf '===APP_SCHEMES===\\n'
for s in "\${app_schemes[@]}"; do printf '%s\\n' "$s"; done
printf '===XCODEBUILD===\\n'
if [ "\${#app_schemes[@]}" -eq 0 ]; then
  xcrun xcodebuild -list -json ${flag} "$PROJ" 2>/dev/null || true
fi
`
    const { stdout } = await this.runRemote(script, 30_000)
    const [diskPart = '', afterDisk = ''] = stdout.split('===APP_SCHEMES===')
    const [appPart = '', listPart = ''] = afterDisk.split('===XCODEBUILD===')
    const diskSchemes = diskPart
      .replace(/^[\s\S]*?===DISK_SCHEMES===\n?/, '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    const appSchemes = [...new Set(appPart.split('\n').map((l) => l.trim()).filter(Boolean))].sort()
    const jsonText = listPart.trim()
    const listedSchemes = jsonText.startsWith('{') ? parseSchemes(jsonText) : []
    const schemes = [...new Set([...diskSchemes, ...listedSchemes])].sort()
    return { schemes, appSchemes }
  }

  async listConfigurations(platform: Platform, project: string, target?: string): Promise<string[]> {
    if (platform === 'flutter') {
      const qProj = shellQuote(project)
      const script = `
PROJ=${qProj}
printf '===PUBSPEC===\\n'
[ -f "$PROJ/pubspec.yaml" ] && cat "$PROJ/pubspec.yaml"
printf '\\n===GRADLE===\\n'
if [ -f "$PROJ/android/app/build.gradle.kts" ]; then cat "$PROJ/android/app/build.gradle.kts"
elif [ -f "$PROJ/android/app/build.gradle" ]; then cat "$PROJ/android/app/build.gradle"
fi
`
      const { stdout } = await this.runRemote(script, 15_000)
      const [pubPart = '', gradlePart = ''] = stdout.split('===GRADLE===')
      const pubText = pubPart.replace(/^[\s\S]*?===PUBSPEC===\n?/, '')
      const parsed = pubText ? parsePubspec(pubText) : undefined
      const flavors = parseFlutterFlavorsFromGradle(gradlePart)
      if (parsed?.defaultFlavor && !flavors.includes(parsed.defaultFlavor)) flavors.unshift(parsed.defaultFlavor)
      const modes = ['debug', 'profile', 'release'] as const
      if (!flavors.length) return [...modes]
      const flavored = flavors.flatMap((fl) => modes.map((m) => formatFlutterConfiguration(m, fl)))
      return parsed?.defaultFlavor ? [...flavored, ...modes] : [...modes, ...flavored]
    }
    if (platform !== 'android') return ['Debug', 'Release']
    if (!target) return ['debug', 'release']
    const rel = target.replace(/^:/, '').replace(/:/g, '/')
    const dir = rel ? `${project}/${rel}` : project
    const qDir = shellQuote(dir)
    const script = `
DIR=${qDir}
if [ -f "$DIR/build.gradle.kts" ]; then cat "$DIR/build.gradle.kts"
elif [ -f "$DIR/build.gradle" ]; then cat "$DIR/build.gradle"
fi
`
    const { stdout } = await this.runRemote(script, 15_000)
    return stdout.trim() ? parseVariants(stdout) : ['debug', 'release']
  }

  async listDevices(): Promise<{ devices: Device[]; error?: string }> {
    const script = `
UNAME=$(uname -s)
printf '===UNAME===\\n%s\\n' "$UNAME"
if [ "$UNAME" = "Darwin" ]; then
  printf '===SIMCTL===\\n'
  xcrun simctl list devices available -j 2>/dev/null || true
  printf '\\n===DEVICECTL===\\n'
  TMPF=$(mktemp)
  if xcrun devicectl list devices --json-output "$TMPF" -q 2>/dev/null; then
    cat "$TMPF"
  fi
  rm -f "$TMPF"
fi
SDK="\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ]; then
  [ -d "$HOME/Library/Android/sdk" ] && SDK="$HOME/Library/Android/sdk"
  [ -z "$SDK" ] && [ -d "$HOME/Android/Sdk" ] && SDK="$HOME/Android/Sdk"
fi
ADB="$SDK/platform-tools/adb"
[ ! -x "$ADB" ] && command -v adb >/dev/null 2>&1 && ADB="$(command -v adb)"
EMU="$SDK/emulator/emulator"
[ ! -x "$EMU" ] && command -v emulator >/dev/null 2>&1 && EMU="$(command -v emulator)"
printf '\\n===AVDS===\\n'
[ -x "$EMU" ] && "$EMU" -list-avds 2>/dev/null || true
printf '\\n===ADB===\\n'
[ -x "$ADB" ] && "$ADB" devices -l 2>/dev/null || true
printf '\\n===EMU_AVDS===\\n'
if [ -x "$ADB" ]; then
  "$ADB" devices 2>/dev/null | awk '/^emulator-[0-9]+[[:space:]]+device/{print $1}' | while IFS= read -r serial; do
    avd=$("$ADB" -s "$serial" emu avd name 2>/dev/null | tr -d '\\r' | head -1)
    [ -n "$avd" ] && [ "$avd" != "OK" ] && printf '%s\\t%s\\n' "$serial" "$avd"
  done
fi
`
    const { stdout } = await this.runRemote(script, 35_000)
    const section = (name: string): string => {
      const marker = `===${name}===\n`
      const start = stdout.indexOf(marker)
      if (start < 0) return ''
      const rest = stdout.slice(start + marker.length)
      const next = rest.search(/\n===[A-Z_]+===\n/)
      return (next < 0 ? rest : rest.slice(0, next)).trim()
    }
    const devices: Device[] = []
    const simJson = section('SIMCTL')
    if (simJson.startsWith('{')) {
      try {
        devices.push(...parseSimctlDevices(simJson))
      } catch {
        // Ignore malformed simctl output.
      }
    }
    const devJson = section('DEVICECTL')
    if (devJson.startsWith('{')) {
      try {
        devices.unshift(...parseDevicectlDevices(devJson))
      } catch {
        // Ignore malformed devicectl output.
      }
    }
    const avds = section('AVDS')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => Boolean(l) && !l.startsWith('INFO'))
    const adbRaw = parseAdbDevices(section('ADB'))
    const bootedAvds = new Set<string>()
    for (const line of section('EMU_AVDS').split('\n')) {
      const [, avd] = line.split('\t')
      if (avd?.trim()) bootedAvds.add(avd.trim())
    }
    for (const d of adbRaw) {
      if (d.serial.startsWith('emulator-')) continue
      const connected = d.state === 'device'
      devices.push({
        platform: 'android',
        kind: 'device',
        udid: d.serial,
        name: d.model ?? d.serial,
        state: connected ? 'connected' : 'unavailable',
        ...(connected ? { transport: adbTransport(d.serial) } : {}),
        os: connected ? '' : d.state
      })
    }
    for (const avd of avds) {
      devices.push({
        platform: 'android',
        kind: 'simulator',
        udid: avd,
        name: avd.replace(/_/g, ' '),
        state: bootedAvds.has(avd) ? 'booted' : 'shutdown',
        os: ''
      })
    }
    for (const d of adbRaw) {
      if (d.serial.startsWith('emulator-') && d.state === 'device') {
        const already = devices.some((x) => x.platform === 'android' && x.kind === 'simulator' && x.state === 'booted')
        if (!already && avds.length === 0) {
          devices.push({
            platform: 'android',
            kind: 'simulator',
            udid: d.serial,
            name: d.model ?? d.serial,
            state: 'booted',
            os: ''
          })
        }
      }
    }
    return { devices }
  }

  async createSimulator(name: string, base: Device): Promise<string> {
    if (!base.deviceTypeId || !base.runtimeId) throw new Error(`${base.name} is not a simulator`)
    const { stdout } = await this.runRemote(
      `xcrun simctl create ${shellQuote(name)} ${shellQuote(base.deviceTypeId)} ${shellQuote(base.runtimeId)}`,
      30_000
    )
    const udid = stdout.trim().split('\n').pop()?.trim() ?? ''
    if (!udid) throw new Error(`Failed to create simulator "${name}" on ${this.target}`)
    return udid
  }

  async shutdownSimulator(platform: DevicePlatform, udid: string): Promise<void> {
    if (!udid || udid.length > 128 || udid.startsWith('-') || !/^[A-Za-z0-9._:@-]+$/.test(udid)) {
      throw new Error('Invalid simulator identifier')
    }
    const qUdid = shellQuote(udid)
    if (platform === 'android') {
      const script = `
ORCA_BIN="$(command -v orca 2>/dev/null || true)"
[ -z "$ORCA_BIN" ] && [ -x "/Applications/Orca.app/Contents/Resources/bin/orca" ] && ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"
[ -n "$ORCA_BIN" ] && "$ORCA_BIN" emulator shutdown --device ${qUdid} --json >/dev/null 2>&1 || true
SDK="\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-}}"
[ -z "$SDK" ] && [ -d "$HOME/Library/Android/sdk" ] && SDK="$HOME/Library/Android/sdk"
[ -z "$SDK" ] && [ -d "$HOME/Android/Sdk" ] && SDK="$HOME/Android/Sdk"
ADB="$SDK/platform-tools/adb"
[ ! -x "$ADB" ] && command -v adb >/dev/null 2>&1 && ADB="$(command -v adb)"
if [ -x "$ADB" ]; then
  for s in $("$ADB" devices 2>/dev/null | awk '/^emulator-/ { print $1 }'); do
    if [ "$s" = ${qUdid} ] || [ "$("$ADB" -s "$s" emu avd name 2>/dev/null | head -1 | tr -d '\\r')" = ${qUdid} ]; then
      "$ADB" -s "$s" emu kill >/dev/null 2>&1 || true
    fi
  done
fi
`
      await this.runRemote(script, 20_000)
      return
    }
    const script = `
ORCA_BIN="$(command -v orca 2>/dev/null || true)"
[ -z "$ORCA_BIN" ] && [ -x "/Applications/Orca.app/Contents/Resources/bin/orca" ] && ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"
[ -n "$ORCA_BIN" ] && "$ORCA_BIN" emulator shutdown --device ${qUdid} --json >/dev/null 2>&1 || true
OUT=$(xcrun simctl shutdown ${qUdid} 2>&1) || {
  case "$OUT" in
    *"current state: Shutdown"*|*"already"*shutdown*) exit 0 ;;
    *) printf '%s\\n' "$OUT" >&2; exit 1 ;;
  esac
}
`
    await this.runRemote(script, 20_000)
  }

  async startRun(request: RemoteRunStartRequest): Promise<RemoteRunStartResult> {
    const hash = createHash('sha1').update(request.workspacePath).digest('hex').slice(0, 12)
    const isFlutter = request.platform === 'flutter'
    const isAndroid = request.platform === 'android'
    const scriptName = isFlutter ? 'flutter-run.sh' : isAndroid ? 'android-run.sh' : 'ios-run.sh'
    const scriptBody = isFlutter ? FLUTTER_RUN_SCRIPT : isAndroid ? ANDROID_RUN_SCRIPT : IOS_RUN_SCRIPT
    const scriptB64 = Buffer.from(scriptBody, 'utf8').toString('base64')
    const cwd = isFlutter || isAndroid ? request.config.project : dirname(request.config.project)
    const openFlag = request.openEmulator ? '1' : '0'
    const needsSdkJdk = isAndroid || isFlutter
    const parsedFlutterCfg = isFlutter ? parseFlutterConfiguration(request.config.configuration) : null
    const runArgs = isFlutter
      ? [
          request.config.destination.platform,
          request.config.destination.kind,
          request.config.destination.udid,
          request.config.project,
          isSafeFlutterTarget(request.config.scheme) ? request.config.scheme : 'lib/main.dart',
          formatFlutterConfiguration(parsedFlutterCfg!.mode, parsedFlutterCfg!.flavor),
          openFlag
        ]
      : isAndroid
        ? [
            request.config.destination.kind,
            request.config.destination.udid,
            request.config.project,
            request.config.scheme,
            request.config.configuration,
            openFlag
          ]
        : [
            request.config.destination.kind,
            request.config.destination.udid,
            containerFlag(request.config.project),
            request.config.project,
            request.config.scheme,
            request.config.configuration,
            openFlag
          ]

    const quotedArgs = runArgs.map(shellQuote).join(' ')
    const qCwd = shellQuote(cwd)
    const qWorktreeId = shellQuote(request.workspaceId)
    const script = `
set -e
WDIR="\${TMPDIR:-/tmp}"
WDIR="\${WDIR%/}/orca-angel-mobilebridge-$(id -u)"
mkdir -p -m 700 "$WDIR"
chmod 700 "$WDIR"
SCRIPT="$WDIR/${scriptName}"
printf '%s' '${scriptB64}' | base64 -d > "$SCRIPT"
chmod 700 "$SCRIPT"
STATUS="$WDIR/status-${hash}.txt"
LOG="$WDIR/build-${hash}.log"
OUT="$WDIR/out-${hash}.log"
printf 'preparing\\n' > "$STATUS"
: > "$OUT"
cat > "$WDIR/follow.sh" << 'FOLLOW_EOF'
#!/bin/bash
OUT="$1"; PID="$2"
tail -n +1 -f "$OUT" &
TAIL=$!
trap 'kill "$TAIL" 2>/dev/null; exit 0' INT TERM
while kill -0 "$PID" 2>/dev/null; do sleep 0.5; done
sleep 0.3
kill "$TAIL" 2>/dev/null
FOLLOW_EOF
chmod 700 "$WDIR/follow.sh"
cd ${qCwd}
if [ "${needsSdkJdk ? '1' : '0'}" = "1" ]; then
  SDK="\${ANDROID_HOME:-\${ANDROID_SDK_ROOT:-}}"
  if [ -z "$SDK" ]; then
    [ -d "$HOME/Library/Android/sdk" ] && SDK="$HOME/Library/Android/sdk"
    [ -z "$SDK" ] && [ -d "$HOME/Android/Sdk" ] && SDK="$HOME/Android/Sdk"
  fi
  JDK="\${JAVA_HOME:-}"
  for cand in "/Applications/Android Studio.app/Contents/jbr/Contents/Home" "/opt/android-studio/jbr" "$HOME/android-studio/jbr"; do
    [ -z "$JDK" ] && [ -d "$cand" ] && JDK="$cand"
  done
  PID=$(python3 -c '
import os, subprocess, sys
out = open(sys.argv[1], "wb")
p = subprocess.Popen(["/bin/bash", *sys.argv[2:]], stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
print(p.pid)
' "$OUT" "$SCRIPT" "$STATUS" ${quotedArgs} "$LOG" "$SDK" "$JDK" ${qWorktreeId})
else
  PID=$(python3 -c '
import os, subprocess, sys
out = open(sys.argv[1], "wb")
p = subprocess.Popen(["/bin/bash", *sys.argv[2:]], stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
print(p.pid)
' "$OUT" "$SCRIPT" "$STATUS" ${quotedArgs} "$LOG" ${qWorktreeId})
fi
printf 'PID=%s\\nSTATUS=%s\\nLOG=%s\\nOUT=%s\\nFOLLOW=%s\\n' "$PID" "$STATUS" "$LOG" "$OUT" "$WDIR/follow.sh"
`
    const { stdout } = await this.runRemote(script, 30_000)
    const kv: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=')
      if (idx > 0) kv[line.slice(0, idx)] = line.slice(idx + 1).trim()
    }
    const pid = Number(kv.PID)
    if (!Number.isFinite(pid) || pid <= 0 || !kv.STATUS || !kv.LOG || !kv.OUT || !kv.FOLLOW) {
      throw new Error(`Failed to start remote build on ${this.target}`)
    }
    return {
      pid,
      statusFile: kv.STATUS,
      logFile: kv.LOG,
      outFile: kv.OUT,
      followCommand: `${shellQuote(kv.FOLLOW)} ${shellQuote(kv.OUT)} ${pid}`
    }
  }

  async pollRun(params: {
    pid?: number
    statusFile: string
    logPath?: string
    outPath?: string
    lastRaw?: string
    includeLog?: boolean
  }): Promise<RemoteRunPollResult> {
    const pid = params.pid ?? 0
    const qStatus = shellQuote(params.statusFile)
    const livePath = params.includeLog ? params.outPath || params.logPath : undefined
    const qLive = livePath ? shellQuote(livePath) : ''
    const liveSnippet = livePath
      ? `LOGB64=""\n[ -f ${qLive} ] && LOGB64=$(tail -c 24576 ${qLive} 2>/dev/null | base64 | tr -d '\\r\\n')\nprintf 'LOGB64=%s\\n' "$LOGB64"\n`
      : ''
    const script = `
ALIVE=0
if [ "${pid}" -gt 0 ] && kill -0 "${pid}" 2>/dev/null; then ALIVE=1; fi
RAW=""
[ -f ${qStatus} ] && RAW=$(cat ${qStatus} 2>/dev/null | tr -d '\\r')
printf 'ALIVE=%s\\nRAW=%s\\n' "$ALIVE" "$RAW"
${liveSnippet}`
    const { stdout } = await this.runRemote(script, 12_000)
    const lines = stdout.split('\n')
    const alive = lines.find((l) => l.startsWith('ALIVE='))?.slice(6).trim() === '1'
    const rawStatus = (lines.find((l) => l.startsWith('RAW='))?.slice(4) ?? '').trim()
    const result: RemoteRunPollResult = { alive, rawStatus }
    const logB64 = lines.find((l) => l.startsWith('LOGB64='))?.slice(7).trim()
    if (logB64) {
      try {
        const decoded = Buffer.from(logB64, 'base64').toString('utf8')
        const formatted = formatLiveLog(decoded)
        if (formatted) result.liveLog = formatted
      } catch {
        // Ignore malformed tail decode.
      }
    }
    if (rawStatus && rawStatus !== (params.lastRaw ?? '')) {
      const [word, ...rest] = rawStatus.split(':')
      const phase = word as RunPhase
      const detail = rest.join(':') || undefined
      if (phase === 'failed' && params.logPath) {
        const log = await this.readFile(params.logPath, 512 * 1024).catch(() => '')
        if (log) {
          result.errors = extractBuildErrors(log)
          result.logTail = logTail(log)
        }
      } else if (phase === 'crashed' && detail) {
        result.crashPath = detail
        const text = await this.readFile(detail, 512 * 1024).catch(() => '')
        if (text) {
          try {
            const { title, summary } = summarizeCrashFile(detail, text)
            result.crashTitle = title
            result.crashSummary = summary.slice(0, 12_000)
          } catch {
            // Keep crashPath even if report format is unrecognized.
          }
        }
      }
    }
    return result
  }

  async stopRun(pid: number): Promise<void> {
    if (!Number.isFinite(pid) || pid <= 0) return
    await this.runRemote(`kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true`, 10_000)
  }

  async signalFlutter(params: {
    statusFile: string
    pid: number
    signal: 'hotReload' | 'hotRestart'
  }): Promise<{ ok: boolean; message: string }> {
    const pid = Math.floor(params.pid)
    if (!Number.isFinite(pid) || pid <= 0) return { ok: false, message: 'Flutter app is not running' }
    const sig = params.signal === 'hotReload' ? 'USR1' : 'USR2'
    const qPidFile = shellQuote(`${params.statusFile}.flutter.pid`)
    const script = `
if ! kill -0 ${pid} 2>/dev/null; then printf 'ERR:not_running\\n'; exit 0; fi
[ -s ${qPidFile} ] || { printf 'ERR:not_ready\\n'; exit 0; }
FPID="$(tr -dc '0-9' < ${qPidFile})"
[ -n "$FPID" ] && kill -0 "$FPID" 2>/dev/null || { printf 'ERR:not_ready\\n'; exit 0; }
PGID="$(ps -o pgid= -p "$FPID" 2>/dev/null | tr -d ' ')"
if [ "$PGID" != "${pid}" ]; then printf 'ERR:mismatch\\n'; exit 0; fi
if kill -${sig} "$FPID" 2>/dev/null; then printf 'OK\\n'; else printf 'ERR:signal_failed\\n'; fi
`
    const { stdout } = await this.runRemote(script, 10_000)
    if (stdout.includes('OK')) {
      return {
        ok: true,
        message: params.signal === 'hotReload' ? 'Hot reload triggered' : 'Hot restart triggered'
      }
    }
    if (stdout.includes('ERR:not_ready')) {
      return { ok: false, message: 'Hot Reload is not ready yet (only available in debug mode once running)' }
    }
    return { ok: false, message: 'Flutter app is not running' }
  }

  async readFile(path: string, maxBytes = 512 * 1024): Promise<string> {
    const bytes = Math.max(1024, Math.min(maxBytes, 2 * 1024 * 1024))
    const { stdout } = await this.runRemote(`tail -c ${bytes} ${shellQuote(path)} 2>/dev/null || true`, 20_000)
    return stdout
  }
}

export { schemeBuildsApp }
