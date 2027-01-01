import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {SHARED} from '../scripts/sync-browser-compiler.mjs'
import {check} from '../../dist/compiler/core.mjs'
import {read, has, browserImage, browser} from './helpers.mjs'

test('dist/compiler is a byte-identical copy of the backend compiler modules', () => {
  for (const f of SHARED) assert.equal(read('dist/compiler/' + f).toString(), read('backend/compiler/' + f).toString(), f)
})

test('The browser compiler copy has no Node-only imports', () => {
  for (const f of SHARED) assert.doesNotMatch(read('dist/compiler/' + f).toString(), /from 'node:|require\(/, f)
})

test('Count.png: the PIET-NEXT acceptance program prints 3 in the browser and compiles', {skip: !has('Count.png') && 'Count.png is a local file, not in the repository'}, () => {
  const image = browserImage(read('Count.png'))
  assert.equal(browser(image, '').output, '3')
  const r = check(image)
  assert.equal(r.ok, true)
  assert.deepEqual(r.actions, ['Push 3', 'Write number'])
  // The same program painted on a blank black grid, exactly as PIET-NEXT describes.
  const pixels = new Uint8Array(256).fill(19)
  for (const [x, y, c] of [[0, 0, 1], [1, 0, 1], [2, 0, 1], [3, 0, 2], [3, 1, 2], [2, 2, 15], [3, 2, 15], [4, 2, 15]]) pixels[y * 16 + x] = c
  const painted = {width: 16, height: 16, pixels}
  assert.equal(browser(painted, '').output, '3')
  assert.deepEqual(painted.pixels, image.pixels)
})

test('Pictures that cannot compile report why, and the source pixel where there is one', () => {
  const pixels = new Uint8Array(4).fill(19)
  pixels[0] = 0; pixels[1] = 10 // light red -> cyan: hue +3, shade +1 = Pointer
  // Pointer compiles now; this picture bounces between its two blocks forever.
  const r = check({width: 4, height: 1, pixels})
  assert.equal(r.ok, false)
  assert.equal(r.error.code, 'cycle')
  const black = check({width: 4, height: 1, pixels: new Uint8Array(4).fill(19)})
  assert.equal(black.error.code, 'start-black')
  assert.deepEqual(black.error.at, {x: 0, y: 0})
})
