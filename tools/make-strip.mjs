// Builds dist/art/strip.png: the two-row program under the home page hero.
// The bottom row is the program; it prints "PIET" and ends in a block with no
// way out. Run: node tools/make-strip.mjs  (checked by studio.test.js)
import {writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {PALETTE, BLACK, Machine, decode} from '../dist/piet.js'
const {PNG} = createRequire(import.meta.url)('pngjs')

// [command, size of the block it leaves]. Push pushes that size.
const PUSH = 1, SUB = 4, MUL = 5, ADD = 3, DUP = 12, OUTC = 17
const plan = [
  [PUSH,5],[PUSH,4],[DUP,1],[MUL,1],[MUL,1],[DUP,1],[OUTC,1],   // 5·4·4 = 80 "P"
  [PUSH,7],[SUB,1],[DUP,1],[OUTC,1],                             // 73 "I"
  [PUSH,4],[SUB,1],[DUP,1],[OUTC,1],                             // 69 "E"
  [PUSH,5],[PUSH,3],[MUL,1],[ADD,1],[OUTC,1],                    // +15 = 84 "T"
]
const next = (c, op) => ((Math.floor(c/3) + Math.floor(op/3)) % 6) * 3 + (c % 3 + op % 3) % 3
let colour = 13                                    // blue
const blocks = []
for (const [op, size] of plan) { blocks.push({colour, size}); colour = next(colour, op) }
const last = colour

// Row 1 holds the program. The first block also takes the top-left cell, so
// the run starts there; it has one fewer cell in row 1.
const row1 = []
blocks.forEach((b, i) => { for (let k = 0; k < b.size - (i === 0 ? 1 : 0); k++) row1.push(b.colour) })
const W = row1.length + 1
row1.push(last)
const row0 = row1.map((c, x) => {
  const h = Math.floor(c/3), l = c % 3
  return h*3 + (l === 0 ? 1 : 0)                   // a lighter or brighter shade of the cell below
})
row0[0] = blocks[0].colour
if (row0[1] === row0[0]) row0[1] = (row0[1] + 3) % 18
row0[W-3] = BLACK; row0[W-2] = last; row0[W-1] = last
const pixels = [...row0, ...row1]

const png = new PNG({width: W, height: 2})
pixels.forEach((p, i) => { const v = parseInt(PALETTE[p].slice(1), 16); png.data.set([v>>16, v>>8&255, v&255, 255], i*4) })
const bytes = PNG.sync.write(png)
const m = new Machine(decode(PNG.sync.read(bytes))).run()
if (m.output !== 'PIET' || m.error) throw Error(`strip prints ${JSON.stringify(m.output)} ${m.error}`)
writeFileSync(new URL('../dist/art/strip.png', import.meta.url), bytes)
console.log(`strip.png ${W}×2 prints ${m.output} in ${m.steps} steps`)
