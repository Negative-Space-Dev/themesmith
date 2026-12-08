// The steps every push shares, in GitHub and CLI mode: format, build, dev-mode check, theme checks.
// A script records each step and stops at the first failure, printing JSON that names it. Commands of the same
// kind (two builds, say) run at the same time.
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { sh } from './exec.ts'
import { findRoot, globMatch, loadProfile, ProfileError, type Command, type Profile } from './profile.ts'
import { readyCommands } from './submodules.ts'

export type Step = { step: string; ok: boolean; detail?: string }

// This skill's folder, wherever it is installed: profile commands write it as {skill}.
export const SKILL_DIR = resolve(import.meta.dir, '../..')

export const FORMATTABLE = /\.(liquid|json|js|ts|tsx|jsx|css|scss|md)$/

// cmd.exe takes command lines up to 8191 characters; a command naming files stays well under that, split into
// several commands run one after another when the list is long.
const MAX_COMMAND = 4000
// At most this many single-file formatter runs at once.
const RETRY_CONCURRENCY = 4

// How a formatter says it couldn't read a file (Prettier and its Liquid plugin), as opposed to failing to run.
const UNREADABLE = /SyntaxError|ParsingError|ParseError|Unexpected (?:token|closing tag)/

export class Run {
  readonly steps: Step[] = []
  constructor(readonly root: string) {}

  ok(step: string, detail?: string) {
    this.steps.push({ step, ok: true, detail })
  }

  finish(extra: Record<string, unknown> = {}): never {
    const ok = this.steps.every((s) => s.ok)
    console.log(JSON.stringify({ ok, ...extra, steps: this.steps }, null, 2))
    process.exit(ok ? 0 : 1)
  }

  fail(step: string, detail: string, extra: Record<string, unknown> = {}): never {
    this.steps.push({ step, ok: false, detail })
    this.finish(extra)
  }

  // Leaves out commands inside a submodule this person has no access to, recording a step for each.
  private async runnable(step: string, commands: Command[]): Promise<Command[]> {
    const ready = await readyCommands(this.root, commands)
    if (!ready.ok) this.fail(step, ready.message)
    for (const command of ready.skipped) this.ok(step, `skipped \`${command.run}\`: no access to the ${command.cwd} submodule, so the files already in the theme are used`)
    return ready.runnable
  }

  // Runs commands together and records a step for each, in order; stops at the first that failed. A command naming
  // `{files}` runs as many times as its file list needs to fit on one command line.
  async commands(step: string, commands: Command[], vars: (command: Command) => Record<string, string>, files?: (command: Command) => string[]) {
    const runnable = await this.runnable(step, commands)
    const results = await Promise.all(
      runnable.map(async (command) => {
        const all: Record<string, string> = { skill: shellQuote(SKILL_DIR), ...vars(command) }
        const runs = []
        for (const chunk of files ? chunks(command.run, all, files(command)) : [null]) {
          const r = await this.shell(command, chunk ? { ...all, files: chunk.join(' ') } : all)
          runs.push(r)
          if (!r.r.ok) break
        }
        return runs
      })
    )
    for (const { cmd, r } of results.flat()) {
      if (!r.ok) this.fail(step, `\`${cmd}\` failed:\n${r.out.split('\n').slice(-30).join('\n')}`)
      this.ok(step, cmd)
    }
  }

  // Formats the files. A file the formatter can't read (often HTML that was never well formed in an old theme) is
  // left as it is and named in the step, so it doesn't block the save; any other failure stops it.
  async format(profile: Profile, files: string[], fileArg: (command: Command, file: string) => string) {
    for (const command of await this.runnable('format', profile.format)) {
      const base = { skill: shellQuote(SKILL_DIR), store: profile.store }
      const vars = (list: string[]) => ({ ...base, files: list.map((f) => fileArg(command, f)).join(' ') })
      const args = new Map(files.map((f) => [fileArg(command, f), f]))
      for (const chunk of chunks(command.run, base, [...args.keys()]).map((c) => c.map((a) => args.get(a)!))) {
        const all = await this.shell(command, vars(chunk))
        if (all.r.ok) {
          this.ok('format', all.cmd)
          continue
        }
        const each = await mapLimit(chunk, RETRY_CONCURRENCY, async (f) => ({ f, ...(await this.shell(command, vars([f]))) }))
        const failed = each.filter((e) => !e.r.ok)
        const broken = failed.find((e) => !UNREADABLE.test(e.r.out))
        if (broken || failed.length === 0) {
          const shown = broken ?? all
          this.fail('format', `\`${shown.cmd}\` failed:\n${shown.r.out.split('\n').slice(-30).join('\n')}`)
        }
        this.ok('format', `${all.cmd}; left unformatted, because the formatter couldn't read them: ${failed.map((e) => e.f).join(', ')}`)
      }
    }
  }

  private async shell(command: Command, vars: Record<string, string>) {
    const cmd = fill(command.run, vars)
    return { cmd, r: await sh(cmd, { cwd: join(this.root, command.cwd) }) }
  }

  devModeLeftovers(profile: Profile): string[] {
    return profile.devModeMarkers
      .filter((m) => existsSync(join(this.root, m.file)) && readFileSync(join(this.root, m.file), 'utf8').includes(m.contains))
      .map((m) => `${m.file} still contains "${m.contains}"`)
  }

  // `changed` are root-relative paths. Files the build writes are neither formatted nor checked.
  async prepare(profile: Profile, changed: string[]) {
    const own = changed.filter((f) => !profile.generated.some((g) => globMatch(g, f)))
    const files = own.filter((f) => FORMATTABLE.test(f))
    // Forward slashes on Windows too, where tools accept them, so paths read the same everywhere. Only there: on Mac
    // and Linux a backslash can be part of a file's name.
    const fileArg = (command: Command, f: string) => {
      const path = relative(join(this.root, command.cwd), join(this.root, f))
      return shellQuote(sep === '\\' ? path.replace(/\\/g, '/') : path)
    }
    if (files.length > 0) await this.format(profile, files, fileArg)
    await this.commands('build', profile.build, () => ({ store: profile.store }))
    const leftovers = this.devModeLeftovers(profile)
    if (leftovers.length > 0) {
      this.fail('dev mode check', `The build left dev-mode files behind, so pushing would break the preview theme: ${leftovers.join('; ')}. Stop any running dev server and try again.`)
    }
    this.ok('dev mode check')
    await this.commands('checks', profile.checks, () => ({ store: profile.store }), (c) => files.map((f) => fileArg(c, f)))
  }
}

const fill = (run: string, vars: Record<string, string>) => run.replace(/\{(\w+)\}/g, (match, key) => vars[key] ?? match)

// `args` split into runs of `run` that each fit in MAX_COMMAND characters with `{files}` filled in, one argument at
// least per run. A command without `{files}` runs once.
function chunks(run: string, vars: Record<string, string>, args: string[]): string[][] {
  if (!run.includes('{files}') || args.length === 0) return [args]
  const out: string[][] = [[]]
  for (const a of args) {
    const current = out.at(-1)!
    if (current.length > 0 && fill(run, { ...vars, files: [...current, a].join(' ') }).length > MAX_COMMAND) out.push([a])
    else current.push(a)
  }
  return out
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

// The theme's folder and profile. A missing or broken profile goes to `failed` instead of a stack trace.
export function locateTheme(failed: (message: string) => never): { root: string; profile: Profile } {
  try {
    const root = findRoot()
    return { root, profile: loadProfile(root) }
  } catch (error) {
    if (error instanceof ProfileError) failed(error.message)
    throw error
  }
}

// The same, failing as a script's `profile` step.
export const locateOrFail = () => locateTheme((message) => new Run(process.cwd()).fail('profile', message))

// A path as one argument to the system shell (see exec.ts). cmd.exe on Windows takes backslashes as they are, and a
// Windows path can't hold a double quote.
export function shellQuote(path: string): string {
  if (process.platform === 'win32') return `"${path}"`
  return `"${path.replace(/(["\\$`])/g, '\\$1')}"`
}

export function arg(name: string): string | null {
  const i = process.argv.indexOf(name)
  return i === -1 ? null : (process.argv[i + 1] ?? null)
}
