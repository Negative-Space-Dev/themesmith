// The only way theme work gets pushed in GitHub mode. In order: stop any local dev servers (their watchers
// would put dev-mode files back), format, build, dev-mode check, theme checks, commit, pull, push, then the
// preview: the theme Shopify connected to this branch once the push reaches it, otherwise the branch's
// development theme (see lib/preview.ts). Stops at the first failing step and prints JSON naming it. The GitHub
// fetch and the theme lookup run while the build and checks do.
// Usage: bun save.ts --message "Update homepage hero text" [--no-push]
//        [--onto-protected-branch]  only after the person explicitly confirmed this push to a protected branch
//        [--force-with-lease]       only after the person explicitly confirmed replacing what is on GitHub for this
//                                   work branch (never a protected one): it overwrites the branch on GitHub, but only
//                                   if nobody pushed to it since this save fetched it
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultBranch, GIT_ENV } from './lib/git.ts'
import { stopDev } from './lib/dev.ts'
import { exec } from './lib/exec.ts'
import { changedThemeFiles, findThemes, updatePreview, type Failure } from './lib/preview.ts'
import { isProtectedBranch } from './lib/profile.ts'
import { arg, locateOrFail, Run } from './lib/run.ts'

const ENV = { ...process.env, ...GIT_ENV }

function git(...args: string[]) {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: ENV })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

// Names Git prints, NUL-separated (-z) so they come back unquoted.
const names = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8', env: ENV }).stdout.split('\0').filter(Boolean)

// Changed and new files, by their real names: -z keeps Git from quoting names with spaces or accents. A rename is
// followed by its old name, which is skipped.
function changedFiles(): string[] {
  const fields = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8', env: ENV }).stdout.split('\0')
  const files: string[] = []
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].length < 4) continue
    files.push(fields[i].slice(3))
    if (fields[i][0] === 'R' || fields[i][0] === 'C') i++
  }
  return files.filter((file) => existsSync(join(root, file)))
}

// The files to format and check. While a merge from `start.ts --update` waits to be saved, a file it brought in as
// the base branch has it was formatted and checked there already, so only files that differ from it count — even
// if an earlier failed save unstaged a base-added file back into an untracked file.
function filesToPrepare(): string[] {
  const changed = changedFiles()
  if (!merging) return changed
  const untrackedDiff = names('ls-files', '--others', '--exclude-standard', '-z').filter((f) => {
    const base = spawnSync('git', ['show', `MERGE_HEAD:${f}`], { cwd: root, env: ENV })
    if (base.status !== 0) return true
    try {
      return !readFileSync(join(root, f)).equals(base.stdout)
    } catch {
      return true
    }
  })
  const differ = new Set([...names('diff', '--name-only', '-z', 'MERGE_HEAD'), ...untrackedDiff])
  return changed.filter((f) => differ.has(f))
}

// Files about to be saved that still hold the <<<<<<< ======= >>>>>>> markers of a merge someone didn't finish
// combining (after `start.ts --update`, say).
function conflictMarkers(): string[] {
  const check = spawnSync('git', ['-c', 'core.quotepath=false', 'diff', '--cached', '--check'], { cwd: root, encoding: 'utf8', env: ENV }).stdout
  return [...new Set([...check.matchAll(/^(.+?):\d+: leftover conflict marker$/gm)].map((m) => m[1]))]
}

// Dev-mode markers in what Git holds, not the folder: `:` is what is staged for the commit, `HEAD` what gets pushed.
function devModeIn(ref: ':' | 'HEAD'): string[] {
  return profile.devModeMarkers
    .filter((m) => {
      const r = spawnSync('git', ['show', `${ref === ':' ? ':' : 'HEAD:'}${m.file}`], { cwd: root, encoding: 'utf8', env: ENV })
      return r.status === 0 && r.stdout.includes(m.contains)
    })
    .map((m) => `${m.file} contains "${m.contains}"`)
}

function failWith(f: Failure): never {
  const { step, message, ok: _, ...extra } = f
  run.fail(step, message, extra)
}

const { root, profile } = locateOrFail()
const run: Run = new Run(root)
const message = arg('--message')
const push = !process.argv.includes('--no-push')
if (!message) run.fail('arguments', 'Pass --message "<what changed, in plain words>".')

const branch = git('branch', '--show-current').out
if (!branch) run.fail('branch', 'Not on a branch (detached HEAD). Create or switch to a branch first.')
const forceWithLease = process.argv.includes('--force-with-lease')
if (forceWithLease && isProtectedBranch(profile, branch)) {
  run.fail('branch', `"${branch}" is protected, so it is never force-pushed. Nothing was saved. The person can do that on GitHub themselves.`)
}
if (isProtectedBranch(profile, branch) && !process.argv.includes('--onto-protected-branch')) {
  run.fail('branch', `"${branch}" is protected. Create a new branch for this work before saving.`)
}

if (stopDev(root) > 0) run.ok('local preview', 'stopped, so its dev-mode files stay out of the build')

// Fetching the branch also tells whether it is on GitHub yet: a branch that isn't fails with "couldn't find
// remote ref".
const fetched = push ? exec(['git', 'fetch', 'origin', branch], { cwd: root, timeout: 120_000, env: GIT_ENV }) : null
const themesFound = push ? findThemes(root, profile, branch) : null
// A merge `start.ts --update` brought in, waiting for this save to commit it.
const merging = git('rev-parse', '-q', '--verify', 'MERGE_HEAD').ok
await run.prepare(profile, filesToPrepare())

// Takes everything back out of the commit-to-be, leaving the folder as it is. Unlike `git reset`, it keeps an
// unfinished merge, so the next save still commits it as one.
const unstage = () => git('restore', '--staged', '--', ':/')

let committed: string[] = []
git('add', '-A')
// A submodule holding files its build wrote counts as changed, yet has nothing to commit.
if (merging || !git('diff', '--cached', '--quiet').ok) {
  const unmerged = conflictMarkers()
  if (unmerged.length > 0) {
    unstage()
    run.fail('conflicts', `These files still have <<<<<<< ======= >>>>>>> markers from combining two versions: ${unmerged.join(', ')}. Combine both versions in each and remove the markers, then save again. Nothing was saved.`, { files: unmerged })
  }
  // The last word on dev mode is what Git is about to save, whatever happened in the folder since the build.
  const staged = devModeIn(':')
  if (staged.length > 0) {
    unstage()
    run.fail('dev mode check', `Dev-mode files were about to be saved: ${staged.join('; ')}. Nothing was saved. Run the build and save again.`)
  }
  const commit = git('commit', '-m', message!)
  if (!commit.ok) run.fail('commit', commit.out)
  run.ok('commit', git('log', '-1', '--format=%h %s').out)
  // Everything uncommitted is saved, so the agent checks this list against what it changed.
  // Compared with the branch's previous commit, so a merge lists what it brought in too (`git show` lists nothing
  // for a merge).
  const vsParent = git('diff', '--name-only', 'HEAD^1', 'HEAD')
  committed = (vsParent.ok ? vsParent : git('show', '--name-only', '--format=', 'HEAD')).out.split('\n').filter(Boolean)
} else {
  run.ok('commit', 'nothing new to commit')
}

if (!push) run.finish({ committed })

const remote = await fetched!
if (!remote.ok && !/couldn't find remote ref/i.test(remote.out)) run.fail('pull', `Could not get "${branch}" from GitHub:\n${remote.out}`)
// What GitHub has on this branch that this folder doesn't: what a force-push would drop.
const githubOnly = () => git('log', '--format=%h %s', `HEAD..origin/${branch}`).out.split('\n').filter(Boolean)
// The version of the branch this save fetched: a force-push replaces only that, never anything pushed since.
const lease = remote.ok ? git('rev-parse', `origin/${branch}`).out : null
// Combining with GitHub happens only when GitHub has something new. Unpushed work that includes a merge commit
// (bringing the base branch in, say) is merged with it, since a rebase would flatten the merge and copy the base
// branch's commits; otherwise it is rebased, for a straight history.
const newOnGitHub = remote.ok && !forceWithLease ? githubOnly() : []
if (newOnGitHub.length > 0) {
  const hasMerge = git('rev-list', '--merges', '--max-count=1', `origin/${branch}..HEAD`).out !== ''
  const pull = hasMerge ? git('merge', '--no-edit', `origin/${branch}`) : git('rebase', `origin/${branch}`)
  if (!pull.ok) {
    git(hasMerge ? 'merge' : 'rebase', '--abort')
    run.fail(
      'pull',
      `Someone else changed "${branch}" on GitHub and it conflicts with this work. Combine their changes with this work and save again. Only if the person confirms that what is on GitHub should be replaced, save with --force-with-lease, which drops the GitHub commits listed in githubOnly.\n${pull.out}`,
      { githubOnly: newOnGitHub }
    )
  }
  run.ok('pull', `brought in ${newOnGitHub.length} commit(s) from GitHub by ${hasMerge ? 'merging' : 'rebasing'}`)
}
const pushing = devModeIn('HEAD')
if (pushing.length > 0) run.fail('dev mode check', `What would be pushed has dev-mode files: ${pushing.join('; ')}. Nothing was pushed.`)

// The theme files this push carries: since the branch's last push, or for a new branch, since it left the base.
const mergeBase = git('merge-base', 'HEAD', `origin/${defaultBranch(root) ?? 'main'}`)
const files = await changedThemeFiles(root, remote.ok ? `origin/${branch}` : mergeBase.ok ? mergeBase.out : null)

const dropped = forceWithLease && lease ? githubOnly() : []
// The full name on both sides, so the push goes to this branch on GitHub whatever push.default or the upstream says.
const ref = `refs/heads/${branch}`
const pushed = forceWithLease && lease ? git('push', `--force-with-lease=${ref}:${lease}`, '-u', 'origin', `HEAD:${ref}`) : git('push', '-u', 'origin', `HEAD:${ref}`)
if (!pushed.ok) {
  run.fail(
    'push',
    forceWithLease && /stale info|rejected/.test(pushed.out)
      ? `Someone pushed to "${branch}" after this save fetched it, so nothing was replaced. Save again to see their changes.`
      : // Git never asks for a password here (GIT_ENV): a missing or expired GitHub sign-in fails right away.
        /could not read Username|terminal prompts disabled|Authentication failed|Permission denied|403/i.test(pushed.out)
        ? `GitHub didn't accept this computer's sign-in, so nothing was pushed. Run \`bun login.ts github\`, then save again. Git said: ${pushed.out}`
        : pushed.out
  )
}
run.ok('push', dropped.length ? `origin/${branch}, replacing ${dropped.length} commit(s) that were only on GitHub: ${dropped.join('; ')}` : `origin/${branch}`)

const found = await themesFound!
if (!found.ok) failWith(found)
const preview = await updatePreview(root, profile, branch, found, files)
if (!preview.ok) failWith(preview)
run.ok('preview', preview.kind === 'connected' ? `"${preview.name}", connected to this branch, has the changes` : `development theme "${preview.name}" updated`)
if (preview.removedDevelopment) run.ok('old preview', `deleted development theme "${preview.removedDevelopment}": the connected theme replaces it`)
run.finish({
  committed,
  preview: preview.preview,
  editor: preview.editor,
  previewTheme: { kind: preview.kind, name: preview.name },
  // Shown under the preview link, as is.
  ...(preview.connectTip ? { connectTip: preview.connectTip } : {}),
})
