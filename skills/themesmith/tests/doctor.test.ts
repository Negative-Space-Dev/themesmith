import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { stopDetached } from '../scripts/lib/exec.ts'
import { installCommand, installFakeShopify, pathWith, removeDir } from './helpers.ts'

const DOCTOR = resolve(import.meta.dir, '../scripts/doctor.ts')
let dir: string
let theme: string

type Tool = { name: string; state: string; version: string | null }
type Item = { name: string; label: string; status: string; detail?: string; needs: string }
type Report = { ready: boolean; chart: string; confirm?: string; tools: Tool[]; theme: Item[]; accounts: Item[] }

function write(file: string, content: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

// A Shopify CLI linked like a global install: reports `version`, lists the given themes, and passes Theme Check.
function installShopify(version: string, themes: { id: string; name: string; role: string }[] = []) {
  installFakeShopify(
    join(dir, 'bin'),
    `const a = process.argv.slice(2)
if (a[0] === 'version') console.log(${JSON.stringify(`\n${version}`)})
else if (a[1] === 'list') console.log(JSON.stringify({ themes: ${JSON.stringify(themes)} }))
else if (a[1] === 'check' && a.includes('--init')) require('fs').writeFileSync(a[a.indexOf('--path') + 1] + '/.theme-check.yml', 'extends: theme-check:recommended\\n')
else if (a[1] === 'check') console.log(JSON.stringify({ valid: true, issues: [], errorCount: 0, warningCount: 0, infoCount: 0 }))
`
  )
}

// The store the Shopify CLI last used is read from its config folder: never the real one in tests.
const doctorEnv = (env: Record<string, string> = {}) => ({
  ...process.env,
  PATH: pathWith(join(dir, 'bin')),
  BUN_INSTALL_GLOBAL_DIR: join(dir, 'no-bun-global'),
  XDG_CONFIG_HOME: join(dir, 'config'),
  APPDATA: join(dir, 'config'),
  ...(process.platform === 'darwin' ? { HOME: join(dir, 'home') } : {}),
  ...env,
})

function doctorRun(args: string[] = [], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [DOCTOR, ...args], { cwd: theme, encoding: 'utf8', env: doctorEnv(env) })
}

function doctor(args: string[] = [], env: Record<string, string> = {}) {
  const r = doctorRun(args, env)
  try {
    return JSON.parse(r.stdout)
  } catch {
    throw new Error(`doctor printed no JSON:\n${r.stdout}\n${r.stderr}`)
  }
}

// Where the Shopify CLI keeps one of its config files on this system, under the test's folders (see cliConfig in
// lib/detect.ts): ~/Library/Preferences on a Mac, %APPDATA% on Windows, $XDG_CONFIG_HOME elsewhere.
function cliConfigFile(name: string): string {
  if (process.platform === 'darwin') return join(dir, 'home/Library/Preferences', name, 'config.json')
  return join(dir, 'config', name, process.platform === 'win32' ? 'Config' : '', 'config.json')
}

const profile = (extra: object = {}) =>
  write(
    join(theme, '.agents/themesmith.json'),
    JSON.stringify({
      store: 'example.myshopify.com',
      mode: 'cli',
      dev: [{ cwd: '.', run: 'shopify theme dev --store example.myshopify.com --poll' }],
      checks: [{ cwd: '.', run: 'bun {skill}/scripts/shopify.ts theme check --fail-level error' }],
      ...extra,
    })
  )

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'themesmith-doctor-'))
  theme = join(dir, 'theme')
  write(join(theme, 'sections/hero.liquid'), '<h1>Hi</h1>\n')
})

afterEach(() => {
  // --fix starts the full Theme Check and sign-ins in the background, in the theme's folder; stop them first, so the
  // folder can go (Windows won't remove a folder a process is using).
  const jobs = join(theme, '.themesmith/jobs')
  for (const f of existsSync(jobs) ? readdirSync(jobs).filter((f) => f.endsWith('.json')) : []) {
    try {
      const { pid } = JSON.parse(readFileSync(join(jobs, f), 'utf8')) as { pid?: number }
      if (pid) stopDetached(pid)
    } catch {}
  }
  removeDir(dir)
})

test('flags a Shopify CLI older than 5.0 in the chart', () => {
  installShopify('4.9.4')
  profile()
  const r: Report = doctor()
  expect(r.tools.find((t) => t.name === 'shopify')).toMatchObject({ state: 'outdated', version: '4.9.4' })
  expect(r.chart).toContain('| **Shopify CLI** | previews and uploads the theme | ⚠️ 4.9.4 is too old (needs 5.0.0+) | Update |')
  expect(r.ready).toBe(false)
})

test('accepts Shopify CLI 5, run on Bun', () => {
  installShopify('5.0.1')
  profile()
  const r: Report = doctor()
  expect(r.tools.find((t) => t.name === 'shopify')).toMatchObject({ state: 'ok', version: '5.0.1' })
  expect(r.chart).toContain('| **Bun** | runs the themesmith scripts | ✅ ')
})

test('names profile commands that need changing, and --fix changes them', () => {
  installShopify('5.0.1')
  profile()
  const before: Report = doctor()
  expect(before.theme.find((i) => i.name === 'profile commands')).toMatchObject({ status: 'missing' })
  expect(before.theme.find((i) => i.name === 'profile commands')!.detail).toContain('→ `bun {skill}/scripts/shopify.ts theme dev --store example.myshopify.com`')

  const fixed = doctor(['--fix'])
  expect(fixed.ok).toBe(true)
  const saved = JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8'))
  expect(saved.dev[0].run).toBe('bun {skill}/scripts/shopify.ts theme dev --store example.myshopify.com')
  expect(saved.checks[0].run).toBe('bun {skill}/scripts/theme-check.ts {files}')
})

test('flags an old automation token set beside the new one, which Shopify CLI 5 refuses to run with', () => {
  installShopify('5.0.1')
  profile()
  const r: Report = doctor([], { SHOPIFY_CLI_PARTNERS_TOKEN: 'x', SHOPIFY_SERVICE_ACCOUNT_TOKEN: 'x' })
  expect(r.accounts.find((i) => i.name === 'shopify tokens')!.detail).toContain('Unset SHOPIFY_CLI_PARTNERS_TOKEN')
})

test('before setup, lists what setup will do and the profile it would save for the person to confirm', () => {
  installShopify('5.0.1')
  write(join(theme, 'README.md'), 'Run `shopify theme dev --store mystore.myshopify.com`\n')
  const r: Report = doctor()
  expect(r.ready).toBe(false)
  expect(r.theme.find((i) => i.name === 'profile')).toMatchObject({ status: 'missing', needs: 'setup' })
  expect(r.theme.find((i) => i.name === 'agent rules')).toMatchObject({ status: 'missing' })
  expect(r.chart).toContain('| **Themesmith settings** | ❌ Setup will add it |')
  expect(r.confirm).toBe('- **Store:** mystore.myshopify.com\n- **Finished work:** goes to an unpublished copy of your theme, for you to publish.')
})

test('--fix sets up a new theme from the confirmed settings and lists the files it changed', () => {
  installShopify('5.0.1')
  const r = doctor(['--fix', '--store', 'mystore.myshopify.com'])
  expect(r).toMatchObject({ ok: true, themeSetup: { ok: true, profileSaved: true }, signIn: { shopify: { status: 'ok' } } })
  const saved = JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8'))
  expect(saved).toMatchObject({ store: 'mystore.myshopify.com', mode: 'cli', checks: [{ cwd: '.', run: 'bun {skill}/scripts/theme-check.ts {files}' }] })
  const changed = JSON.parse(readFileSync(join(theme, '.themesmith/setup-files.json'), 'utf8'))
  expect(changed).toEqual(expect.arrayContaining(['.agents/themesmith.json', 'AGENTS.md', 'CLAUDE.md', '.theme-check.yml', '.shopifyignore']))
  expect(existsSync(join(theme, '.themesmith/jobs/theme-check.json'))).toBe(true)
})

test('the first setup run already ignores the folders setup and agents make', () => {
  installShopify('5.0.1')
  profile()
  expect(doctor(['--fix']).ok).toBe(true)
  expect(readFileSync(join(theme, '.theme-check.yml'), 'utf8')).toContain('  - .agents/**\n  - .claude/**\n  - .themesmith/**')
  expect(doctor().theme.find((i: Item) => i.name === 'theme check config')).toMatchObject({ status: 'ok' })
})

test('finds the store from the repository before the store the Shopify CLI last used', () => {
  installShopify('5.0.1')
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: theme })
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/acme-audio.git'], { cwd: theme })
  // The CLI last used another store, and has also worked with this one.
  write(cliConfigFile('shopify-cli-theme-conf-nodejs'), JSON.stringify({ themeStore: 'other-brand.myshopify.com' }))
  write(cliConfigFile('shopify-cli-theme-store-password-nodejs'), JSON.stringify({ 'other-brand': 'x', 'acme-audio': 'x' }))
  expect(doctor().confirm).toStartWith('- **Store:** acme-audio.myshopify.com\n')

  // Two stores match the name and nothing settles it: the person picks.
  spawnSync('git', ['remote', 'set-url', 'origin', 'git@github.com:acme/acme.git'], { cwd: theme })
  write(cliConfigFile('shopify-cli-theme-store-password-nodejs'), JSON.stringify({ 'acme-audio': 'x', 'acme-wholesale': 'x' }))
  expect(doctor().confirm).toStartWith('- **Store:** which one: acme-audio.myshopify.com or acme-wholesale.myshopify.com?\n')

  // Nothing matches: the last-used store, marked as a guess.
  spawnSync('git', ['remote', 'set-url', 'origin', 'git@github.com:acme/unrelated.git'], { cwd: theme })
  expect(doctor().confirm).toStartWith("- **Store:** other-brand.myshopify.com? (a guess: check it's this theme's store)\n")
})

test('--fix stops before changing anything when no store is known', () => {
  installShopify('5.0.1')
  const r = doctor(['--fix'])
  expect(r).toEqual({ ok: false, message: "Pass --store with the store's .myshopify.com address." })
  expect(existsSync(join(theme, '.agents/themesmith.json'))).toBe(false)
})

test('asks which folder\'s Prettier formats the theme when several have it, and --fix waits for the answer', () => {
  installShopify('5.0.1')
  write(join(theme, 'README.md'), 'Run `shopify theme dev --store mystore.myshopify.com`\n')
  for (const d of ['web', 'frontend']) write(join(theme, d, 'package.json'), JSON.stringify({ devDependencies: { prettier: '3' } }))
  expect(doctor().confirm).toEndWith("\n- **Formatter:** which folder's Prettier formats the theme: frontend or web?")
  const r = doctor(['--fix'])
  expect(r).toEqual({ ok: false, message: 'Prettier is set up in frontend, web. Ask which formats the theme, then pass it as --format-dir.' })
  expect(existsSync(join(theme, '.agents/themesmith.json'))).toBe(false)
  expect(doctor(['--fix', '--store', 'mystore.myshopify.com', '--format-dir'])).toEqual({ ok: false, message: '--format-dir needs a folder.' })
  // A theme with a profile but no format command is asked too.
  profile({ format: [] })
  expect(doctor().confirm).toBe("- **Formatter:** which folder's Prettier formats the theme: frontend or web?")
})

test('--fix loads the Liquid plugin in the format command when the theme\'s Prettier config leaves it out', () => {
  installShopify('5.0.1')
  profile({ format: [{ cwd: '.', run: 'bun x prettier --config .prettierrc.json --write {files}' }] })
  write(join(theme, '.prettierrc.json'), JSON.stringify({ semi: false }))
  expect(doctor(['--fix']).ok).toBe(true)
  const saved = JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8'))
  expect(saved.format[0].run).toContain('--plugin @shopify/prettier-plugin-liquid')
  expect(doctor().theme.find((i: { name: string }) => i.name === 'profile commands')).toMatchObject({ status: 'ok' })
})

test('a GitHub CLI the person turned down is remembered and not needed to be ready', () => {
  installShopify('5.0.1')
  profile({ mode: 'github' })
  const path = join(theme, '.themesmith/skipped-tools.json')
  doctor(['--fix', '--skip', 'gh'])
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(['gh'])
  const r: Report = doctor()
  expect(r.tools.map((t) => t.name)).not.toContain('gh')
  expect(r.accounts.map((i) => i.name)).not.toContain('github sign-in')
})

test('protects the branch the live theme follows, found from the live theme\'s name', () => {
  installShopify('5.0.1', [{ id: '1', name: 'acme-theme/production', role: 'live' }])
  profile({ mode: 'github', protectedBranches: ['main'] })
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: theme })
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/acme-theme.git'], { cwd: theme })
  const before: Report = doctor()
  expect(before.accounts.find((i) => i.name === 'live branch')).toMatchObject({ status: 'missing' })

  doctor(['--fix', '--skip', 'gh'], { GIT_SSH_COMMAND: 'false' })
  expect(JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8')).protectedBranches).toEqual(['main', 'production'])
  expect(doctor().accounts.find((i: Item) => i.name === 'live branch')).toMatchObject({ status: 'ok', detail: 'production' })
})

test('a placeholder store in the README is not taken for the theme\'s store', () => {
  installShopify('5.0.1')
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: theme })
  spawnSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/acme-audio.git'], { cwd: theme })
  write(cliConfigFile('shopify-cli-theme-store-password-nodejs'), JSON.stringify({ 'acme-audio': 'x' }))
  write(join(theme, 'README.md'), 'Run `shopify theme dev --store your-store.myshopify.com`, e.g. example.myshopify.com.\n')
  expect(doctor().confirm).toStartWith('- **Store:** acme-audio.myshopify.com\n')
})

test('says when the theme\'s files are in a subfolder, which themesmith does not work on', () => {
  installShopify('5.0.1')
  profile()
  rmSync(join(theme, 'sections'), { recursive: true })
  write(join(theme, 'theme/layout/theme.liquid'), '{{ content_for_layout }}\n')
  const r: Report = doctor()
  expect(r.ready).toBe(false)
  expect(r.theme.find((i) => i.name === 'theme folder')).toMatchObject({ status: 'missing', needs: 'you' })
  expect(r.theme.find((i) => i.name === 'theme folder')!.detail).toStartWith("the theme's files are in theme/")
})

test('--fix takes the store as an admin link or a bare handle', () => {
  installShopify('5.0.1')
  expect(doctor(['--fix', '--store', 'https://admin.shopify.com/store/MyStore/themes?x=1']).ok).toBe(true)
  expect(JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8')).store).toBe('mystore.myshopify.com')
})

test('--fix refuses a store or mode it can\'t use with a message, and saves nothing', () => {
  installShopify('5.0.1')
  const store = doctorRun(['--fix', '--store', 'my store!'])
  expect(store.status).toBe(1)
  expect(JSON.parse(store.stdout)).toEqual({ ok: false, message: 'store must be the *.myshopify.com domain, got "my store!"' })
  const mode = doctorRun(['--fix', '--store', 'mystore', '--mode', 'ftp'])
  expect(mode.status).toBe(1)
  expect(JSON.parse(mode.stdout)).toEqual({ ok: false, message: 'mode must be "github" or "cli", got "ftp"' })
  expect(existsSync(join(theme, '.agents/themesmith.json'))).toBe(false)
})

test('--wait reads the full Theme Check\'s record again when it is caught halfway through being written', async () => {
  installShopify('5.0.1')
  profile()
  const record = join(theme, '.themesmith/jobs/theme-check.json')
  write(record, '{"done": tr')
  const proc = Bun.spawn([process.execPath, DOCTOR, '--wait'], { cwd: theme, stdout: 'pipe', env: doctorEnv() })
  await Bun.sleep(1_500)
  write(record, JSON.stringify({ done: true, summary: 'No problems found.', errors: [] }))
  const out = JSON.parse(await new Response(proc.stdout).text())
  expect(out.themeCheck).toEqual({ summary: 'No problems found.', errors: [] })
}, 30_000)

test('checks the GitHub sign-in to github.com, whatever other hosts the GitHub CLI knows', () => {
  installShopify('5.0.1')
  profile({ mode: 'github' })
  installCommand(join(dir, 'bin'), 'gh', `process.exit(process.argv.slice(2).join(' ') === 'auth status --hostname github.com' ? 0 : 1)\n`)
  expect(doctor().accounts.find((i: Item) => i.name === 'github sign-in')).toMatchObject({ status: 'ok' })
})

// Right after Bun is installed, it isn't on the PATH until a new terminal opens: setup runs on the Bun running it.
const gitDir = dirname(Bun.which('git')!)
test.skipIf(Bun.which('bun', { PATH: gitDir }) !== null)('sets up a new theme with Bun off the PATH', () => {
  installShopify('5.0.1')
  const r = doctor(['--fix', '--store', 'mystore.myshopify.com', '--skip', 'npm'], { PATH: [join(dir, 'bin'), gitDir].join(delimiter) })
  expect(r).toMatchObject({ ok: true, themeSetup: { ok: true }, signIn: { shopify: { status: 'ok' } } })
  expect(r.chart).not.toContain('Bun** | ❌')
  const saved = JSON.parse(readFileSync(join(theme, '.agents/themesmith.json'), 'utf8'))
  expect(saved.format[0].run).toStartWith('bun x prettier')
}, 120_000)

test('outside any theme, says so and points to get.ts, and --fix sets nothing up there', () => {
  const home = join(dir, 'not-a-theme')
  write(join(home, 'Documents/notes.txt'), 'notes\n')
  const run = (args: string[]) => spawnSync(process.execPath, [DOCTOR, ...args], { cwd: home, encoding: 'utf8', env: doctorEnv() })
  const check = run([])
  expect([check.status, JSON.parse(check.stdout)]).toMatchObject([0, { ready: false, inTheme: false }])
  expect(JSON.parse(check.stdout).message).toContain('get.ts')
  const fixed = run(['--fix', '--store', 'example.myshopify.com'])
  expect(fixed.status).toBe(1)
  expect(readdirSync(home)).toEqual(['Documents'])
})

// Some people keep their settings files in a Git repository at the top of their home folder, and get.ts downloads
// themes into it.
test('a Git repository without theme files is not a theme, even a home folder holding a downloaded theme', () => {
  const home = join(dir, 'dotfiles-home')
  write(join(home, '.bashrc'), 'export A=1\n')
  write(join(home, 'config/settings.json'), '{}\n')
  write(join(home, 'Shopify/storefront/layout/theme.liquid'), '{{ content_for_layout }}\n')
  expect(spawnSync('git', ['init', '-q'], { cwd: home }).status).toBe(0)
  const check = spawnSync(process.execPath, [DOCTOR], { cwd: home, encoding: 'utf8', env: doctorEnv({ HOME: home, USERPROFILE: home }) })
  expect([check.status, JSON.parse(check.stdout)]).toMatchObject([0, { ready: false, inTheme: false }])
})

test('needs npm only for a theme whose own tools use it', () => {
  installShopify('5.0.1')
  profile()
  expect(doctor().tools.map((t: { name: string }) => t.name)).not.toContain('npm')
  // An npm lockfile: setup installs the theme's formatter with npm.
  write(join(theme, 'package.json'), '{"name":"theme","private":true}\n')
  write(join(theme, 'package-lock.json'), '{"lockfileVersion":3}\n')
  expect(doctor().tools.map((t: { name: string }) => t.name)).toContain('npm')
})

test('needs npm when a profile command runs npm or npx', () => {
  installShopify('5.0.1')
  profile({ build: [{ cwd: '.', run: 'npm run build' }] })
  expect(doctor().tools.map((t: { name: string }) => t.name)).toContain('npm')
})
