// The background sign-in: reading its link and code from the CLI however the terminal splits them, and reading its
// record while something else writes it.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { stopDetached } from '../scripts/lib/exec.ts'
import { processStamp } from '../scripts/lib/job.ts'
import { installCommand, installFakeShopify, pathWith, removeDir } from './helpers.ts'

const LOGIN = resolve(import.meta.dir, '../scripts/login.ts')
const URL = 'https://accounts.shopify.com/activate-with-code?device_code%5Buser_code%5D=ABCD-EFGH'
let dir: string
let repo: string
let signedIn: string
let statePath: string

const env = () => ({ ...process.env, PATH: pathWith(join(dir, 'bin')), BUN_INSTALL_GLOBAL_DIR: join(dir, 'no-bun-global') })

function login(...args: string[]) {
  const r = spawnSync(process.execPath, [LOGIN, ...args], { cwd: repo, encoding: 'utf8', timeout: 30_000, env: env() })
  return { code: r.status, json: () => JSON.parse(r.stdout) }
}

function loginAsync(...args: string[]) {
  const proc = Bun.spawn([process.execPath, LOGIN, ...args], { cwd: repo, stdout: 'pipe', env: env() })
  return Promise.all([proc.exited, new Response(proc.stdout).text()]).then(([code, out]) => ({ code, json: JSON.parse(out) }))
}

// Like the Shopify CLI: `theme list --json` fails until signed in; plain `theme list` prints the link, then the code
// after `codeDelayMs`, and waits.
function installShopify(codeDelayMs: number) {
  installFakeShopify(
    join(dir, 'bin'),
    `const fs = require('fs')
const a = process.argv.slice(2)
if (a.includes('--json')) {
  if (fs.existsSync(${JSON.stringify(signedIn)})) console.log(JSON.stringify({ themes: [] }))
  else { console.log(JSON.stringify({ error: { type: 'abort', message: 'Not logged in.' } })); process.exit(1) }
} else {
  console.log('Opened link to start the auth process: ${URL}')
  Bun.sleepSync(${codeDelayMs})
  console.log('User verification code: ABCD-EFGH')
  while (!fs.existsSync(${JSON.stringify(signedIn)})) Bun.sleepSync(100)
}
`
  )
}

const state = () => JSON.parse(readFileSync(statePath, 'utf8'))

function writeState(content: string) {
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(statePath, content)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'themesmith-login-'))
  repo = join(dir, 'repo')
  signedIn = join(dir, 'signed-in')
  statePath = join(repo, '.themesmith/jobs/login-shopify.json')
  mkdirSync(join(repo, '.agents'), { recursive: true })
  writeFileSync(join(repo, '.agents/themesmith.json'), JSON.stringify({ store: 'example.myshopify.com', mode: 'github', protectedBranches: ['main'] }))
})

afterEach(() => {
  writeFileSync(signedIn, '')
  const jobs = join(repo, '.themesmith/jobs')
  for (const f of existsSync(jobs) ? readdirSync(jobs).filter((f) => f.endsWith('.json')) : []) {
    try {
      const { pid } = JSON.parse(readFileSync(join(jobs, f), 'utf8')) as { pid?: number }
      if (pid && pid !== process.pid) stopDetached(pid)
    } catch {}
  }
  removeDir(dir)
})

test('hands back the code with the link when the CLI prints the code a moment after it', () => {
  installShopify(400)
  expect(login().json()).toMatchObject({ status: 'waiting', url: URL, code: 'ABCD-EFGH' })
})

test('adds a code that comes long after the link to the sign-in it already handed back', async () => {
  installShopify(3_000)
  expect(login().json()).toMatchObject({ status: 'waiting', url: URL, code: null })
  const end = Date.now() + 10_000
  while (state().code === null && Date.now() < end) await Bun.sleep(200)
  expect(state()).toMatchObject({ status: 'waiting', url: URL, code: 'ABCD-EFGH' })
}, 20_000)

test('--wait reads the record again when it is caught halfway through being written', async () => {
  writeState('{"status": "wai')
  const waiting = loginAsync('shopify', '--wait')
  await Bun.sleep(1_200)
  writeState(JSON.stringify({ status: 'ok' }))
  expect(await waiting).toEqual({ code: 0, json: { status: 'ok' } })
})

test.skipIf(processStamp(process.pid) === null)('--wait stops when the sign-in process is gone, even if a new process got its ID', () => {
  writeState(JSON.stringify({ status: 'waiting', pid: process.pid, stamp: 'another process', url: URL, code: 'ABCD-EFGH' }))
  const r = login('shopify', '--wait')
  expect([r.code, r.json()]).toEqual([1, { status: 'error', message: 'The sign-in stopped before it finished.' }])
})

test('counts a GitHub sign-in to github.com, whatever other hosts the GitHub CLI knows', () => {
  // Like `gh auth status` with a second, signed-out host: it fails unless asked about github.com alone.
  installCommand(
    join(dir, 'bin'),
    'gh',
    `const a = process.argv.slice(2).join(' ')
process.exit(a === 'auth status --hostname github.com' || a === 'auth setup-git --hostname github.com' ? 0 : 1)
`
  )
  expect(login('github').json()).toEqual({ status: 'ok' })
})

// Like the GitHub CLI: signed out until \`signedIn\` exists. Run without a terminal and with prompts off, \`auth login\`
// prints the code and link and waits; in a terminal, or with prompts on, it would ask a question first. Every
// \`auth setup-git\` call is recorded.
function installGh() {
  const setupGit = join(dir, 'setup-git.txt')
  installCommand(
    join(dir, 'bin'),
    'gh',
    `const fs = require('fs')
const a = process.argv.slice(2).join(' ')
if (a.startsWith('auth status')) process.exit(fs.existsSync(${JSON.stringify(signedIn)}) ? 0 : 1)
if (a.startsWith('auth setup-git')) { fs.appendFileSync(${JSON.stringify(setupGit)}, a + '\\n'); process.exit(0) }
if (a.startsWith('auth login')) {
  if (process.stdin.isTTY || process.env.GH_PROMPT_DISABLED !== '1') { console.log('? Authenticate Git with your GitHub credentials? (Y/n)'); while (true) Bun.sleepSync(1000) }
  console.error('! First copy your one-time code: 1A2B-3C4D')
  console.error('Open this URL to continue in your web browser: https://github.com/login/device')
  while (!fs.existsSync(${JSON.stringify(signedIn)})) Bun.sleepSync(100)
  process.exit(0)
}
process.exit(1)
`
  )
  return setupGit
}

test('signs in to GitHub with no theme on this computer yet, and sets Git up to use the sign-in', async () => {
  const setupGit = installGh()
  const home = join(dir, 'home')
  const outside = join(dir, 'outside')
  mkdirSync(home)
  mkdirSync(outside)
  const run = (...args: string[]) => spawnSync(process.execPath, [LOGIN, 'github', ...args], { cwd: outside, encoding: 'utf8', timeout: 30_000, env: { ...env(), HOME: home, USERPROFILE: home } })
  const first = run()
  expect(JSON.parse(first.stdout)).toMatchObject({ status: 'waiting', url: 'https://github.com/login/device', code: '1A2B-3C4D' })
  const state = join(home, '.themesmith/jobs/login-github.json')
  expect(JSON.parse(readFileSync(state, 'utf8'))).toMatchObject({ status: 'waiting', code: '1A2B-3C4D' })
  writeFileSync(signedIn, '')
  const done = run('--wait')
  expect([done.status, JSON.parse(done.stdout)]).toEqual([0, { status: 'ok' }])
  expect(readFileSync(setupGit, 'utf8')).toBe('auth setup-git --hostname github.com\n')
})

test('sets Git up to use a GitHub sign-in made before themesmith did, on the host it is asked about', () => {
  const setupGit = installGh()
  writeFileSync(signedIn, '')
  const r = spawnSync(process.execPath, [LOGIN, 'github', '--hostname', 'github.example.com'], { cwd: repo, encoding: 'utf8', timeout: 30_000, env: env() })
  expect(JSON.parse(r.stdout)).toEqual({ status: 'ok' })
  expect(readFileSync(setupGit, 'utf8')).toBe('auth setup-git --hostname github.example.com\n')
})
