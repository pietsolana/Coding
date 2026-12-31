// Reads any Solana program straight from an RPC: loader, upgrade authority,
// last deploy slot, executable size, SHA-256 and sBPF version. No DOM and no
// Piet server, so the Verify page works on its own and Node can test it.
import {Rpc, LOADER, PROGRAM_SIZE, PROGRAMDATA_HEADER, b58encode, isAddress, sha256, hex} from './solana.js'
import {behaviour} from './compiler/core.mjs'

export const LOADERS = {
  [LOADER]: 'Upgradeable BPF loader',
  BPFLoader2111111111111111111111111111111111: 'BPF loader 2 (cannot be upgraded)',
  BPFLoader1111111111111111111111111111111111: 'BPF loader 1 (deprecated, cannot be upgraded)',
  LoaderV411111111111111111111111111111111111: 'Loader v4',
  NativeLoader1111111111111111111111111111111: 'Native loader (built into the validator)',
}
// The sBPF version Piet's pinned toolchain builds (backend/toolchain.env, SBF_ARCH).
export const PIET_SBF = 'v3'

/**
 * Reads an sBPF ELF header. Returns the executable's real length (the account
 * may carry zero padding after it) and its sBPF version, or null if the bytes
 * are not a 64-bit little-endian ELF.
 */
export function elfInfo(bytes) {
  if (bytes.length < 64 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 || bytes[4] !== 2 || bytes[5] !== 1) return null
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const machine = v.getUint16(18, true), flags = v.getUint32(48, true)
  const phoff = Number(v.getBigUint64(32, true)), shoff = Number(v.getBigUint64(40, true))
  const phentsize = v.getUint16(54, true), phnum = v.getUint16(56, true), shentsize = v.getUint16(58, true), shnum = v.getUint16(60, true)
  let size = Math.max(64, shoff + shentsize * shnum)
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize
    if (o + 56 > bytes.length) break
    size = Math.max(size, Number(v.getBigUint64(o + 8, true)) + Number(v.getBigUint64(o + 32, true)))
  }
  if (size > bytes.length) size = bytes.length
  let sbpf
  if (machine !== 247 && machine !== 263) sbpf = 'not sBPF (machine ' + machine + ')'
  else if (flags === 0x20) sbpf = 'v2 (early flag)'
  else sbpf = 'v' + flags
  return {size, machine, flags, sbpf}
}

/**
 * Inspects the account at `address`. Network errors throw with a plain
 * message; a missing or non-program account is reported, never guessed.
 */
export async function inspectProgram(rpcOrUrl, address) {
  if (!isAddress(address)) throw new Error('This is not a Solana address. Addresses are 32 to 44 base58 characters.')
  const rpc = typeof rpcOrUrl === 'string' ? new Rpc(rpcOrUrl) : rpcOrUrl
  const net = await rpc.network()
  const acct = await rpc.account(address)
  const out = {address, network: net.name, genesis: net.genesis}
  if (!acct) return {...out, exists: false, reason: 'No account exists at this address on this network.'}
  Object.assign(out, {exists: true, owner: acct.owner, loader: LOADERS[acct.owner] ?? null, executable: acct.executable, slot: acct.slot})
  if (!acct.executable && acct.owner !== 'LoaderV411111111111111111111111111111111111') return {...out, program: false, reason: 'This account exists but is not a program.'}
  let elf, authority = null, lastDeploySlot = null, accountBytes = acct.data.length
  if (acct.owner === LOADER) {
    if (acct.data.length !== PROGRAM_SIZE || acct.data[0] !== 2) return {...out, program: false, reason: 'This upgradeable loader account is not a program.'}
    const programData = b58encode(acct.data.subarray(4, 36))
    const pd = await rpc.account(programData)
    if (!pd || pd.data[0] !== 3) return {...out, program: true, closed: true, programData, reason: 'The program has been closed. Its executable is gone.'}
    const v = new DataView(pd.data.buffer, pd.data.byteOffset)
    lastDeploySlot = Number(v.getBigUint64(4, true))
    authority = pd.data[12] ? b58encode(pd.data.subarray(13, 45)) : null
    elf = pd.data.subarray(PROGRAMDATA_HEADER)
    accountBytes = pd.data.length
    out.programData = programData
  } else if (acct.owner === 'LoaderV411111111111111111111111111111111111') {
    if (acct.data.length < 48) return {...out, program: false, reason: 'This loader v4 account holds no program.'}
    const v = new DataView(acct.data.buffer, acct.data.byteOffset)
    lastDeploySlot = Number(v.getBigUint64(0, true))
    const status = Number(v.getBigUint64(40, true))
    authority = status === 2 ? null : b58encode(acct.data.subarray(8, 40))
    if (status === 0) out.retracted = true
    elf = acct.data.subarray(48)
  } else if (acct.owner.startsWith('BPFLoader')) {
    elf = acct.data
  } else {
    return {...out, program: true, builtin: true, reason: 'This is a program built into the validator. It has no executable to read.'}
  }
  const info = elfInfo(elf)
  const exe = info ? elf.subarray(0, info.size) : elf
  return {...out, program: true, upgradeAuthority: authority, permanent: authority === null, lastDeploySlot, accountBytes,
    executableBytes: exe.length, sha256: hex(await sha256(exe)), sbpf: info?.sbpf ?? 'unknown (no ELF header)', sbpfMatchesPiet: info?.sbpf === PIET_SBF}
}

/**
 * Short identity of a compiled calculation: SHA-256 of its values and output
 * order without pixel positions. Same formula as programKey in
 * backend/rewards/rules.mjs, so equal digests mean the same program for Daily pay.
 */
export async function programDigest(ir) {
  return hex(await sha256(new TextEncoder().encode(JSON.stringify(behaviour(ir)))))
}
