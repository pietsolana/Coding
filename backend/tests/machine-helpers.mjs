// Helpers for comparing compiled state machines with the browser interpreter.
import {browser, linePicture, BLACK} from './helpers.mjs'
import {evaluate} from '../compiler/index.mjs'
import {check} from '../compiler/core.mjs'
import {ringPicture} from '../scripts/make-loop-fixtures.mjs'
const WHITE = 18

/**
 * The browser reads text; the compiled program reads u64 words. Builds the
 * browser input that gives the same reads: numbers in decimal (a space
 * between two numbers), characters as themselves. Returns null when no text
 * can (a digit straight after a number would join it; a non-character code).
 */
export function inputText(reads) {
  let s = '', prev = null
  for (const r of reads) {
    if (r.kind === 'number') s += (prev === 'number' ? ' ' : '') + r.value
    else {
      if (r.value > 0x10ffffn || (r.value >= 0xd800n && r.value <= 0xdfffn)) return null
      const ch = String.fromCodePoint(Number(r.value))
      if (prev === 'number' && /[0-9]/.test(ch)) return null
      s += ch
    }
    prev = r.kind
  }
  return s
}

// Faults that mirror a browser limit or error, with the browser's message.
export const BROWSER_ERROR = {
  'step-limit': /10,000 step limit/,
  'white-limit': /White path limit/,
  'input-missing': /^Enter a (whole number|character) in Input/,
  'invalid-char': /outside the Unicode range/,
  'text-limit': /8,192 characters/,
}
// Faults where the compiled program is stricter than the browser (documented).
export const STRICTER = new Set(['overflow', 'stack-limit', 'output-range'])

/**
 * Runs the compiled program on `words` and the browser on the equivalent text.
 * Returns {compared: bool, kind} and throws (via assert) on any disagreement.
 */
export function compareWithBrowser(assert, ir, image, words, what = '') {
  const out = evaluate(ir, words)
  if (out.fault === 'input-range' || out.fault === 'input-count') return {compared: false, kind: out.fault}
  const text = inputText(out.reads)
  if (text === null) return {compared: false, kind: 'no-text'}
  const b = browser(image, text)
  if (out.ok) {
    assert.equal(b.error, '', `${what}: browser error ${b.error}`)
    assert.equal(out.text, b.output, `${what}: output`)
    return {compared: true, kind: 'ok'}
  }
  if (ir.exact) assert.notEqual(out.fault, 'output-count', `${what}: a proven output count was wrong`)
  if (STRICTER.has(out.fault) || out.fault === 'output-count') return {compared: false, kind: out.fault}
  assert.match(b.error, BROWSER_ERROR[out.fault], `${what}: fault ${out.fault} vs browser ${JSON.stringify(b.error)}`)
  assert.equal(out.text, b.output, `${what}: output before the error`)
  return {compared: true, kind: out.fault}
}

export const ALL_OPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]
const pick = (r, a) => a[r.int(a.length)]

/**
 * Random pictures that compile as state machines, from three generators:
 * rings (a real loop with a Pointer exit and random body), straight lines
 * using every op (Pointer and Switch send the path off the line), and random
 * pixel grids (which rarely finish, so few of these survive).
 */
export function randomMachines(r, count) {
  const out = []
  const tryImage = (image, source) => {
    let a
    try { a = check(image) } catch (e) { throw new Error(source + ': ' + e.stack) }
    if (a.ok && a.kind === 'machine') out.push({image, ir: a.ir, source})
  }
  for (let t = 0; out.length < count && t < count * 40; t++) {
    const kind = t % 3
    if (kind === 0) {
      const ops = n => Array.from({length: n}, () => r.int(4) ? pick(r, ALL_OPS) : pick(r, [1, 4, 12]))
      tryImage(ringPicture({init: ops(1 + r.int(4)), body: [12, 8, 10, ...ops(2 + r.int(14))], exit: [...ops(2 + r.int(4)), 16], start: r.int(18)}), 'ring')
    } else if (kind === 1) {
      tryImage(linePicture(Array.from({length: 2 + r.int(14)}, () => pick(r, ALL_OPS)), r.int(18)), 'line')
    } else {
      const width = 2 + r.int(6), height = 2 + r.int(6), pixels = new Uint8Array(width * height)
      const palette = Array.from({length: 3 + r.int(10)}, () => r.int(18))
      for (let i = 0; i < pixels.length; i++) { const k = r.int(20); pixels[i] = k < 2 ? WHITE : k < 6 ? BLACK : pick(r, palette) }
      if (pixels[0] === BLACK) pixels[0] = palette[0]
      tryImage({width, height, pixels}, 'grid')
    }
  }
  return out
}

