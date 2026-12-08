// The record a background job keeps in .themesmith/jobs: written whole, so a reader never sees half of it, and
// tied to the process that runs the job, so a new process that got the same ID isn't taken for it.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRunning } from './exec.ts'

export function writeJsonAtomic(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`)
  renameSync(temp, path)
}

// null: there is no file. undefined: there is one, but it can't be read right now (a writer that isn't atomic is
// halfway through it), so read it again shortly.
export function readJsonSafe<T>(path: string): T | null | undefined {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

// When the process started, as the system reports it, or null where that can't be read.
export function processStamp(pid: number): string | null {
  if (process.platform === 'win32') return null
  if (process.platform === 'linux') {
    try {
      // Field 22, starttime; the command name before it is in parentheses and may hold spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
    } catch {
      return null
    }
  }
  const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })
  return ps.status === 0 ? ps.stdout.trim() || null : null
}

// The job's process is still the one that started it. A record without a stamp (an older one, or one a job wrote
// itself) goes by the process ID alone.
export function isJobAlive(pid: number, stamp?: string | null): boolean {
  if (!isRunning(pid)) return false
  if (!stamp) return true
  const now = processStamp(pid)
  return now === null || now === stamp
}
