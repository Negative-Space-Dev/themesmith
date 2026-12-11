// Checks and sets up everything theme work needs, on this computer and in this theme. Every check runs at the
// same time, and so do installs that don't share a package manager.
//
//   bun doctor.ts          check only; changes nothing. Prints `chart` to show the person, and when the theme
//                          isn't set up yet, the profile setup would write (`confirm`) for them to check
//   bun doctor.ts --fix [--store <x>.myshopify.com] [--mode github|cli] [--protected a,b] [--format-dir <folder>]
//                       [--skip tool,tool] [--git-name "<name>"] [--git-email <email>]
//                          installs and updates the tools the person agreed to (all but --skip), sets up the
//                          theme, then starts the sign-ins and a full Theme Check in the background. Prints the
//                          sign-in links for the person.
//   bun doctor.ts --wait   waits for the sign-ins and the full Theme Check, then checks everything again
//   bun doctor.ts --update        updates themesmith on this computer to the newest version (see `update`)
//   bun doctor.ts --skip-update   stops offering the newest version
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { suggestProfile, type SuggestedProfile } from './lib/detect.ts'
import { exec, findProgram, startDetached } from './lib/exec.ts'
import { githubHost, onGitHub, repoNameOf } from './lib/git.ts'
import { isJobAlive, processStamp, readJsonSafe, writeJsonAtomic } from './lib/job.ts'
import { findRoot, globMatch, loadProfile, normalizeStore, parseProfile, PROFILE_PATH, ProfileError, type Profile } from './lib/profile.ts'
import { arg } from './lib/run.ts'
import { describeError, runShopifyJsonAsync } from './lib/shopify.ts'
import { checkTools, installChart, installTools, platform, toolChart, type ToolName, type ToolStatus } from './lib/tools.ts'
import { checkForUpdate, currentVersion, skipUpdate, update } from './lib/version.ts'

// One thing about this theme or the person's accounts. `needs` says who fixes it: setup, a sign-in, or the person.
type Item = { name: string; label: string; status: 'ok' | 'missing'; detail?: string; needs: 'setup' | 'sign in' | 'you' }

const SCRIPTS = import.meta.dir
// The theme's folder: its profile's, else the Git repository's, else this one.
const { root, profiled } = await (async () => {
  try {
    return { root: findRoot(), profiled: true }
  } catch {
    const git = await exec(['git', 'rev-parse', '--show-toplevel'], { timeout: 10_000 })
    return { root: git.ok ? git.stdout.trim() : process.cwd(), profiled: false }
  }
})()
const NOT_A_THEME = `This folder isn't a Shopify theme. Download the theme with get.ts, then work in its folder.`
const jobs = join(root, '.themesmith', 'jobs')
const themeCheckJob = join(jobs, 'theme-check.json')

// The background full Theme Check's record. `stamp` is missing when theme-check.ts --record wrote it.
type ThemeCheckJob = { done: boolean; pid?: number; stamp?: string | null; summary?: string; errors?: unknown[] }
// null: none. undefined: unreadable right now (being written, or its process was killed while writing).
const readThemeCheckJob = () => readJsonSafe<ThemeCheckJob>(themeCheckJob)

// Where the theme's files are, when not at the top of this folder: `shopify.theme.toml`'s path, or a folder one or
// two levels down holding layout/theme.liquid. Themesmith's scripts work on themes whose files are at the top.
function themeSubfolder(): string | null {
  const toml = join(root, 'shopify.theme.toml')
  const path = existsSync(toml) ? readFileSync(toml, 'utf8').match(/^\s*path\s*=\s*["']([^"']*)["']/m)?.[1] : undefined
  if (path && !['', '.', './'].includes(path.trim())) return path.trim().replace(/^\.\//, '')
  if (existsSync(join(root, 'layout', 'theme.liquid'))) return null
  const dirs = (dir: string) => {
    try {
      return readdirSync(join(root, dir), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => (dir ? `${dir}/${e.name}` : e.name))
    } catch {
      return []
    }
  }
  const candidates = dirs('').flatMap((d) => [d, ...dirs(d)])
  return candidates.find((d) => existsSync(join(root, d, 'layout', 'theme.liquid'))) ?? null
}

// `inTheme` false: no profile and no theme files, such as the home folder (a Git repository of settings files,
// even) on a computer that doesn't have the theme yet. Setting that folder up as a theme would be wrong: get.ts
// downloads the theme. The home folder's subfolders aren't searched: the downloaded theme is one of them.
// The same folder on disk, however it's spelled: macOS's /var is /private/var, and Windows has short names
// (RUNNER~1) and any letter case.
function sameFolder(a: string, b: string): boolean {
  try {
    const [x, y] = [statSync(a), statSync(b)]
    return x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}
const inTheme =
  profiled ||
  ['layout', 'sections', 'snippets', 'templates', 'shopify.theme.toml'].some((f) => existsSync(join(root, f))) ||
  (!sameFolder(root, homedir()) && themeSubfolder() !== null)

function readProfile(): Profile | null {
  try {
    return loadProfile(root)
  } catch (error) {
    if (error instanceof ProfileError) return null
    throw error
  }
}

const ok = (name: string, label: string, detail?: string, needs: Item['needs'] = 'setup'): Item => ({ name, label, status: 'ok', needs, ...(detail ? { detail } : {}) })
const missing = (name: string, label: string, needs: Item['needs'], detail?: string): Item => ({ name, label, status: 'missing', needs, ...(detail ? { detail } : {}) })

async function githubTheme(profile: Profile | null): Promise<boolean> {
  return profile ? profile.mode === 'github' : onGitHub((await exec(['git', 'remote', 'get-url', 'origin'], { cwd: root })).stdout.trim())
}

// Tools the person can turn down at setup (`--skip`): without the GitHub CLI, they open pull requests on GitHub
// themselves. Turned-down tools are remembered for this theme and no longer needed for it to be ready.
const OPTIONAL_TOOLS: ToolName[] = ['gh']
const skippedPath = join(root, '.themesmith', 'skipped-tools.json')
function skippedTools(): ToolName[] {
  try {
    return JSON.parse(readFileSync(skippedPath, 'utf8')) as ToolName[]
  } catch {
    return []
  }
}

// Git and the GitHub CLI only matter in GitHub mode.
const neededTools = (github: boolean): ToolName[] =>
  (['bun', ...(github ? (['git', 'gh'] as const) : []), 'npm', 'shopify', 'theme-check'] as ToolName[]).filter((t) => !skippedTools().includes(t))

// npm runs only for a theme whose own tools use it: an npm lockfile, or a command that runs npm or npx. The
// Shopify CLI doesn't need it: it runs on Bun, from Bun's install. When setup-tools couldn't look, npm stays needed.
function usesNpm(profile: Profile | null, suggested: SuggestedProfile | null, tooling: Tooling | Error): boolean {
  if (tooling instanceof Error || tooling.packageManager === 'npm') return true
  const commands = profile ? [...profile.dev, ...profile.build, ...profile.format, ...profile.checks] : [...(suggested?.dev ?? []), ...(suggested?.build ?? [])]
  return commands.some((c) => /(^|[\s;&|(])np[mx]\s/.test(c.run))
}

const LIQUID_PLUGIN = '@shopify/prettier-plugin-liquid'

// Profile commands that won't work as written: the Shopify CLI must run through the wrapper (on Bun), Shopify CLI
// 5 removed `theme dev --poll`, the whole-theme Theme Check gives way to checking only the changed files, and
// Prettier needs the Liquid plugin loaded when the theme's Prettier config doesn't list it (`liquidReady` false).
function commandFixes(profile: Profile, liquidReady: boolean | null = null): { problems: string[]; fixed: Profile } {
  const problems: string[] = []
  const fixCommand = (run: string) => {
    let next = run.replace(/^(npx\s+)?shopify\s/, 'bun {skill}/scripts/shopify.ts ')
    if (/\stheme\s+dev\b/.test(next)) next = next.replace(/\s--poll\b/, '')
    if (/scripts\/shopify\.ts theme check\b/.test(next)) next = 'bun {skill}/scripts/theme-check.ts {files}'
    if (liquidReady === false && !next.includes(LIQUID_PLUGIN)) next = next.replace(/(^|\s)prettier(?=\s)/, `$1prettier --plugin ${LIQUID_PLUGIN}`)
    if (next !== run) problems.push(`\`${run}\` → \`${next}\``)
    return next
  }
  const fix = (commands: Profile['dev']) => commands.map((c) => ({ ...c, run: fixCommand(c.run) }))
  return { problems, fixed: { ...profile, dev: fix(profile.dev), build: fix(profile.build), format: fix(profile.format), checks: fix(profile.checks) } }
}

type Tooling = {
  packageDir: string
  packageManager: 'bun' | 'npm' | 'pnpm' | 'yarn'
  packageDirOptions: string[]
  missingPackages: string[]
  installed: boolean
  prettierConfig: string | null
  liquidReady: boolean | null
  themeCheckConfig: boolean
  missingThemeCheckIgnores: unknown[]
  missingIgnores: string[]
  stateGitignored: boolean
  missingInstructions: string[]
  applied: string[]
  profile: Pick<Profile, 'format' | 'checks'>
}

// `formatDir`: the folder whose Prettier formats the theme, when the person picked one (`--format-dir`).
async function setupTools(apply = false, formatDir: string | null = null): Promise<Tooling> {
  const args = [...(apply ? ['--apply'] : []), ...(formatDir ? ['--format-dir', formatDir] : [])]
  const r = await exec([process.execPath, join(SCRIPTS, 'setup-tools.ts'), ...args], { cwd: root, timeout: 15 * 60_000 })
  if (!r.ok) {
    let message: string | undefined
    try {
      message = (JSON.parse(r.stdout) as { message?: string }).message
    } catch {}
    throw new Error(message ?? r.out.split('\n').slice(-8).join('\n'))
  }
  return JSON.parse(r.stdout) as Tooling
}

function themeItems(profile: Profile | null, t: Tooling | Error): Item[] {
  if (t instanceof Error) return [missing('theme tools', 'Theme tools', 'setup', t.message)]
  const problems = profile ? commandFixes(profile, t.liquidReady).problems : []
  const subfolder = themeSubfolder()
  return [
    ...(subfolder
      ? [missing('theme folder', 'Theme files at the top of this folder', 'you', `the theme's files are in ${subfolder}/; themesmith works on a theme whose layout/, sections/ and other folders are at the top of the repository`)]
      : []),
    profile ? ok('profile', 'Themesmith settings', `${profile.store}, ${profile.mode === 'github' ? 'GitHub' : 'CLI'} mode`) : missing('profile', 'Themesmith settings', 'setup'),
    ...(profile ? [problems.length ? missing('profile commands', 'Preview and check commands', 'setup', problems.join('; ')) : ok('profile commands', 'Preview and check commands')] : []),
    t.packageDirOptions.length === 0 && t.missingPackages.length === 0 && t.installed && t.prettierConfig ? ok('prettier', 'Code formatter (Prettier)') : missing('prettier', 'Code formatter (Prettier)', 'setup'),
    t.themeCheckConfig && t.missingThemeCheckIgnores.length === 0 ? ok('theme check config', 'Theme Check settings') : missing('theme check config', 'Theme Check settings', 'setup'),
    t.missingIgnores.length === 0 ? ok('.shopifyignore', 'Files kept off Shopify') : missing('.shopifyignore', 'Files kept off Shopify', 'setup'),
    t.stateGitignored ? ok('.gitignore', 'Files kept out of Git') : missing('.gitignore', 'Files kept out of Git', 'setup'),
    profile && t.missingInstructions.length === 0 ? ok('agent rules', 'Safety rules for AI agents') : missing('agent rules', 'Safety rules for AI agents', 'setup'),
  ]
}

// The branch the live theme follows, when Shopify's GitHub integration connected it: the live theme is then named
// "<repo>/<branch>", cut to 47 characters and "..." past 50 (a pattern then). Pushing to that branch publishes.
function liveBranch(themes: { name: string; role: string }[], origin: string): string | null {
  const repo = repoNameOf(origin)?.toLowerCase()
  const live = themes.find((t) => t.role === 'live')
  if (!repo || !live || !live.name.toLowerCase().startsWith(`${repo}/`)) return null
  const branch = live.name.slice(repo.length + 1)
  return live.name.length === 50 && branch.endsWith('...') ? `${branch.slice(0, -3)}*` : branch || null
}

const protects = (profile: Profile, pattern: string) => profile.protectedBranches.some((p) => p === pattern || globMatch(p, pattern))

async function accountItems(profile: Profile | null, github: boolean): Promise<{ items: Item[]; liveBranch: string | null }> {
  const remotePromise = github ? exec(['git', 'remote', 'get-url', 'origin'], { cwd: root }) : null
  const ghPromise =
    github && !skippedTools().includes('gh')
      ? remotePromise!.then((r) => exec([findProgram('gh') ?? 'gh', 'auth', 'status', '--hostname', githubHost(r.ok ? r.stdout : '')], { timeout: 30_000 }))
      : null
  const [name, email, remote, gh, shopify] = await Promise.all([
    github ? exec(['git', 'config', 'user.name'], { cwd: root }) : null,
    github ? exec(['git', 'config', 'user.email'], { cwd: root }) : null,
    remotePromise,
    ghPromise,
    profile ? runShopifyJsonAsync(['theme', 'list', '--store', profile.store, '--no-input'], { cwd: root, timeout: 60_000 }) : null,
  ])
  const items: Item[] = []
  if (github) {
    items.push(name!.ok ? ok('git name', 'Your name on saved work', name!.stdout.trim(), 'you') : missing('git name', 'Your name on saved work', 'you'))
    items.push(email!.ok ? ok('git email', 'Your email on saved work', email!.stdout.trim(), 'you') : missing('git email', 'Your email on saved work', 'you'))
    // The profile says GitHub mode, so any origin counts: an SSH host alias or GitHub Enterprise address is the
    // person's choice. Only a missing origin can't work.
    items.push(remote!.ok ? ok('github remote', 'GitHub repository', remote!.stdout.trim(), 'you') : missing('github remote', 'GitHub repository', 'you', 'no origin remote'))
    if (gh) items.push(gh.ok ? ok('github sign-in', 'GitHub sign-in', undefined, 'sign in') : missing('github sign-in', 'GitHub sign-in', 'sign in'))
  }
  let live: string | null = null
  if (shopify) {
    items.push(
      shopify.kind === 'result'
        ? ok('shopify sign-in', 'Shopify sign-in', profile!.store, 'sign in')
        : missing('shopify sign-in', 'Shopify sign-in', 'sign in', shopify.verifyUrl ? `Shopify needs to confirm who you are: ${shopify.verifyUrl}` : describeError(shopify.error).split('\n')[0])
    )
    if (github && remote?.ok && shopify.kind === 'result') {
      live = liveBranch((shopify.result as { themes: { name: string; role: string }[] }).themes ?? [], remote.stdout.trim())
      if (live) {
        items.push(
          protects(profile!, live)
            ? ok('live branch', 'Live store branch protected', live)
            : missing('live branch', 'Live store branch protected', 'setup', `your live theme follows "${live}", which isn't protected`)
        )
      }
    }
  }
  // Shopify CLI 5 renamed the automation tokens and refuses to run when the new one is set beside an old one.
  const oldTokens = ['SHOPIFY_APP_AUTOMATION_TOKEN', 'SHOPIFY_CLI_PARTNERS_TOKEN'].filter((n) => process.env[n] !== undefined)
  if (oldTokens.length > 0) {
    items.push(
      missing(
        'shopify tokens',
        'Shopify automation tokens',
        'you',
        process.env.SHOPIFY_SERVICE_ACCOUNT_TOKEN !== undefined
          ? `SHOPIFY_SERVICE_ACCOUNT_TOKEN is set beside ${oldTokens.join(' and ')}, so the Shopify CLI won't run. Unset ${oldTokens.join(' and ')}.`
          : `${oldTokens.join(' and ')} still work but are deprecated. Rename to SHOPIFY_SERVICE_ACCOUNT_TOKEN, keeping the same value.`
      )
    )
  }
  return { items, liveBranch: live }
}

function itemChart(title: string, items: Item[]): string {
  const plan = (i: Item) => (i.needs === 'setup' ? 'Setup will add it' : i.needs === 'sign in' ? "You'll sign in once, in your browser" : 'Needs you')
  const rows = items.map((i) => `| **${i.label}** | ${i.status === 'ok' ? '✅ Ready' : `❌ ${plan(i)}`} |`)
  return [`| ${title} | Status |`, '| --- | --- |', ...rows].join('\n')
}

// The settings setup will save, in a few plain lines for the person to glance at. Not questions: one "OK?"
// covers them all.
// `s` is null when the theme already has its profile: then only an open formatter choice is asked.
function confirmText(s: SuggestedProfile | null, formatDirs: string[]): string {
  const folders = formatDirs.map((d) => (d === '.' ? 'the top folder' : d))
  const formatter = folders.length ? [`- **Formatter:** which folder's Prettier formats the theme: ${folders.slice(0, -1).join(', ')} or ${folders.at(-1)}?`] : []
  if (!s) return formatter.join('\n')
  return [
    `- **Store:** ${
      s.store
        ? s.storeUnsure
          ? `${s.store}? (a guess: check it's this theme's store)`
          : s.store
        : s.storeOptions.length
          ? `which one: ${s.storeOptions.join(' or ')}?`
          : 'not found; ask for the `.myshopify.com` address'
    }`,
    ...(s.build.length ? [`- **Build:** \`${s.build.map((c) => (c.cwd === '.' ? c.run : `${c.run} (in ${c.cwd})`)).join('`, `')}\` runs before every save, so the store gets the built files.`] : []),
    s.mode === 'github'
      ? `- **Finished work:** goes to GitHub for review. \`${s.protectedBranches.join('`, `')}\` is never changed directly.`
      : '- **Finished work:** goes to an unpublished copy of your theme, for you to publish.',
    ...formatter,
  ].join('\n')
}

async function inspect(formatDir: string | null = null) {
  const profile = readProfile()
  const github = await githubTheme(profile)
  const [allTools, tooling, { items: accounts, liveBranch: live }, suggested, newer] = await Promise.all([
    checkTools(neededTools(github)),
    setupTools(false, formatDir).catch((e: Error) => e),
    accountItems(profile, github),
    profile ? null : suggestProfile(root),
    checkForUpdate(),
  ])
  const tools = usesNpm(profile, suggested, tooling) ? allTools : allTools.filter((t) => t.name !== 'npm')
  const theme = themeItems(profile, tooling)
  const ready = tools.every((t) => t.state === 'ok') && [...theme, ...accounts].every((i) => i.status === 'ok')
  const chart = [toolChart(tools), itemChart('This theme', theme), ...(accounts.length ? [itemChart('Accounts', accounts)] : [])].join('\n\n')
  return { profile, github, tools, tooling, theme, accounts, liveBranch: live, suggested, ready, chart, newer }
}

// The files setup may change, by content, so the setup commit includes exactly the ones it did change.
function setupCandidates(packageDir: string): string[] {
  const pkg = packageDir === '.' ? '' : `${packageDir}/`
  return [
    PROFILE_PATH,
    '.agents/themesmith.md',
    'AGENTS.md',
    'CLAUDE.md',
    '.theme-check.yml',
    '.shopifyignore',
    '.gitignore',
    ...['package.json', 'bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', '.prettierrc.json'].map((f) => `${pkg}${f}`),
  ]
}

// A file's or a whole folder's content, as one fingerprint. Installed packages don't count: Git ignores them.
function hash(path: string): string | null {
  const full = join(root, path)
  if (!existsSync(full)) return null
  if (!statSync(full).isDirectory()) return createHash('sha256').update(readFileSync(full)).digest('hex')
  const h = createHash('sha256')
  const walk = (rel: string) => {
    for (const name of readdirSync(join(full, rel)).sort()) {
      if (name === 'node_modules') continue
      const sub = rel ? `${rel}/${name}` : name
      if (statSync(join(full, sub)).isDirectory()) walk(sub)
      else h.update(`${sub}\0`).update(readFileSync(join(full, sub)))
    }
  }
  walk('')
  return h.digest('hex')
}

async function setOriginHead() {
  const head = await exec(['git', 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { cwd: root })
  if (!head.ok) await exec(['git', 'remote', 'set-head', 'origin', '--auto'], { cwd: root, timeout: 60_000, env: { GIT_TERMINAL_PROMPT: '0' } })
}

async function fix() {
  const skip = new Set((arg('--skip') ?? '').split(',').filter(Boolean))
  const remembered = [...skip].filter((t): t is ToolName => OPTIONAL_TOOLS.includes(t as ToolName))
  if (remembered.length > 0) {
    mkdirSync(dirname(skippedPath), { recursive: true })
    writeFileSync(skippedPath, `${JSON.stringify([...new Set([...skippedTools(), ...remembered])])}\n`)
  }
  const formatDir = arg('--format-dir')
  if (process.argv.includes('--format-dir') && (!formatDir || formatDir.startsWith('--'))) return { ok: false, message: '--format-dir needs a folder.' }
  const before = await inspect(formatDir)
  if (before.tooling instanceof Error) return { ok: false, message: before.tooling.message }
  const tooling0 = before.tooling
  if (tooling0.packageDirOptions.length > 0) {
    return { ok: false, message: `Prettier is set up in ${tooling0.packageDirOptions.join(', ')}. Ask which formats the theme, then pass it as --format-dir.` }
  }
  const hashes = new Map(setupCandidates(tooling0.packageDir).map((f) => [f, hash(f)]))

  let profile = before.profile
  if (!profile) {
    const s = before.suggested!
    const given = arg('--store')
    const store = given ? normalizeStore(given) : s.store
    if (!store) return { ok: false, message: 'Pass --store with the store\'s .myshopify.com address.' }
    const mode = (arg('--mode') ?? s.mode) as Profile['mode']
    profile = parseProfile({
      store,
      mode,
      protectedBranches: arg('--protected')?.split(',').filter(Boolean) ?? s.protectedBranches,
      dev: s.dev,
      build: s.build,
      format: tooling0.profile.format,
      checks: tooling0.profile.checks,
      devModeMarkers: s.devModeMarkers,
      generated: s.generated,
    })
  }
  // A folder picked for an existing profile replaces its format command.
  if (formatDir && before.profile) profile = { ...profile, format: tooling0.profile.format }
  profile = commandFixes(profile, tooling0.liquidReady).fixed
  if (before.liveBranch && !protects(profile, before.liveBranch)) profile = { ...profile, protectedBranches: [...profile.protectedBranches, before.liveBranch] }
  mkdirSync(join(root, '.agents'), { recursive: true })
  writeFileSync(join(root, PROFILE_PATH), `${JSON.stringify(profile, null, 2)}\n`)

  // Git and the GitHub CLI only matter in GitHub mode.
  const notNeeded = profile.mode === 'cli' ? ['git', 'gh'] : []
  const toInstall = before.tools.filter((t) => t.state !== 'ok' && !skip.has(t.name) && !notNeeded.includes(t.name)).map((t) => t.name)
  const installs = installTools(toInstall)
  const themeSetup = (async () => {
    const gitConfig = [
      // Scripts find the default branch through origin/HEAD, which a repository pushed from this folder lacks.
      ...(profile!.mode === 'github' ? [setOriginHead()] : []),
      ...(arg('--git-name') ? [exec(['git', 'config', '--global', 'user.name', arg('--git-name')!])] : []),
      ...(arg('--git-email') ? [exec(['git', 'config', '--global', 'user.email', arg('--git-email')!])] : []),
    ]
    // Creating the Theme Check config runs the Shopify CLI, and installing Prettier may run npm, so each waits for
    // its install.
    if ((!tooling0.themeCheckConfig && toInstall.includes('shopify')) || toInstall.includes('npm')) await installs
    const [tooling] = await Promise.all([setupTools(true, formatDir), ...gitConfig])
    return tooling
  })()
  const [installed, tooling] = await Promise.all([installs, themeSetup.catch((e: Error) => e)])
  // Whether Prettier formats Liquid is known only once it's installed.
  if (!(tooling instanceof Error)) {
    const withPlugin = commandFixes(profile, tooling.liquidReady)
    if (withPlugin.problems.length > 0) {
      profile = withPlugin.fixed
      writeFileSync(join(root, PROFILE_PATH), `${JSON.stringify(profile, null, 2)}\n`)
    }
  }

  // Remember what setup changed, so `start.ts` commits exactly those files.
  const changed = [...hashes].filter(([f, h]) => hash(f) !== h).map(([f]) => f)
  const listPath = join(root, '.themesmith', 'setup-files.json')
  const earlier = existsSync(listPath) ? (JSON.parse(readFileSync(listPath, 'utf8')) as string[]) : []
  mkdirSync(join(root, '.themesmith'), { recursive: true })
  writeFileSync(listPath, `${JSON.stringify([...new Set([...earlier, ...changed])], null, 2)}\n`)

  // In the background: the full Theme Check (once per theme) and the sign-ins, which wait for the person.
  const shopifyReady = before.tools.find((t) => t.name === 'shopify')?.state === 'ok' || installed.find((i) => i.name === 'shopify')?.ok
  const background: string[] = []
  const job = readThemeCheckJob()
  // Once per theme, and again when an earlier run stopped before finishing. An unreadable record counts as none.
  if (shopifyReady && (!job || (!job.done && !(job.pid && isJobAlive(job.pid, job.stamp))))) {
    const pid = startDetached([process.execPath, join(SCRIPTS, 'theme-check.ts'), '--all', '--record'], { cwd: root, log: join(jobs, 'theme-check.log') })
    writeJsonAtomic(themeCheckJob, { done: false, pid, stamp: processStamp(pid) } satisfies ThemeCheckJob)
    background.push('full Theme Check')
  }
  const signIn = async (service: 'shopify' | 'github') => {
    const r = await exec([process.execPath, join(SCRIPTS, 'login.ts'), service], { cwd: root, timeout: 120_000 })
    try {
      return JSON.parse(r.stdout.trim().split('\n').pop()!)
    } catch {
      return { status: 'error', message: r.out.split('\n').slice(-4).join('\n') }
    }
  }
  const ghReady = profile.mode === 'github' && (before.tools.find((t) => t.name === 'gh')?.state === 'ok' || installed.find((i) => i.name === 'gh')?.ok)
  const [shopify, github] = await Promise.all([shopifyReady ? signIn('shopify') : null, ghReady ? signIn('github') : null])

  const failed = installed.filter((i) => !i.ok)
  return {
    ok: failed.length === 0 && !(tooling instanceof Error),
    chart: installed.length ? installChart(installed) : 'All tools were already installed.',
    themeSetup: tooling instanceof Error ? { ok: false, message: tooling.message } : { ok: true, done: tooling.applied, profileSaved: true },
    needsYou: failed.map((i) => ({
      label: i.label,
      ...(i.admin ? { run: i.manual, why: 'needs your computer password' } : i.manual ? { do: i.manual, ...(i.detail ? { why: i.detail } : {}) } : { error: i.detail }),
    })),
    skipped: [...skip],
    signIn: { ...(shopify ? { shopify } : {}), ...(github ? { github } : {}) },
    background,
  }
}

async function wait() {
  const waits: Promise<unknown>[] = []
  for (const service of ['shopify', 'github'] as const) {
    if (existsSync(join(jobs, `login-${service}.json`))) waits.push(exec([process.execPath, join(SCRIPTS, 'login.ts'), service, '--wait'], { cwd: root, timeout: 11 * 60_000 }))
  }
  waits.push(
    (async () => {
      const end = Date.now() + 10 * 60_000
      while (Date.now() < end) {
        const job = readThemeCheckJob()
        if (job === null) return
        // Unreadable: it's being written, so read it again.
        if (job && (job.done || (job.pid && !isJobAlive(job.pid, job.stamp)))) return
        await Bun.sleep(1000)
      }
    })()
  )
  await Promise.all(waits)
  const after = await inspect()
  const job = readThemeCheckJob()
  return { ready: after.ready, chart: after.chart, themeCheck: job?.done ? { summary: job.summary, errors: job.errors } : null }
}

if (process.argv.includes('--update')) {
  const r = await update()
  console.log(JSON.stringify(r, null, 2))
  process.exitCode = r.ok ? 0 : 1
} else if (process.argv.includes('--skip-update')) {
  console.log(JSON.stringify(skipUpdate()))
} else if (!inTheme && !process.argv.includes('--wait')) {
  const newer = await checkForUpdate()
  console.log(JSON.stringify({ platform, version: currentVersion(), ...(newer ? { update: newer } : {}), ready: false, inTheme: false, message: NOT_A_THEME }, null, 2))
  process.exitCode = process.argv.includes('--fix') ? 1 : 0
} else if (process.argv.includes('--fix')) {
  // A --store or --mode the profile can't take is the person's to correct, not a crash.
  const r = await fix().catch((error: unknown) => {
    if (error instanceof ProfileError) return { ok: false, message: error.message }
    throw error
  })
  console.log(JSON.stringify(r, null, 2))
  if (!r.ok && 'message' in r) process.exitCode = 1
} else if (process.argv.includes('--wait')) {
  console.log(JSON.stringify(await wait(), null, 2))
} else {
  const r = await inspect()
  const formatDirs = r.tooling instanceof Error ? [] : r.tooling.packageDirOptions
  console.log(
    JSON.stringify(
      {
        platform,
        version: currentVersion(),
        // A newer themesmith the person hasn't turned down: ask once whether to update (SKILL.md).
        ...(r.newer ? { update: r.newer } : {}),
        ready: r.ready,
        chart: r.chart,
        ...(r.suggested || formatDirs.length ? { confirm: confirmText(r.suggested, formatDirs) } : {}),
        ...(r.suggested ? { suggestedProfile: r.suggested } : {}),
        tools: r.tools,
        theme: r.theme,
        accounts: r.accounts,
      },
      null,
      2
    )
  )
}
