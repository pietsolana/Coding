// Direct sBPF backend: Piet IR -> Solana executable (.so), no Rust, no LLVM.
// Pure function of the IR, so the same picture always gives the same bytes.
// No dependencies; shared byte-for-byte with dist/compiler/sbpf/.
import {emitLine, emitMachine, LAYOUT, FAULT} from './codegen.mjs'
import {writeElf, readElf, SBPF_VERSION, SYSCALL_NAMES, murmur3} from './elf.mjs'
import {disassemble} from './asm.mjs'
export {LAYOUT, FAULT, readElf, disassemble, SYSCALL_NAMES, murmur3}

/**
 * Pinned identity of this backend. A manifest records it, and verification
 * must rebuild with exactly this version: any change to the generated code
 * bumps `version`.
 */
export const SBPF_BACKEND = Object.freeze({name: 'piet-sbpf-direct', version: '1.0.0', sbpf: 'v' + SBPF_VERSION, abi: 'piet-calculator-1'})

/**
 * ir: the IR from core.mjs analyse() (straight-line or kind 'machine').
 * Returns {elf (Uint8Array), text, notes (Map pc -> comment), routines, kind}.
 */
export function emitSbpf(ir) {
  const machine = ir.kind === 'machine'
  const {asm, routines} = machine ? emitMachine(ir) : emitLine(ir)
  const {bytes: text, notes} = asm.assemble()
  return {elf: writeElf(text, 0), text, notes, routines, kind: machine ? 'machine' : 'line', instructions: text.length / 8}
}

/** Readable listing: one line per instruction, with the source comments. */
export function sbpfListing(text, notes = new Map()) {
  const out = []
  for (const ins of disassemble(text, SYSCALL_NAMES)) {
    const note = notes.get(ins.pc)
    if (note) out.push(`; ${note}`)
    const hex = [...ins.bytes].map(b => b.toString(16).padStart(2, '0')).join(' ')
    out.push(`${String(ins.pc).padStart(5)}:  ${hex.padEnd(47)}  ${ins.text}${ins.target !== undefined ? `   ; -> ${ins.target}` : ''}`)
  }
  return out.join('\n') + '\n'
}
