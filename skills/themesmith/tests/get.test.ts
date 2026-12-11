// Downloading a theme onto a computer that doesn't have it: which repository, where it goes, and what happens when
// it is already there.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseRepo } from '../scripts/lib/git.ts'
import { installCommand, pathWith, removeDir } from './helpers.ts'

const GET = resolve(import.meta.dir, '../scripts/get.ts')
let dir: string
let home: string

// Like the GitHub CLI, signed in: lists two repositories, and `repo clone` makes a Git repository whose origin is
// the one asked for, the way `gh repo clone` does over HTTPS.
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'themesmith-get-'))
  home = join(dir, 'home')
  mkdirSync(home)
  installCommand(
    join(dir, 'bin'),
    'gh',
    `const { spawnSync } = require('child_process')
const a = process.argv.slice(2)
const line = a.join(' ')
if (line === '--version') { console.log('gh version 2.60.0 (2025-01-01)'); process.exit(0) }
if (line.startsWith('auth status') || line.startsWith('auth setup-git')) process.exit(0)
if (a[0] === 'api' && line.includes('user/repos -f affiliation=owner,collaborator,organization_member -f sort=pushed -f per_page=100')) {
  console.log(JSON.stringify([[{ full_name: 'acme/storefront', pushed_at: '2026-12-01T10:00:00Z', description: 'Our theme' }], [{ full_name: 'acme/tools', pushed_at: '2026-11-01T10:00:00Z', description: null }, { full_name: 'acme/empty', pushed_at: null, description: null }]]))
  process.exit(0)
}
if (a[0] === 'repo' && a[1] === 'clone') {
  const [host, owner, name] = a[2].split('/')
  if (name === 'missing') { console.error('GraphQL: Could not resolve to a Repository with the name ' + owner + '/' + name + '.'); process.exit(1) }
  spawnSync('git', ['init', '-q', a[3]])
  spawnSync('git', ['-C', a[3], 'remote', 'add', 'origin', 'https://' + host + '/' + owner + '/' + name + '.git'])
  require('fs').writeFileSync(a[3] + '/README.md', 'theme')
  process.exit(0)
}
process.exit(1)
`
  )
})

afterEach(() => removeDir(dir))

function get(...args: string[]) {
  const r = spawnSync(process.execPath, [GET, ...args], { cwd: home, encoding: 'utf8', timeout: 60_000, env: { ...process.env, PATH: pathWith(join(dir, 'bin')), HOME: home, USERPROFILE: home } })
  return { code: r.status, json: JSON.parse(r.stdout) }
}

test('reads a repository from a link, an SSH address, host/owner/name, or owner/name', () => {
  expect(parseRepo('https://github.com/acme/storefront')).toEqual({ host: 'github.com', repo: 'acme/storefront' })
  expect(parseRepo('https://github.com/acme/storefront.git/')).toEqual({ host: 'github.com', repo: 'acme/storefront' })
  expect(parseRepo('git@github.com:acme/storefront.git')).toEqual({ host: 'github.com', repo: 'acme/storefront' })
  expect(parseRepo('github.example.com/acme/storefront')).toEqual({ host: 'github.example.com', repo: 'acme/storefront' })
  expect(parseRepo('acme/storefront')).toEqual({ host: 'github.com', repo: 'acme/storefront' })
  expect(parseRepo('just words')).toBeNull()
})

test('without a repository, lists the ones the person can open, most recently changed first', () => {
  const r = get()
  expect(r.code).toBe(0)
  expect(r.json).toMatchObject({
    ok: true,
    repos: [
      { repo: 'acme/storefront', lastChanged: '2026-12-01', description: 'Our theme' },
      { repo: 'acme/tools', lastChanged: '2026-11-01' },
      // Never pushed to: GitHub has no date for it.
      { repo: 'acme/empty' },
    ],
    total: 3,
  })
})

test('downloads the theme to Shopify/<name> in the home folder, and finds it there the next time', () => {
  const first = get('https://github.com/acme/storefront')
  expect(first.json).toEqual({ ok: true, folder: join(home, 'Shopify', 'storefront'), repo: 'acme/storefront', alreadyThere: false })
  const again = get('git@github.com:acme/storefront.git')
  expect(again.json).toEqual({ ok: true, folder: join(home, 'Shopify', 'storefront'), repo: 'acme/storefront', alreadyThere: true })
})

test('downloads to --dir, and refuses a folder that already holds something else', () => {
  expect(get('acme/storefront', '--dir', join(dir, 'themes', 'store')).json).toMatchObject({ ok: true, folder: join(dir, 'themes', 'store') })
  const taken = join(dir, 'taken')
  mkdirSync(taken)
  writeFileSync(join(taken, 'notes.txt'), 'mine')
  const r = get('acme/storefront', '--dir', taken)
  expect(r.code).toBe(1)
  expect(r.json.message).toContain('already has other files in it')
})

test('says in plain words when the account can\'t open the repository', () => {
  const r = get('acme/missing')
  expect(r.code).toBe(1)
  expect(r.json.message).toBe('GitHub has no repository acme/missing that this GitHub account can open. Check the link, or ask the repository\'s owner to invite this account.')
})

test('refuses something that isn\'t a repository before installing or signing in to anything', () => {
  const r = get('not a repo')
  expect(r.code).toBe(1)
  expect(r.json.message).toContain("isn't a GitHub repository")
})
