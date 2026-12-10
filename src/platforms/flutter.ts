// The Flutter adapter: discovering Flutter apps (pubspec.yaml + mobile runner folders),
// listing Dart entry points and build modes/flavors, launching `flutter run` with `--pid-file`,
// and sending Hot Reload (SIGUSR1) / Hot Restart (SIGUSR2) signals safely.
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { exec } from '../exec'
import type { Destination, DevicePlatform, ProjectRef } from '../types'
import { javaHome, sdkDir } from './android'
import {
  formatFlutterConfiguration,
  isSafeFlutterTarget,
  parseFlutterConfiguration,
  parseFlutterFlavorsFromGradle,
  parsePubspec
} from './flutter-parse'
import { isAlive, spawnRunner, writeScript } from './runner'

/** Conventional folders where a repository keeps its Flutter app. */
const FLUTTER_DIRS = [
  '',
  'app',
  'App',
  'mobile',
  'client',
  'flutter',
  'frontend',
  'apps/mobile',
  'apps/flutter',
  'packages/app',
  'example'
]

function detectFlutterMobilePlatforms(dir: string): DevicePlatform[] {
  const out: DevicePlatform[] = []
  const hasIos =
    existsSync(join(dir, 'ios/Runner.xcodeproj')) ||
    existsSync(join(dir, 'ios/Runner.xcworkspace')) ||
    existsSync(join(dir, 'ios/Podfile'))
  const hasAndroid =
    existsSync(join(dir, 'android/settings.gradle.kts')) ||
    existsSync(join(dir, 'android/settings.gradle')) ||
    existsSync(join(dir, 'android/app/build.gradle.kts')) ||
    existsSync(join(dir, 'android/app/build.gradle'))
  if (hasIos) out.push('ios')
  if (hasAndroid) out.push('android')
  return out
}

/** Lists runnable Dart entry points (`lib/main.dart`, `lib/main_*.dart`, `lib/main-*.dart`). */
export async function listFlutterTargets(project: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
  const libDir = join(project, 'lib')
  const entries = await readdir(libDir, { withFileTypes: true }).catch(() => [])
  const targets = entries
    .filter((e) => e.isFile() && /^main(?:[_-][A-Za-z0-9._-]+)?\.dart$/.test(e.name))
    .map((e) => `lib/${e.name}`)
    .filter((t) => isSafeFlutterTarget(t))
    .sort((a, b) => Number(b === 'lib/main.dart') - Number(a === 'lib/main.dart') || a.localeCompare(b))
  return { schemes: targets, appSchemes: targets }
}

/** Discovers runnable Flutter mobile apps in the worktree root or conventional subfolders. */
export async function findFlutterProjects(root: string): Promise<ProjectRef[]> {
  const found: ProjectRef[] = []
  const seen = new Set<string>()
  for (const sub of FLUTTER_DIRS) {
    const dir = sub ? join(root, sub) : root
    if (seen.has(dir.toLowerCase())) continue
    const pubspecText = await readFile(join(dir, 'pubspec.yaml'), 'utf8').catch(() => undefined)
    if (!pubspecText) continue
    const parsed = parsePubspec(pubspecText)
    if (!parsed.hasFlutterSdk) continue
    const flutterPlatforms = detectFlutterMobilePlatforms(dir)
    if (flutterPlatforms.length === 0) continue
    const { appSchemes } = await listFlutterTargets(dir)
    // Skip pure Flutter plugin package roots that have no runnable `lib/main*.dart` (their `example/` app is scanned).
    if (appSchemes.length === 0 && parsed.isPlugin) continue
    if (appSchemes.length === 0) continue
    seen.add(dir.toLowerCase())
    const label = relative(root, dir) || '.'
    found.push({
      platform: 'flutter',
      kind: 'flutter',
      path: dir,
      label,
      ...(parsed.name ? { name: parsed.name } : {}),
      flutterPlatforms
    })
  }
  return found
}

/** Lists Flutter build configurations: `debug`, `profile`, `release`, plus any detected flavors. */
export async function listFlutterConfigurations(project: string): Promise<string[]> {
  const modes = ['debug', 'profile', 'release'] as const
  const pubspecText = await readFile(join(project, 'pubspec.yaml'), 'utf8').catch(() => '')
  const parsed = pubspecText ? parsePubspec(pubspecText) : undefined
  let gradleText = ''
  for (const name of ['android/app/build.gradle.kts', 'android/app/build.gradle']) {
    const text = await readFile(join(project, name), 'utf8').catch(() => '')
    if (text) {
      gradleText = text
      break
    }
  }
  const flavors = parseFlutterFlavorsFromGradle(gradleText)
  if (parsed?.defaultFlavor && !flavors.includes(parsed.defaultFlavor)) {
    flavors.unshift(parsed.defaultFlavor)
  }
  if (flavors.length === 0) return [...modes]

  const flavored: string[] = []
  for (const flavor of flavors) {
    for (const mode of modes) flavored.push(formatFlutterConfiguration(mode, flavor))
  }
  // If pubspec declares a default-flavor, put flavored configs first; otherwise keep plain modes first
  // so iOS builds without matching custom Xcode schemes still work out of the box.
  return parsed?.defaultFlavor ? [...flavored, ...modes] : [...modes, ...flavored]
}

export type FlutterSignalKind = 'hotReload' | 'hotRestart'

/** Sends `SIGUSR1` (Hot Reload) or `SIGUSR2` (Hot Restart) to a running `flutter run --pid-file` process
 *  after verifying the target PID belongs to the runner's own process group. */
export async function signalFlutterRun(
  statusFile: string,
  runnerPid: number,
  signal: FlutterSignalKind
): Promise<{ ok: boolean; message: string }> {
  if (!Number.isInteger(runnerPid) || runnerPid <= 0 || !isAlive(runnerPid)) {
    return { ok: false, message: 'Flutter app is not running' }
  }
  const pidFile = `${statusFile}.flutter.pid`
  const raw = (await readFile(pidFile, 'utf8').catch(() => '')).trim()
  const flutterPid = Number(raw)
  if (!Number.isInteger(flutterPid) || flutterPid <= 0 || !isAlive(flutterPid)) {
    return { ok: false, message: 'Hot Reload is not ready yet (only available in debug mode once running)' }
  }
  // Verify the Flutter process is inside our runner's process group so a stale PID can never signal unrelated processes.
  const pgidOut = await exec('ps', ['-o', 'pgid=', '-p', String(flutterPid)], { timeoutMs: 3_000 })
    .then((r) => r.stdout.trim())
    .catch(() => '')
  if (Number(pgidOut) !== runnerPid) {
    return { ok: false, message: 'Flutter process does not match the active run' }
  }
  const sig: NodeJS.Signals = signal === 'hotReload' ? 'SIGUSR1' : 'SIGUSR2'
  try {
    process.kill(flutterPid, sig)
    return {
      ok: true,
      message: signal === 'hotReload' ? 'Hot reload triggered' : 'Hot restart triggered'
    }
  } catch (e) {
    return { ok: false, message: (e as Error).message || 'Failed to signal Flutter process' }
  }
}

export type FlutterRunRequest = {
  projectPath: string
  target: string
  configuration: string
  destination: Destination
  statusFile: string
  logFile: string
  openEmulatorPane: boolean
  worktreeId?: string
}

export async function startFlutterRun(request: FlutterRunRequest, outFile: string): Promise<number> {
  const script = await writeScript('flutter-run.sh', FLUTTER_RUN_SCRIPT)
  const target = isSafeFlutterTarget(request.target) ? request.target : 'lib/main.dart'
  const parsedCfg = parseFlutterConfiguration(request.configuration)
  const normalizedCfg = formatFlutterConfiguration(parsedCfg.mode, parsedCfg.flavor)
  const args = [
    request.statusFile,
    request.destination.platform,
    request.destination.kind,
    request.destination.udid,
    request.projectPath,
    target,
    normalizedCfg,
    request.openEmulatorPane ? '1' : '0',
    request.logFile,
    sdkDir(),
    javaHome(),
    request.worktreeId ?? ''
  ]
  return spawnRunner(script, args, request.projectPath, outFile)
}

/**
 * The Flutter runner: prepares the target iOS simulator/device or Android emulator/phone,
 * runs `flutter run -d <id> -t <target> --<mode> --pid-file <status>.flutter.pid` with stdin kept
 * alive via an unlinked FIFO (no extra sleeper process, zero premature EOF), maps Flutter's output
 * into Angel MobileBridge's status words, and cleanly quits on SIGTERM.
 * No `${` anywhere (String.raw still interpolates).
 */
export const FLUTTER_RUN_SCRIPT = String.raw`#!/bin/bash
# Angel MobileBridge Flutter runner. Written by the Angel MobileBridge Orca plugin; rewritten on every run.
set -o pipefail
STATUS="$1"; DEST_PLAT="$2"; KIND="$3"; TARGET="$4"; PROJECT="$5"; ENTRY_TARGET="$6"; CONFIG="$7"; OPEN_PANE="$8"; LOG="$9"
shift 9
SDK="$1"
JDK="$2"
WORKTREE_ID="$3"
: > "$LOG"
PID_FILE="$STATUS.flutter.pid"
rm -f "$PID_FILE"

ORCA_BIN="$(command -v orca 2>/dev/null || true)"
if [ -z "$ORCA_BIN" ] && [ -x "/Applications/Orca.app/Contents/Resources/bin/orca" ]; then
  ORCA_BIN="/Applications/Orca.app/Contents/Resources/bin/orca"
fi

wt_sel() {
  case "$1" in
    id:*|identity:*|folder:*|path:*|name:*|branch:*|issue:*|current|active) printf '%s' "$1" ;;
    wt2:*) printf 'identity:%s' "$1" ;;
    /*) printf 'path:%s' "$1" ;;
    *) printf 'id:%s' "$1" ;;
  esac
}
attach_pane() {
  if [ "$OPEN_PANE" = "1" ] && [ -n "$ORCA_BIN" ]; then
    if [ -n "$WORKTREE_ID" ]; then
      if [ "$2" = "focus" ]; then
        "$ORCA_BIN" emulator attach "$1" --worktree "$(wt_sel "$WORKTREE_ID")" --focus > /dev/null 2>&1 || true
      else
        "$ORCA_BIN" emulator attach "$1" --worktree "$(wt_sel "$WORKTREE_ID")" > /dev/null 2>&1 || true
      fi
    else
      "$ORCA_BIN" emulator attach "$1" > /dev/null 2>&1 || true
    fi
  fi
}

status() { printf '%s\n' "$*" > "$STATUS"; }
step() { printf '\n\033[1;36m▸ %s\033[0m\n' "$*"; printf '▸ %s\n' "$*" >> "$LOG"; }
fail() { rm -f "$PID_FILE"; printf '✗ %s\n' "$*" >> "$LOG"; status "failed:$*"; printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }

FLUTTER_CHILD=""
OUT_FIFO="$STATUS.outpipe"
cleanup_stop() {
  if [ -n "$FLUTTER_CHILD" ] && kill -0 "$FLUTTER_CHILD" 2>/dev/null; then
    printf 'q\n' >&3 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 "$FLUTTER_CHILD" 2>/dev/null || break
      sleep 0.2
    done
    kill -TERM "$FLUTTER_CHILD" 2>/dev/null || true
  fi
  rm -f "$PID_FILE" "$OUT_FIFO"
  status stopped
  printf '\n\033[33m■ Stopped\033[0m\n'
  exit 130
}
trap 'cleanup_stop' INT TERM

cd "$PROJECT" || fail "Project folder not found: $PROJECT"

# CocoaPods requires a UTF-8 locale and GUI-launched shells often omit LANG or Homebrew/Ruby shims.
case "$LANG" in *[Uu][Tt][Ff]*8*) ;; *) export LANG="en_US.UTF-8" ;; esac
if [ -n "$LC_ALL" ]; then
  case "$LC_ALL" in *[Uu][Tt][Ff]*8*) ;; *) export LC_ALL="en_US.UTF-8" ;; esac
fi
for EXTRA_PATH in \
  "$HOME/.pub-cache/bin" \
  "$HOME/.rbenv/shims" \
  "$HOME/.asdf/shims" \
  "$HOME/.local/share/mise/shims" \
  "/opt/homebrew/opt/ruby/bin" \
  "/opt/homebrew/bin" \
  "/usr/local/bin"; do
  if [ -d "$EXTRA_PATH" ]; then
    case ":$PATH:" in *":$EXTRA_PATH:"*) ;; *) export PATH="$PATH:$EXTRA_PATH" ;; esac
  fi
done

# Locate Flutter binary: project-local FVM SDK first, then .fvmrc + fvm CLI, then PATH, then common installs.
FLUTTER_BIN=""
USE_FVM=0
if [ -x "$PROJECT/.fvm/flutter_sdk/bin/flutter" ]; then
  FLUTTER_BIN="$PROJECT/.fvm/flutter_sdk/bin/flutter"
elif { [ -f "$PROJECT/.fvmrc" ] || [ -f "$PROJECT/.fvm/fvm_config.json" ]; } && command -v fvm > /dev/null 2>&1; then
  USE_FVM=1
  FLUTTER_BIN="$(command -v fvm)"
elif command -v flutter > /dev/null 2>&1; then
  FLUTTER_BIN="$(command -v flutter)"
else
  for CAND in \
    "$HOME/development/flutter/bin/flutter" \
    "$HOME/flutter/bin/flutter" \
    "$HOME/fvm/default/bin/flutter" \
    "$HOME/fvm/versions/stable/bin/flutter" \
    "$HOME/.asdf/shims/flutter" \
    "$HOME/.local/share/mise/shims/flutter" \
    "/opt/homebrew/share/flutter/bin/flutter" \
    "/opt/homebrew/bin/flutter" \
    "/usr/local/bin/flutter" \
    "$HOME/snap/flutter/common/flutter/bin/flutter"; do
    if [ -x "$CAND" ]; then
      FLUTTER_BIN="$CAND"
      break
    fi
  done
fi
[ -n "$FLUTTER_BIN" ] || fail "Flutter SDK not found (install Flutter or add flutter/bin to PATH)"
export PATH="$(dirname "$FLUTTER_BIN"):$PATH"

# Configure Android SDK / JDK when running on Android.
ADB=""
if [ "$DEST_PLAT" = "android" ]; then
  if [ -n "$SDK" ] && [ -d "$SDK" ]; then
    export ANDROID_HOME="$SDK"
    export ANDROID_SDK_ROOT="$SDK"
    export PATH="$SDK/platform-tools:$SDK/emulator:$PATH"
  fi
  if [ -f "$PROJECT/android/gradlew" ] && [ ! -x "$PROJECT/android/gradlew" ]; then
    chmod +x "$PROJECT/android/gradlew" 2>/dev/null || true
  fi
  for STUDIO_JDK in "/Applications/Android Studio.app/Contents/jbr/Contents/Home" "/opt/android-studio/jbr" "$HOME/android-studio/jbr"; do
    if [ -z "$JAVA_HOME" ] && [ -z "$JDK" ] && [ -d "$STUDIO_JDK" ]; then JDK="$STUDIO_JDK"; fi
  done
  if [ -z "$JAVA_HOME" ] && [ -n "$JDK" ]; then export JAVA_HOME="$JDK"; fi
  ADB="$SDK/platform-tools/adb"
  if [ ! -x "$ADB" ] && command -v adb > /dev/null 2>&1; then ADB="$(command -v adb)"; fi
  [ -x "$ADB" ] || fail "adb not found in $SDK (set ANDROID_HOME, or install the Android SDK)"
fi

emulator_serial() {
  for s in $("$ADB" devices | awk '/^emulator-/ && $2 == "device" { print $1 }'); do
    if [ "$("$ADB" -s "$s" emu avd name 2> /dev/null | head -1 | tr -d '\r')" = "$TARGET" ]; then printf '%s' "$s"; return; fi
  done
}

is_sim_booted() {
  xcrun simctl list devices 2>/dev/null | grep -F "$1" | grep -q "(Booted)"
}
boot_ios_sim() {
  local sim_id="$1"
  if is_sim_booted "$sim_id"; then
    return 0
  fi
  step "Booting iOS simulator"
  local boot_out=""
  boot_out=$(xcrun simctl boot "$sim_id" 2>&1) || {
    case "$boot_out" in
      *"current state: Booted"*) ;;
      *)
        printf '%s\n' "$boot_out" >> "$LOG"
        local reason
        reason=$(printf '%s\n' "$boot_out" | grep -v '^[[:space:]]*$' | tail -n 1)
        if [ -n "$reason" ]; then fail "Could not boot the simulator: $reason"; else fail "Could not boot the simulator"; fi
        ;;
    esac
  }
  local bs_log="$LOG.bootstatus"
  : > "$bs_log"
  xcrun simctl bootstatus "$sim_id" > "$bs_log" 2>&1 &
  local bs_pid=$!
  local waited=0
  while kill -0 "$bs_pid" 2>/dev/null; do
    if [ "$waited" -ge 45 ]; then
      kill "$bs_pid" 2>/dev/null || true
      wait "$bs_pid" 2>/dev/null || true
      if is_sim_booted "$sim_id"; then
        printf '  Simulator is booted (continuing after bootstatus timeout)\n'
        rm -f "$bs_log"
        return 0
      fi
      cat "$bs_log" >> "$LOG"
      rm -f "$bs_log"
      fail "Timed out booting the simulator"
    fi
    sleep 1
    waited=$((waited + 1))
  done
  local bs_rc=0
  wait "$bs_pid" || bs_rc=$?
  if [ "$bs_rc" -ne 0 ] && ! is_sim_booted "$sim_id"; then
    cat "$bs_log" >> "$LOG"
    local reason
    reason=$(grep -v '^[[:space:]]*$' "$bs_log" | tail -n 1)
    rm -f "$bs_log"
    if [ -n "$reason" ]; then fail "Could not boot the simulator: $reason"; else fail "Could not boot the simulator"; fi
  fi
  rm -f "$bs_log"
}

status preparing
DEVICE_ID="$TARGET"
if [ "$DEST_PLAT" = "ios" ]; then
  if [ "$KIND" = "simulator" ]; then
    boot_ios_sim "$TARGET"
  fi
else
  if [ "$KIND" = "simulator" ]; then
    SERIAL="$(emulator_serial)"
    if [ -z "$SERIAL" ]; then
      step "Starting emulator $TARGET"
      attach_pane "$TARGET"
      for i in $(seq 1 20); do SERIAL="$(emulator_serial)"; [ -n "$SERIAL" ] && break; sleep 1; done
      if [ -z "$SERIAL" ]; then
        nohup "$SDK/emulator/emulator" -avd "$TARGET" > /dev/null 2>&1 &
        for i in $(seq 1 180); do SERIAL="$(emulator_serial)"; [ -n "$SERIAL" ] && break; sleep 1; done
      fi
      [ -n "$SERIAL" ] || fail "Could not start the emulator $TARGET"
    fi
    step "Waiting for $TARGET to boot"
    for i in $(seq 1 240); do
      [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = "1" ] && break
      sleep 1
    done
    [ "$("$ADB" -s "$SERIAL" shell getprop sys.boot_completed 2> /dev/null | tr -d '\r')" = "1" ] || fail "$TARGET did not finish booting"
    DEVICE_ID="$SERIAL"
  else
    STATE="$("$ADB" -s "$TARGET" get-state 2>&1 | tr -d '\r')"
    case "$STATE" in
      device) ;;
      *unauthorized*) fail "Allow USB debugging on the phone (it shows a prompt), then run again" ;;
      *) fail "The phone is not connected ($STATE)" ;;
    esac
    DEVICE_ID="$TARGET"
  fi
  export ANDROID_SERIAL="$DEVICE_ID"
fi

# Parse <mode> or <flavor>:<mode>.
FLAVOR=""
MODE="$CONFIG"
case "$CONFIG" in
  *:*)
    FLAVOR="$(printf '%s' "$CONFIG" | cut -d: -f1)"
    MODE="$(printf '%s' "$CONFIG" | cut -d: -f2)"
    ;;
esac
case "$MODE" in
  debug|profile|release) ;;
  *) MODE="debug" ;;
esac

if [ "$USE_FVM" = "1" ]; then
  set -- flutter run -d "$DEVICE_ID" -t "$ENTRY_TARGET" "--$MODE" --pid-file "$PID_FILE"
else
  set -- run -d "$DEVICE_ID" -t "$ENTRY_TARGET" "--$MODE" --pid-file "$PID_FILE"
fi
if [ -n "$FLAVOR" ]; then
  set -- "$@" --flavor "$FLAVOR"
fi

status building
if [ -n "$FLAVOR" ]; then
  step "Running Flutter ($ENTRY_TARGET · $FLAVOR:$MODE)"
else
  step "Running Flutter ($ENTRY_TARGET · $MODE)"
fi

# Keep stdin open via an unlinked read-write FIFO so flutter run stays attached
# for Hot Reload (SIGUSR1) and Hot Restart (SIGUSR2) without needing a TTY or helper process.
STDIN_FIFO="$STATUS.stdin"
rm -f "$STDIN_FIFO"
mkfifo -m 600 "$STDIN_FIFO"
exec 3<>"$STDIN_FIFO"
rm -f "$STDIN_FIFO"

rm -f "$OUT_FIFO"
mkfifo -m 600 "$OUT_FIFO"

"$FLUTTER_BIN" "$@" <&3 > "$OUT_FIFO" 2>&1 &
FLUTTER_CHILD=$!

REACHED_RUNNING=0
while IFS= read -r LINE || [ -n "$LINE" ]; do
  printf '%s\n' "$LINE"
  printf '%s\n' "$LINE" >> "$LOG"
  if [ "$REACHED_RUNNING" = "0" ]; then
    case "$LINE" in
      *"Installing "*|*"Built build/"*|*"Xcode build done."*)
        status installing
        ;;
      *"Syncing files to device"*|*"Connecting to VM Service"*|*"Waiting for "*connect*)
        status launching
        attach_pane "$DEVICE_ID" focus
        ;;
      *"Flutter run key commands."*|"A Dart VM Service on "*|*"To hot reload changes"*|*"To quit, press"*|*"Application running."*|*"An Observatory debugger"*)
        REACHED_RUNNING=1
        status running
        ;;
    esac
    if [ "$REACHED_RUNNING" = "0" ] && [ -s "$PID_FILE" ]; then
      REACHED_RUNNING=1
      status running
    fi
  fi
done < "$OUT_FIFO"

rm -f "$OUT_FIFO"
wait "$FLUTTER_CHILD"
EXIT_CODE=$?
rm -f "$PID_FILE"

if [ "$REACHED_RUNNING" = "0" ]; then
  ERR_LINE="$(grep -E '(Error:|FAILURE:|Could not build|No supported devices|Exception:)' "$LOG" | tail -n 1 | sed 's/^[[:space:]]*//')"
  if [ -n "$ERR_LINE" ]; then
    fail "$ERR_LINE"
  fi
  fail "Flutter build failed (exit $EXIT_CODE)"
fi

status exited
printf '\n\033[2m● The Flutter app exited\033[0m\n'
`
