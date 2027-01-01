// What the easel program must return for a picture and input words, worked out
// with the browser interpreter (dist/piet.js) itself. The browser reads text and
// has wider limits; this maps it onto the on-chain rules shared with the
// compiled looping programs (backend/program/src/vm.rs):
//   * each Read number / Read character takes the next u64 input word
//   * at most 64 stack values (fault 14) and signed 128-bit values (fault 3)
//   * Write number of a negative or >u64 value faults (4)
//   * at most 128 numbers returned (fault 16)
// Everything else (paths, skipped instructions, white slides, limits) is the
// browser's own behaviour, unmodified.
import {Machine, BLACK} from '../../dist/piet.js'

export const MAX_STACK = 64, MAX_OUTPUTS = 128, MAX_INPUTS = 16
const I128_MAX = (1n << 127n) - 1n, I128_MIN = -(1n << 127n), U64_MAX = (1n << 64n) - 1n

export const FAULTS = Object.freeze({1: 'UnknownInstruction', 2: 'InvalidInstructionLength', 3: 'Overflow', 4: 'OutputOutOfRange',
  5: 'DivisionByZero', 13: 'StepLimit', 14: 'StackLimit', 15: 'InputMissing', 16: 'OutputCount', 17: 'OutputLimit',
  18: 'InvalidCharacter', 19: 'WhitePathLimit', 20: 'StartsOnBlack', 21: 'InvalidAccounts', 22: 'InvalidCanvas', 23: 'Unauthorised',
  24: 'AlreadyInitialised', 25: 'Sealed', 26: 'NotSealed', 27: 'InvalidSize', 28: 'InvalidColour', 29: 'ChunkOutOfRange',
  30: 'TooManyBlocks', 31: 'HashFailed', 32: 'SealInProgress'})

const BROWSER_ERRORS = [
  [/10,000 step limit/, 13], [/White path limit/, 19], [/^Enter a (whole number|character) in Input/, 15],
  [/outside the Unicode range/, 18], [/8,192 characters/, 17], [/^Start with a colour/, 20],
]

class OnChainRules extends Machine {
  constructor(image, words) {
    super(image, '')
    Object.assign(this, {words: words.map(BigInt), numbers: [], fault: 0, badRead: false})
  }
  instruction(op, size) {
    const s = this.stack
    if (op === 14 || op === 15) {
      const w = this.words.shift()
      if (w === undefined) this.input = ''
      else if (op === 14) this.input = String(w)
      else if (w > 0x10ffffn || (w >= 0xd800n && w <= 0xdfffn)) { this.badRead = true; return this.stop('unrepresentable read') }
      else this.input = String.fromCodePoint(Number(w))
    }
    if (op === 16 && s.length && (s.at(-1) < 0n || s.at(-1) > U64_MAX)) { this.fault = 4; return this.stop('fault') }
    const top = s.at(-1), before = s.length, hadError = this.error
    super.instruction(op, size)
    if (op === 16 && s.length === before - 1 && !hadError && !this.fault) this.numbers.push(top)
    if (s.length > MAX_STACK) { this.fault = 14; return this.stop('fault') }
    if (s.some(v => v > I128_MAX || v < I128_MIN)) { this.fault = 3; return this.stop('fault') }
  }
}

/**
 * Expected easel result: {ok: true, numbers: [BigInt], text, steps} or
 * {ok: false, fault: code}, or null when the inputs cannot be given as text
 * (a Read character word that is not a Unicode character).
 */
export function expected(image, words = []) {
  if (words.length > MAX_INPUTS) return {ok: false, fault: 2}
  const m = new OnChainRules(image, words)
  if (image.pixels[0] === BLACK) return {ok: false, fault: 20}
  m.run()
  if (m.badRead) return null
  if (m.fault) return {ok: false, fault: m.fault}
  if (m.error) {
    const hit = BROWSER_ERRORS.find(([re]) => re.test(m.error))
    if (!hit) throw new Error('Unmapped browser error: ' + m.error)
    return {ok: false, fault: hit[1]}
  }
  if (m.numbers.length > MAX_OUTPUTS) return {ok: false, fault: 16}
  return {ok: true, numbers: m.numbers, text: m.output, steps: m.steps}
}

/** Codels as one character each: 0-9 then a-j for 10-19. */
export const codelText = pixels => Array.from(pixels, c => c.toString(20)).join('')
export const fromCodelText = s => Uint8Array.from(s, ch => parseInt(ch, 20))

/** Colour blocks the picture has (what Seal will count), as in dist/piet.js. */
export const countBlocks = image => blockSizes(image).filter(s => s > 0).length

/** Seal work per codel in raster order, as canvas::label_step counts it:
 * the block size where a codel starts a block, 0 for codels already in one,
 * -1 for white and black (each costs 1). */
export function blockSizes({width: w, height: h, pixels}) {
  const seen = new Uint8Array(w * h), sizes = new Int32Array(w * h)
  for (let i = 0; i < w * h; i++) {
    if (pixels[i] >= 18) { sizes[i] = -1; continue }
    if (seen[i]) continue
    let size = 0
    const stack = [i]; seen[i] = 1
    while (stack.length) {
      const c = stack.pop(), x = c % w, y = (c - x) / w
      size++
      for (const [nx, ny] of [[x + 1, y], [x, y + 1], [x - 1, y], [x, y - 1]]) {
        const n = ny * w + nx
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && !seen[n] && pixels[n] === pixels[i]) { seen[n] = 1; stack.push(n) }
      }
    }
    sizes[i] = size
  }
  return sizes
}
