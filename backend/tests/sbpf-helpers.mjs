// Helpers for the direct sBPF backend tests and backend/verify/sbpf-local.mjs.
import {evaluate as evaluateLine} from '../compiler/lower.mjs'
import {runMachine} from '../compiler/machine.mjs'

export const FAULT_CODE = {overflow: 3, 'output-range': 4, 'step-limit': 13, 'stack-limit': 14, 'input-missing': 15, 'output-count': 16,
  'text-limit': 17, 'invalid-char': 18, 'white-limit': 19, 'input-count': 2}
export const U64_MAX = (1n << 64n) - 1n

/**
 * What the program must do for these input words, from the JS reference
 * (lower.mjs / machine.mjs): {numbers} or {code} (custom program error).
 */
export function expected(ir, words) {
  let r
  if (ir.kind === 'machine') {
    if (words.length > 16) return {code: 2}
    r = runMachine(ir, words)
  } else {
    if (words.length !== 1) return {code: 2}
    r = evaluateLine(ir, words[0])
  }
  return r.ok ? {numbers: r.numbers, text: r.text, steps: r.steps} : {code: FAULT_CODE[r.fault], fault: r.fault, steps: r.steps}
}

const OPS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 14, 15, 16, 17]
/**
 * A synthetic straight chain of machine states (no picture needed): random
 * Push/arithmetic/Roll/Read/Write ops, then halt. Stresses the 128-bit
 * routines and the stack rules far harder than drawn pictures do.
 */
export function chainMachine(r, length) {
  const states = []
  for (let i = 0; i < length; i++) {
    const op = r.int(3) === 0 ? [14, 4, 5, 3][r.int(4)] : OPS[r.int(OPS.length)]
    const st = {kind: 'op', op, name: 'op' + op, size: 1 + r.int(r.int(4) ? 9 : 70000), dp: 0, cc: 0, next: i + 1}
    states.push(st)
  }
  states.push({kind: 'op', op: 16, name: 'Write number', size: 1, dp: 0, cc: 0, next: length + 1})
  states.push({kind: 'halt', dp: 0, cc: 0})
  return {kind: 'machine', states, exact: false, numberOutputs: 32, writesCharacters: true, proof: {complete: false, counts: []}}
}

/** Random u64 biased towards the edges where 128-bit arithmetic breaks. */
export function edgyU64(r) {
  switch (r.int(6)) {
    case 0: return BigInt(r.int(12))
    case 1: return U64_MAX - BigInt(r.int(4))
    case 2: return (1n << BigInt(r.int(64))) + BigInt(r.int(3)) - 1n
    case 3: return r.u64() >> BigInt(r.int(64))
    default: return r.u64()
  }
}
