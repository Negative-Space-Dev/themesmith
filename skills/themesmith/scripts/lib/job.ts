// The record a background job keeps in .themesmith/jobs: written whole, so a reader never sees half of it, and
// tied to the process that runs the job, so a new process that got the same ID isn't taken for it.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isRunning, processStart } from './exec.ts'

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

export const processStamp = processStart
export const isJobAlive = isRunning
