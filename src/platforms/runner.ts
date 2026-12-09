// What every platform's run shares: the work folder, starting a runner script apart from any
// terminal, following its output, and stopping it.
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { chmod, lstat, mkdir, open, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellQuote } from '../exec'

/** Where Angel MobileBridge keeps its runner script and status files (per-user, 0o700). */
export async function workDir(): Promise<string> {
  // Tests point it elsewhere (ANGEL_MOBILEBRIDGE_WORKDIR) so they never touch real runs' files.
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user'
  const dir = process.env.ANGEL_MOBILEBRIDGE_WORKDIR || join(tmpdir(), `orca-angel-mobilebridge-${uid}`)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const st = await lstat(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Unsafe work directory: ${dir}`)
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`Work directory is not owned by current user: ${dir}`)
  }
  await chmod(dir, 0o700)
  return dir
}

/** Writes a runner script into the work folder; answers its path. */
export async function writeScript(name: string, body: string): Promise<string> {
  const script = join(await workDir(), name)
  await writeFile(script, body, 'utf8')
  await chmod(script, 0o755)
  return script
}

/**
 * Starts a runner script as its own process group, apart from any terminal: opening, closing or
 * interrupting a terminal never stops a build. Its output goes to `outFile`, which an Orca
 * terminal follows (`followCommand`). Answers the group's pid for `stopProcessGroup`.
 */
export function spawnRunner(script: string, args: string[], cwd: string, outFile: string): number {
  const out = openSync(outFile, 'w')
  try {
    // Tests swap the runner for a stand-in (ANGEL_MOBILEBRIDGE_RUNNER) instead of running xcodebuild.
    const runner = process.env.ANGEL_MOBILEBRIDGE_RUNNER || script
    // A login shell gives the runner the person's PATH (orca, xcbeautify) as a terminal would.
    const loginShell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash'
    const child = spawn(loginShell, ['-lc', 'exec /bin/bash "$@"', 'angel-mobilebridge', runner, ...args], {
      cwd,
      detached: true,
      stdio: ['ignore', out, out],
      // Orca's own CLI in PATH lets the runner open the emulator pane.
      env: { ...process.env, TERM: 'xterm-256color' }
    })
    child.unref()
    if (!child.pid) throw new Error('Could not start the build')
    return child.pid
  } finally {
    closeSync(out)
  }
}

/** Follows a run's output from its first line, and returns once the runner exits, so the terminal
 *  goes back to its prompt (idle for Orca) instead of looking busy forever. */
const FOLLOW_SCRIPT = `#!/bin/bash
# Angel MobileBridge: shows a run's output until the run ends. Written by the plugin.
tail -n +1 -f "$1" &
T=$!
while kill -0 "$2" 2> /dev/null; do sleep 1; done
sleep 1
kill "$T" 2> /dev/null
wait "$T" 2> /dev/null
exit 0
`

/** The command an Orca terminal runs to show a run's output live while the run lasts. */
export async function followCommand(outFile: string, pid: number): Promise<string> {
  const script = join(await workDir(), 'follow.sh')
  await writeFile(script, FOLLOW_SCRIPT, 'utf8')
  await chmod(script, 0o755)
  return `${shellQuote(script)} ${shellQuote(outFile)} ${pid}`
}

/** Stops a run started by `startRun`: the runner and everything it started (xcodebuild,
 *  simctl, devicectl). The runner's trap marks the run `stopped`. */
export function stopProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
}

/** Reads at most the last `maxBytes` of a file without loading large logs into memory. */
export async function readFileTail(path: string, maxBytes = 24_576): Promise<string> {
  const fh = await open(path, 'r')
  try {
    const info = await fh.stat()
    const size = info.size
    if (size <= 0) return ''
    const len = Math.min(size, maxBytes)
    const buf = Buffer.allocUnsafe(len)
    const { bytesRead } = await fh.read(buf, 0, len, size - len)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    // When reading mid-file, drop the potentially truncated first line.
    if (size > len) {
      const nl = text.indexOf('\n')
      return nl >= 0 ? text.slice(nl + 1) : text
    }
    return text
  } finally {
    await fh.close()
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
