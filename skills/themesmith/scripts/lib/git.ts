import { spawnSync } from 'node:child_process'

// Git's messages in English whatever the person's language, so the scripts can recognize them.
export const GIT_ENV = { LC_ALL: 'C' }

function git(root: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } })
  return r.status === 0 ? r.stdout.trim() : ''
}

// In order of preference: GitHub's branches before local ones, which can be left over from before a rename.
const BRANCH_REFS = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']

// The branch work starts from and merges back into: the one origin/HEAD names, else main or master. Null when
// the repository has neither. A clone sets origin/HEAD; a repository that was pushed to GitHub from this folder
// has none until setup runs `git remote set-head origin --auto`.
export function defaultBranch(root: string): string | null {
  const head = git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '')
  if (head) return head
  const present = git(root, 'for-each-ref', '--format=%(refname)', ...BRANCH_REFS).split('\n')
  return BRANCH_REFS.find((ref) => present.includes(ref))?.split('/').at(-1) ?? null
}

// Whether origin is on GitHub, also behind an SSH host alias (`git@github-work:org/theme.git`, with
// `Host github-work` / `HostName github.com` in ~/.ssh/config), which `ssh -G` resolves without connecting.
export function onGitHub(origin: string): boolean {
  if (/(^|[@/.])github\.com[:/]/i.test(origin)) return true
  const host = origin.match(/^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/]/)?.[1]
  if (!host || /^https?$/i.test(host)) return false
  const r = spawnSync('ssh', ['-G', host], { encoding: 'utf8', timeout: 5_000 })
  return r.status === 0 && /^hostname\s+github\.com\s*$/im.test(r.stdout)
}

// The GitHub hostname for an origin URL (supporting GitHub Enterprise and SSH host aliases), defaulting to
// github.com for local paths or missing remotes.
export function githubHost(origin: string): string {
  const trimmed = origin.trim()
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(trimmed)) return 'github.com'
  const https = trimmed.match(/^https?:\/\/(?:[^@/\s]+@)?([^:/\s]+)/i)?.[1]
  if (https) return https.toLowerCase()
  const ssh = trimmed.match(/^(?:ssh:\/\/)?(?:[^@/\s]+@)?([^:/\\\s]+)[:/]/)?.[1]
  if (!ssh) return 'github.com'
  if (/^github\.com$/i.test(ssh)) return 'github.com'
  const r = spawnSync('ssh', ['-G', ssh], { encoding: 'utf8', timeout: 5_000 })
  const resolved = r.status === 0 ? r.stdout.match(/^hostname\s+(\S+)\s*$/im)?.[1] : undefined
  if (resolved && resolved.includes('.')) return resolved.toLowerCase()
  return ssh.includes('.') ? ssh.toLowerCase() : 'github.com'
}

// The repository's name from its origin: git@github.com:acme/theme.git, https://github.com/acme/theme and a local
// C:\\repos\\theme.git are all "theme".
export function repoNameOf(origin: string): string | null {
  return origin.trim().match(/([^/:\\]+?)(?:\.git)?[/\\]?$/)?.[1] ?? null
}
