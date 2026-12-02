// Runs commands without blocking, so independent work (checks, installs, builds) can run at the same time.
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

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

export async function exec(cmd: string[], options: ExecOptions = {}): Promise<ExecResult> {
  const log = options.log ? openLog(options.log) : null
  let proc
  try {
    proc = Bun.spawn(cmd, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : undefined,
      windowsVerbatimArguments: verbatim(cmd),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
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
  const watch = (options.stallTimeout || options.timeout) && setInterval(() => {
    const now = Date.now()
    if (options.stallTimeout && now - heard >= options.stallTimeout) stopped = 'stalled'
    else if (options.timeout && now - started >= options.timeout) stopped = 'timeout'
    if (stopped) proc.kill('SIGKILL')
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
  const read = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void) => {
    const decoder = new TextDecoder()
    let text = ''
    for await (const chunk of stream) {
      const part = decoder.decode(chunk, { stream: true })
      text += part
      onText(part)
    }
    return text + decoder.decode()
  }
  try {
    const [stdout, stderr, code] = await Promise.all([read(proc.stdout, () => (heard = Date.now())), read(proc.stderr, onStderr), proc.exited])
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
    env: options.env ? { ...process.env, ...options.env } : undefined,
    stdin: 'ignore',
    stdout: fd,
    stderr: fd,
    detached: true,
  })
  proc.unref()
  closeSync(fd)
  return proc.pid
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Stops a detached command and everything it started.
export function stopDetached(pid: number) {
  if (!isRunning(pid)) return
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
