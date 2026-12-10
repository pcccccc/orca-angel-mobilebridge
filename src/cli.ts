// The `mobilebridge` command for agents and scripts. It talks to the worker through files in a private
// folder: it drops a request, the worker (which looks every second) answers with a file of shell
// assignments the command sources, and writes another one when the run ends.
import { lstat, mkdir, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

async function canonicalRoot(dir: string): Promise<string> {
  return realpath(dir).catch(() => resolve(dir))
}

async function isManagedCliSymlink(
  linkPath: string,
  allowedWorkDir: string
): Promise<{ exists: boolean; isSymlink: boolean; owned: boolean; target?: string }> {
  const st = await lstat(linkPath).catch(() => null)
  if (!st) return { exists: false, isSymlink: false, owned: false }
  if (!st.isSymbolicLink()) return { exists: true, isSymlink: false, owned: false }
  const rawTarget = await readlink(linkPath)
  const resolvedTarget = resolve(dirname(linkPath), rawTarget)
  const canonicalTarget = await realpath(resolvedTarget).catch(async () => {
    const parent = await canonicalRoot(dirname(resolvedTarget))
    return join(parent, basename(resolvedTarget))
  })
  const allowedDirs = [
    await canonicalRoot(allowedWorkDir),
    join(await canonicalRoot(tmpdir()), 'orca-angel-mobilebridge')
  ]
  const owned =
    basename(resolvedTarget) === 'mobilebridge' &&
    allowedDirs.some((root) => canonicalTarget === join(root, 'mobilebridge'))
  return { exists: true, isSymlink: true, owned, target: rawTarget }
}

/** Opt-in installation of `~/.local/bin/mobilebridge` pointing to Angel MobileBridge's CLI shim.
 *  Never overwrites regular files or symlinks pointing outside Angel MobileBridge's work directory. */
export async function installCliSymlink(
  cliPath: string,
  allowedWorkDir: string,
  localBinDir = join(homedir(), '.local', 'bin')
): Promise<string> {
  await mkdir(localBinDir, { recursive: true })
  const linkPath = join(localBinDir, 'mobilebridge')
  const state = await isManagedCliSymlink(linkPath, allowedWorkDir)
  if (state.exists) {
    if (!state.isSymlink) {
      throw new Error(`${linkPath} already exists and is not a symlink; refusing to overwrite`)
    }
    if (!state.owned) {
      throw new Error(
        `${linkPath} points to ${state.target ?? 'another target'} outside Angel MobileBridge; refusing to overwrite`
      )
    }
    await rm(linkPath, { force: true })
  }
  await symlink(cliPath, linkPath)
  return `Installed CLI symlink: ${linkPath} → ${cliPath}`
}

/** Removes `~/.local/bin/mobilebridge` only if it is a symlink managed by Angel MobileBridge. */
export async function removeCliSymlink(
  allowedWorkDir: string,
  localBinDir = join(homedir(), '.local', 'bin')
): Promise<string> {
  const linkPath = join(localBinDir, 'mobilebridge')
  const state = await isManagedCliSymlink(linkPath, allowedWorkDir)
  if (!state.exists) {
    return `No CLI symlink found at ${linkPath}.`
  }
  if (!state.isSymlink || !state.owned) {
    throw new Error(`${linkPath} is not managed by Angel MobileBridge; refusing to remove`)
  }
  await rm(linkPath, { force: true })
  return `Removed CLI symlink: ${linkPath}`
}

/** The request a `mobilebridge` invocation leaves: one `key<TAB>value` per line. */
export type CliRequest = {
  cmd: 'run' | 'stop' | 'status' | 'devices' | 'bridge' | 'reload' | 'restart'
  cwd?: string
  device?: string // present (maybe empty) with --device
  simulator?: string // present (maybe empty) with --simulator
  scheme?: string
  configuration?: string
  platform?: 'ios' | 'android' | 'flutter'
  bridgeAction?: 'status' | 'enable' | 'disable'
  token?: string
  port?: string
  bind?: string
  showToken?: string
}

export function parseRequest(text: string): CliRequest | null {
  const fields: Record<string, string> = {}
  for (const line of text.split('\n')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    if (tab <= 0) return null
    const key = line.slice(0, tab)
    if (key in fields) return null
    fields[key] = line.slice(tab + 1)
  }
  const cmd = fields.cmd
  if (
    cmd !== 'run' &&
    cmd !== 'stop' &&
    cmd !== 'status' &&
    cmd !== 'devices' &&
    cmd !== 'bridge' &&
    cmd !== 'reload' &&
    cmd !== 'restart'
  ) {
    return null
  }
  const request: CliRequest = { cmd }
  for (const key of ['cwd', 'device', 'simulator', 'scheme', 'configuration', 'token', 'port', 'bind', 'showToken'] as const) {
    if (key in fields) request[key] = fields[key]
  }
  if (fields.platform === 'ios' || fields.platform === 'android' || fields.platform === 'flutter') {
    request.platform = fields.platform
  }
  if (fields.bridgeAction === 'status' || fields.bridgeAction === 'enable' || fields.bridgeAction === 'disable') {
    request.bridgeAction = fields.bridgeAction
  }
  return request
}

/**
 * The command itself, written by the worker next to its requests folder (`REQ_DIR` is set in the
 * line the worker puts first). Plain bash so any agent can run it; no `${` (TypeScript template).
 */
export const CLI_SCRIPT = String.raw`
usage() {
  cat << 'USAGE'
Usage: mobilebridge <command> [options]

Builds and runs the iOS, tvOS, Android or Flutter app of the Orca worktree you are in, through Angel MobileBridge:
the run shows up in Orca's panel and status bar, and this command reports how it went.

Commands:
  run        Build, install and launch. Exits once the app is running (or the run failed).
  status     The worktree's current run.
  stop       Stop the worktree's run: the build, or the app it launched.
  reload     Trigger Flutter Hot Reload on the worktree's running Flutter debug app.
  restart    Trigger Flutter Hot Restart on the worktree's running Flutter debug app.
  devices    List the simulators, emulators and phones you can run on.
  bridge     Manage this host's Remote Bridge Server (status | enable | disable).

Options for run:
  --ios, --android, --flutter
                         Which app, when the worktree has multiple (default: the one chosen in Orca).
  --device [NAME]        On a phone: the first connected one, or the one whose name has NAME.
  --simulator [NAME]     On a simulator (iOS/tvOS) or emulator (Android): a running one, or the one
                         whose name has NAME.
  --scheme NAME          iOS/tvOS: Xcode scheme. Android: app module (:app). Flutter: entry (lib/main.dart).
  --configuration NAME   iOS/tvOS: Debug/Release. Android: variant (debug). Flutter: debug/profile/release or flavor:mode.
  --follow               Print the build output as it goes (default: one line per step).
  --no-wait              Start the run and exit at once.
  What you pass becomes the worktree's choice in Orca's panel as well.

Options for bridge:
  mobilebridge bridge status [--show-token]
  mobilebridge bridge enable [--token TOKEN] [--port PORT] [--bind ADDR]
  mobilebridge bridge disable

Exit codes: 0 the app is running (or ran and exited), 1 the build or launch failed,
2 the app crashed, 3 Angel MobileBridge is not reachable (is Orca open?), 4 bad usage, 130 stopped.
USAGE
}

say() { printf '%s\n' "$*"; }
die() {
  printf 'mobilebridge: %s\n' "$1" >&2
  if [ $# -ge 2 ]; then exit "$2"; fi
  exit 4
}

alive() {
  [ -f "$REQ_DIR/.alive" ] || return 1
  local mtime
  mtime=$(stat -f %m "$REQ_DIR/.alive" 2> /dev/null || stat -c %Y "$REQ_DIR/.alive" 2> /dev/null || printf 0)
  local age=$(( $(date +%s) - mtime ))
  [ "$age" -lt 6 ]
}

# Leaves the request and sources the worker's answer (res-ID.sh) into this shell.
ask() {
  alive || die "Angel MobileBridge is not running. Open Orca (the plugin must be enabled) and try again." 3
  ID="$(date +%s)-$$-$RANDOM"
  local tmp="$REQ_DIR/.req-$ID"
  {
    printf 'cmd\t%s\n' "$CMD"
    printf 'cwd\t%s\n' "$PWD"
    if [ "$HAS_DEVICE" = 1 ]; then printf 'device\t%s\n' "$DEVICE"; fi
    if [ "$HAS_SIM" = 1 ]; then printf 'simulator\t%s\n' "$SIM"; fi
    if [ -n "$SCHEME_ARG" ]; then printf 'scheme\t%s\n' "$SCHEME_ARG"; fi
    if [ -n "$CONFIG_ARG" ]; then printf 'configuration\t%s\n' "$CONFIG_ARG"; fi
    if [ -n "$PLATFORM" ]; then printf 'platform\t%s\n' "$PLATFORM"; fi
    if [ -n "$BRIDGE_ACTION" ]; then printf 'bridgeAction\t%s\n' "$BRIDGE_ACTION"; fi
    if [ -n "$BRIDGE_TOKEN" ]; then printf 'token\t%s\n' "$BRIDGE_TOKEN"; fi
    if [ -n "$BRIDGE_PORT" ]; then printf 'port\t%s\n' "$BRIDGE_PORT"; fi
    if [ -n "$BRIDGE_BIND" ]; then printf 'bind\t%s\n' "$BRIDGE_BIND"; fi
    if [ "$SHOW_TOKEN" = 1 ]; then printf 'showToken\t1\n'; fi
  } > "$tmp"
  mv "$tmp" "$REQ_DIR/req-$ID.txt"
  local i=0
  while [ ! -f "$REQ_DIR/res-$ID.sh" ]; do
    i=$((i + 1))
    [ "$i" -gt 600 ] && die "Angel MobileBridge did not answer." 3
    sleep 0.1
  done
  . "$REQ_DIR/res-$ID.sh"
  rm -f "$REQ_DIR/res-$ID.sh"
  [ "$OK" = 1 ] || die "$ERROR" 1
}

[ $# -ge 1 ] || { usage; exit 4; }
CMD="$1"
shift
case "$CMD" in
  run | status | stop | reload | restart | devices | bridge) ;;
  -h | --help | help) usage; exit 0 ;;
  *) usage >&2; exit 4 ;;
esac

HAS_DEVICE=0; DEVICE=""; HAS_SIM=0; SIM=""; SCHEME_ARG=""; CONFIG_ARG=""; PLATFORM=""; FOLLOW=0; WAIT=1
BRIDGE_ACTION=""; BRIDGE_TOKEN=""; BRIDGE_PORT=""; BRIDGE_BIND=""; SHOW_TOKEN=0

if [ "$CMD" = "bridge" ]; then
  if [ $# -eq 0 ]; then
    BRIDGE_ACTION="status"
  else
    case "$1" in
      status | enable | disable) BRIDGE_ACTION="$1"; shift ;;
      -h | --help) usage; exit 0 ;;
      *) die "unknown bridge action $1 (use status, enable, or disable)" ;;
    esac
  fi
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --device)
      HAS_DEVICE=1
      if [ $# -ge 2 ] && [ "$(printf '%s' "$2" | cut -c1-2)" != "--" ]; then DEVICE="$2"; shift; fi ;;
    --simulator)
      HAS_SIM=1
      if [ $# -ge 2 ] && [ "$(printf '%s' "$2" | cut -c1-2)" != "--" ]; then SIM="$2"; shift; fi ;;
    --scheme) [ $# -ge 2 ] || die "--scheme needs a name"; SCHEME_ARG="$2"; shift ;;
    --configuration) [ $# -ge 2 ] || die "--configuration needs a name"; CONFIG_ARG="$2"; shift ;;
    --ios) PLATFORM=ios ;;
    --android) PLATFORM=android ;;
    --flutter) PLATFORM=flutter ;;
    --follow) FOLLOW=1 ;;
    --no-wait) WAIT=0 ;;
    --token) [ $# -ge 2 ] || die "--token needs a value"; BRIDGE_TOKEN="$2"; shift ;;
    --port) [ $# -ge 2 ] || die "--port needs a port number"; BRIDGE_PORT="$2"; shift ;;
    --bind) [ $# -ge 2 ] || die "--bind needs an address"; BRIDGE_BIND="$2"; shift ;;
    --show-token) SHOW_TOKEN=1 ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option $1 (see mobilebridge --help)" ;;
  esac
  shift
done
[ "$HAS_DEVICE" = 1 ] && [ "$HAS_SIM" = 1 ] && die "choose --device or --simulator, not both"

ask

case "$CMD" in
  devices) say "$DEVICES"; exit 0 ;;
  stop | reload | restart) say "$MESSAGE"; exit 0 ;;
  bridge) say "$MESSAGE"; exit 0 ;;
  status)
    say "$WORKSPACE: $PHASE_LABEL"
    [ -n "$DETAIL" ] && say "$DETAIL"
    exit 0 ;;
esac

say "▸ $SCHEME ($CONFIGURATION) → $DESTINATION  [$WORKSPACE]"
say "  Follow it in Orca's Angel MobileBridge panel; build log: $LOG_FILE"
[ "$WAIT" = 1 ] || exit 0

TAIL_PID=""
if [ "$FOLLOW" = 1 ]; then
  tail -n +1 -f "$OUT_FILE" &
  TAIL_PID=$!
fi
finish() {
  [ -n "$TAIL_PID" ] && kill "$TAIL_PID" 2> /dev/null
  exit "$1"
}
trap 'say ""; say "Detached: the run goes on in Orca (mobilebridge stop ends it)."; finish 130' INT

LAST=""
GONE=0
while [ ! -f "$REQ_DIR/done-$ID.sh" ]; do
  if [ "$FOLLOW" = 0 ]; then
    NOW="$(cut -d: -f1 "$STATUS_FILE" 2> /dev/null)"
    if [ -n "$NOW" ] && [ "$NOW" != "$LAST" ]; then
      case "$NOW" in preparing | building | installing | launching) say "  · $NOW" ;; esac
      LAST="$NOW"
    fi
  fi
  if alive; then GONE=0; else GONE=$((GONE + 1)); fi
  [ "$GONE" -gt 40 ] && { say "mobilebridge: Angel MobileBridge stopped answering (Orca closed?)." >&2; finish 3; }
  sleep 0.5
done
. "$REQ_DIR/done-$ID.sh"
rm -f "$REQ_DIR/done-$ID.sh"
[ -n "$TAIL_PID" ] && { sleep 0.5; kill "$TAIL_PID" 2> /dev/null; }

case "$PHASE" in
  running) say "✓ $SCHEME is running on $DESTINATION"; finish 0 ;;
  exited) say "✓ $SCHEME ran on $DESTINATION and exited"; finish 0 ;;
  failed)
    say "✗ $MESSAGE"
    [ -n "$ERRORS" ] && say "$ERRORS"
    say "Full build log: $LOG_FILE"
    finish 1 ;;
  crashed)
    say "✗ $SCHEME crashed: $CRASH_TITLE"
    [ -n "$CRASH_PATH" ] && say "Crash report: $CRASH_PATH"
    finish 2 ;;
  *)
    if [ -n "$MESSAGE" ]; then say "■ Stopped: $MESSAGE"; else say "■ Stopped"; fi
    finish 130 ;;
esac
`
