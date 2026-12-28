// Browser-safe compiler front end: decide whether a decoded image fits the
// Solana compiler and how. Shared byte-for-byte with dist/compiler/.
//
// Straight-line pictures (no Pointer/Switch/Roll, no loop, one Read number)
// take the original fast path: a fixed list of checked i128 operations. Every
// other picture the fast path rejects for a reason the state machine handles
// (loops, data-dependent direction, Roll, several reads, characters, skipped
// instructions) is compiled as a state machine (machine.mjs).
import {trace, actionText} from './trace.mjs'
import {lower, evaluate as evaluateLine} from './lower.mjs'
import {lowerMachine, runMachine, stateAction, MACHINE_LIMITS} from './machine.mjs'
import {CompileError} from './errors.mjs'
export {CompileError}

export const COMPILER_VERSION = '0.2.0'

// Fast-path rejections that the state machine can compile instead.
const MACHINE_CAN_HANDLE = new Set(['unsupported-op', 'cycle', 'step-limit', 'multiple-reads', 'dynamic-divisor',
  'division-by-zero', 'stack-underflow', 'unsupported-char'])

/**
 * Returns {ok: true, ir, trace?} (ir.kind === 'machine' for the state machine)
 * or {ok: false, exception, trace?}. Never throws a CompileError.
 */
export function analyse(image) {
  let t
  try {
    t = trace(image)
    return {ok: true, ir: lower(t), trace: t}
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    if (!MACHINE_CAN_HANDLE.has(e.code)) return {ok: false, exception: e, trace: t}
  }
  try {
    return {ok: true, ir: lowerMachine(image)}
  } catch (e) {
    if (!(e instanceof CompileError)) throw e
    return {ok: false, exception: e, trace: t}
  }
}

/**
 * Reference evaluation of either kind of program. `input` is one u64 amount
 * or, for a state machine, an array of u64 input words.
 * Returns {ok: true, numbers, text} or {ok: false, fault}.
 */
export function evaluate(ir, input) {
  if (ir.kind === 'machine') return runMachine(ir, input)
  if (Array.isArray(input)) {
    if (input.length !== 1) return {ok: false, fault: 'input-count'}
    input = input[0]
  }
  return evaluateLine(ir, input)
}

/**
 * image: {width, height, pixels} with palette indices 0-19.
 * Returns {ok: true, actions, steps, ir, outputs, kind} or
 * {ok: false, error: {code, message, at, step}, actions, steps}.
 * For a state machine, actions/steps list each compiled instruction once, and
 * outputs is the fixed count or 'up to 32' when it depends on the input.
 */
export function check(image) {
  const a = analyse(image)
  if (a.ok && a.ir.kind === 'machine') {
    const ops = a.ir.states.filter(s => s.kind === 'op' || s.kind === 'white')
    return {ok: true, kind: 'machine', actions: ops.map(stateAction), steps: ops.map(s => ({...s, block: s.kind === 'op' ? {colour: s.colour, colourName: s.colourName, size: s.size} : undefined})),
      ir: a.ir, outputs: a.ir.exact ? a.ir.numberOutputs : 'up to ' + MACHINE_LIMITS.maxOutputs, states: a.ir.states.length}
  }
  if (a.ok) return {ok: true, kind: 'line', actions: a.trace.steps.map(actionText), steps: a.trace.steps, ir: a.ir, outputs: a.ir.numberOutputs}
  const e = a.exception, steps = a.trace?.steps ?? []
  return {ok: false, error: {code: e.code, message: e.message, at: e.at, step: e.detail?.step ?? null}, actions: steps.map(actionText), steps}
}

// Inputs every program is run on to fingerprint what it does. Fixed forever:
// changing them changes every program's identity.
const U64 = (1n << 64n) - 1n
const PROBES = [
  [], [0n], [1n], [2n], [3n], [4n], [5n], [6n], [7n], [8n], [9n], [10n], [11n], [12n], [16n], [20n], [33n], [65n], [99n], [100n], [101n],
  [127n], [255n], [256n], [999n], [1000n], [1001n], [4096n], [12345n], [65535n], [1000000n], [123456789n], [1n << 32n], [(1n << 32n) + 7n],
  [10n ** 15n + 3n], [(1n << 53n) + 1n], [(1n << 63n) - 1n], [1n << 63n], [U64 - 1n], [U64],
  ...[0n, 1n, 2n, 5n, 100n].flatMap(a => [0n, 1n, 3n, 7n, 1000n].map(b => [a, b])),
  [3n, 1n, 4n], [65n, 66n, 67n], [72n, 105n, 33n, 10n], [U64, 1n, 0n], [2n, 3n, 5n, 7n, 11n, 13n],
]

/**
 * What a program does, independent of how it is painted: its result (numbers,
 * text or a fault) for every probe input. Two paintings with the same
 * behaviour on every probe are the same program for Daily pay, whatever their
 * colours, layout, detours or kind. A straight-line program reads at most the
 * first word, like a state machine that reads once.
 */
export function behaviour(ir) {
  // A manifest stores constants as strings; the evaluator works in BigInt.
  if (ir.kind !== 'machine') ir = {...ir, values: ir.values.map(v => v.value === undefined ? v : {...v, value: BigInt(v.value)})}
  const reads = ir.kind === 'machine' || ir.values.some(v => v.kind === 'input')
  return PROBES.map(p => {
    const r = ir.kind === 'machine' ? runMachine(ir, p)
      : reads && !p.length ? {ok: false} : evaluateLine(ir, p[0] ?? 0n)
    return r.ok ? [r.numbers.map(String), r.text] : 0
  })
}
