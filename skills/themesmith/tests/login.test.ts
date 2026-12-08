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
process.exit(a === 'auth status --hostname github.com' ? 0 : 1)
`
  )
  expect(login('github').json()).toEqual({ status: 'ok' })
})
