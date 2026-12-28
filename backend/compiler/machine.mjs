// State-machine compiler for pictures whose path depends on data (Pointer,
// Switch), that loop, roll, or read more than once. Shared byte-for-byte with
// dist/compiler/ (no Node-only imports).
//
// The browser interpreter (dist/piet.js) is a deterministic function of
// (block, direction pointer, codel chooser) plus the stack. Everything except
// the stack is finite, so the compiler enumerates every reachable
// (block, dp, cc) state, works out statically where each one goes (edge codel
// choice, blocked turns, white slides), and emits one `match` arm per state.
// Only Pointer and Switch choose the next state at run time.
//
// Value model (identical in runMachine below and in program/src/vm.rs):
//   * signed 128-bit values, checked; the stack holds at most 64 values
//   * instructions the browser skips (too few values, divide by zero, a bad
//     Roll depth, Pointer/Switch on an empty stack) are skipped the same way
//   * Read number and Read character take the next unsigned 64-bit input word
//   * the browser's limits apply: 10,000 steps, 100,000 codels of white
//     sliding, 8,192 characters of text
//   * Write number must be in 0..=u64::MAX; Write character must be a Unicode
//     character; only numbers are returned
import {CompileError} from './errors.mjs'
import {WHITE, BLACK} from './palette.mjs'
import {findBlocks, exitCodel, instruction, OPS, COLOUR_NAMES} from './trace.mjs'
import {floorDiv, floorMod, I128_MIN, I128_MAX, U64_MAX} from './lower.mjs'

export const MACHINE_LIMITS = Object.freeze({
  maxStates: 2048, maxSteps: 10000, maxWhiteTravel: 100000, maxStack: 64, maxInputs: 16, maxOutputs: 32, maxText: 8192,
  proofConfigurations: 5000,
})

const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]]
const xy = (cell, width) => ({x: cell % width, y: Math.floor(cell / width)})
const fits = v => v >= I128_MIN && v <= I128_MAX

/**
 * Builds the reachable state graph. Each state is one of
 *   {kind: 'op', op, name, size, block, dp, cc, exit, entry, next}   (next: id,
 *       or [id × 4] by new dp for Pointer, or [same, flipped] for Switch)
 *   {kind: 'white', travel, from, to, dp, cc, next}
 *   {kind: 'halt', block, dp, cc}            no way out: the program ends
 *   {kind: 'white-halt', travel, from}       a white slide that loops: ends
 * State 0 is the start.
 */
export function buildMachine(image) {
  const {width, height, pixels} = image
  if (pixels[0] === BLACK) throw new CompileError('start-black', 'The top-left codel is black, so the program cannot start.', {x: 0, y: 0})
  const {label, blocks} = findBlocks(image)
  const neighbour = (cell, dp) => {
    const x = cell % width + DIRS[dp][0], y = Math.floor(cell / width) + DIRS[dp][1]
    return x < 0 || y < 0 || x >= width || y >= height ? -1 : y * width + x
  }
  const blocked = cell => cell < 0 || pixels[cell] === BLACK
  // A white slide exactly as the browser's crossWhite: returns the coloured
  // cell reached (or -1 when the slide repeats itself), the final dp/cc and the
  // number of travel increments the browser makes.
  const slide = (start, dp, cc) => {
    const visited = new Set()
    let cell = start, travel = 0
    while (pixels[cell] === WHITE) {
      travel++
      const key = cell * 4 + dp
      if (visited.has(key)) return {cell: -1, dp, cc, travel}
      visited.add(key)
      const n = neighbour(cell, dp)
      if (blocked(n)) { cc ^= 1; dp = (dp + 1) % 4 } else cell = n
    }
    return {cell, dp, cc, travel}
  }

  const states = [], index = new Map(), queue = []
  const stateOf = (block, dp, cc) => {
    const key = block * 8 + dp * 2 + cc
    if (!index.has(key)) {
      if (states.length >= MACHINE_LIMITS.maxStates)
        throw new CompileError('too-many-states', `The picture has more than ${MACHINE_LIMITS.maxStates} reachable states.`)
      index.set(key, states.length)
      states.push({block, dp, cc})
      queue.push(states.length - 1)
    }
    return index.get(key)
  }
  const afterSlide = (s, from, r) => {
    if (r.cell < 0) return Object.assign(s, {kind: 'white-halt', travel: r.travel, from: xy(from, width)})
    return Object.assign(s, {kind: 'white', travel: r.travel, from: xy(from, width), to: xy(r.cell, width), next: stateOf(label[r.cell], r.dp, r.cc)})
  }

  if (pixels[0] === WHITE) { // the browser slides first when it starts on white
    states.push({block: -1, dp: 0, cc: 0})
    afterSlide(states[0], 0, slide(0, 0, 0))
  } else stateOf(label[0], 0, 0)

  while (queue.length) {
    const s = states[queue.shift()], block = blocks[s.block]
    let {dp, cc} = s, done = false
    for (let attempt = 0; attempt < 8 && !done; attempt++) {
      const exit = exitCodel(block, dp, cc, width), next = neighbour(exit, dp)
      if (blocked(next)) { if (attempt % 2) dp = (dp + 1) % 4; else cc ^= 1; continue }
      done = true
      if (pixels[next] === WHITE) { afterSlide(s, exit, slide(next, dp, cc)); break }
      const op = instruction(block.colour, pixels[next]), target = label[next]
      Object.assign(s, {kind: 'op', op, name: OPS[op], size: block.size, colour: block.colour, colourName: COLOUR_NAMES[block.colour],
        exit: xy(exit, width), entry: xy(next, width), dp, cc})
      if (op === 10) s.next = [0, 1, 2, 3].map(d => stateOf(target, d, cc))
      else if (op === 11) s.next = [stateOf(target, dp, cc), stateOf(target, dp, cc ^ 1)]
      else s.next = stateOf(target, dp, cc)
    }
    if (!done) s.kind = 'halt'
  }
  return {states, width, height}
}

// ------------------------------------------------------------------ analysis
const TOP = null // unknown value in the abstract interpretation

/**
 * Explores every path with the stack tracked as constants or unknown (input-
 * dependent) values, forking where Pointer, Switch, Roll or a divide depends
 * on an unknown value. Ignores the step and white limits, so the set of
 * output counts at the end is a superset of what can really happen.
 * Returns {complete, counts: Set of numbers of written numbers at a normal end}.
 */
export function outputCounts(machine, limit = MACHINE_LIMITS.proofConfigurations) {
  const {states} = machine
  const seen = new Set(), counts = new Set()
  let frontier = [{s: 0, stack: [], outs: 0}]
  const key = c => c.s + '|' + c.outs + '|' + c.stack.map(v => v === TOP ? '?' : String(v)).join(',')
  while (frontier.length) {
    const nextFrontier = []
    for (const c of frontier) {
      const k = key(c)
      if (seen.has(k)) continue
      if (seen.size >= limit) return {complete: false, counts}
      seen.add(k)
      const st = states[c.s]
      if (st.kind === 'halt' || st.kind === 'white-halt') { counts.add(c.outs); continue }
      if (st.kind === 'white') { nextFrontier.push({...c, s: st.next}); continue }
      for (const r of abstractStep(st, c.stack, c.outs)) nextFrontier.push(r)
    }
    frontier = nextFrontier
  }
  return {complete: true, counts}
}

// Successor configurations of one op state. Faulting paths produce nothing.
function abstractStep(st, stack, outs) {
  const s = stack, n = s.length, a = s[n - 2], b = s[n - 1], max = MACHINE_LIMITS.maxStack
  const go = (stack, next = st.next, o = outs) => ({s: next, stack, outs: o})
  const same = () => [go(s)]
  const pushed = v => n >= max ? [] : [go([...s, v])]
  const pair = v => (v !== TOP && !fits(v)) ? [] : [go([...s.slice(0, -2), v])]
  switch (st.op) {
    case 1: return pushed(BigInt(st.size))
    case 2: return n ? [go(s.slice(0, -1))] : same()
    case 3: case 4: case 5: case 9: {
      if (n < 2) return same()
      if (a === TOP || b === TOP) return pair(TOP)
      return pair(st.op === 3 ? a + b : st.op === 4 ? a - b : st.op === 5 ? a * b : a > b ? 1n : 0n)
    }
    case 6: case 7: {
      if (n < 2) return same()
      if (b === 0n) return same()
      if (b === TOP) return [...same(), ...pair(TOP)]
      if (a === TOP) return pair(TOP)
      return pair(st.op === 6 ? floorDiv(a, b) : floorMod(a, b))
    }
    case 8: return n ? [go([...s.slice(0, -1), b === TOP ? TOP : b === 0n ? 1n : 0n])] : same()
    case 10: {
      if (!n) return [go(s, st.next[st.dp])]
      const rest = s.slice(0, -1)
      if (b === TOP) return st.next.map(next => go(rest, next))
      return [go(rest, st.next[Number(((BigInt(st.dp) + ((b % 4n) + 4n) % 4n)) % 4n)])]
    }
    case 11: {
      if (!n) return [go(s, st.next[0])]
      const rest = s.slice(0, -1)
      if (b === TOP) return st.next.map(next => go(rest, next))
      return [go(rest, st.next[Number(b & 1n)])]
    }
    case 12: return n ? pushed(b) : same()
    case 13: {
      if (n < 2) return same()
      const depths = a === TOP ? Array.from({length: n - 2}, (_, i) => BigInt(i + 1)) : [a]
      const out = a === TOP ? same() : []
      for (const d of depths) {
        if (d <= 0n || d > BigInt(n - 2)) { out.push(...same()); continue }
        const rest = s.slice(0, -2), k = Number(d), top = rest.slice(-k), below = rest.slice(0, -k)
        if (b === TOP) out.push(go([...below, ...top.map(() => TOP)]))
        else { const r = Number(((b % d) + d) % d); out.push(go([...below, ...top.slice(k - r), ...top.slice(0, k - r)])) }
      }
      return out
    }
    case 14: case 15: return pushed(TOP)
    case 16: {
      if (!n) return same()
      if (b !== TOP && (b < 0n || b > U64_MAX)) return []
      // Counts above the limit all mean "too many" (that end faults).
      return [go(s.slice(0, -1), st.next, Math.min(outs + 1, MACHINE_LIMITS.maxOutputs + 1))]
    }
    case 17: {
      if (!n) return same()
      if (b !== TOP && (b < 0n || b > 0x10ffffn || (b >= 0xd800n && b <= 0xdfffn))) return []
      return [go(s.slice(0, -1))]
    }
    default: return same() // Move cannot occur between two blocks
  }
}

/**
 * Compiles the state graph and decides how many numbers it returns.
 * Throws for pictures that can never finish or never write a number.
 */
export function lowerMachine(image) {
  const m = buildMachine(image)
  const writes = m.states.some(s => s.kind === 'op' && s.op === 16)
  const proof = outputCounts(m)
  if (proof.complete && proof.counts.size === 0)
    throw new CompileError('cycle', 'The program never finishes: every path loops forever or stops with an error.')
  if (!writes || (proof.complete && proof.counts.size === 1 && proof.counts.has(0)))
    throw new CompileError('no-output', 'The program never writes a number.')
  const fixed = proof.complete && proof.counts.size === 1 && !proof.counts.has(MACHINE_LIMITS.maxOutputs + 1)
  return {
    kind: 'machine',
    states: m.states,
    width: m.width,
    height: m.height,
    exact: fixed,
    numberOutputs: fixed ? [...proof.counts][0] : MACHINE_LIMITS.maxOutputs,
    writesCharacters: m.states.some(s => s.kind === 'op' && s.op === 17),
    proof: {complete: proof.complete, counts: [...proof.counts].sort((x, y) => x - y)},
  }
}

/** Text the browser shows for one state, as in Machine.action. */
export const stateAction = s => s.kind === 'white' ? 'Cross white' : s.kind === 'op' ? s.name + (s.op === 1 ? ' ' + s.size : '') : null

/**
 * Reference run with exactly the semantics of the generated program.
 * words: array of u64 input words (or a single amount).
 * Returns {ok: true, numbers, text, reads, steps} or {ok: false, fault, ...}.
 */
export function runMachine(ir, words) {
  if (!Array.isArray(words)) words = [words]
  words = words.map(BigInt)
  if (words.some(w => w < 0n || w > U64_MAX)) return {ok: false, fault: 'input-range'}
  if (words.length > MACHINE_LIMITS.maxInputs) return {ok: false, fault: 'input-count'}
  const L = MACHINE_LIMITS, stack = [], numbers = [], reads = []
  let text = '', steps = 0, travel = 0, s = 0
  const fail = fault => ({ok: false, fault, numbers, text, reads, steps})
  for (;;) {
    const st = ir.states[s]
    if (steps >= L.maxSteps) return fail('step-limit')
    if (st.kind === 'halt' || st.kind === 'white-halt') {
      if (st.kind === 'white-halt' && (travel += st.travel) > L.maxWhiteTravel) return fail('white-limit')
      if (numbers.length > ir.numberOutputs || (ir.exact && numbers.length !== ir.numberOutputs)) return fail('output-count')
      return {ok: true, numbers, text, reads, steps}
    }
    steps++
    if (st.kind === 'white') {
      if ((travel += st.travel) > L.maxWhiteTravel) return fail('white-limit')
      s = st.next
      continue
    }
    const n = stack.length, a = stack[n - 2], b = stack[n - 1]
    let next = st.next
    const push = v => { if (stack.length >= L.maxStack) return 'stack-limit'; stack.push(v) }
    const pair = v => { if (!fits(v)) return 'overflow'; stack.splice(-2, 2, v) }
    let fault
    switch (st.op) {
      case 1: fault = push(BigInt(st.size)); break
      case 2: if (n) stack.pop(); break
      case 3: if (n >= 2) fault = pair(a + b); break
      case 4: if (n >= 2) fault = pair(a - b); break
      case 5: if (n >= 2) fault = pair(a * b); break
      case 6: if (n >= 2 && b !== 0n) fault = pair(floorDiv(a, b)); break
      case 7: if (n >= 2 && b !== 0n) fault = pair(floorMod(a, b)); break
      case 8: if (n) stack[n - 1] = b === 0n ? 1n : 0n; break
      case 9: if (n >= 2) fault = pair(a > b ? 1n : 0n); break
      case 10: next = st.next[n ? Number((BigInt(st.dp) + ((stack.pop() % 4n) + 4n) % 4n) % 4n) : st.dp]; break
      case 11: next = st.next[n ? Number(stack.pop() & 1n) : 0]; break
      case 12: if (n) fault = push(b); break
      case 13: {
        if (n < 2 || a <= 0n || a > BigInt(n - 2)) break
        stack.length = n - 2
        const d = Number(a), r = Number(((b % a) + a) % a)
        if (r) stack.splice(stack.length - d, 0, ...stack.splice(-r))
        break
      }
      case 14: case 15: {
        if (reads.length >= words.length) return fail('input-missing')
        const w = words[reads.length]
        reads.push({kind: st.op === 14 ? 'number' : 'char', value: w})
        fault = push(w)
        break
      }
      case 16: {
        if (!n) break
        const v = stack.pop()
        if (v < 0n || v > U64_MAX) return fail('output-range')
        numbers.push(v) // past numberOutputs: counted, and the end faults (vm.rs)
        text += v.toString()
        if (text.length > L.maxText) return fail('text-limit')
        break
      }
      case 17: {
        if (!n) break
        if (b < 0n || b > 0x10ffffn || (b >= 0xd800n && b <= 0xdfffn)) return fail('invalid-char')
        text += String.fromCodePoint(Number(stack.pop()))
        if (text.length > L.maxText) return fail('text-limit')
        break
      }
    }
    if (fault) return fail(fault)
    s = next
  }
}
