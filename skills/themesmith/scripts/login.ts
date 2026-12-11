// Signs the person in to Shopify (this theme's store) or GitHub. Both show their sign-in code only in a
// terminal, so this runs the sign-in in a pseudo-terminal in the background and hands back the link right away.
//
//   bun login.ts [shopify|github]          already signed in: {"status":"ok"}; otherwise starts the sign-in and
//                                          prints {"status":"waiting","url":...,"code":...} for the person to open
//   bun login.ts [shopify|github] --wait   waits (up to 10 minutes) for the person to finish
//   bun login.ts github --hostname <host>  a GitHub Enterprise host, when there is no theme here to read it from
// Progress is kept in .themesmith/jobs/login-<service>.json in the theme, or under the home folder for a GitHub
// sign-in before any theme is on this computer (get.ts).
import { homedir } from 'node:os'
import { join } from 'node:path'
import { exec, findProgram, startDetached } from './lib/exec.ts'
import { githubHost } from './lib/git.ts'
import { isJobAlive, processStamp, readJsonSafe, writeJsonAtomic } from './lib/job.ts'
import { findRoot, loadProfile, ProfileError } from './lib/profile.ts'
import { arg } from './lib/run.ts'
import { runShopifyJsonAsync, shopifyCommand } from './lib/shopify.ts'

type LoginState =
  | { status: 'starting'; pid: number; stamp?: string | null; message?: string }
  | { status: 'waiting'; pid: number; stamp?: string | null; url: string; code: string | null }
  | { status: 'ok' }
  | { status: 'error'; message: string }

type Service = {
  signedIn: () => Promise<boolean>
  command: () => string[] | null
  // Whether the CLI shows its link and code only in a terminal. Otherwise it runs with plain pipes and prompts off.
  terminal: boolean
  env?: Record<string, string>
  // Runs once the person is signed in. Returns why it failed, or null.
  after?: () => Promise<string | null>
  // A saved sign-in the service no longer accepts, and how to clear it before trying again.
  stale?: { pattern: RegExp; clear: string[] }
  url: RegExp
  code: RegExp
}

const service = process.argv.includes('github') ? 'github' : 'shopify'
// The theme's root folder. Only a GitHub sign-in can run without one: before a theme is on this computer.
const root = (() => {
  try {
    return findRoot()
  } catch (error) {
    if (error instanceof ProfileError && service === 'github') return null
    throw error
  }
})()
const cwd = root ?? process.cwd()
const statePath = join(root ?? homedir(), '.themesmith', 'jobs', `login-${service}.json`)
const ghHost =
  service === 'github'
    ? (arg('--hostname') ?? githubHost((await exec(['git', 'remote', 'get-url', 'origin'], { cwd })).stdout))
    : 'github.com'
const gh = findProgram('gh')
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const SERVICES: Record<'shopify' | 'github', Service> = {
  shopify: {
    signedIn: async () => (await runShopifyJsonAsync(['theme', 'list', '--store', loadProfile(cwd).store, '--no-input'], { cwd, timeout: 60_000 })).kind === 'result',
    command: () => {
      const cli = shopifyCommand()
      return cli ? [...cli, 'theme', 'list', '--store', loadProfile(cwd).store] : null
    },
    terminal: true,
    // "Service is not valid for authentication": signing out clears it, and a second try starts a fresh sign-in.
    stale: { pattern: /not valid for authentication|\b401\b/i, clear: ['auth', 'logout'] },
    url: /https:\/\/accounts\.shopify\.com\/\S+/,
    code: /verification code:\s*([A-Z0-9-]+)/i,
  },
  github: {
    signedIn: async () => gh !== null && (await exec([gh, 'auth', 'status', '--hostname', ghHost], { timeout: 30_000 })).ok,
    // In a terminal, a computer whose Git doesn't use the GitHub CLI yet gets a yes/no question before the code,
    // which waits for an answer it can't get. Without one, the CLI prints the code and link and asks nothing.
    command: () => (gh ? [gh, 'auth', 'login', '--web', '--hostname', ghHost, '--git-protocol', 'https'] : null),
    terminal: false,
    env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    // Git signs in to GitHub with the GitHub CLI's sign-in, so saving and downloading work over HTTPS without
    // an SSH key or a password prompt. Asked of the CLI only in a terminal, so it's done here.
    after: async () => {
      const r = await exec([gh!, 'auth', 'setup-git', '--hostname', ghHost], { timeout: 30_000 })
      return r.ok ? null : `Git couldn't be set up to use the GitHub sign-in: ${r.out.split('\n').slice(-3).join(' ')}`
    },
    url: new RegExp(`https://${escapeRegex(ghHost)}/login/device\\S*`),
    code: /one-time code:\s*([A-Z0-9-]+)/i,
  },
}

// null: no sign-in was started. undefined: the file can't be read right now; read it again shortly.
const readLogin = () => readJsonSafe<LoginState>(statePath)
const write = (state: LoginState) => writeJsonAtomic(statePath, state)
const alive = (state: LoginState) => 'pid' in state && isJobAlive(state.pid, state.stamp)

const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '')

// How long to wait for the sign-in code once the link is out: the Shopify CLI prints the link first, and the code
// can arrive in a later chunk.
const CODE_GRACE_MS = 1500

// Runs the sign-in in a pseudo-terminal. Resolves once the person has signed in, or it fails.
async function signInOnce(spec: Service, command: string[]): Promise<{ code: number; output: string }> {
  let output = ''
  let pressed = false
  let announced: { url: string; code: string | null } | null = null
  let grace: ReturnType<typeof setTimeout> | undefined
  const stamp = processStamp(process.pid)
  const announce = (url: string, code: string | null) => {
    announced = { url, code }
    write({ status: 'waiting', pid: process.pid, stamp, url, code })
  }
  const found = (text: string) => ({ url: text.match(spec.url)?.[0], code: text.match(spec.code)?.[1] ?? null })
  const heard = (part: string, press?: () => void) => {
    output += part
    const text = strip(output)
    // "Press any key / Enter to open the login page": the key opens a browser where there is one.
    if (press && !pressed && /press (any key|enter)/i.test(text)) {
      pressed = true
      press()
    }
    const { url, code } = found(text)
    if (!url) return
    if (announced) {
      // A code (or the rest of the link) that came after the link was handed out.
      if (announced.code !== code || announced.url !== url) announce(url, code)
    } else if (code) {
      clearTimeout(grace)
      announce(url, code)
    } else {
      grace ??= setTimeout(() => {
        const latest = found(strip(output))
        if (!announced && latest.url) announce(latest.url, latest.code)
      }, CODE_GRACE_MS)
    }
  }
  const env = { ...process.env, ...spec.env }
  if (!spec.terminal) {
    const proc = Bun.spawn(command, { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder()
      for await (const chunk of stream) heard(decoder.decode(chunk, { stream: true }))
    }
    const [code] = await Promise.all([proc.exited, read(proc.stdout), read(proc.stderr)])
    clearTimeout(grace)
    return { code, output: strip(output) }
  }
  const decoder = new TextDecoder()
  const proc = Bun.spawn(command, {
    cwd,
    env,
    terminal: {
      // Wide enough that the CLI never wraps the sign-in link, which would cut it short.
      cols: 500,
      rows: 40,
      data: (terminal, chunk) => heard(decoder.decode(chunk, { stream: true }), () => terminal.write('\r')),
    },
  })
  const code = await proc.exited
  clearTimeout(grace)
  proc.terminal?.close()
  return { code, output: strip(output) }
}

async function hold() {
  const spec = SERVICES[service]
  const command = spec.command()
  if (!command) return write({ status: 'error', message: `${service === 'shopify' ? 'The Shopify CLI' : 'The GitHub CLI'} is not installed.` })
  let result = await signInOnce(spec, command)
  if (result.code !== 0 && spec.stale?.pattern.test(result.output)) {
    const cli = shopifyCommand()
    if (cli) Bun.spawnSync([...cli, ...spec.stale.clear], { cwd })
    result = await signInOnce(spec, command)
  }
  if (result.code !== 0) return write({ status: 'error', message: result.output.trim().split('\n').slice(-6).join('\n') })
  const failed = await spec.after?.()
  write(failed ? { status: 'error', message: failed } : { status: 'ok' })
}

async function waitFor(done: (s: LoginState | null) => boolean, ms: number): Promise<LoginState | null> {
  const end = Date.now() + ms
  let last: LoginState | null = null
  while (Date.now() < end) {
    const state = readLogin()
    if (state !== undefined) {
      if (done(state)) return state
      if (state && 'pid' in state && !alive(state)) return { status: 'error', message: 'The sign-in stopped before it finished.' }
      last = state
    }
    await Bun.sleep(500)
  }
  return readLogin() ?? last
}

const settled = (s: LoginState | null) => s?.status === 'ok' || s?.status === 'error'
// A sign-in that hasn't printed its link yet says how to get the link.
const shown = (s: LoginState): LoginState => (s.status === 'starting' ? { ...s, message: 'The sign-in is still starting. Run this again in a minute for its link.' } : s)

{
  if (process.argv.includes('--hold')) {
    await hold()
    process.exit(0)
  }

  if (process.argv.includes('--wait')) {
    const state = readLogin()
    const final = state === undefined || (state && 'pid' in state) ? await waitFor(settled, 10 * 60_000) : state
    const ok = final?.status === 'ok' || (final === null && (await SERVICES[service].signedIn()))
    console.log(JSON.stringify(ok ? { status: 'ok' } : (final ?? { status: 'error', message: 'No sign-in was started.' })))
    process.exit(ok ? 0 : 1)
  }

  // A file that can't be read is overwritten by a fresh sign-in.
  const current = readLogin()
  if (current && alive(current)) {
    // A sign-in is already waiting for the person: hand back the same link.
    console.log(JSON.stringify(shown(current)))
    process.exit(0)
  }
  if (await SERVICES[service].signedIn()) {
    // Signed in before themesmith set Git up to use the sign-in (by hand, or with an older themesmith).
    const failed = await SERVICES[service].after?.()
    const state: LoginState = failed ? { status: 'error', message: failed } : { status: 'ok' }
    write(state)
    console.log(JSON.stringify(state))
    process.exit(failed ? 1 : 0)
  }
  const hostArgs = service === 'github' ? ['--hostname', ghHost] : []
  const pid = startDetached([process.execPath, import.meta.path, service, ...hostArgs, '--hold'], { cwd, log: statePath.replace(/\.json$/, '.log') })
  write({ status: 'starting', pid, stamp: processStamp(pid) })
  const started = await waitFor((s) => s?.status === 'waiting' || settled(s), 60_000)
  console.log(JSON.stringify(shown(started ?? { status: 'error', message: 'The sign-in did not start.' })))
  process.exit(started?.status === 'error' ? 1 : 0)
}
