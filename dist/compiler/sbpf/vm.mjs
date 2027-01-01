// A small sBPF v3 interpreter for the subset of instructions the direct
// backend emits (and the rest of the classic 64-bit set). No dependencies;
// browser-safe. Used by the tests and the studio panel for instant local
// runs. The real proof is the Solana runtime (backend/verify/sbpf-local.mjs).
import {readElf, MM_STACK_START, MM_HEAP_START, MM_INPUT_START, SYSCALLS} from './elf.mjs'

const M64 = (1n << 64n) - 1n
const FRAME = 4096, DEPTH = 64, HEAP = 32 * 1024
const u = v => v & M64
const s = v => BigInt.asIntN(64, v)

export class VmError extends Error {}

/**
 * Runs an executable on instruction data with no accounts.
 * Returns {ok, code (BigInt r0), returnData (Uint8Array), units, error?}.
 * `units` counts instructions plus the runtime's 100-unit syscall base cost.
 */
export function execute(elfBytes, data, {maxUnits = 1_400_000, accounts = 0} = {}) {
  const {text, entry} = readElf(elfBytes)
  const tv = new DataView(text.buffer, text.byteOffset, text.byteLength)
  const stack = new Uint8Array(FRAME * DEPTH), heap = new Uint8Array(HEAP)
  // Input serialisation with no accounts: u64 count, u64 length, data, program id.
  const input = new Uint8Array(16 + data.length + 32)
  const iv = new DataView(input.buffer)
  iv.setBigUint64(0, BigInt(accounts), true)
  iv.setBigUint64(8, BigInt(data.length), true)
  input.set(data, 16)
  const regions = [[MM_STACK_START, stack, true], [MM_HEAP_START, heap, true], [MM_INPUT_START, input, true]]
  const map = (addr, len, write) => {
    for (const [start, mem, w] of regions) {
      if (addr >= start && addr + BigInt(len) <= start + BigInt(mem.length)) {
        if (write && !w) break
        return [mem, Number(addr - start)]
      }
    }
    throw new VmError(`access violation at 0x${addr.toString(16)} (${len} bytes)`)
  }
  const load = (addr, n) => { const [m, o] = map(addr, n, false); let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(m[o + i]); return v }
  const store = (addr, n, v) => { const [m, o] = map(addr, n, true); for (let i = 0; i < n; i++) { m[o + i] = Number(v & 0xffn); v >>= 8n } }

  const reg = new Array(11).fill(0n)
  reg[1] = MM_INPUT_START
  reg[10] = MM_STACK_START + BigInt(FRAME)
  const frames = []
  let pc = entry, units = 0, returnData = new Uint8Array(0)
  const n = text.length / 8
  try {
    for (;;) {
      if (pc < 0 || pc >= n) throw new VmError('pc out of program')
      if (++units > maxUnits) throw new VmError('compute budget exceeded')
      const p = pc * 8, op = text[p], dst = text[p + 1] & 15, src = text[p + 1] >> 4
      const off = tv.getInt16(p + 2, true), imm = BigInt(tv.getInt32(p + 4, true))
      pc++
      const cls = op & 7
      if (op === 0x18) {
        reg[dst] = u(BigInt(tv.getUint32(p + 4, true)) | (BigInt(tv.getUint32(p + 12, true)) << 32n))
        pc++
        continue
      }
      if (cls === 7) {
        const b = op & 8 ? reg[src] : u(imm), a = reg[dst]
        let r
        switch (op & 0xf0) {
          case 0x00: r = a + b; break
          case 0x10: r = a - b; break
          case 0x20: r = a * b; break
          case 0x30: if (!b) throw new VmError('divide by zero'); r = a / b; break
          case 0x40: r = a | b; break
          case 0x50: r = a & b; break
          case 0x60: r = a << (b & 63n); break
          case 0x70: r = a >> (b & 63n); break
          case 0x80: r = -s(a); break
          case 0x90: if (!b) throw new VmError('divide by zero'); r = a % b; break
          case 0xa0: r = a ^ b; break
          case 0xb0: r = b; break
          case 0xc0: r = s(a) >> (b & 63n); break
          default: throw new VmError('unsupported alu op 0x' + op.toString(16))
        }
        if (dst === 10) throw new VmError('write to r10')
        reg[dst] = u(r)
        continue
      }
      const size = {0x00: 4, 0x08: 2, 0x10: 1, 0x18: 8}[op & 0x18]
      if (cls === 1) { reg[dst] = load(u(reg[src] + BigInt(off)), size); continue }
      if (cls === 2) { store(u(reg[dst] + BigInt(off)), size, u(imm)); continue }
      if (cls === 3) { store(u(reg[dst] + BigInt(off)), size, reg[src]); continue }
      if (op === 0x05) { pc += off; continue }
      if (op === 0x85) {
        if (src === 1) {
          if (frames.length + 1 >= DEPTH) throw new VmError('call depth exceeded')
          frames.push({ret: pc, saved: reg.slice(6, 11)})
          reg[10] += BigInt(FRAME)
          pc = pc + Number(imm)
          continue
        }
        const h = Number(imm) >>> 0
        if (h === SYSCALLS.sol_set_return_data) {
          const len = Number(reg[2])
          if (len > 1024) throw new VmError('return data too large')
          units += 100 + Math.floor(len / 250)
          returnData = len ? (() => { const [m, o] = map(reg[1], len, false); return m.slice(o, o + len) })() : new Uint8Array(0)
          reg[0] = 0n
          continue
        }
        if (h === SYSCALLS.abort) throw new VmError('abort')
        throw new VmError('unknown syscall 0x' + h.toString(16))
      }
      if (op === 0x95) {
        if (!frames.length) {
          const code = reg[0]
          return code === 0n ? {ok: true, code, returnData, units} : {ok: false, code, returnData: new Uint8Array(0), units}
        }
        const f = frames.pop()
        for (let i = 0; i < 5; i++) reg[6 + i] = f.saved[i]
        pc = f.ret
        continue
      }
      if (cls === 5) {
        const a = reg[dst], b = op & 8 ? reg[src] : u(imm)
        let t
        switch (op & 0xf0) {
          case 0x10: t = a === b; break
          case 0x20: t = a > b; break
          case 0x30: t = a >= b; break
          case 0x40: t = (a & b) !== 0n; break
          case 0x50: t = a !== b; break
          case 0x60: t = s(a) > s(b); break
          case 0x70: t = s(a) >= s(b); break
          case 0xa0: t = a < b; break
          case 0xb0: t = a <= b; break
          case 0xc0: t = s(a) < s(b); break
          case 0xd0: t = s(a) <= s(b); break
          default: throw new VmError('unsupported jump 0x' + op.toString(16))
        }
        if (t) pc += off
        continue
      }
      throw new VmError('unsupported instruction 0x' + op.toString(16))
    }
  } catch (e) {
    if (!(e instanceof VmError)) throw e
    return {ok: false, error: e.message, returnData: new Uint8Array(0), units}
  }
}

/** Little-endian u64 words -> instruction data. */
export function words(list) {
  const b = new Uint8Array(list.length * 8), v = new DataView(b.buffer)
  list.forEach((w, i) => v.setBigUint64(i * 8, BigInt(w), true))
  return b
}
/** Return data -> array of BigInt u64. */
export function numbers(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Array.from({length: Math.floor(bytes.length / 8)}, (_, i) => v.getBigUint64(i * 8, true))
}
