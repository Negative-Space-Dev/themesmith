import { expect, test } from 'bun:test'
import { parseProfile } from '../scripts/lib/profile.ts'

const base = { store: 'example.myshopify.com', mode: 'github' }

test('optional submodules default to none', () => {
  expect(parseProfile(base).optionalSubmodules).toEqual({})
})

test('reads optional submodules with the files each one builds', () => {
  const optionalSubmodules = { cart: ['assets/CART_*', 'snippets/cart.liquid'], 'apps/rewards': ['assets/rewards.js'] }
  expect(parseProfile({ ...base, optionalSubmodules }).optionalSubmodules).toEqual(optionalSubmodules)
})

test.each<[unknown, string]>([
  [['cart'], 'optionalSubmodules must be an object'],
  [{ cart: [] }, 'optionalSubmodules["cart"] must list the files'],
  [{ cart: 'snippets/cart.liquid' }, 'optionalSubmodules["cart"] must be an array'],
  [{ cart: [''] }, 'optionalSubmodules["cart"][0] must be a non-empty string'],
  ...['', '.', './cart', 'cart/', '/cart', '../cart', 'apps//cart', 'C:/cart', 'apps\\cart'].map((path): [unknown, string] => [{ [path]: ['assets/cart.js'] }, `optionalSubmodules[${JSON.stringify(path)}]: the key must be the submodule's path`]),
])('refuses optional submodules %j', (optionalSubmodules, message) => {
  expect(() => parseProfile({ ...base, optionalSubmodules })).toThrow(message)
})
