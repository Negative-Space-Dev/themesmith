import { afterEach, beforeEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { RULE_REGISTRY } from '../scripts/lib/rule-registry'

const CLI = resolve(import.meta.dir, '../scripts/cli.ts')
let dir: string

function write(file: string, content: string) {
  mkdirSync(join(dir, dirname(file)), { recursive: true })
  writeFileSync(join(dir, file), content)
}

function run(...args: string[]) {
  return spawnSync('bun', [CLI, ...args], { cwd: dir, encoding: 'utf8', timeout: 20_000 })
}

// Each finding as "<rule ID> <file>:<line>".
function findings(stdout: string): string[] {
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t').slice(0, 2).join(' '))
}

function check(category: string, ...files: string[]): string[] {
  return findings(run('check', category, ...files).stdout)
}

function detect(...files: string[]): string[] {
  return spawnSync('bun', [CLI, 'detect', ...files], { cwd: dir, encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'theme-code-review-'))
  spawnSync('git', ['init', '-q'], { cwd: dir })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

test('MODAL-01 flags the modal container, not the parts inside it', () => {
  write(
    'snippets/cart-drawer.liquid',
    [
      '<div class="cart-drawer">',
      '  <div class="cart-drawer__header">',
      '    <button class="modal-close drawer-toggle">Close</button>',
      '  </div>',
      '  <div class="modal-backdrop"></div>',
      '</div>',
    ].join('\n')
  )
  expect(check('modals-dialogs', 'snippets/cart-drawer.liquid')).toEqual(['MODAL-01 snippets/cart-drawer.liquid:1'])
})

test('LIQUID-01 leaves nested loops over small lists alone and flags those over products', () => {
  write(
    'sections/product.liquid',
    [
      '{% for option in product.options_with_values %}',
      '  {% for value in option.values %}{{ value }}{% endfor %}',
      '{% endfor %}',
      '{% for block in section.blocks %}',
      '  {% for item in block.settings.collection.products limit: 4 %}{{ item.title }}{% endfor %}',
      '{% endfor %}',
    ].join('\n')
  )
  expect(check('liquid-performance', 'sections/product.liquid').filter((f) => f.startsWith('LIQUID-01'))).toEqual(['LIQUID-01 sections/product.liquid:5'])
})

test('LIQUID-01 sees loops written inside a {% liquid %} tag', () => {
  write(
    'snippets/list.liquid',
    ['{%- liquid', '  for collection in collections', '    for product in collection.products', '      echo product.title', '    endfor', '  endfor', '-%}'].join('\n')
  )
  expect(check('liquid-performance', 'snippets/list.liquid').filter((f) => f.startsWith('LIQUID-01'))).toEqual(['LIQUID-01 snippets/list.liquid:3'])
})

test('Liquid checks skip JavaScript files', () => {
  write('assets/filters.js', 'const names = collections.map((c) => c.title)\n')
  expect(check('liquid-performance', 'assets/filters.js')).toEqual([])
})

test('a > inside Liquid in an <img> tag does not cut the tag short', () => {
  write(
    'snippets/card.liquid',
    '<img src="{{ image | image_url: width: 600 }}" {% if forloop.index > 2 %}loading="lazy"{% endif %} width="600" height="400" alt="{{ image.alt | escape }}" srcset="{{ image | image_url: width: 300 }} 300w">\n'
  )
  expect(check('images', 'snippets/card.liquid').filter((f) => !f.startsWith('IMG-05'))).toEqual([])
})

test('IMG-03 reads an image_tag call wrapped across lines as one call', () => {
  write(
    'snippets/hero.liquid',
    [
      '{{',
      '  section.settings.image',
      '  | image_url: width: 1600',
      '  | image_tag:',
      "    widths: '400, 800, 1600',",
      "    sizes: '100vw'",
      '}}',
      '{{ section.settings.logo | image_url: width: 200 | image_tag }}',
    ].join('\n')
  )
  expect(check('images', 'snippets/hero.liquid')).toEqual(['IMG-03 snippets/hero.liquid:8'])
})

test('Tailwind checks apply only to themes that use Tailwind, and see arbitrary values behind variants', () => {
  write('snippets/plain.liquid', '<div class="page-width">Hi</div>\n')
  expect(detect('snippets/plain.liquid')).not.toContain('tailwind')

  write('package.json', JSON.stringify({ devDependencies: { tailwindcss: '4.0.0' } }))
  write('snippets/banner.liquid', '<div class="md:w-[347px] hover:bg-[#ff0000]">Sale</div>\n')
  expect(detect('snippets/banner.liquid')).toContain('tailwind')
  expect(check('tailwind', 'snippets/banner.liquid')).toEqual(['TW-01 snippets/banner.liquid:1', 'TW-03 snippets/banner.liquid:1'])
})

test('a line closing two loops, or opening and closing one, keeps loop depth right', () => {
  write(
    'sections/grid.liquid',
    [
      '{% for block in section.blocks %}',
      '  {% for product in block.settings.collection.products limit: 4 %}{{ product.title }}',
      '  {% endfor %}{% endfor %}',
      '{% for product in collection.products limit: 4 %}{{ product.title }}{% endfor %}',
      '{% for block in section.blocks %}{% for variant in block.settings.product.variants %}{% endfor %}{% endfor %}',
      '{% for product in collection.products limit: 4 %}{{ product.title }}{% endfor %}',
    ].join('\n')
  )
  expect(check('liquid-performance', 'sections/grid.liquid').filter((f) => f.startsWith('LIQUID-01'))).toEqual([
    'LIQUID-01 sections/grid.liquid:2',
    'LIQUID-01 sections/grid.liquid:5',
  ])
})

test('commented-out and raw code is never flagged, and line numbers stay exact', () => {
  write(
    'snippets/legacy.liquid',
    [
      '{% comment %}',
      "  {% include 'old' %}",
      '  <img src="/old.png">',
      '{% endcomment %}',
      '{%- comment -%}{{ product | json }}{%- endcomment -%}',
      '<!-- <img src="/hidden.png"> -->',
      "{% raw %}{% include 'x' %}<img src=\"b.png\">{% endraw %}",
      "{% # assign stamp = 'now' | date: '%Y' %}",
      '{%- liquid',
      "  # include 'legacy'",
      "  render 'card', product: product",
      '-%}',
      "{{ '<!--' }}<img src=\"{{ image | image_url }}\" srcset=\"{{ image | image_url }} 1x\" width=\"1\" height=\"1\" alt=\"\">",
      '<!-- a real comment -->',
      "{% include 'real' %}",
    ].join('\n')
  )
  expect(check('liquid-performance', 'snippets/legacy.liquid')).toEqual([
    'LIQUID-07 snippets/legacy.liquid:11',
    'LIQUID-04 snippets/legacy.liquid:15',
  ])
  expect(check('images', 'snippets/legacy.liquid')).toEqual(['IMG-05 snippets/legacy.liquid:13'])
})

test('check all runs only the categories detected, so Tailwind checks skip a theme without Tailwind', () => {
  write('package.json', JSON.stringify({ devDependencies: { tailwindcss: '4.0.0' } }))
  write('theme/layout/theme.liquid', '<html></html>\n')
  write('theme/snippets/promo.liquid', '<div class="w-[347px]"><img src="{{ img | image_url }}" alt=""></div>\n')
  // The Tailwind package.json sits above the theme's root, so it belongs to another project.
  expect(detect('theme/snippets/promo.liquid')).toEqual(['images'])
  expect(check('all', 'theme/snippets/promo.liquid')).toEqual([
    'IMG-01 theme/snippets/promo.liquid:1',
    'IMG-03 theme/snippets/promo.liquid:1',
    'IMG-05 theme/snippets/promo.liquid:1',
  ])

  write('theme/tailwind.config.js', 'export default {}\n')
  expect(check('all', 'theme/snippets/promo.liquid')).toContain('TW-01 theme/snippets/promo.liquid:1')
})

test('Liquid inside a class attribute is not read as Tailwind utilities', () => {
  write('tailwind.config.js', 'export default {}\n')
  write(
    'snippets/card.liquid',
    `<div class="{{ classes[0] }} {% if settings['full'] %}w-full{% else %}w-1/2{% endif %} p-[3px]">Card</div>\n`
  )
  expect(check('tailwind', 'snippets/card.liquid')).toEqual(['TW-01 snippets/card.liquid:1'])
})

test('a tag written across lines gets one Tailwind finding, on the line of its class attribute', () => {
  write('tailwind.config.js', 'export default {}\n')
  write('snippets/banner.liquid', ['<div', '  id="banner"', '  class="w-[347px] text-[#ff0000]"', '>Sale</div>'].join('\n'))
  write('components/Badge.jsx', 'export const Badge = () => <span className="m-[3px]">New</span>\n')
  write('assets/app.css', '.badge { @apply p-[3px]; }\n')
  write('assets/vendor.min.js', 'el.className = "w-[1px]"\n')
  expect(check('tailwind', 'snippets/banner.liquid', 'components/Badge.jsx', 'assets/app.css', 'assets/vendor.min.js')).toEqual([
    'TW-01 components/Badge.jsx:1',
    'TW-01 assets/app.css:1',
    'TW-01 snippets/banner.liquid:3',
    'TW-03 snippets/banner.liquid:3',
  ])
})

test('an unclosed Liquid tag inside an HTML tag neither stalls the scan nor hides the tags after it', () => {
  write(
    'snippets/broken.liquid',
    `<img src="a.jpg" ${'{{ x }} '.repeat(40)}{% if lazy \n<img src="b.jpg" srcset="b.jpg 1x" width="1" height="1" alt="">\n`
  )
  const started = performance.now()
  expect(check('images', 'snippets/broken.liquid')).toEqual(['IMG-05 snippets/broken.liquid:2'])
  expect(performance.now() - started).toBeLessThan(10_000)
})

test('LIQUID-03 flags global collections lookups, not a product\'s collections', () => {
  write(
    'snippets/tags.liquid',
    ['{{ product.collections[0].title }} {{ product.collections.first.handle }}', "{{ collections['sale'].title }}", '{{ linklists.main-menu.title }}'].join('\n')
  )
  expect(check('liquid-performance', 'snippets/tags.liquid').filter((f) => f.startsWith('LIQUID-03'))).toEqual([
    'LIQUID-03 snippets/tags.liquid:2',
    'LIQUID-03 snippets/tags.liquid:3',
  ])
})

test('LIQUID-07 flags whole objects passed under any name, not their primitive fields', () => {
  write(
    'sections/featured.liquid',
    [
      "{% render 'card', card_product: product %}",
      "{% render 'card', product: section.settings.product %}",
      "{% render 'card', item: card_product %}",
      "{% render 'price', product_title: product.title, price: variant.price, show_badge: true %}",
      "{% render 'variant-picker',",
      '  product_id: product.id,',
      '  selected: product.selected_or_first_available_variant',
      '%}',
    ].join('\n')
  )
  expect(check('liquid-performance', 'sections/featured.liquid').filter((f) => f.startsWith('LIQUID-07'))).toEqual([
    'LIQUID-07 sections/featured.liquid:1',
    'LIQUID-07 sections/featured.liquid:2',
    'LIQUID-07 sections/featured.liquid:3',
    'LIQUID-07 sections/featured.liquid:5',
  ])
})

test('data- attributes do not stand in for the real ones', () => {
  write('snippets/media.liquid', '<img src="{{ img | image_url }}" srcset="{{ img | image_url }} 1x" data-width="10" data-height="10" data-alt="x">\n')
  write('snippets/modal.liquid', '<div class="modal" data-role="dialog" data-aria-label="x"></div>\n<div role="dialog" data-aria-label="x"></div>\n')
  write('snippets/clip.liquid', '<video data-poster="p.jpg" data-autoplay data-lazy-video></video>\n<video autoplay data-muted data-playsinline poster="p.jpg" data-lazy-video></video>\n')
  expect(check('images', 'snippets/media.liquid')).toEqual([
    'IMG-01 snippets/media.liquid:1',
    'IMG-04 snippets/media.liquid:1',
    'IMG-05 snippets/media.liquid:1',
  ])
  expect(check('modals-dialogs', 'snippets/modal.liquid')).toEqual(['MODAL-01 snippets/modal.liquid:1', 'MODAL-02 snippets/modal.liquid:2'])
  expect(check('video', 'snippets/clip.liquid')).toEqual(['VID-01 snippets/clip.liquid:1', 'VID-02 snippets/clip.liquid:2', 'VID-02 snippets/clip.liquid:2'])
})

test('IMG-05 is reported once per <img>, naming a hardcoded URL', () => {
  write('snippets/logo.liquid', '<img src="https://cdn.example.com/logo.png" width="10" height="10" alt="Logo">\n')
  const r = run('check', 'images', 'snippets/logo.liquid')
  expect(findings(r.stdout)).toEqual(['IMG-05 snippets/logo.liquid:1'])
  expect(r.stdout).toContain('hardcoded image URL')
})

test('VID-03 accepts loading=lazy on a video iframe, quoted or not', () => {
  write(
    'sections/video.liquid',
    [
      '<iframe src="https://www.youtube.com/embed/x" loading=lazy></iframe>',
      "<iframe src=\"https://player.vimeo.com/video/1\" loading='lazy'></iframe>",
      '<iframe src="https://www.youtube.com/embed/y" loading="lazy"></iframe>',
      '<iframe src="https://www.youtube.com/embed/z" data-loading="lazy" loading=lazyish></iframe>',
    ].join('\n')
  )
  expect(check('video', 'sections/video.liquid')).toEqual(['VID-03 sections/video.liquid:4'])
})

test('handles bracket property access, quoted strings, expression classes, lazy prefixes, modal markers, and <!-- inside attributes', () => {
  write(
    'snippets/edge.liquid',
    [
      "{% render 'card', title: product['title'] %}",
      "{% render 'card', title: 'Shop: product' %}",
      "{% render 'card', item: section.settings['product'] %}",
      '<iframe src="https://www.youtube.com/embed/a" loading=lazy.jpg></iframe>',
      '<iframe src="https://www.youtube.com/embed/b" loading=lazy/foo></iframe>',
      '<div data-marker="<!--">',
      '<img src="{{ img | image_url }}">',
      '<!-- real comment -->',
    ].join('\n')
  )
  expect(check('liquid-performance', 'snippets/edge.liquid')).toEqual(['LIQUID-07 snippets/edge.liquid:3'])
  expect(check('video', 'snippets/edge.liquid')).toEqual(['VID-03 snippets/edge.liquid:4', 'VID-03 snippets/edge.liquid:5'])
  expect(check('images', 'snippets/edge.liquid')).toContain('IMG-01 snippets/edge.liquid:7')

  write('snippets/modal-only.liquid', '<div class="newsletter-dialog"></div>\n<div role=dialog></div>\n')
  expect(check('all', 'snippets/modal-only.liquid')).toEqual(['MODAL-01 snippets/modal-only.liquid:1', 'MODAL-02 snippets/modal-only.liquid:2'])

  write('package.json', JSON.stringify({ devDependencies: { tailwindcss: '^4.0.0' } }))
  write('src/badge.tsx', 'export const Badge = () => <span class={"w-[347px]"} />\n')
  expect(check('tailwind', 'src/badge.tsx')).toEqual(['TW-01 src/badge.tsx:1'])
})

test('a diff with no theme source files is nothing to check, not an error', () => {
  write('templates/index.json', '{}\n')
  for (const args of [['check', 'all', 'templates/index.json'], ['detect', 'templates/index.json']]) {
    const r = run(...args)
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('no reviewable theme source files')
  }
  expect(run('check').status).toBe(2)
  expect(run('check', 'nope', 'snippets/a.liquid').status).toBe(2)
})

test('an unreadable path is skipped with a warning, and exit 2 means none could be read', () => {
  write('snippets/a.liquid', '<img src="{{ img | image_url }}">\n')
  const r = run('check', 'images', 'snippets/missing.liquid', 'snippets/a.liquid')
  expect(r.status).toBe(1)
  expect(r.stderr).toContain('snippets/missing.liquid')
  expect(findings(r.stdout)).toContain('IMG-01 snippets/a.liquid:1')

  const none = run('check', 'images', 'snippets/missing.liquid', 'snippets')
  expect(none.status).toBe(2)
  expect(none.stdout).toBe('')
})

test('the rule registry, rule files, and checklist indexes agree', () => {
  const skill = resolve(import.meta.dir, '..')
  const items = new Map<string, { title: string; rule: string }>()
  for (const file of readdirSync(join(skill, 'checklist'))) {
    if (!file.endsWith('.md') || file === 'README.md' || file === '_SCHEMA.md') continue
    const index = readFileSync(join(skill, 'checklist', file), 'utf8')
    for (const [, id, title, rule] of index.matchAll(/^#### ([A-Z]+-\d+) — (.+)\n[\s\S]*?^- \*\*rule:\*\* (\S+)/gm)) {
      items.set(id, { title: title.replaceAll('`', ''), rule })
    }
  }
  const ruleFiles = readdirSync(join(skill, 'rules')).filter((file) => file.endsWith('.mdc'))

  expect([...items.keys()].sort()).toEqual(RULE_REGISTRY.map((entry) => entry.id).sort())
  expect(ruleFiles.sort()).toEqual(RULE_REGISTRY.map((entry) => `${entry.slug}.mdc`).sort())
  for (const entry of RULE_REGISTRY) {
    const mdc = readFileSync(join(skill, 'rules', `${entry.slug}.mdc`), 'utf8')
    expect({ id: entry.id, title: items.get(entry.id)?.title, rule: items.get(entry.id)?.rule }).toEqual({
      id: entry.id,
      title: entry.title,
      rule: `rules/${entry.slug}.mdc`,
    })
    expect(mdc.match(/^id: (.+)$/m)?.[1]).toBe(entry.id)
    expect(mdc.match(/^description: (.+)$/m)?.[1]).toBe(JSON.stringify(entry.description))
    expect(mdc.match(/^# (.+)$/m)?.[1]).toBe(`${entry.id} — ${entry.title}`)
  }
})
