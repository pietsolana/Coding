// Writes the hand-made looping fixtures to backend/tests/fixtures/. Deterministic.
//   node backend/scripts/make-loop-fixtures.mjs
//
// Each picture is a loop drawn as a ring of one-codel blocks, so the pictures
// are real Piet programs that also run in the browser studio:
//
//   row 0:  start ... init ... C > > > X > > > > ┐     C  ring corner
//                                    |          v     X  Pointer: 0 keeps going
//                                    v (exit)   v        round the ring, 1 turns
//                                    T          v        down the exit
//           (white corner) W < < < < < < < < < ┘     T  three-codel end block
//                          ^ left column back up to C
//
// loop-sum.png        Read n; add n + (n-1) + ... + 1; write the sum.
// loop-countdown.png  Read n; write n, n-1, ..., 1 (the number of outputs
//                     depends on the input, so it is calculator-only).
// loop-split3.png     Read an amount; write a third, a third, and the rest. The
//                     loop runs a fixed two times, so the compiler proves three
//                     outputs and it can be a settlement (the parts add up).
import {writeFileSync, mkdirSync} from 'node:fs'
import {createRequire} from 'node:module'

const {PNG} = createRequire(import.meta.url)('pngjs')
const WHITE = 18, BLACK = 19
const PAL = [0xffc0c0, 0xff0000, 0xc00000, 0xffffc0, 0xffff00, 0xc0c000, 0xc0ffc0, 0x00ff00, 0x00c000, 0xc0ffff, 0x00ffff, 0x00c0c0, 0xc0c0ff, 0x0000ff, 0x0000c0, 0xffc0ff, 0xff00ff, 0xc000c0, 0xffffff, 0x000000]

// Op codes as in dist/piet.js OPS.
export const OP = {push: 1, pop: 2, add: 3, sub: 4, mul: 5, div: 6, mod: 7, not: 8, gt: 9, pointer: 10, switch: 11, dup: 12, roll: 13, readNumber: 14, readChar: 15, writeNumber: 16, writeChar: 17}
const apply = (c, op) => ((Math.floor(c / 3) + Math.floor(op / 3)) % 6) * 3 + (c % 3 + op % 3) % 3
const unapply = (c, op) => ((Math.floor(c / 3) - Math.floor(op / 3) + 6) % 6) * 3 + (c % 3 - op % 3 + 3) % 3

/**
 * init: ops before the loop. body: the loop, which must start with
 * dup, not, pointer (leave when the top value is 0). exit: at least 3 ops
 * after leaving. Returns {width, height, pixels}.
 */
export function ringPicture({init, body, exit, start = 0}) {
  if (body.slice(0, 3).join() !== [OP.dup, OP.not, OP.pointer].join()) throw new Error('body must start with dup, not, pointer')
  if (exit.length < 3) throw new Error('exit needs at least 3 ops')
  const e = exit.length, a = init.length
  const rh = Math.max(6, e + 3)
  let rw = 7
  // Pad with no-op pairs (Push, Pop) or one Push, Not, Pop; a gap of 1 cannot be padded.
  while (2 * rw + 2 * rh - 6 < body.length || 2 * rw + 2 * rh - 6 - body.length === 1) rw++
  const ops = [...body]
  let pad = 2 * rw + 2 * rh - 6 - ops.length
  if (pad % 2) { ops.push(OP.push, OP.not, OP.pop); pad -= 3 }
  for (; pad > 0; pad -= 2) ops.push(OP.push, OP.pop)
  const width = a + rw, height = rh, pixels = new Uint8Array(width * height).fill(BLACK)
  const set = (x, y, c) => { pixels[y * width + x] = c }
  let c = start
  for (let i = 0; i < a; i++) { set(i, 0, c); c = apply(c, init[i]) }
  const corner = c
  // Ring path up to the white corner.
  const path = []
  for (let x = a; x < a + rw; x++) path.push([x, 0])
  for (let y = 1; y < rh; y++) path.push([a + rw - 1, y])
  for (let x = a + rw - 2; x > a; x--) path.push([x, rh - 1])
  path.forEach(([x, y], i) => { set(x, y, c); if (i < path.length - 1) c = apply(c, ops[i]) })
  set(a, rh - 1, WHITE)
  // Left column, coloured backwards from the corner with the last ops.
  c = corner
  for (let y = 1, k = ops.length - 1; y <= rh - 2; y++, k--) { c = unapply(c, ops[k]); set(a, y, c) }
  // Exit corridor below X (the block entered by the Pointer), then the end block.
  const x = a + 3
  c = pixels[x]
  for (let y = 1; y < e; y++) { c = apply(c, exit[y - 1]); set(x, y, c) }
  c = apply(c, exit[e - 1])
  set(x, e, c); set(x + 1, e - 1, c); set(x + 1, e, c)
  return {width, height, pixels}
}

export function toPngBytes({width, height, pixels}) {
  const png = new PNG({width, height})
  pixels.forEach((c, i) => { png.data.writeUIntBE(PAL[c], i * 4, 3); png.data[i * 4 + 3] = 255 })
  return PNG.sync.write(png, {colorType: 2})
}

const {push, pop, add, sub, mul, div, not, pointer, dup, roll, readNumber, writeNumber} = OP
const PUSH2 = [push, dup, add], PUSH3 = [push, dup, dup, add, add]
export const LOOP_FIXTURES = {
  // stack [sum, n]
  'loop-sum.png': ringPicture({
    init: [push, not, readNumber],
    body: [dup, not, pointer, dup, ...PUSH3, push, roll, add, ...PUSH2, push, roll, push, sub],
    exit: [pop, writeNumber, dup],
  }),
  // stack [n]
  'loop-countdown.png': ringPicture({
    init: [readNumber],
    body: [dup, not, pointer, dup, writeNumber, push, sub],
    exit: [pop, push, pop],
    start: 6,
  }),
  // stack [amount, third, count]
  'loop-split3.png': ringPicture({
    init: [readNumber, dup, ...PUSH3, div, ...PUSH2],
    body: [dup, not, pointer, ...PUSH2, push, roll, dup, writeNumber, ...PUSH2, push, roll, push, sub],
    exit: [pop, ...PUSH2, mul, sub, writeNumber],
    start: 12,
  }),
}

if (process.argv[1]?.endsWith('make-loop-fixtures.mjs')) {
  const dir = new URL('../tests/fixtures/', import.meta.url)
  mkdirSync(dir, {recursive: true})
  for (const [name, image] of Object.entries(LOOP_FIXTURES)) {
    writeFileSync(new URL(name, dir), toPngBytes(image))
    console.log('Wrote backend/tests/fixtures/' + name, `${image.width}x${image.height}`)
  }
}
