// Minimal sBPF v3 ELF writer and reader. No dependencies; browser-safe.
//
// SBPF v3 (SIMD-0189 stricter ELF headers, SIMD-0178 static syscalls) loads
// executables with a strict parser that ignores section headers and checks
// only the file header and the program headers, in order:
//   [optional] PT_LOAD PF_R  at vaddr 0        read-only data
//              PT_LOAD PF_X  at vaddr 1 << 32  bytecode
// each starting exactly where the previous one ends, right after the program
// header table. We emit no read-only data, so the file is the 64-byte ELF
// header, one 56-byte program header and the bytecode. Nothing else: no
// sections, symbols, timestamps or paths, so the same code gives the same
// bytes.

export const SBPF_VERSION = 3
export const MM_BYTECODE_START = 1n << 32n
export const MM_STACK_START = 2n << 32n
export const MM_HEAP_START = 3n << 32n
export const MM_INPUT_START = 4n << 32n
const EHDR = 64, PHDR = 56

/** text: Uint8Array of instructions; entry: entry slot. */
export function writeElf(text, entry = 0) {
  if (text.length % 8 || !text.length) throw new Error('bad text length')
  const bytes = new Uint8Array(EHDR + PHDR + text.length)
  const v = new DataView(bytes.buffer)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0) // ELF64, little-endian, version 1, System V ABI
  v.setUint16(16, 3, true)                         // e_type ET_DYN
  v.setUint16(18, 247, true)                       // e_machine EM_BPF
  v.setUint32(20, 1, true)                         // e_version
  v.setBigUint64(24, MM_BYTECODE_START + BigInt(entry * 8), true) // e_entry
  v.setBigUint64(32, BigInt(EHDR), true)           // e_phoff
  v.setBigUint64(40, 0n, true)                     // e_shoff: no sections
  v.setUint32(48, SBPF_VERSION, true)              // e_flags: SBPF version
  v.setUint16(52, EHDR, true)                      // e_ehsize
  v.setUint16(54, PHDR, true)                      // e_phentsize
  v.setUint16(56, 1, true)                         // e_phnum
  v.setUint16(58, 64, true)                        // e_shentsize
  v.setUint16(60, 0, true)                         // e_shnum
  v.setUint16(62, 0, true)                         // e_shstrndx
  const p = EHDR
  v.setUint32(p, 1, true)                          // PT_LOAD
  v.setUint32(p + 4, 1, true)                      // PF_X
  v.setBigUint64(p + 8, BigInt(EHDR + PHDR), true) // p_offset
  v.setBigUint64(p + 16, MM_BYTECODE_START, true)  // p_vaddr
  v.setBigUint64(p + 24, MM_BYTECODE_START, true)  // p_paddr
  v.setBigUint64(p + 32, BigInt(text.length), true) // p_filesz
  v.setBigUint64(p + 40, BigInt(text.length), true) // p_memsz
  v.setBigUint64(p + 48, 8n, true)                 // p_align
  bytes.set(text, EHDR + PHDR)
  return bytes
}

/**
 * Reads an sBPF v3 executable with the same header rules as the runtime's
 * strict parser. Returns {version, text, rodata, entry}. Throws on anything
 * the runtime would refuse.
 */
export function readElf(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const fail = m => { throw new Error('invalid sBPF ELF: ' + m) }
  if (bytes.length < EHDR) fail('too short')
  const ident = [0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  ident.forEach((b, i) => { if (bytes[i] !== b) fail('ident') })
  if (v.getUint16(18, true) !== 247 || v.getUint32(20, true) !== 1) fail('machine/version')
  if (v.getBigUint64(32, true) !== BigInt(EHDR) || v.getUint16(52, true) !== EHDR || v.getUint16(54, true) !== PHDR) fail('header sizes')
  const version = v.getUint32(48, true), phnum = v.getUint16(56, true)
  if (version !== 3) fail('only SBPF v3 is read')
  const end = EHDR + PHDR * phnum
  if (!phnum || end > bytes.length) fail('program headers')
  const ph = i => ({type: v.getUint32(EHDR + i * PHDR, true), flags: v.getUint32(EHDR + i * PHDR + 4, true),
    offset: Number(v.getBigUint64(EHDR + i * PHDR + 8, true)), vaddr: v.getBigUint64(EHDR + i * PHDR + 16, true),
    paddr: v.getBigUint64(EHDR + i * PHDR + 24, true), filesz: Number(v.getBigUint64(EHDR + i * PHDR + 32, true)),
    memsz: Number(v.getBigUint64(EHDR + i * PHDR + 40, true))})
  const expected = [[4, 0n], [1, MM_BYTECODE_START]]
  const skipRodata = ph(0).flags !== 4
  if (!skipRodata && phnum < 2) fail('program headers')
  let offset = end, rodata = new Uint8Array(0), text
  const list = skipRodata ? [expected[1]] : expected
  list.forEach(([flags, vaddr], i) => {
    const h = ph(i)
    if (h.type !== 1 || h.flags !== flags || h.offset !== offset || h.offset >= bytes.length || h.offset % 8 || h.vaddr !== vaddr ||
      h.paddr !== vaddr || h.filesz !== h.memsz || h.filesz > bytes.length - h.offset || h.filesz % 8) fail('program header ' + i)
    const data = bytes.subarray(h.offset, h.offset + h.filesz)
    if (flags === 4) rodata = data; else text = data
    offset += h.filesz
  })
  const entryAddr = v.getBigUint64(24, true)
  if (entryAddr < MM_BYTECODE_START || entryAddr + 7n >= MM_BYTECODE_START + BigInt(text.length) || entryAddr % 8n) fail('entry')
  return {version, text, rodata, entry: Number((entryAddr - MM_BYTECODE_START) / 8n)}
}

/** murmur3_32 with seed 0, as used for SBPF v3 static syscall ids. */
export function murmur3(str) {
  const buf = new TextEncoder().encode(str)
  const mix = k => Math.imul(rotl(Math.imul(k, 0xcc9e2d51), 15), 0x1b873593)
  let h = 0, i = 0
  for (; i + 4 <= buf.length; i += 4) {
    h ^= mix(buf[i] | buf[i + 1] << 8 | buf[i + 2] << 16 | buf[i + 3] << 24)
    h = (Math.imul(rotl(h, 13), 5) + 0xe6546b64) | 0
  }
  let k = 0
  switch (buf.length & 3) {
    case 3: k ^= buf[i + 2] << 16 // falls through
    case 2: k ^= buf[i + 1] << 8 // falls through
    case 1: k ^= buf[i]; h ^= mix(k)
  }
  h ^= buf.length
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}
function rotl(x, r) { return (x << r) | (x >>> (32 - r)) }

export const SYSCALLS = Object.freeze({sol_set_return_data: murmur3('sol_set_return_data'), abort: murmur3('abort'), sol_log_: murmur3('sol_log_')})
export const SYSCALL_NAMES = new Map(Object.entries(SYSCALLS).map(([k, h]) => [h, k]))
