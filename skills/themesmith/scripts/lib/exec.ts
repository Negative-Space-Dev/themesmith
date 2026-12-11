// Runs commands without blocking, so independent work (checks, installs, builds) can run at the same time.
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

// `stopped` says why a command was killed: it made no progress for `stallTimeout` ms, or ran past `timeout` ms.
export type ExecResult = { ok: boolean; code: number | null; stdout: string; stderr: string; out: string; stopped?: 'stalled' | 'timeout' }
// `log` gets the command's stderr as it arrives, each line cut to LOG_LINE characters. `progress` names what a
// stderr line reports; a line that only repeats the previous one's report isn't progress (the Shopify CLI
// reprints "Uploading files to remote theme [97%]" every second while an upload is stuck).
export type ExecOptions = {
  cwd?: string
  env?: Record<string, string | undefined>
  timeout?: number
  stallTimeout?: number
  log?: string
  progress?: (line: string) => string
}

const LOG_LINE = 500

const windows = process.platform === 'win32'

// A command line run by the system shell, as profile commands are written. On Windows the whole line goes to
// cmd.exe in one pair of quotes, passed as is (see `verbatim`): Bun would otherwise escape the quotes inside it as
// \", which cmd.exe doesn't understand, breaking any command with a quoted argument. Node's `shell: true` does
// the same.
export function shellArgs(command: string): string[] {
  return windows ? ['cmd.exe', '/d', '/s', '/c', `"${command}"`] : ['sh', '-c', command]
}

const verbatim = (cmd: string[]) => windows && cmd[0] === 'cmd.exe'

// Bun's own folder goes last on PATH, so a command that runs `bun` finds the Bun running this script even before
// Bun's installer has added it to the shell's PATH, without changing which of its other programs a command picks.
// Windows names the variable `Path`, case-insensitively, so every spelling of it becomes one.
function withBunOnPath(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env }
  const keys = Object.keys(out).filter((k) => (windows ? k.toUpperCase() === 'PATH' : k === 'PATH'))
  const path = keys.map((k) => out[k]).filter(Boolean).at(-1) ?? ''
  for (const k of keys) delete out[k]
  const bunDir = dirname(process.execPath)
  const dirs = path.split(delimiter).filter(Boolean)
  out[keys[0] ?? 'PATH'] = dirs.includes(bunDir) ? path : [...dirs, bunDir].join(delimiter)
  return out
}

const childEnv = (extra?: Record<string, string | undefined>) => withBunOnPath({ ...process.env, ...extra })

// A program's path, looked up in Bun's own folder and then on PATH. Themesmith puts the GitHub CLI it downloads in
// Bun's folder, which Bun's installer puts first on the shell's PATH, but only once a new terminal opens. First
// here too, so a newer download wins over an older copy elsewhere, as it does in the shell.
export const findProgram = (name: string): string | null => Bun.which(name, { PATH: dirname(process.execPath) }) ?? Bun.which(name)

// Stops a command and every process it started. A command with a time limit runs in a process group of its own on
// Mac and Linux, so the group goes at once; on Windows, taskkill follows the process tree.
function killTree(proc: { pid: number; kill: (signal?: number | NodeJS.Signals) => void }) {
  if (windows) Bun.spawnSync(['taskkill', '/pid', String(proc.pid), '/t', '/f'], { stdout: 'ignore', stderr: 'ignore' })
  else {
    try {
      process.kill(-proc.pid, 'SIGKILL')
      return
    } catch {}
  }
  proc.kill('SIGKILL')
}

// After a command is stopped, a process it started that escaped the kill can still hold its output open; its output
// stops being awaited this long after the command ended.
const DRAIN_GRACE = 1_000

export async function exec(cmd: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const log = options.log ? openLog(options.log) : null
  const limited = Boolean(options.stallTimeout || options.timeout)
  let proc
  try {
    proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: childEnv(options.env),
      windowsVerbatimArguments: verbatim(cmd),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      detached: limited && !windows,
    })
  } catch (error) {
    // The program doesn't exist.
    const message = (error as Error).message
    log?.close()
    return { ok: false, code: null, stdout: '', stderr: message, out: message }
  }
  const started = Date.now()
  let heard = started
  let stopped: ExecResult['stopped']
  let onKilled = () => {}
  const killed = new Promise<void>((resolve) => (onKilled = resolve))
  const watch =
    limited &&
    setInterval(() => {
      const now = Date.now()
      if (options.stallTimeout && now - heard >= options.stallTimeout) stopped = 'stalled'
      else if (options.timeout && now - started >= options.timeout) stopped = 'timeout'
      if (!stopped) return
      clearInterval(watch as Timer)
      killTree(proc)
      onKilled()
    }, Math.min(1_000, options.stallTimeout ?? 1_000, options.timeout ?? 1_000))
  const report = options.progress ?? ((line: string) => line)
  let lastReport: string | undefined
  let partial = ''
  const onStderr = (text: string) => {
    log?.write(text)
    const lines = (partial + text).split('\n')
    partial = lines.pop()!
    for (const line of lines) {
      const now = report(line)
      if (now !== lastReport) heard = Date.now()
      lastReport = now
    }
  }
  const read = (stream: ReadableStream<Uint8Array>, onText: (text: string) => void) => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const done = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          const part = decoder.decode(value, { stream: true })
          text += part
          onText(part)
        }
      } catch {
        // Cancelled after the command was stopped.
      }
      return text + decoder.decode()
    })()
    return { done, cancel: () => reader.cancel().catch(() => {}) }
  }
  const out = read(proc.stdout, () => (heard = Date.now()))
  const err = read(proc.stderr, onStderr)
  try {
    const code = await proc.exited
    const drained = Promise.all([out.done, err.done])
    await Promise.race([drained, killed.then(() => Bun.sleep(DRAIN_GRACE))])
    await Promise.all([out.cancel(), err.cancel()])
    const [stdout, stderr] = await drained
    return { ok: code === 0 && !stopped, code, stdout, stderr, out: `${stdout}${stderr}`.trim(), ...(stopped ? { stopped } : {}) }
  } finally {
    if (watch) clearInterval(watch)
    log?.close()
  }
}

// Writes whole lines, each cut short, so a verbose command's log stays small enough to keep. The log is only
// evidence: if it can't be opened or written (a full disk), the command runs on without it.
function openLog(path: string): { write: (text: string) => void; close: () => void } | null {
  let fd: number | null
  try {
    mkdirSync(dirname(path), { recursive: true })
    fd = openSync(path, 'w')
  } catch {
    return null
  }
  let partial = ''
  const shut = () => {
    const open = fd
    fd = null
    try {
      if (open !== null) closeSync(open)
    } catch {
      // A close can report a deferred write error; the log just ends there.
    }
  }
  const line = (l: string) => {
    if (fd === null) return
    try {
      writeSync(fd, `${l.length > LOG_LINE ? `${l.slice(0, LOG_LINE)}…` : l}\n`)
    } catch {
      shut()
    }
  }
  return {
    write: (text) => {
      const lines = (partial + text).split('\n')
      partial = lines.pop()!
      lines.forEach(line)
    },
    close: () => {
      if (partial) line(partial)
      shut()
    },
  }
}

export function sh(command: string, options: ExecOptions = {}): Promise<ExecResult> {
  return exec(shellArgs(command), options)
}

// Starts a command that keeps running after this script exits (a preview server, a sign-in waiting for the
// person). Its output goes to `log`. Returns its process ID, which is also its process group on Mac and Linux.
export function startDetached(cmd: string[], options: { cwd: string; log: string; env?: Record<string, string | undefined> }): number {
  mkdirSync(dirname(options.log), { recursive: true })
  const fd = openSync(options.log, 'a')
  // cmd.exe started detached on Windows writes nothing to its log, so a detached Bun starts it instead (detach.ts).
  const line = verbatim(cmd) ? [process.execPath, join(import.meta.dir, 'detach.ts'), ...cmd] : cmd
  const proc = Bun.spawn(line, {
    cwd: options.cwd,
    env: childEnv(options.env),
    stdin: 'ignore',
    stdout: fd,
    stderr: fd,
    detached: true,
  })
  proc.unref()
  closeSync(fd)
  return proc.pid
}

// When a process started, as the system reports it, or null where that can't be read. A process ID is reused once
// its process ends, so a recorded ID only still names the same process while this matches too.
export function processStart(pid: number): string | null {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // Fields after the name, which is in parentheses and can hold spaces; the start time is field 22.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
    }
    const r = Bun.spawnSync(
      windows ? ['powershell', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`] : ['ps', '-o', 'lstart=', '-p', String(pid)],
      { stdout: 'pipe', stderr: 'ignore' }
    )
    const out = r.stdout.toString().trim()
    return r.exitCode === 0 && out ? out : null
  } catch {
    return null
  }
}

// With `started` (from processStart), only while the ID still names that same process.
export function isRunning(pid: number, started?: string | null): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (!started) return true
  const now = processStart(pid)
  return now === null || now === started
}

// Stops a detached command and everything it started, unless its ID now names another process.
export function stopDetached(pid: number, started?: string | null) {
  if (!isRunning(pid, started)) return
  if (windows) {
    Bun.spawnSync(['taskkill', '/pid', String(pid), '/t', '/f'])
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
}
