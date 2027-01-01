import {readFileSync, existsSync} from 'node:fs'
import {createRequire} from 'node:module'
import {Machine, decode, BLACK} from '../../dist/piet.js'

const {PNG} = createRequire(import.meta.url)('pngjs')
export const root = new URL('../../', import.meta.url)
export const read = path => readFileSync(new URL(path, root))
/** Count.png is a local acceptance picture that is not published; tests that use it skip when it is absent. */
export const has = path => existsSync(new URL(path, root))
export const COUNT = has('Count.png') ? ['Count.png'] : []
export const browserImage = bytes => decode(PNG.sync.read(bytes))
export {PNG, BLACK}

/** Runs the reference browser interpreter. Returns {output, error, actions}. */
export function browser(image, input) {
  const m = new Machine(image, String(input))
  const actions = []
  while (m.step()) actions.push(m.action)
  return {output: m.output, error: m.error, actions}
}

/** Deterministic PRNG (xorshift128+) so fuzz failures are reproducible. */
export function rng(seed) {
  let a = BigInt(seed) | 1n, b = 0x9e3779b97f4a7c15n
  const M = (1n << 64n) - 1n
  const next = () => {
    let s1 = a; const s0 = b
    a = s0; s1 ^= (s1 << 23n) & M; s1 ^= s1 >> 17n; s1 ^= s0; s1 ^= s0 >> 26n
    b = s1
    return (a + b) & M
  }
  return {u64: next, int: n => Number(next() % BigInt(n))}
}

/**
 * Builds a straight-line picture executing `ops` (op codes, Push uses 1-codel
 * blocks so it pushes 1). Layout, for m = ops.length:
 *   row 0: B0 B1 ... B(m-1) T
 *   row 1: K  K  ... T      T
 * The final block T is blocked on every side, so the program stops after ops.
 */
export function linePicture(ops, start = 0) {
  const colours = [start]
  for (const op of ops) {
    const c = colours.at(-1)
    colours.push(((Math.floor(c / 3) + Math.floor(op / 3)) % 6) * 3 + (c % 3 + op % 3) % 3)
  }
  const m = ops.length, width = m + 1, height = 2
  const pixels = new Uint8Array(width * height).fill(BLACK)
  for (let i = 0; i <= m; i++) pixels[i] = colours[i]
  pixels[width + m] = colours[m]
  if (m >= 1) pixels[width + m - 1] = colours[m]
  return {width, height, pixels}
}

/** Encodes a palette-index image as an RGB PNG. */
const PAL = [0xffc0c0, 0xff0000, 0xc00000, 0xffffc0, 0xffff00, 0xc0c000, 0xc0ffc0, 0x00ff00, 0x00c000, 0xc0ffff, 0x00ffff, 0x00c0c0, 0xc0c0ff, 0x0000ff, 0x0000c0, 0xffc0ff, 0xff00ff, 0xc000c0, 0xffffff, 0x000000]
export function toPng({width, height, pixels}, colorType = 2) {
  const png = new PNG({width, height})
  pixels.forEach((c, i) => { png.data.writeUIntBE(PAL[c], i * 4, 3); png.data[i * 4 + 3] = 255 })
  return PNG.sync.write(png, {colorType})
}
