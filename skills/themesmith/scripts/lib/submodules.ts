import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, posix } from 'node:path'
import { exec, findProgram } from './exec.ts'
import { globMatch, type Command } from './profile.ts'

type Download = { ok: true } | { ok: false; message: string }
export type ReadyCommands = { ok: true; runnable: Command[]; skipped: string[]; outputs: string[] } | { ok: false; message: string }

const isEmpty = (path: string) => !existsSync(path) || readdirSync(path).length === 0

function missingSubmodules(root: string): string[] {
  const listed = spawnSync('git', ['config', '-z', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { cwd: root, encoding: 'utf8' })
  if (listed.status !== 0) return []
  const paths = listed.stdout.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\n') + 1))
  return paths.filter((path) => isEmpty(join(root, path)))
}

async function download(root: string, path: string): Promise<Download> {
  // Never stop to ask for a password: nobody sees the question.
  const ssh = process.env.GIT_SSH_COMMAND ?? (spawnSync('git', ['config', 'core.sshCommand'], { cwd: root, encoding: 'utf8' }).stdout.trim() || 'ssh')
  const env = { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: `${ssh} -o BatchMode=yes` }
  const attempt = (config: string[], extraEnv?: Record<string, string>) =>
    exec(['git', ...config, 'submodule', 'update', '--init', '--', path], { cwd: root, env: { ...env, ...extraEnv }, timeout: 300_000 })

  const first = await attempt([])
  if (first.ok) return { ok: true }
  const viaHttps = /github\.com[:/]/.test(first.out)
    ? await attempt(
        [
          '-c', 'url.https://github.com/.insteadOf=git@github.com:',
          '-c', 'url.https://github.com/.insteadOf=ssh://git@github.com/',
          '-c', 'credential.helper=',
          '-c', 'credential.https://github.com.helper=',
          '-c', 'credential.helper=!"$THEMESMITH_GH" auth git-credential',
        ],
        { THEMESMITH_GH: (findProgram('gh') ?? 'gh').replaceAll('\\', '/') }
      )
    : null
  if (viaHttps?.ok) return { ok: true }

  await exec(['git', 'submodule', 'deinit', '-f', '--', path], { cwd: root })
  const out = [first.out, viaHttps?.out].filter(Boolean).join('\n')
  return { ok: false, message: `Could not download the ${path} submodule:\n${out.split('\n').slice(-15).join('\n')}` }
}

export function missingOutput(root: string, files: string[]): string | undefined {
  const missing = files.find((file) => !statSync(join(root, file), { throwIfNoEntry: false })?.isFile())
  if (missing) return `Required build output ${missing} is missing. Restore it or rebuild the submodule before continuing.`
}

// One try per script run, shared by every command inside the submodule.
const downloads = new Map<string, Promise<Download>>()

export async function readyCommands(root: string, commands: Command[], optional: Record<string, string[]>): Promise<ReadyCommands> {
  const missing = missingSubmodules(root)
  const runnable: Command[] = []
  const skipped: string[] = []
  const outputs: string[] = []
  let committed: string[] | undefined
  for (const command of commands) {
    // Windows only: elsewhere a backslash can be part of a folder's name.
    const cwd = posix.normalize(process.platform === 'win32' ? command.cwd.replace(/\\/g, '/') : command.cwd).replace(/\/$/, '')
    const path = missing.find((p) => cwd === p || cwd.startsWith(`${p}/`))
    if (path === undefined) {
      runnable.push(command)
    } else if (Object.hasOwn(optional, path)) {
      // HEAD includes files staged for deletion. The index would silently drop them from the check.
      if (!committed) {
        const tree = await exec(['git', 'ls-tree', '-r', '-z', '--name-only', 'HEAD'], { cwd: root })
        if (!tree.ok) return { ok: false, message: `Could not check committed outputs for ${path}: ${tree.out}` }
        committed = tree.stdout.split('\0').filter(Boolean)
      }
      for (const pattern of optional[path]) {
        const matches = committed.filter((file) => globMatch(pattern, file))
        if (!matches.length) return { ok: false, message: `Cannot skip ${path}: no committed file matches "${pattern}". Check the profile or commit the build outputs.` }
        outputs.push(...matches)
      }
      skipped.push(`Skipped \`${command.run}\` because the optional ${path} submodule is absent. Using committed files.`)
    } else {
      const key = join(root, path)
      if (!downloads.has(key)) downloads.set(key, download(root, path))
      const result = await downloads.get(key)!
      if (!result.ok) return result
      runnable.push(command)
    }
  }
  const problem = missingOutput(root, outputs)
  if (problem) return { ok: false, message: problem }
  return { ok: true, runnable, skipped, outputs }
}
