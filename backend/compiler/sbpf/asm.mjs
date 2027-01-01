// Tiny sBPF assembler and disassembler. No dependencies; shared with the
// browser (dist/compiler/sbpf/).
//
// Instruction encoding (8 bytes, little-endian): opcode, dst | src << 4,
// i16 offset, i32 immediate. lddw takes two slots (the second holds the high
// 32 bits). Jumps are relative to the next slot; internal calls (src = 1)
// likewise; syscalls (src = 0) carry the murmur3 hash of the syscall name.

export const R = Object.freeze(Array.from({length: 11}, (_, i) => Object.freeze({reg: i})))
const isReg = x => typeof x === 'object' && x !== null && typeof x.reg === 'number'

const ALU = {add: 0x00, sub: 0x10, mul: 0x20, div: 0x30, or: 0x40, and: 0x50, lsh: 0x60, rsh: 0x70, mod: 0x90, xor: 0xa0, mov: 0xb0, arsh: 0xc0}
const JMP = {jeq: 0x10, jgt: 0x20, jge: 0x30, jset: 0x40, jne: 0x50, jsgt: 0x60, jsge: 0x70, jlt: 0xa0, jle: 0xb0, jslt: 0xc0, jsle: 0xd0}
const I32_MIN = -(2 ** 31), I32_MAX = 2 ** 31 - 1

export class AsmError extends Error {}

export class Asm {
  constructor() {
    this.items = []       // {op, dst, src, off, imm, label?, call?, wide?, note?}
    this.labels = new Map()
    this.pc = 0           // in 8-byte slots
    this.serial = 0
    this.pendingNote = null
  }
  fresh(prefix = 'L') { return `${prefix}.${this.serial++}` }
  label(name) {
    if (this.labels.has(name)) throw new AsmError('duplicate label ' + name)
    this.labels.set(name, this.pc)
    return name
  }
  note(text) { this.pendingNote = text; return this }
  push(item) {
    if (this.pendingNote !== null) { item.note = this.pendingNote; this.pendingNote = null }
    item.pc = this.pc
    this.items.push(item)
    this.pc += item.wide !== undefined ? 2 : 1
    return this
  }
  // ALU64: a.add(R[1], 5) or a.add(R[1], R[2])
  alu(name, dst, src) {
    const base = ALU[name]
    if (base === undefined || !isReg(dst)) throw new AsmError('bad alu ' + name)
    if (dst.reg === 10) throw new AsmError('cannot write r10')
    if (isReg(src)) return this.push({op: 0x07 | 0x08 | base, dst: dst.reg, src: src.reg, off: 0, imm: 0})
    imm32(src)
    if ((name === 'div' || name === 'mod') && src === 0) throw new AsmError('division by constant zero')
    if ((name === 'lsh' || name === 'rsh' || name === 'arsh') && (src < 0 || src > 63)) throw new AsmError('bad shift')
    return this.push({op: 0x07 | base, dst: dst.reg, src: 0, off: 0, imm: src})
  }
  neg(dst) { return this.push({op: 0x87, dst: dst.reg, src: 0, off: 0, imm: 0}) }
  /** 64-bit constant: mov when it fits a sign-extended i32, otherwise lddw. */
  set(dst, value) {
    value = BigInt.asIntN(64, BigInt(value))
    if (value >= BigInt(I32_MIN) && value <= BigInt(I32_MAX)) return this.alu('mov', dst, Number(value))
    return this.lddw(dst, value)
  }
  lddw(dst, value) {
    const u = BigInt.asUintN(64, BigInt(value))
    return this.push({op: 0x18, dst: dst.reg, src: 0, off: 0, imm: Number(BigInt.asIntN(32, u & 0xffffffffn)), wide: Number(BigInt.asIntN(32, u >> 32n))})
  }
  ldx(dst, src, off = 0) { off16(off); return this.push({op: 0x79, dst: dst.reg, src: src.reg, off, imm: 0}) }
  stx(dst, off, src) { off16(off); return this.push({op: 0x7b, dst: dst.reg, src: src.reg, off, imm: 0}) }
  st(dst, off, imm) { off16(off); imm32(imm); return this.push({op: 0x7a, dst: dst.reg, src: 0, off, imm}) }
  // Conditional jump to a label: a.j('jne', R[1], 0, 'done')
  j(cond, dst, src, label) {
    const base = JMP[cond]
    if (base === undefined) throw new AsmError('bad jump ' + cond)
    if (isReg(src)) return this.push({op: 0x05 | 0x08 | base, dst: dst.reg, src: src.reg, off: 0, imm: 0, label})
    imm32(src)
    return this.push({op: 0x05 | base, dst: dst.reg, src: 0, off: 0, imm: src, label})
  }
  ja(label) { return this.push({op: 0x05, dst: 0, src: 0, off: 0, imm: 0, label}) }
  call(label) { return this.push({op: 0x85, dst: 0, src: 1, off: 0, imm: 0, call: label}) }
  syscall(hash) { return this.push({op: 0x85, dst: 0, src: 0, off: 0, imm: hash | 0}) }
  exit() { return this.push({op: 0x95, dst: 0, src: 0, off: 0, imm: 0}) }

  /** Resolves labels; returns {bytes, notes: Map<pc, note>, labels}. */
  assemble() {
    const bytes = new Uint8Array(this.pc * 8)
    const view = new DataView(bytes.buffer)
    const notes = new Map()
    for (const it of this.items) {
      let {off, imm} = it
      if (it.label !== undefined) {
        const t = this.labels.get(it.label)
        if (t === undefined) throw new AsmError('unknown label ' + it.label)
        off = t - (it.pc + 1)
        if (off < -32768 || off > 32767) throw new AsmError('jump out of range: ' + it.label)
      }
      if (it.call !== undefined) {
        const t = this.labels.get(it.call)
        if (t === undefined) throw new AsmError('unknown label ' + it.call)
        imm = t - (it.pc + 1)
      }
      const p = it.pc * 8
      bytes[p] = it.op
      bytes[p + 1] = (it.src << 4) | it.dst
      view.setInt16(p + 2, off, true)
      view.setInt32(p + 4, imm, true)
      if (it.wide !== undefined) view.setInt32(p + 12, it.wide, true)
      if (it.note) notes.set(it.pc, it.note)
    }
    return {bytes, notes, labels: this.labels}
  }
}

function imm32(v) {
  if (!Number.isInteger(v) || v < I32_MIN || v > I32_MAX) throw new AsmError('immediate out of range: ' + v)
}
function off16(v) {
  if (!Number.isInteger(v) || v < -32768 || v > 32767) throw new AsmError('offset out of range: ' + v)
}

// ------------------------------------------------------------ disassembler
const ALU_NAME = Object.fromEntries(Object.entries(ALU).map(([k, v]) => [v, k]))
const JMP_NAME = Object.fromEntries(Object.entries(JMP).map(([k, v]) => [v, k]))
const hex = n => (n < 0 ? '-0x' + (-n).toString(16) : '0x' + n.toString(16))

/**
 * Decodes text bytes into [{pc, bytes (Uint8Array view), text, kind}] where
 * kind is one of alu, mem, jump, call, syscall, exit, lddw.
 * `syscalls` maps hash (u32) -> name.
 */
export function disassemble(text, syscalls = new Map()) {
  const view = new DataView(text.buffer, text.byteOffset, text.byteLength)
  const out = []
  for (let pc = 0; pc * 8 < text.length; pc++) {
    const p = pc * 8, op = text[p], dst = text[p + 1] & 15, src = text[p + 1] >> 4
    const off = view.getInt16(p + 2, true), imm = view.getInt32(p + 4, true)
    const cls = op & 7
    let s, kind = 'alu', target
    if (op === 0x18) {
      const v = (BigInt(view.getUint32(p + 12, true)) << 32n) | BigInt(view.getUint32(p + 4, true))
      out.push({pc, bytes: text.subarray(p, p + 16), text: `lddw r${dst}, 0x${v.toString(16)}`, kind: 'lddw'})
      pc++
      continue
    } else if (cls === 7 || cls === 4) {
      const w = cls === 7 ? '64' : '32', name = ALU_NAME[op & 0xf0]
      if ((op & 0xf0) === 0x80) s = `neg${w} r${dst}`
      else if (name) s = `${name}${w} r${dst}, ${op & 8 ? 'r' + src : hex(imm)}`
      else s = `.byte 0x${op.toString(16)}`
    } else if (cls === 1) {
      kind = 'mem'
      const sz = {0x61: 'w', 0x69: 'h', 0x71: 'b', 0x79: 'dw'}[op]
      s = sz ? `ldx${sz} r${dst}, [r${src} ${off < 0 ? '-' : '+'} ${hex(Math.abs(off))}]` : `.byte 0x${op.toString(16)}`
    } else if (cls === 2 || cls === 3) {
      kind = 'mem'
      const sz = {0x62: 'w', 0x6a: 'h', 0x72: 'b', 0x7a: 'dw', 0x63: 'w', 0x6b: 'h', 0x73: 'b', 0x7b: 'dw'}[op]
      const v = cls === 3 ? 'r' + src : hex(imm)
      s = sz ? `st${cls === 3 ? 'x' : ''}${sz} [r${dst} ${off < 0 ? '-' : '+'} ${hex(Math.abs(off))}], ${v}` : `.byte 0x${op.toString(16)}`
    } else if (op === 0x05) {
      kind = 'jump'; target = pc + 1 + off
      s = `ja ${off >= 0 ? '+' : ''}${off}`
    } else if (op === 0x85) {
      if (src === 1) { kind = 'call'; target = pc + 1 + imm; s = `call ${imm >= 0 ? '+' : ''}${imm}` }
      else { kind = 'syscall'; const h = imm >>> 0; s = `syscall ${syscalls.get(h) ?? '0x' + h.toString(16)}` }
    } else if (op === 0x95) {
      kind = 'exit'; s = 'exit'
    } else if (cls === 5) {
      kind = 'jump'; target = pc + 1 + off
      const name = JMP_NAME[op & 0xf0]
      s = name ? `${name} r${dst}, ${op & 8 ? 'r' + src : hex(imm)}, ${off >= 0 ? '+' : ''}${off}` : `.byte 0x${op.toString(16)}`
    } else s = `.byte 0x${op.toString(16)}`
    out.push({pc, bytes: text.subarray(p, p + 8), text: s, kind, ...(target !== undefined ? {target} : {})})
  }
  return out
}
