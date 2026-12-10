// The iOS adapter: finding Xcode projects, listing destinations, and the script a run executes.
// An Android adapter would offer the same functions over Gradle and adb.
import { readdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { exec } from '../exec'
import { resolveOrcaBinary } from '../orca-cli'
import { spawnRunner, workDir, writeScript } from './runner'
import type { Destination, Device, ProjectRef } from '../types'
import {
  parseDevicectlDevices,
  parsePbxprojTargets,
  parseSchemes,
  parseSimctlDevices,
  parseWorkspaceProjects,
  schemeBuildsApp
} from './ios-parse'

/** Where a repository keeps its iOS app: the root, or a conventional mobile folder. Only these
 *  are searched, so a folder that merely contains other repositories (say "Side Projects") does
 *  not count as an iOS project. */
// Case matters on case-sensitive volumes only; findProjects drops the duplicates elsewhere.
const IOS_DIRS = [
  '',
  'ios',
  'iOS',
  'iosApp',
  'iOSApp',
  'tvos',
  'tvOS',
  'apple',
  'app',
  'App',
  'mobile/ios',
  'apps/ios',
  'app/ios',
  'client/ios'
]

/** Xcode workspaces and projects in the worktree root or a conventional iOS folder. A workspace
 *  beside a project (CocoaPods, Tuist) comes first, since that is the one to build. */
export async function findProjects(root: string): Promise<ProjectRef[]> {
  const found: ProjectRef[] = []
  const seen = new Set<string>()
  for (const sub of IOS_DIRS) {
    const dir = sub ? join(root, sub) : root
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = entry.name
      if (!entry.isDirectory() || !(name.endsWith('.xcworkspace') || name.endsWith('.xcodeproj'))) continue
      const path = join(dir, name)
      if (seen.has(path.toLowerCase())) continue // ios/ and iOS/ on a case-insensitive disk
      seen.add(path.toLowerCase())
      found.push({
        platform: 'ios',
        kind: name.endsWith('.xcworkspace') ? 'workspace' : 'project',
        path,
        label: relative(root, path)
      })
    }
  }
  const depthOf = (p: ProjectRef) => p.label.split('/').length
  return found.sort(
    (a, b) =>
      depthOf(a) - depthOf(b) ||
      Number(b.kind === 'workspace') - Number(a.kind === 'workspace') ||
      a.label.localeCompare(b.label)
  )
}

export function containerFlag(projectPath: string): '-workspace' | '-project' {
  return projectPath.endsWith('.xcworkspace') ? '-workspace' : '-project'
}

export async function listSchemes(projectPath: string): Promise<string[]> {
  const { stdout } = await exec(
    'xcrun',
    ['xcodebuild', '-list', '-json', containerFlag(projectPath), projectPath],
    { timeoutMs: 20_000 }
  )
  return parseSchemes(stdout)
}

/** Reads `.xcscheme` files (and `project.pbxproj` native targets as fallback) directly from the
 *  workspace and its referenced `.xcodeproj`s in ~2–5 ms without invoking `xcodebuild -list`
 *  (which stalls or fails when SwiftPM packages are unresolved). */
export async function listDiskSchemes(projectPath: string): Promise<{ schemes: string[]; appSchemes: string[] }> {
  const projects = new Set<string>()
  const containers = [projectPath]
  if (projectPath.endsWith('.xcworkspace')) {
    const data = await readFile(join(projectPath, 'contents.xcworkspacedata'), 'utf8').catch(() => '')
    for (const proj of parseWorkspaceProjects(data, projectPath)) projects.add(proj)
  } else {
    projects.add(projectPath)
  }
  containers.push(...projects)
  const schemeDirs: string[] = []
  for (const container of containers) {
    schemeDirs.push(join(container, 'xcshareddata', 'xcschemes'))
    const users = await readdir(join(container, 'xcuserdata')).catch(() => [] as string[])
    for (const user of users) schemeDirs.push(join(container, 'xcuserdata', user, 'xcschemes'))
  }
  const all = new Set<string>()
  const apps = new Set<string>()
  for (const dir of schemeDirs) {
    const files = await readdir(dir).catch(() => [] as string[])
    for (const file of files.filter((f) => f.endsWith('.xcscheme'))) {
      const name = file.replace(/\.xcscheme$/, '')
      all.add(name)
      const xml = await readFile(join(dir, file), 'utf8').catch(() => '')
      if (schemeBuildsApp(xml)) apps.add(name)
    }
  }
  if (apps.size === 0) {
    for (const proj of projects) {
      const pbx = await readFile(join(proj, 'project.pbxproj'), 'utf8').catch(() => '')
      if (!pbx) continue
      const parsed = parsePbxprojTargets(pbx)
      for (const s of parsed.schemes) all.add(s)
      for (const a of parsed.appSchemes) apps.add(a)
    }
  }
  return { schemes: [...all].sort(), appSchemes: [...apps].sort() }
}

/** Schemes whose `.xcscheme` builds an `.app`: the ones worth running. */
export async function listAppSchemes(projectPath: string): Promise<string[]> {
  return (await listDiskSchemes(projectPath)).appSchemes
}

export async function listDevices(): Promise<{ devices: Device[]; error?: string }> {
  if (process.platform !== 'darwin') return { devices: [] } // Xcode tools exist on macOS only
  const errors: string[] = []
  const simulators = exec('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], {
    timeoutMs: 30_000
  })
    .then((r) => parseSimctlDevices(r.stdout))
    .catch((e: Error) => {
      errors.push(e.message)
      return [] as Device[]
    })
  const physical = (async () => {
    const dir = await workDir()
    const file = join(dir, `devicectl-${process.pid}.json`)
    try {
      await exec('xcrun', ['devicectl', 'list', 'devices', '--json-output', file, '-q'], {
        timeoutMs: 30_000
      })
      return parseDevicectlDevices(await readFile(file, 'utf8'))
    } catch (e) {
      errors.push((e as Error).message)
      return [] as Device[]
    } finally {
      await rm(file, { force: true })
    }
  })()
  const [sims, devices] = await Promise.all([simulators, physical])
  const all = [...devices, ...sims]
  // Plain JSON for the panel bridge: no `undefined` values.
  return errors.length ? { devices: all, error: errors.join('\n') } : { devices: all }
}

/** Creates a simulator with `base`'s model and OS; answers its UDID. */
export async function createSimulator(name: string, base: Device): Promise<string> {
  if (!base.deviceTypeId || !base.runtimeId) throw new Error(`${base.name} is not a simulator`)
  const { stdout } = await exec('xcrun', ['simctl', 'create', name, base.deviceTypeId, base.runtimeId])
  return stdout.trim()
}

/** Stops any attached Orca helper and shuts down an iOS/tvOS simulator cleanly. */
export async function shutdownIosSimulator(udid: string): Promise<void> {
  if (!udid || udid.length > 128 || udid.startsWith('-') || !/^[A-Za-z0-9._:@-]+$/.test(udid)) {
    throw new Error('Invalid simulator UDID')
  }
  if (process.env.ANGEL_MOBILEBRIDGE_DISABLE_ORCA_CLI !== '1') {
    await exec(resolveOrcaBinary(), ['emulator', 'shutdown', '--device', udid, '--json'], {
      timeoutMs: 15_000
    }).catch(() => undefined)
  }
  if (process.platform !== 'darwin') return
  try {
    await exec('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: 15_000 })
  } catch (e) {
    const msg = (e as Error).message || ''
    if (/current state:\s*Shutdown/i.test(msg) || /already.*shutdown/i.test(msg)) return
    throw e
  }
}

export type RunRequest = {
  projectPath: string
  scheme: string
  configuration: string
  destination: Destination
  statusFile: string
  /** The build's full output; also gets the runner's own step lines. */
  logFile: string
  openSimulatorApp: boolean
  /** Optional Orca worktree ID so `orca emulator attach` targets the exact worktree. */
  worktreeId?: string
}

/**
 * Starts the runner as its own process group, apart from any terminal: opening, closing or
 * interrupting a terminal never stops a build. Its output goes to `outFile`, which an Orca
 * terminal follows (`followCommand`). Answers the group's pid for `stopProcessGroup`.
 */
export async function startRun(request: RunRequest, outFile: string): Promise<number> {
  const script = await writeScript('ios-run.sh', RUN_SCRIPT)
  const args = [
    request.statusFile,
    request.destination.kind,
    request.destination.udid,
    containerFlag(request.projectPath),
    request.projectPath,
    request.scheme,
    request.configuration,
    request.openSimulatorApp ? '1' : '0',
    request.logFile,
    request.worktreeId ?? ''
  ]
  return spawnRunner(script, args, dirname(request.projectPath), outFile)
}

/**
 * The runner. It writes its phase to the status file (one word, `failed:<reason>` or
 * `crashed:<report path>`), which the worker polls to drive the status bar and the panel, keeps
 * the build's output in the log file, and prints the build and the app's console to the terminal.
 * SIGTERM to its process group (Stop) ends the app and marks the run `stopped`.
 */
export const RUN_SCRIPT = String.raw`#!/bin/bash
# Angel MobileBridge iOS/tvOS runner. Written by the Angel MobileBridge Orca plugin; rewritten on every run.
set -o pipefail
STATUS="$1"; KIND="$2"; UDID="$3"; CONTAINER_FLAG="$4"; CONTAINER="$5"
SCHEME="$6"; CONFIG="$7"; OPEN_SIM="$8"; LOG="$9"
shift 9
WORKTREE_ID="$1"
: > "$LOG"

# Ensure UTF-8 locale and common Homebrew/Ruby shims so CocoaPods works in GUI-launched shells.
case "$LANG" in *[Uu][Tt][Ff]*8*) ;; *) export LANG="en_US.UTF-8" ;; esac
if [ -n "$LC_ALL" ]; then
  case "$LC_ALL" in *[Uu][Tt][Ff]*8*) ;; *) export LC_ALL="en_US.UTF-8" ;; esac
fi
for EXTRA_PATH in \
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

status() { printf '%s\n' "$*" > "$STATUS"; }
step() { printf '\n\033[1;36m▸ %s\033[0m\n' "$*"; printf '▸ %s\n' "$*" >> "$LOG"; }
fail() { printf '✗ %s\n' "$*" >> "$LOG"; status "failed:$*"; printf '\n\033[1;31m✗ %s\033[0m\n' "$*"; exit 1; }
LAUNCH_OUT="$LOG.launch"
INSTALL_OUT="$LOG.install"
# Runs the app's console, keeping a copy of its output to tell a failed launch from an app that ended.
console() {
  : > "$LAUNCH_OUT"
  (set -o pipefail; "$@" 2>&1 | tee "$LAUNCH_OUT")
}

# Maps noisy devicectl errors to a concise, actionable failure message while preserving the full log.
diagnose_device_err() {
  local file="$1"
  local fallback="$2"
  local body=""
  [ -f "$file" ] && body="$(cat "$file")"
  if printf '%s' "$body" | grep -qiE 'locked|passcode'; then
    printf '%s' "Device is locked — unlock your device and run again"
  elif printf '%s' "$body" | grep -qiE 'developer mode'; then
    printf '%s' "Developer Mode is off — enable it in Settings → Privacy & Security on your device"
  elif printf '%s' "$body" | grep -qiE 'not been explicitly trusted|untrusted|verify the developer|code signature|provisioning|profile'; then
    printf '%s' "App signing or developer certificate not trusted — check Signing & Capabilities or trust it on device"
  elif printf '%s' "$body" | grep -qiE 'not paired|trust this computer'; then
    printf '%s' "Device is not paired — unlock it and tap Trust on this Mac"
  elif printf '%s' "$body" | grep -qiE 'timed out|timeout|unable to connect|tunnel|unreachable|could not find|no device'; then
    printf '%s' "Could not reach the device — unlock it or connect via USB cable"
  else
    local detail=""
    detail="$(printf '%s\n' "$body" | grep -E '^(ERROR:|Underlying Error:|NSLocalizedDescription)' | tail -n 1 | sed 's/^[[:space:]]*//')"
    if [ -n "$detail" ]; then
      printf '%s: %s' "$fallback" "$detail"
    else
      printf '%s' "$fallback"
    fi
  fi
}

trap 'status stopped; printf "\n\033[33m■ Stopped\033[0m\n"; exit 130' INT TERM

SIGNING=""
[ "$KIND" = device ] && SIGNING="-allowProvisioningUpdates"
# $SIGNING is unquoted on purpose: empty for simulators, one flag for devices.
xcb() { xcrun xcodebuild "$CONTAINER_FLAG" "$CONTAINER" -scheme "$SCHEME" -configuration "$CONFIG" -destination "id=$UDID" $SIGNING "$@"; }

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

is_sim_booted() {
  xcrun simctl list devices 2>/dev/null | grep -F "$1" | grep -q "(Booted)"
}
boot_ios_sim() {
  local sim_id="$1"
  if is_sim_booted "$sim_id"; then
    return 0
  fi
  step "Booting simulator"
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

if [ "$KIND" = simulator ]; then
  status preparing
  boot_ios_sim "$UDID"
fi

# Auto-install CocoaPods dependencies when a Podfile exists and Pods/ is missing or out of sync.
PROJ_DIR="$(dirname "$CONTAINER")"
if [ -f "$PROJ_DIR/Podfile" ]; then
  NEED_PODS=0
  if [ ! -d "$PROJ_DIR/Pods" ]; then
    NEED_PODS=1
  elif [ -f "$PROJ_DIR/Podfile.lock" ] && { [ ! -f "$PROJ_DIR/Pods/Manifest.lock" ] || ! cmp -s "$PROJ_DIR/Podfile.lock" "$PROJ_DIR/Pods/Manifest.lock"; }; then
    NEED_PODS=1
  fi
  if [ "$NEED_PODS" = "1" ]; then
    status preparing
    step "Installing CocoaPods dependencies"
    command -v pod > /dev/null 2>&1 || fail "Podfile found but CocoaPods (pod) is not installed"
    (cd "$PROJ_DIR" && pod install) 2>&1 | tee -a "$LOG" || fail "pod install failed"
    # If this was a fresh clone built via .xcodeproj before pod install generated .xcworkspace, switch to it.
    if [ "$CONTAINER_FLAG" = "-project" ]; then
      GEN_WS="$PROJ_DIR/$(basename "$CONTAINER" .xcodeproj).xcworkspace"
      if [ -d "$GEN_WS" ]; then
        CONTAINER_FLAG="-workspace"
        CONTAINER="$GEN_WS"
      fi
    fi
  fi
fi

status building
step "Building $SCHEME ($CONFIG)"
# The log gets xcodebuild's raw output; the terminal gets it through xcbeautify when it runs.
# A version-manager shim (mise, asdf) can exist without a working xcbeautify: run it to be sure.
if xcbeautify --version > /dev/null 2>&1; then
  xcb build 2>&1 | tee -a "$LOG" | xcbeautify --disable-logging || fail "Build failed"
else
  # Emit concise milestone, warning, and error lines when xcbeautify is absent so live logs stay informative.
  xcb build 2>&1 | tee -a "$LOG" | awk '
    /^(CompileSwift|SwiftCompile|CompileC|CompileStoryboard|CompileXIB|CompileAssetCatalog|Ld |MergeSwiftModule|EmitSwiftModule|ProcessInfoPlistFile|CopySwiftLibs|CodeSign|PhaseScriptExecution|LinkStoryboards|RegisterExecutionPolicyException|Validate |Touch |Resolve Package Graph|Fetching |Computing target dependency graph|Build description|\*\* BUILD |▸ |✗ )/ ||
    /(^| )((fatal )?error:|warning:|note:|xcodebuild: error|Command .* failed)/ {
      print; fflush();
    }
  ' || fail "Build failed"
fi

BUILD_SETTINGS=$(xcb -showBuildSettings 2> /dev/null)
if [ -z "$BUILD_SETTINGS" ] && [ "$KIND" = device ]; then
  BUILD_SETTINGS=$(xcrun xcodebuild "$CONTAINER_FLAG" "$CONTAINER" -scheme "$SCHEME" -configuration "$CONFIG" -destination "generic/platform=iOS" -showBuildSettings 2> /dev/null)
fi
# Multi-target / CocoaPods workspaces emit build settings for every dependency target (often a
# Pods_*.framework first). Score each target block and pick the .app application matching $SCHEME.
PARSED_PRODUCT=$(printf '%s\n' "$BUILD_SETTINGS" | awk -v scheme="$SCHEME" '
  function flush() {
    d = (dir != "" ? dir : bdir)
    if (d != "" && (full ~ /\.app$/ || ext == "app")) {
      score = 1
      if (ptype == "com.apple.product-type.application") score += 10
      if (tname == scheme || full == scheme ".app" || pname == scheme) score += 20
      if (score > best_score) {
        best_score = score
        best_dir = d
        best_full = (full != "" ? full : (pname != "" ? pname ".app" : ""))
      }
    }
    if (d != "" && fallback_dir == "") fallback_dir = d
  }
  /^Build settings for action .* and target / {
    flush()
    tname = $0
    sub(/^Build settings for action .* and target /, "", tname)
    sub(/:[ \t]*$/, "", tname)
    dir = ""; bdir = ""; full = ""; ext = ""; ptype = ""; pname = ""
    next
  }
  /^ *TARGET_BUILD_DIR = / { v = $0; sub(/^ *TARGET_BUILD_DIR = /, "", v); dir = v; next }
  /^ *BUILT_PRODUCTS_DIR = / { v = $0; sub(/^ *BUILT_PRODUCTS_DIR = /, "", v); bdir = v; next }
  /^ *FULL_PRODUCT_NAME = / { v = $0; sub(/^ *FULL_PRODUCT_NAME = /, "", v); full = v; next }
  /^ *WRAPPER_EXTENSION = / { v = $0; sub(/^ *WRAPPER_EXTENSION = /, "", v); ext = v; next }
  /^ *PRODUCT_TYPE = / { v = $0; sub(/^ *PRODUCT_TYPE = /, "", v); ptype = v; next }
  /^ *PRODUCT_NAME = / { v = $0; sub(/^ *PRODUCT_NAME = /, "", v); pname = v; next }
  END {
    flush()
    out_dir = (best_dir != "" ? best_dir : fallback_dir)
    printf "%s\t%s\n", out_dir, best_full
  }
')
IFS=$'\t' read -r PRODUCTS FULL_PRODUCT <<EOF
$PARSED_PRODUCT
EOF
[ -d "$PRODUCTS" ] || fail "Scheme $SCHEME builds no app (is it a library or package scheme?). Pick an app scheme under Build."
APP=""
case "$FULL_PRODUCT" in
  *.app) [ -d "$PRODUCTS/$FULL_PRODUCT" ] && APP="$PRODUCTS/$FULL_PRODUCT" ;;
esac
if [ -z "$APP" ] && [ -d "$PRODUCTS/$SCHEME.app" ]; then
  APP="$PRODUCTS/$SCHEME.app"
elif [ -z "$APP" ]; then
  APP=$(ls -td "$PRODUCTS"/*.app 2> /dev/null | head -1)
fi
case "$APP" in *.app) ;; *) APP="" ;; esac
[ -d "$APP" ] || fail "Scheme $SCHEME builds no .app in $PRODUCTS. Pick an app scheme under Build."
BUNDLE_ID=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$APP/Info.plist" 2> /dev/null)
EXECUTABLE=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$APP/Info.plist" 2> /dev/null)
[ -n "$BUNDLE_ID" ] || fail "Could not read the bundle id of $APP"

status installing
step "Installing $(basename "$APP") ($BUNDLE_ID)"
MARK="$LOG.launched"
if [ "$KIND" = simulator ]; then
  xcrun simctl install "$UDID" "$APP" || fail "Could not install on the simulator"
  status launching
  if [ "$OPEN_SIM" = 1 ]; then
    # Focus Orca's emulator pane only after build & install succeed so build logs / errors stay visible.
    ATTACHED=0
    if [ -n "$ORCA_BIN" ]; then
      if [ -n "$WORKTREE_ID" ]; then
        "$ORCA_BIN" emulator attach "$UDID" --worktree "$(wt_sel "$WORKTREE_ID")" --focus --json > /dev/null 2>&1 && ATTACHED=1
      else
        "$ORCA_BIN" emulator attach "$UDID" --json > /dev/null 2>&1 && ATTACHED=1
      fi
    fi
    if [ "$ATTACHED" = 1 ]; then
      printf "  Simulator shown in Orca's emulator pane\n"
    else
      open -g -b com.apple.iphonesimulator --args -CurrentDeviceUDID "$UDID" 2> /dev/null || true
    fi
  fi
  step "Launching (Stop in Angel MobileBridge ends the app)"
  touch "$MARK"
  status running
  # The console ends with an error too when the app is closed or replaced by another launch:
  # it only failed to launch if simctl never printed the app's pid.
  if ! console xcrun simctl launch --console --terminate-running-process "$UDID" "$BUNDLE_ID"; then
    if ! grep -q "$BUNDLE_ID: [0-9]" "$LAUNCH_OUT"; then
      cat "$LAUNCH_OUT" >> "$LOG"
      fail "Could not launch the app"
    fi
  fi
else
  : > "$INSTALL_OUT"
  if ! (set -o pipefail; xcrun devicectl device install app --device "$UDID" --timeout 180 "$APP" 2>&1 | tee "$INSTALL_OUT" | tee -a "$LOG"); then
    fail "$(diagnose_device_err "$INSTALL_OUT" "Could not install on the device")"
  fi
  status launching
  step "Launching $BUNDLE_ID on device (Stop in Angel MobileBridge ends the app)"
  touch "$MARK"
  : > "$LAUNCH_OUT"
  # Keep phase at launching until devicectl confirms the process started, then flip to running.
  (set -o pipefail; xcrun devicectl device process launch --device "$UDID" --terminate-existing --console "$BUNDLE_ID" 2>&1 \
    | tee "$LAUNCH_OUT" \
    | awk -v sf="$STATUS" '
        !launched && (/Launched application/ || /Waiting for .* to exit/) {
          launched = 1
          print "running" > sf
          close(sf)
        }
        { print; fflush() }
      ') || true
  if ! grep -q "Launched application" "$LAUNCH_OUT"; then
    cat "$LAUNCH_OUT" >> "$LOG"
    fail "$(diagnose_device_err "$LAUNCH_OUT" "Could not launch the app")"
  fi
fi

# The app's console ended: a crash on the simulator leaves a report on this Mac.
sleep 1
CRASH=$(find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name "$EXECUTABLE-*.ips" -newer "$MARK" 2> /dev/null | sort | tail -1)
if [ -n "$CRASH" ]; then
  status "crashed:$CRASH"
  printf '\n\033[1;31m💥 %s crashed\033[0m  %s\n' "$EXECUTABLE" "$CRASH"
  exit 1
fi
status exited
printf '\n\033[2m● The app exited\033[0m\n'
`
