// Downloads a theme's GitHub repository to this computer, for someone who doesn't have it yet. Installs Git and the
// GitHub CLI when missing, signs in to GitHub in the browser (no SSH key), and sets Git up to use that sign-in.
// Runs from any folder: it needs no theme.
//
//   bun get.ts                          lists the repositories the person can open, newest first, to ask which
//   bun get.ts <repo> [--dir <folder>]  downloads it to Shopify/<name> under the home folder, or to --dir
//   bun get.ts <repo> --wait            the same, after waiting (up to 10 minutes) for the sign-in to finish
//
// <repo> is a GitHub link, an SSH address, host/owner/name, or owner/name. Prints JSON with `ok`. While the person
// still has to sign in, `signIn` has the link and code: run the same command again with --wait once they have.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { exec, findProgram } from './lib/exec.ts'
import { GIT_ENV, parseRepo } from './lib/git.ts'
import { arg } from './lib/run.ts'
import { checkTools, installChart, installTools, type ToolName } from './lib/tools.ts'

const print = (result: Record<string, unknown>): never => {
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

const input = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--dir')
const target = input ? parseRepo(input) : null
if (input && !target) print({ ok: false, message: `"${input}" isn't a GitHub repository. Give its link, like https://github.com/owner/theme.` })
const host = target?.host ?? 'github.com'

// 1. Git and the GitHub CLI.
const needed: ToolName[] = ['git', 'gh']
const missing = (await checkTools(needed)).filter((t) => t.state !== 'ok').map((t) => t.name)
const installed = missing.length ? await installTools(missing) : []
const failed = installed.filter((i) => !i.ok)
if (failed.length) {
  print({
    ok: false,
    chart: installChart(installed),
    needsYou: failed.map((i) => ({
      label: i.label,
      ...(i.admin ? { run: i.manual, why: 'needs your computer password' } : i.manual ? { do: i.manual, ...(i.detail ? { why: i.detail } : {}) } : { error: i.detail }),
    })),
  })
}
const gh = findProgram('gh')!
const tools = installed.length ? { chart: installChart(installed) } : {}

// 2. The GitHub sign-in, which also sets Git up to use it.
const login = async (...args: string[]) => {
  const r = await exec([process.execPath, join(import.meta.dir, 'login.ts'), 'github', '--hostname', host, ...args], { timeout: 11 * 60_000 })
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop()!) as { status: string; url?: string; code?: string | null; message?: string }
  } catch {
    return { status: 'error', message: r.out.split('\n').slice(-4).join('\n') }
  }
}
let signIn = process.argv.includes('--wait') ? await login('--wait') : await login()
// --wait with no sign-in started (it finished, or none was needed): check, and start one if needed.
if (signIn.status === 'error' && signIn.message === 'No sign-in was started.') signIn = await login()
if (signIn.status === 'waiting' || signIn.status === 'starting') print({ ok: false, ...tools, signIn: { github: signIn } })
if (signIn.status !== 'ok') print({ ok: false, ...tools, message: `The GitHub sign-in didn't finish: ${signIn.message ?? signIn.status}` })

// 3. Which repository, when the person didn't say.
if (!target) {
  // The query as fields, not in the path: an `&` in an argument splits the command on Windows wherever cmd.exe reads it.
  const query = ['affiliation=owner,collaborator,organization_member', 'sort=pushed', 'per_page=100'].flatMap((f) => ['-f', f])
  const r = await exec([gh, 'api', '--hostname', host, '-X', 'GET', '--paginate', '--slurp', 'user/repos', ...query], { timeout: 60_000 })
  if (!r.ok) print({ ok: false, ...tools, message: `GitHub didn't list your repositories: ${r.out.split('\n').slice(-3).join(' ')}` })
  const pages = JSON.parse(r.stdout) as { full_name: string; pushed_at: string | null; description: string | null }[][]
  const repos = pages.flat().map((p) => ({ repo: p.full_name, ...(p.pushed_at ? { lastChanged: p.pushed_at.slice(0, 10) } : {}), ...(p.description ? { description: p.description } : {}) }))
  print({ ok: true, ...tools, repos: repos.slice(0, 30), total: repos.length })
}

// 4. Download it, or find it already here.
const { repo } = target!
const folder = resolve(arg('--dir') ?? join(homedir(), 'Shopify', repo.split('/')[1]))
if (existsSync(folder) && readdirSync(folder).length > 0) {
  const origin = await exec(['git', 'remote', 'get-url', 'origin'], { cwd: folder, env: GIT_ENV })
  const there = origin.ok ? parseRepo(origin.stdout) : null
  const same = there?.host.toLowerCase() === host.toLowerCase() && there.repo.toLowerCase() === repo.toLowerCase()
  if (same) print({ ok: true, ...tools, folder, repo, alreadyThere: true })
  print({ ok: false, ...tools, message: `${folder} already has other files in it. Pick another folder with --dir.` })
}
const clone = await exec([gh, 'repo', 'clone', `${host}/${repo}`, folder], { timeout: 30 * 60_000, stallTimeout: 5 * 60_000, env: GIT_ENV })
if (!clone.ok) {
  const notFound = /not found|could not resolve|repository .* does not exist/i.test(clone.out)
  print({
    ok: false,
    ...tools,
    message: notFound
      ? `GitHub has no repository ${repo} that this GitHub account can open. Check the link, or ask the repository's owner to invite this account.`
      : `The download didn't finish: ${clone.out.split('\n').slice(-4).join('\n')}`,
  })
}
print({ ok: true, ...tools, folder, repo, alreadyThere: false })
