// Piet IR -> sBPF v3 machine code, with no Rust and no LLVM.
// No dependencies; shared with the browser (dist/compiler/sbpf/).
//
// Behaviour is the same as the Rust template (backend/program/src/lib.rs and
// vm.rs) and the JS reference (lower.mjs evaluate, machine.mjs runMachine):
// same instruction data, return data and error codes. Values are signed
// 128-bit, held as (lo, hi) 64-bit words; every result outside i128 faults.
//
// Register use
//   r1        input pointer on entry; argument 1 for routines
//   r6        step counter (state machines, main body only)
//   r7        white-slide travel (state machines, main body only)
//   r9        heap base (0x300000000) everywhere
//   r10       frame pointer (each call gets its own 4 KiB frame for spills)
// Internal calls save r6-r9 and restore them on return, so a routine may use
// them freely and returns results in r0-r5.
import {Asm, R} from './asm.mjs'
import {MM_HEAP_START, SYSCALLS} from './elf.mjs'

const [r0, r1, r2, r3, r4, r5, r6, r7, r8, r9, r10] = R
const I128_MIN = -(1n << 127n), I128_MAX = (1n << 127n) - 1n, U64_MAX = (1n << 64n) - 1n
const SIGN = 0x8000000000000000n

// Heap layout (offsets from r9). The default heap is 32 KiB.
export const LAYOUT = Object.freeze({LEN: 0, NEXT: 8, NIN: 16, INPTR: 24, OUTS: 32, TEXT: 40, TMPA: 64, TMPB: 80, OUT: 96, STK: 352, ROLL: 1376, SLOTS: 352})
const L = LAYOUT
export const FAULT = Object.freeze({accounts: 1, length: 2, overflow: 3, outputRange: 4, stepLimit: 13, stackLimit: 14, inputMissing: 15,
  outputCount: 16, textLimit: 17, invalidChar: 18, whiteLimit: 19})
const MAX_STEPS = 10000, MAX_WHITE = 100000, MAX_STACK = 64, MAX_INPUTS = 16, MAX_TEXT = 8192

// ------------------------------------------------------------ 128-bit helpers
function neg128(a, lo, hi) {
  const s = a.fresh('neg')
  a.neg(hi)
  a.j('jeq', lo, 0, s)
  a.alu('sub', hi, 1)
  a.label(s)
  a.neg(lo)
}
/** (alo, ahi) += (blo, bhi); with `fault`, jumps there on signed overflow. */
function add128(a, alo, ahi, blo, bhi, t1, t2, fault) {
  const nc = a.fresh('nc')
  if (fault) a.alu('mov', t1, ahi)
  a.alu('add', alo, blo)
  a.j('jge', alo, blo, nc)
  a.alu('add', ahi, 1)
  a.label(nc)
  a.alu('add', ahi, bhi)
  if (fault) { // overflow iff a and b share a sign that the result lacks
    a.alu('mov', t2, bhi)
    a.alu('xor', t2, ahi)
    a.alu('xor', t1, ahi)
    a.alu('and', t1, t2)
    a.j('jslt', t1, 0, fault)
  }
}
/** (alo, ahi) -= (blo, bhi); with `fault`, jumps there on signed overflow. */
function sub128(a, alo, ahi, blo, bhi, t1, t2, fault) {
  const nb = a.fresh('nb')
  if (fault) a.alu('mov', t1, ahi)
  a.j('jge', alo, blo, nb)
  a.alu('sub', ahi, 1)
  a.label(nb)
  a.alu('sub', alo, blo)
  a.alu('sub', ahi, bhi)
  if (fault) { // overflow iff a and b differ in sign and the result differs from a
    a.alu('mov', t2, t1)
    a.alu('xor', t2, bhi)
    a.alu('xor', t1, ahi)
    a.alu('and', t1, t2)
    a.j('jslt', t1, 0, fault)
  }
}
/** dst = (a > b) as signed i128, 0 or 1. */
function gt128(a, dst, alo, ahi, blo, bhi) {
  const yes = a.fresh('gt'), no = a.fresh('le')
  a.alu('mov', dst, 1)
  a.j('jsgt', ahi, bhi, yes)
  a.j('jslt', ahi, bhi, no)
  a.j('jgt', alo, blo, yes)
  a.label(no)
  a.alu('mov', dst, 0)
  a.label(yes)
}
function not128(a, dst, lo, hi, t) {
  const s = a.fresh('nz')
  a.alu('mov', t, lo)
  a.alu('or', t, hi)
  a.alu('mov', dst, 0)
  a.j('jne', t, 0, s)
  a.alu('mov', dst, 1)
  a.label(s)
}
const fault = (a, name, code) => { a.label(name); a.alu('mov', r0, code); a.exit() }
const ret0 = a => { a.alu('mov', r0, 0); a.exit() }
/** dst = r9 + 16 * len (stack element i is at dst + STK + 16 * (i - len)). */
function stackBase(a, dst, len) {
  a.alu('mov', dst, len)
  a.alu('lsh', dst, 4)
  a.alu('add', dst, r9)
}

// ------------------------------------------------------------ routines
// Each routine: [deps, emit(a, ctx)]. Emitted once, in this order, if used.
const ROUTINES = {
  // r1 * r2 (u64) -> r0 = low 64 bits, r1 = high 64 bits.
  mul64: [[], a => {
    a.alu('mov', r3, r1); a.alu('rsh', r3, 32)
    a.alu('lsh', r1, 32); a.alu('rsh', r1, 32)
    a.alu('mov', r4, r2); a.alu('rsh', r4, 32)
    a.alu('lsh', r2, 32); a.alu('rsh', r2, 32)
    a.alu('mov', r0, r1); a.alu('mul', r0, r2) // x0*y0
    a.alu('mov', r5, r1); a.alu('mul', r5, r4) // x0*y1
    a.alu('mov', r6, r3); a.alu('mul', r6, r2) // x1*y0
    a.alu('mul', r3, r4)                       // x1*y1
    a.alu('mov', r7, r0); a.alu('rsh', r7, 32)
    a.alu('mov', r8, r5); a.alu('lsh', r8, 32); a.alu('rsh', r8, 32); a.alu('add', r7, r8)
    a.alu('mov', r8, r6); a.alu('lsh', r8, 32); a.alu('rsh', r8, 32); a.alu('add', r7, r8)
    a.alu('lsh', r0, 32); a.alu('rsh', r0, 32)
    a.alu('mov', r8, r7); a.alu('lsh', r8, 32); a.alu('or', r0, r8)
    a.alu('rsh', r5, 32); a.alu('add', r3, r5)
    a.alu('rsh', r6, 32); a.alu('add', r3, r6)
    a.alu('rsh', r7, 32); a.alu('add', r3, r7)
    a.alu('mov', r1, r3)
    a.exit()
  }],
  // [r3] = [r1] * [r2], checked i128. r0 = 0 or 3 (overflow).
  i128mul: [['mul64'], a => {
    const ovf = a.fresh('ovf'), aSmall = a.fresh('as'), low = a.fresh('low'), neg = a.fresh('neg'), doNeg = a.fresh('dn'), store = a.fresh('st')
    a.stx(r10, -8, r3)
    a.ldx(r6, r1, 0); a.ldx(r7, r1, 8); a.ldx(r8, r2, 0); a.ldx(r9, r2, 8)
    a.alu('mov', r0, r7); a.alu('xor', r0, r9); a.stx(r10, -16, r0)
    const pa = a.fresh('pa'), pb = a.fresh('pb')
    a.j('jsge', r7, 0, pa); neg128(a, r6, r7); a.label(pa)
    a.j('jsge', r9, 0, pb); neg128(a, r8, r9); a.label(pb)
    a.j('jeq', r7, 0, aSmall)
    a.j('jne', r9, 0, ovf)
    a.alu('mov', r1, r7); a.alu('mov', r2, r8); a.call('mul64')
    a.j('jne', r1, 0, ovf)
    a.stx(r10, -24, r0)
    a.ja(low)
    a.label(aSmall)
    a.st(r10, -24, 0)
    a.j('jeq', r9, 0, low)
    a.alu('mov', r1, r6); a.alu('mov', r2, r9); a.call('mul64')
    a.j('jne', r1, 0, ovf)
    a.stx(r10, -24, r0)
    a.label(low)
    a.alu('mov', r1, r6); a.alu('mov', r2, r8); a.call('mul64')
    a.ldx(r2, r10, -24)
    a.alu('add', r1, r2)
    a.j('jlt', r1, r2, ovf)
    a.ldx(r3, r10, -16)
    a.j('jslt', r3, 0, neg)
    a.j('jslt', r1, 0, ovf)
    a.ja(store)
    a.label(neg)
    a.lddw(r4, SIGN)
    a.j('jgt', r1, r4, ovf)
    a.j('jne', r1, r4, doNeg)
    a.j('jne', r0, 0, ovf)
    a.label(doNeg)
    neg128(a, r0, r1)
    a.label(store)
    a.ldx(r3, r10, -8)
    a.stx(r3, 0, r0); a.stx(r3, 8, r1)
    ret0(a)
    fault(a, ovf, FAULT.overflow)
  }],
  // [r3] = floor division (r4 = 0) or floor modulo (r4 = 1) of [r1] by [r2],
  // i128, divisor non-zero. r0 = 0 or 3 (i128::MIN / -1).
  i128divmod: [[], a => {
    const ovf = a.fresh('ovf'), slow = a.fresh('slow'), loop = a.fresh('loop'), sub = a.fresh('sub'), next = a.fresh('next'), signs = a.fresh('signs')
    const diff = a.fresh('diff'), sameMod = a.fresh('smod'), adj = a.fresh('adj'), pick = a.fresh('pick'), storeQ = a.fresh('sq'), storeR = a.fresh('sr')
    a.stx(r10, -8, r3); a.stx(r10, -16, r4)
    a.ldx(r6, r1, 0); a.ldx(r7, r1, 8); a.ldx(r8, r2, 0); a.ldx(r9, r2, 8)
    a.stx(r10, -24, r7); a.stx(r10, -32, r9)
    const pa = a.fresh('pa'), pb = a.fresh('pb')
    a.j('jsge', r7, 0, pa); neg128(a, r6, r7); a.label(pa)
    a.j('jsge', r9, 0, pb); neg128(a, r8, r9); a.label(pb)
    // unsigned |a| / |b| -> q = (r0, r1), remainder = (r2, r3)
    a.j('jne', r7, 0, slow); a.j('jne', r9, 0, slow)
    a.alu('mov', r0, r6); a.alu('div', r0, r8); a.alu('mov', r2, r6); a.alu('mod', r2, r8)
    a.alu('mov', r1, 0); a.alu('mov', r3, 0)
    a.ja(signs)
    a.label(slow)
    a.alu('mov', r0, 0); a.alu('mov', r1, 0); a.alu('mov', r2, 0); a.alu('mov', r3, 0); a.alu('mov', r4, 128)
    a.j('jne', r7, 0, loop)
    a.alu('mov', r7, r6); a.alu('mov', r6, 0); a.alu('mov', r4, 64)
    a.label(loop)
    a.alu('lsh', r3, 1); a.alu('mov', r5, r2); a.alu('rsh', r5, 63); a.alu('or', r3, r5)
    a.alu('lsh', r2, 1); a.alu('mov', r5, r7); a.alu('rsh', r5, 63); a.alu('or', r2, r5)
    a.alu('lsh', r7, 1); a.alu('mov', r5, r6); a.alu('rsh', r5, 63); a.alu('or', r7, r5); a.alu('lsh', r6, 1)
    a.alu('lsh', r1, 1); a.alu('mov', r5, r0); a.alu('rsh', r5, 63); a.alu('or', r1, r5); a.alu('lsh', r0, 1)
    a.j('jgt', r3, r9, sub)
    a.j('jlt', r3, r9, next)
    a.j('jlt', r2, r8, next)
    a.label(sub)
    const nb = a.fresh('nb')
    a.j('jge', r2, r8, nb); a.alu('sub', r3, 1); a.label(nb)
    a.alu('sub', r2, r8); a.alu('sub', r3, r9)
    a.alu('or', r0, 1)
    a.label(next)
    a.alu('sub', r4, 1)
    a.j('jne', r4, 0, loop)
    // signs and floor adjustment
    a.label(signs)
    a.ldx(r4, r10, -24); a.ldx(r5, r10, -32); a.alu('xor', r5, r4)
    a.j('jslt', r5, 0, diff)
    a.ldx(r5, r10, -16)
    a.j('jne', r5, 0, sameMod)
    a.j('jslt', r1, 0, ovf) // |q| = 2^127 with a positive sign
    a.ja(storeQ)
    a.label(sameMod)
    a.j('jsge', r4, 0, storeR)
    neg128(a, r2, r3)
    a.ja(storeR)
    a.label(diff)
    neg128(a, r0, r1)
    a.j('jne', r2, 0, adj); a.j('jne', r3, 0, adj)
    a.ja(pick)
    a.label(adj)
    const nl = a.fresh('nl')
    a.j('jne', r0, 0, nl); a.alu('sub', r1, 1); a.label(nl)
    a.alu('sub', r0, 1)
    a.alu('mov', r4, r8); a.alu('mov', r5, r9)
    const nb2 = a.fresh('nb')
    a.j('jge', r4, r2, nb2); a.alu('sub', r5, 1); a.label(nb2)
    a.alu('sub', r4, r2); a.alu('sub', r5, r3)
    a.alu('mov', r2, r4); a.alu('mov', r3, r5)
    a.ldx(r5, r10, -32)
    a.j('jsge', r5, 0, pick)
    neg128(a, r2, r3)
    a.label(pick)
    a.ldx(r5, r10, -16)
    a.j('jne', r5, 0, storeR)
    a.label(storeQ)
    a.ldx(r4, r10, -8); a.stx(r4, 0, r0); a.stx(r4, 8, r1)
    ret0(a)
    a.label(storeR)
    a.ldx(r4, r10, -8); a.stx(r4, 0, r2); a.stx(r4, 8, r3)
    ret0(a)
    fault(a, ovf, FAULT.overflow)
  }],

  // ---------------------------------------------------------- machine ops
  // Push the u64 in r1. r0 = 0 or 14.
  push: [[], a => {
    const f = a.fresh('f14')
    a.ldx(r2, r9, L.LEN)
    a.j('jge', r2, MAX_STACK, f)
    stackBase(a, r3, r2)
    a.stx(r3, L.STK, r1); a.st(r3, L.STK + 8, 0)
    a.alu('add', r2, 1); a.stx(r9, L.LEN, r2)
    ret0(a)
    fault(a, f, FAULT.stackLimit)
  }],
  pop: [[], a => {
    const s = a.fresh('ok')
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, s)
    a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    a.label(s)
    ret0(a)
  }],
  add: [[], a => binaryInline(a, 'add')],
  sub: [[], a => binaryInline(a, 'sub')],
  gt: [[], a => binaryInline(a, 'gt')],
  mul: [['i128mul'], a => {
    const ok = a.fresh('ok'), ret = a.fresh('ret')
    a.ldx(r2, r9, L.LEN)
    a.j('jlt', r2, 2, ok)
    stackBase(a, r1, r2); a.alu('add', r1, L.STK - 32)
    a.alu('mov', r2, r1); a.alu('add', r2, 16); a.alu('mov', r3, r1)
    a.call('i128mul')
    a.j('jne', r0, 0, ret)
    a.ldx(r2, r9, L.LEN); a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    a.label(ok)
    a.alu('mov', r0, 0)
    a.label(ret)
    a.exit()
  }],
  div: [['i128divmod'], a => divmodOp(a, 0)],
  mod: [['i128divmod'], a => divmodOp(a, 1)],
  not: [[], a => {
    const ok = a.fresh('ok')
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ok)
    stackBase(a, r1, r2)
    a.ldx(r3, r1, L.STK - 16); a.ldx(r4, r1, L.STK - 8)
    not128(a, r5, r3, r4, r6)
    a.stx(r1, L.STK - 16, r5); a.st(r1, L.STK - 8, 0)
    a.label(ok)
    ret0(a)
  }],
  dup: [[], a => {
    const ok = a.fresh('ok'), f = a.fresh('f14')
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ok)
    a.j('jge', r2, MAX_STACK, f)
    stackBase(a, r1, r2)
    a.ldx(r3, r1, L.STK - 16); a.ldx(r4, r1, L.STK - 8)
    a.stx(r1, L.STK, r3); a.stx(r1, L.STK + 8, r4)
    a.alu('add', r2, 1); a.stx(r9, L.LEN, r2)
    a.label(ok)
    ret0(a)
    fault(a, f, FAULT.stackLimit)
  }],
  // Roll: depth below, count on top; skipped unless 0 < depth <= len - 2.
  roll: [['i128divmod'], a => {
    const ok = a.fresh('ok'), slowMod = a.fresh('smod'), rot = a.fresh('rot'), c1 = a.fresh('c1'), c2 = a.fresh('c2'), nw = a.fresh('nw')
    a.ldx(r2, r9, L.LEN)
    a.j('jlt', r2, 2, ok)
    stackBase(a, r1, r2)
    a.ldx(r3, r1, L.STK - 32); a.ldx(r4, r1, L.STK - 24) // depth
    a.j('jne', r4, 0, ok)     // negative, or far deeper than the stack
    a.j('jeq', r3, 0, ok)
    a.alu('mov', r5, r2); a.alu('sub', r5, 2)
    a.j('jgt', r3, r5, ok)
    a.stx(r9, L.LEN, r5)       // the two arguments are consumed
    a.alu('mov', r6, r3)       // r6 = depth (kept across the call)
    a.ldx(r7, r1, L.STK - 16); a.ldx(r8, r1, L.STK - 8) // count
    a.j('jne', r8, 0, slowMod)
    a.alu('mov', r0, r7); a.alu('mod', r0, r3)
    a.ja(rot)
    a.label(slowMod)            // count.rem_euclid(depth) = floor mod for depth > 0
    a.stx(r9, L.TMPB, r3); a.st(r9, L.TMPB + 8, 0)
    a.alu('add', r1, L.STK - 16)
    a.alu('mov', r2, r9); a.alu('add', r2, L.TMPB)
    a.alu('mov', r3, r9); a.alu('add', r3, L.TMPA)
    a.alu('mov', r4, 1)
    a.call('i128divmod')
    a.ldx(r0, r9, L.TMPA)
    a.label(rot)               // r0 = rolls, r6 = depth
    a.j('jeq', r0, 0, ok)
    a.ldx(r5, r9, L.LEN)
    a.alu('sub', r5, r6); a.alu('lsh', r5, 4); a.alu('add', r5, r9); a.alu('add', r5, L.STK) // r5 = &segment[0]
    a.alu('mov', r8, r6); a.alu('lsh', r8, 4)  // segment bytes
    a.alu('mov', r7, 0)
    a.label(c1)
    a.alu('mov', r1, r5); a.alu('add', r1, r7); a.ldx(r2, r1, 0); a.ldx(r3, r1, 8)
    a.alu('mov', r1, r9); a.alu('add', r1, r7); a.stx(r1, L.ROLL, r2); a.stx(r1, L.ROLL + 8, r3)
    a.alu('add', r7, 16)
    a.j('jlt', r7, r8, c1)
    a.alu('mov', r7, 0)
    a.alu('mov', r4, r0); a.alu('lsh', r4, 4)
    a.label(c2)                // segment[(i + r) % d] = old[i]
    a.alu('mov', r1, r9); a.alu('add', r1, r7); a.ldx(r2, r1, L.ROLL); a.ldx(r3, r1, L.ROLL + 8)
    a.alu('mov', r1, r5); a.alu('add', r1, r4); a.stx(r1, 0, r2); a.stx(r1, 8, r3)
    a.alu('add', r7, 16); a.alu('add', r4, 16)
    a.j('jlt', r4, r8, nw); a.alu('mov', r4, 0); a.label(nw)
    a.j('jlt', r7, r8, c2)
    a.label(ok)
    ret0(a)
  }],
  // Read number / Read character: the next input word. r0 = 0, 14 or 15.
  read: [[], a => {
    const f15 = a.fresh('f15'), f14 = a.fresh('f14')
    a.ldx(r2, r9, L.NEXT); a.ldx(r3, r9, L.NIN)
    a.j('jge', r2, r3, f15)
    a.ldx(r4, r9, L.INPTR); a.alu('mov', r5, r2); a.alu('lsh', r5, 3); a.alu('add', r5, r4); a.ldx(r1, r5, 0)
    a.alu('add', r2, 1); a.stx(r9, L.NEXT, r2)
    a.ldx(r2, r9, L.LEN)
    a.j('jge', r2, MAX_STACK, f14)
    stackBase(a, r3, r2)
    a.stx(r3, L.STK, r1); a.st(r3, L.STK + 8, 0)
    a.alu('add', r2, 1); a.stx(r9, L.LEN, r2)
    ret0(a)
    fault(a, f15, FAULT.inputMissing)
    fault(a, f14, FAULT.stackLimit)
  }],
  // Write number. r0 = 0, 4 or 17.
  wnum: [[], (a, ctx) => {
    const ok = a.fresh('ok'), skip = a.fresh('skip'), dl = a.fresh('dl'), dd = a.fresh('dd'), f4 = a.fresh('f4'), f17 = a.fresh('f17')
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ok)
    a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    stackBase(a, r3, r2)
    a.ldx(r4, r3, L.STK + 8)
    a.j('jne', r4, 0, f4)
    a.ldx(r1, r3, L.STK)
    a.ldx(r5, r9, L.OUTS)
    a.j('jge', r5, ctx.capacity, skip)
    a.alu('mov', r6, r5); a.alu('lsh', r6, 3); a.alu('add', r6, r9); a.stx(r6, L.OUT, r1)
    a.label(skip)
    a.alu('add', r5, 1); a.stx(r9, L.OUTS, r5)
    a.alu('mov', r6, 1)
    a.label(dl)
    a.j('jlt', r1, 10, dd)
    a.alu('div', r1, 10); a.alu('add', r6, 1)
    a.ja(dl)
    a.label(dd)
    a.ldx(r7, r9, L.TEXT); a.alu('add', r7, r6); a.stx(r9, L.TEXT, r7)
    a.j('jgt', r7, MAX_TEXT, f17)
    a.label(ok)
    ret0(a)
    fault(a, f4, FAULT.outputRange)
    fault(a, f17, FAULT.textLimit)
  }],
  // Write character: checked like the browser, not returned. r0 = 0, 17 or 18.
  wchr: [[], a => {
    const ok = a.fresh('ok'), valid = a.fresh('valid'), one = a.fresh('one'), f17 = a.fresh('f17'), f18 = a.fresh('f18')
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ok)
    stackBase(a, r3, r2)
    a.ldx(r4, r3, L.STK - 8)
    a.j('jne', r4, 0, f18)
    a.ldx(r1, r3, L.STK - 16)
    a.j('jgt', r1, 0x10ffff, f18)
    a.j('jlt', r1, 0xd800, valid)
    a.j('jle', r1, 0xdfff, f18)
    a.label(valid)
    a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    a.alu('mov', r5, 1)
    a.j('jle', r1, 0xffff, one)
    a.alu('mov', r5, 2)
    a.label(one)
    a.ldx(r6, r9, L.TEXT); a.alu('add', r6, r5); a.stx(r9, L.TEXT, r6)
    a.j('jgt', r6, MAX_TEXT, f17)
    a.label(ok)
    ret0(a)
    fault(a, f17, FAULT.textLimit)
    fault(a, f18, FAULT.invalidChar)
  }],
  // Pointer: r1 = current direction; r0 = new direction.
  ptr: [[], a => {
    const ret = a.fresh('ret')
    a.alu('mov', r0, r1)
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ret)
    a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    stackBase(a, r3, r2)
    a.ldx(r4, r3, L.STK)
    a.alu('and', r4, 3); a.alu('add', r0, r4); a.alu('and', r0, 3)
    a.label(ret)
    a.exit()
  }],
  // Switch: r0 = 1 when the codel chooser flips.
  sw: [[], a => {
    const ret = a.fresh('ret')
    a.alu('mov', r0, 0)
    a.ldx(r2, r9, L.LEN)
    a.j('jeq', r2, 0, ret)
    a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
    stackBase(a, r3, r2)
    a.ldx(r0, r3, L.STK); a.alu('and', r0, 1)
    a.label(ret)
    a.exit()
  }],
  // End of the program: output count check, then return data. r0 = 0 or 16.
  finish: [[], (a, ctx) => {
    const f = a.fresh('f16')
    a.ldx(r2, r9, L.OUTS)
    a.j(ctx.exact ? 'jne' : 'jgt', r2, ctx.capacity, f)
    a.alu('mov', r1, r9); a.alu('add', r1, L.OUT); a.alu('lsh', r2, 3)
    a.syscall(SYSCALLS.sol_set_return_data)
    ret0(a)
    fault(a, f, FAULT.outputCount)
  }],
}

function binaryInline(a, op) {
  const ok = a.fresh('ok'), f3 = a.fresh('f3')
  a.ldx(r2, r9, L.LEN)
  a.j('jlt', r2, 2, ok)
  stackBase(a, r1, r2)
  a.ldx(r3, r1, L.STK - 32); a.ldx(r4, r1, L.STK - 24); a.ldx(r5, r1, L.STK - 16); a.ldx(r6, r1, L.STK - 8)
  if (op === 'add') add128(a, r3, r4, r5, r6, r7, r8, f3)
  else if (op === 'sub') sub128(a, r3, r4, r5, r6, r7, r8, f3)
  else { gt128(a, r7, r3, r4, r5, r6); a.alu('mov', r3, r7); a.alu('mov', r4, 0) }
  a.stx(r1, L.STK - 32, r3); a.stx(r1, L.STK - 24, r4)
  a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
  a.label(ok)
  ret0(a)
  if (op !== 'gt') fault(a, f3, FAULT.overflow)
}
function divmodOp(a, mode) {
  const ok = a.fresh('ok'), ret = a.fresh('ret')
  a.ldx(r2, r9, L.LEN)
  a.j('jlt', r2, 2, ok)
  stackBase(a, r1, r2); a.alu('add', r1, L.STK - 32)
  a.ldx(r3, r1, 16); a.ldx(r4, r1, 24); a.alu('or', r3, r4)
  a.j('jeq', r3, 0, ok) // divide by zero is skipped, as in the browser
  a.alu('mov', r2, r1); a.alu('add', r2, 16); a.alu('mov', r3, r1); a.alu('mov', r4, mode)
  a.call('i128divmod')
  a.j('jne', r0, 0, ret)
  a.ldx(r2, r9, L.LEN); a.alu('sub', r2, 1); a.stx(r9, L.LEN, r2)
  a.label(ok)
  a.alu('mov', r0, 0)
  a.label(ret)
  a.exit()
}

function emitRoutines(a, used, ctx) {
  const all = new Set()
  const add = n => { if (all.has(n)) return; all.add(n); ROUTINES[n][0].forEach(add) }
  used.forEach(add)
  for (const name of Object.keys(ROUTINES)) {
    if (!all.has(name)) continue
    a.note(`routine ${name}`)
    a.label(name)
    ROUTINES[name][1](a, ctx)
  }
  return [...Object.keys(ROUTINES)].filter(n => all.has(n))
}

// ------------------------------------------------------------ straight line
const fitsI128 = v => v >= I128_MIN && v <= I128_MAX
const inU64 = ([lo, hi]) => lo >= 0n && hi <= U64_MAX
const floorDiv = (x, y) => { const q = x / y; return (x % y !== 0n) && ((x < 0n) !== (y < 0n)) ? q - 1n : q }
const min = (...v) => v.reduce((m, x) => x < m ? x : m), max = (...v) => v.reduce((m, x) => x > m ? x : m)
const clamp = ([lo, hi]) => [lo < I128_MIN ? I128_MIN : lo, hi > I128_MAX ? I128_MAX : hi]
const w64 = v => BigInt.asIntN(64, v)          // a 64-bit word as a signed BigInt (for mov/lddw)

/** Interval of a result (before clamping) for the line IR's checked ops. */
function interval(op, A, B, d) {
  switch (op) {
    case 'add': return [A[0] + B[0], A[1] + B[1]]
    case 'sub': return [A[0] - B[1], A[1] - B[0]]
    case 'mul': { const p = [A[0] * B[0], A[0] * B[1], A[1] * B[0], A[1] * B[1]]; return [min(...p), max(...p)] }
    case 'div': { const x = floorDiv(A[0], d), y = floorDiv(A[1], d); return [min(x, y), max(x, y)] }
    case 'mod': return d > 0n ? [0n, d - 1n] : [d + 1n, 0n]
    default: return [0n, 1n]
  }
}

/**
 * Straight-line program (lower.mjs IR). Instruction data: exactly 8 bytes.
 * Every value is computed in order, then every output is range-checked in
 * order, as in the Rust template.
 */
export function emitLine(ir) {
  const a = new Asm()
  const info = []
  const slot = id => {
    const off = L.SLOTS + id * 16
    if (off + 8 > 32767) throw new Error('too many values for the direct sBPF backend')
    return off
  }
  const used = new Set()
  a.note('entry: no accounts (fault 1), exactly 8 bytes of data (fault 2)')
  a.alu('mov', r0, FAULT.accounts); a.ldx(r2, r1, 0); a.j('jne', r2, 0, 'exit')
  a.alu('mov', r0, FAULT.length); a.ldx(r2, r1, 8); a.j('jne', r2, 8, 'exit')
  a.lddw(r9, MM_HEAP_START)

  // Load a value into (lo, hi) registers.
  const load = (v, lo, hi) => {
    const x = info[v]
    if (x.c !== undefined) { a.set(lo, w64(x.c)); a.set(hi, w64(x.c >> 64n)); return }
    a.ldx(lo, r9, slot(v))
    if (inU64(x.iv)) a.alu('mov', hi, 0)
    else a.ldx(hi, r9, slot(v) + 8)
  }
  const loadLo = (v, lo) => { const x = info[v]; if (x.c !== undefined) a.set(lo, w64(x.c)); else a.ldx(lo, r9, slot(v)) }
  // Make a value's full 16 bytes readable in memory (for routine calls).
  const materialise = v => {
    const x = info[v]
    if (x.c !== undefined && !x.stored) { a.set(r2, w64(x.c)); a.stx(r9, slot(v), r2); a.set(r2, w64(x.c >> 64n)); a.stx(r9, slot(v) + 8, r2); x.stored = true }
    if (x.c === undefined && !x.hiStored) { a.st(r9, slot(v) + 8, 0); x.hiStored = true }
  }
  const ptr = (reg, v) => { a.alu('mov', reg, r9); a.alu('add', reg, slot(v)) }

  for (const v of ir.values) {
    if (v.kind === 'const') { info[v.id] = {c: v.value, iv: [v.value, v.value]}; continue }
    if (v.kind === 'input') {
      a.note(`v${v.id} = amount`)
      a.ldx(r2, r1, 16); a.stx(r9, slot(v.id), r2)
      info[v.id] = {iv: [0n, U64_MAX], hiStored: false}
      continue
    }
    const [x, y] = v.args, X = info[x], Y = y === undefined ? null : info[y]
    const where = v.at ? ` at (${v.at.x}, ${v.at.y})` : ''
    const d = Y?.c
    const raw = interval(v.op, X.iv, Y?.iv ?? [0n, 0n], d)
    const check = !(fitsI128(raw[0]) && fitsI128(raw[1]))
    const iv = clamp(raw)
    const out = {iv, hiStored: false}
    a.note(`v${v.id} = ${v.op}(${v.args.map(n => 'v' + n).join(', ')})${where}`)
    const narrow = inU64(X.iv) && (!Y || inU64(Y.iv))
    if (narrow && inU64(raw) && (v.op === 'add' || v.op === 'sub' || v.op === 'mul' || ((v.op === 'div' || v.op === 'mod') && d > 0n))) {
      // Everything fits an unsigned 64-bit word: one native instruction.
      loadLo(x, r2)
      if (Y.c !== undefined && Y.c <= 0x7fffffffn) a.alu(v.op, r2, Number(Y.c))
      else { loadLo(y, r3); a.alu(v.op, r2, r3) }
      a.stx(r9, slot(v.id), r2)
    } else if (v.op === 'add' || v.op === 'sub' || v.op === 'gt') {
      load(x, r2, r3); load(y, r4, r5)
      if (v.op === 'gt') { gt128(a, r6, r2, r3, r4, r5); a.stx(r9, slot(v.id), r6) }
      else {
        (v.op === 'add' ? add128 : sub128)(a, r2, r3, r4, r5, r6, r7, check ? 'f3' : null)
        a.stx(r9, slot(v.id), r2)
        if (!inU64(iv)) { a.stx(r9, slot(v.id) + 8, r3); out.hiStored = true }
      }
    } else if (v.op === 'not') {
      load(x, r2, r3); not128(a, r6, r2, r3, r4); a.stx(r9, slot(v.id), r6)
    } else if (v.op === 'mul' || v.op === 'div' || v.op === 'mod') {
      materialise(x); materialise(y)
      ptr(r1, x); ptr(r2, y); ptr(r3, v.id)
      if (v.op === 'mul') { used.add('i128mul'); a.call('i128mul') }
      else { used.add('i128divmod'); a.alu('mov', r4, v.op === 'div' ? 0 : 1); a.call('i128divmod') }
      a.j('jne', r0, 0, 'exit')
      out.hiStored = true
    } else throw new Error('unknown op ' + v.op)
    info[v.id] = out
  }

  let k = 0
  for (const o of ir.outputs) {
    if (o.kind !== 'number') continue
    const x = info[o.value], dst = L.OUT + 8 * k
    a.note(`return[${k}] = v${o.value}${o.at ? ` (Write number at (${o.at.x}, ${o.at.y}))` : ''}`)
    if (x.c !== undefined) {
      if (x.c < 0n || x.c > U64_MAX) a.ja('f4')
      else { a.set(r2, w64(x.c)); a.stx(r9, dst, r2) }
    } else {
      if (!inU64(x.iv)) { a.ldx(r3, r9, slot(o.value) + 8); a.j('jne', r3, 0, 'f4') }
      a.ldx(r2, r9, slot(o.value)); a.stx(r9, dst, r2)
    }
    k++
  }
  a.note(`sol_set_return_data(${k} x u64)`)
  a.alu('mov', r1, r9); a.alu('add', r1, L.OUT); a.alu('mov', r2, k * 8)
  a.syscall(SYSCALLS.sol_set_return_data)
  a.alu('mov', r0, 0)
  a.label('exit'); a.exit()
  a.note('fault 3: overflow'); fault(a, 'f3', FAULT.overflow)
  a.note('fault 4: output out of range'); fault(a, 'f4', FAULT.outputRange)
  const routines = emitRoutines(a, used, {})
  return {asm: a, routines}
}

// ------------------------------------------------------------ state machine
const OP_ROUTINE = {2: 'pop', 3: 'add', 4: 'sub', 5: 'mul', 6: 'div', 7: 'mod', 8: 'not', 9: 'gt', 12: 'dup', 13: 'roll', 14: 'read', 15: 'read', 16: 'wnum', 17: 'wchr'}
const NEVER_FAULTS = new Set([2, 8, 9, 13])

/** State machine (machine.mjs IR). Instruction data: 0 to 16 u64 words. */
export function emitMachine(ir) {
  const a = new Asm()
  const used = new Set(['finish'])
  const S = n => 's' + n
  a.note('entry: no accounts (fault 1), 0 to 16 whole u64 words (fault 2)')
  a.alu('mov', r0, FAULT.accounts); a.ldx(r2, r1, 0); a.j('jne', r2, 0, 'exit')
  a.alu('mov', r0, FAULT.length); a.ldx(r2, r1, 8)
  a.alu('mov', r3, r2); a.alu('and', r3, 7); a.j('jne', r3, 0, 'exit')
  a.j('jgt', r2, MAX_INPUTS * 8, 'exit')
  a.lddw(r9, MM_HEAP_START)
  a.alu('rsh', r2, 3); a.stx(r9, L.NIN, r2); a.alu('add', r1, 16); a.stx(r9, L.INPTR, r1)
  for (const f of [L.LEN, L.NEXT, L.OUTS, L.TEXT]) a.st(r9, f, 0)
  a.alu('mov', r6, 0); a.alu('mov', r7, 0)
  const step = () => { a.j('jge', r6, MAX_STEPS, 'f13'); a.alu('add', r6, 1) }
  const goto = (from, to) => { if (to !== from + 1) a.ja(S(to)) }
  ir.states.forEach((st, i) => {
    const where = st.exit ? ` at (${st.exit.x}, ${st.exit.y})` : st.from ? ` from (${st.from.x}, ${st.from.y})` : ''
    const name = st.kind === 'op' ? st.name + (st.op === 1 ? ' ' + st.size : '') : st.kind
    a.note(`state ${i}: ${name}${where}`)
    a.label(S(i))
    if (st.kind === 'halt' || st.kind === 'white-halt') {
      a.j('jge', r6, MAX_STEPS, 'f13')
      if (st.kind === 'white-halt') { a.alu('add', r7, st.travel); a.j('jgt', r7, MAX_WHITE, 'f19') }
      a.call('finish'); a.exit()
      return
    }
    step()
    if (st.kind === 'white') { a.alu('add', r7, st.travel); a.j('jgt', r7, MAX_WHITE, 'f19'); goto(i, st.next); return }
    if (st.op === 1) {
      used.add('push'); a.alu('mov', r1, st.size); a.call('push'); a.j('jne', r0, 0, 'exit'); goto(i, st.next)
    } else if (st.op === 10) {
      used.add('ptr'); a.alu('mov', r1, st.dp); a.call('ptr')
      for (let d = 0; d < 3; d++) a.j('jeq', r0, d, S(st.next[d]))
      goto(i, st.next[3])
    } else if (st.op === 11) {
      used.add('sw'); a.call('sw')
      a.j('jne', r0, 0, S(st.next[1]))
      goto(i, st.next[0])
    } else {
      const rt = OP_ROUTINE[st.op]
      if (!rt) throw new Error('unknown op ' + st.op)
      used.add(rt); a.call(rt)
      if (!NEVER_FAULTS.has(st.op)) a.j('jne', r0, 0, 'exit')
      goto(i, st.next)
    }
  })
  a.label('exit'); a.exit()
  a.note('fault 13: step limit'); fault(a, 'f13', FAULT.stepLimit)
  a.note('fault 19: white-slide limit'); fault(a, 'f19', FAULT.whiteLimit)
  const routines = emitRoutines(a, used, {capacity: ir.numberOutputs, exact: ir.exact})
  return {asm: a, routines}
}
