// Lowers a static trace into straight-line SSA with exact integer semantics.
//
// Value model, shared by the JS evaluator and the generated Rust:
//   * every value is a signed 128-bit integer; any result outside i128 faults
//   * the single input is an unsigned 64-bit amount
//   * Divide and Modulo use floor semantics like the browser, and the divisor
//     must be a non-zero compile-time constant
//   * each Write number must be in 0..=u64::MAX at run time, otherwise faults
// A fault aborts the whole call; there is never a partial or wrapped result.
import {CompileError} from './errors.mjs'

export const I128_MIN = -(1n << 127n)
export const I128_MAX = (1n << 127n) - 1n
export const U64_MAX = (1n << 64n) - 1n
export const LOWER_LIMITS = Object.freeze({maxStack: 64, maxOutputs: 32, maxReads: 1})

const fits = v => v >= I128_MIN && v <= I128_MAX

export function floorDiv(a, b) {
  const q = a / b
  return (a % b !== 0n) && ((a < 0n) !== (b < 0n)) ? q - 1n : q
}
export const floorMod = (a, b) => a - b * floorDiv(a, b)

/** Exact arithmetic for one binary/unary op. Returns null on i128 overflow. */
export function apply(op, a, b) {
  let v
  switch (op) {
    case 'add': v = a + b; break
    case 'sub': v = a - b; break
    case 'mul': v = a * b; break
    case 'div': v = floorDiv(a, b); break
    case 'mod': v = floorMod(a, b); break
    case 'gt': v = a > b ? 1n : 0n; break
    case 'not': v = a === 0n ? 1n : 0n; break
    default: throw new Error('unknown op ' + op)
  }
  return fits(v) ? v : null
}

const BINARY = {3: 'add', 4: 'sub', 5: 'mul', 6: 'div', 7: 'mod', 9: 'gt'}

/**
 * IR:
 *   values:  [{id, kind: 'input'} | {id, kind: 'const', value} |
 *             {id, kind: 'op', op, args: [id, id?], at}]
 *   outputs: [{kind: 'number', value: id, at} | {kind: 'char', code: 10, at}]
 * Only values that reach an output are kept (dead code is dropped, so an
 * unused intermediate can never fault).
 */
export function lower(trace) {
  const values = []
  const stack = []
  const outputs = []
  let reads = 0
  const constOf = id => values[id].kind === 'const' ? values[id].value : null
  const make = v => { v.id = values.length; values.push(v); return v.id }
  const constant = (value, at) => {
    if (!fits(value)) throw new CompileError('overflow', 'A constant is outside the signed 128-bit range.', at)
    return make({kind: 'const', value})
  }
  const need = (n, step) => {
    if (stack.length < n)
      throw new CompileError('stack-underflow', `${step.name} needs ${n} value${n > 1 ? 's' : ''} but the stack holds ${stack.length}. The browser would skip it; the compiler rejects it.`, step.exit)
  }
  const push = (id, step) => {
    if (stack.length >= LOWER_LIMITS.maxStack)
      throw new CompileError('stack-limit', `The stack would exceed ${LOWER_LIMITS.maxStack} values.`, step.exit)
    stack.push(id)
  }

  for (const step of trace.steps) {
    if (step.kind !== 'op') continue
    const at = step.exit
    switch (step.op) {
      case 0: break // Move: same colour, no instruction (cannot occur between distinct blocks)
      case 1: push(constant(BigInt(step.block.size), at), step); break
      case 2: need(1, step); stack.pop(); break
      case 3: case 4: case 5: case 6: case 7: case 9: {
        need(2, step)
        const b = stack.pop(), a = stack.pop(), op = BINARY[step.op]
        if (op === 'div' || op === 'mod') {
          const d = constOf(b)
          if (d === null) throw new CompileError('dynamic-divisor', `${step.name} uses a divisor that depends on the input. Only constant divisors are supported.`, at)
          if (d === 0n) throw new CompileError('division-by-zero', `${step.name} divides by zero. The browser would skip it; the compiler rejects it.`, at)
        }
        const ca = constOf(a), cb = constOf(b)
        if (ca !== null && cb !== null) {
          const v = apply(op, ca, cb)
          if (v === null) throw new CompileError('overflow', `${step.name} overflows the signed 128-bit range.`, at)
          push(constant(v, at), step)
        } else push(make({kind: 'op', op, args: [a, b], at}), step)
        break
      }
      case 8: {
        need(1, step)
        const a = stack.pop(), ca = constOf(a)
        push(ca !== null ? constant(apply('not', ca), at) : make({kind: 'op', op: 'not', args: [a], at}), step)
        break
      }
      case 12: need(1, step); push(stack.at(-1), step); break
      case 14:
        if (++reads > LOWER_LIMITS.maxReads) throw new CompileError('multiple-reads', 'Only one Read number is supported. The program takes a single amount.', at)
        push(make({kind: 'input', at}), step)
        break
      case 16:
        need(1, step)
        if (outputs.filter(o => o.kind === 'number').length >= LOWER_LIMITS.maxOutputs)
          throw new CompileError('output-limit', `More than ${LOWER_LIMITS.maxOutputs} numbers are written.`, at)
        outputs.push({kind: 'number', value: stack.pop(), at})
        break
      case 17: {
        need(1, step)
        const c = constOf(stack.at(-1))
        if (c !== 10n) throw new CompileError('unsupported-char', 'Write character is only supported for a constant newline (10).', at)
        stack.pop()
        outputs.push({kind: 'char', code: 10, at})
        break
      }
      default:
        throw new CompileError('unsupported-op', `${step.name} is not supported by this compiler yet.`, at)
    }
  }
  if (!outputs.some(o => o.kind === 'number')) throw new CompileError('no-output', 'The program never writes a number.')
  return prune(values, outputs)
}

// Keep only values reachable from number outputs, renumbered in order.
function prune(values, outputs) {
  const live = new Set()
  const mark = id => {
    if (live.has(id)) return
    live.add(id)
    for (const a of values[id].args ?? []) mark(a)
  }
  for (const o of outputs) if (o.kind === 'number') mark(o.value)
  const remap = new Map()
  const kept = []
  for (const v of values) {
    if (!live.has(v.id)) continue
    const nv = {...v, id: kept.length}
    if (nv.args) nv.args = nv.args.map(a => remap.get(a))
    remap.set(v.id, nv.id)
    kept.push(nv)
  }
  return {
    values: kept,
    outputs: outputs.map(o => o.kind === 'number' ? {...o, value: remap.get(o.value)} : o),
    numberOutputs: outputs.filter(o => o.kind === 'number').length,
  }
}

/**
 * Reference evaluation of the IR with the same semantics as the generated
 * program. Returns {ok: true, numbers, text} or {ok: false, fault}.
 */
export function evaluate(ir, amount) {
  amount = BigInt(amount)
  if (amount < 0n || amount > U64_MAX) return {ok: false, fault: 'input-range'}
  const v = []
  for (const node of ir.values) {
    if (node.kind === 'input') v.push(amount)
    else if (node.kind === 'const') v.push(node.value)
    else {
      const r = apply(node.op, v[node.args[0]], v[node.args[1]])
      if (r === null) return {ok: false, fault: 'overflow'}
      v.push(r)
    }
  }
  const numbers = []
  let text = ''
  for (const o of ir.outputs) {
    if (o.kind === 'char') { text += String.fromCharCode(o.code); continue }
    const n = v[o.value]
    if (n < 0n || n > U64_MAX) return {ok: false, fault: 'output-range'}
    numbers.push(n)
    text += n.toString()
  }
  return {ok: true, numbers, text}
}
