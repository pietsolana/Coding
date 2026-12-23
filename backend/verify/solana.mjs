// Minimal Solana client for local verification. No dependencies.
// Keys are generated in memory for each run and never written to disk.
import {generateKeyPairSync, sign, createHash} from 'node:crypto'

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function b58encode(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), s = ''
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n }
  for (const b of bytes) { if (b) break; s = '1' + s }
  return s
}
export function b58decode(str) {
  let n = 0n
  for (const c of str) {
    const i = ALPHABET.indexOf(c)
    if (i < 0) throw new Error('bad base58')
    n = n * 58n + BigInt(i)
  }
  let hex = n ? n.toString(16) : ''
  if (hex.length % 2) hex = '0' + hex
  const lead = str.match(/^1*/)[0].length
  return Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, 'hex')])
}

export function keypair() {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519')
  const pub = Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url')
  return {publicKey: pub, address: b58encode(pub), sign: msg => sign(null, msg, privateKey)}
}

/** Deterministic 32-byte address for loading a program into a local validator. */
export const localProgramAddress = label => b58encode(createHash('sha256').update('piet-local-program:' + label).digest())

const compactU16 = n => {
  const out = []
  for (;;) { let b = n & 0x7f; n >>= 7; if (n) { out.push(b | 0x80) } else { out.push(b); return Buffer.from(out) } }
}

export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
export const SYSVAR_CLOCK = 'SysvarC1ock11111111111111111111111111111111'

/**
 * Legacy transaction. instructions: [{programId, accounts: [address], data}]
 * Accounts other than the payer are read-only and unsigned.
 */
export function transaction(payer, blockhash, instructions) {
  const keys = [payer.address]
  for (const ix of instructions) for (const k of [...ix.accounts, ix.programId]) if (!keys.includes(k)) keys.push(k)
  const parts = [Buffer.from([1, 0, keys.length - 1]), compactU16(keys.length), ...keys.map(b58decode), b58decode(blockhash), compactU16(instructions.length)]
  for (const ix of instructions) {
    parts.push(Buffer.from([keys.indexOf(ix.programId)]), compactU16(ix.accounts.length), Buffer.from(ix.accounts.map(a => keys.indexOf(a))), compactU16(ix.data.length), Buffer.from(ix.data))
  }
  const message = Buffer.concat(parts)
  const signature = payer.sign(message)
  return {signature: b58encode(signature), wire: Buffer.concat([compactU16(1), signature, message]).toString('base64')}
}

export class Rpc {
  constructor(url) { this.url = url; this.id = 0 }
  async call(method, params = []) {
    const res = await fetch(this.url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: ++this.id, method, params})})
    const body = await res.json()
    if (body.error) { const e = new Error(`${method}: ${body.error.message}`); e.rpc = body.error; throw e }
    return body.result
  }
  async waitFor(signatures, timeoutMs = 60000) {
    const end = Date.now() + timeoutMs
    const pending = new Set(signatures)
    while (pending.size) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${pending.size} transactions`)
      const list = [...pending]
      for (let i = 0; i < list.length; i += 256) {
        const {value} = await this.call('getSignatureStatuses', [list.slice(i, i + 256)])
        value.forEach((s, k) => { if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) pending.delete(list[i + k]) })
      }
      if (pending.size) await new Promise(r => setTimeout(r, 250))
    }
  }
}

export const SYSTEM_PROGRAM = '11111111111111111111111111111111'

/**
 * General legacy transaction. signers[0] pays fees. Instruction accounts are
 * {address, signer?, writable?}. Returns {signature, wire}.
 */
export function buildTx(signers, blockhash, instructions) {
  const meta = new Map()
  const note = (address, signer, writable) => {
    const m = meta.get(address) ?? {address, signer: false, writable: false}
    m.signer ||= signer; m.writable ||= writable
    meta.set(address, m)
  }
  note(signers[0].address, true, true)
  for (const ix of instructions) {
    for (const a of ix.accounts) note(a.address, !!a.signer, !!a.writable)
    note(ix.programId, false, false)
  }
  const all = [...meta.values()]
  const rank = m => (m.signer ? 0 : 2) + (m.writable ? 0 : 1)
  const keys = [all[0], ...all.slice(1).sort((a, b) => rank(a) - rank(b))]
  const nSigned = keys.filter(k => k.signer).length
  const header = Buffer.from([nSigned, keys.filter(k => k.signer && !k.writable).length, keys.filter(k => !k.signer && !k.writable).length])
  const index = a => keys.findIndex(k => k.address === a)
  const parts = [header, compactU16(keys.length), ...keys.map(k => b58decode(k.address)), b58decode(blockhash), compactU16(instructions.length)]
  for (const ix of instructions)
    parts.push(Buffer.from([index(ix.programId)]), compactU16(ix.accounts.length), Buffer.from(ix.accounts.map(a => index(a.address))), compactU16(ix.data.length), Buffer.from(ix.data))
  const message = Buffer.concat(parts)
  const sigs = keys.slice(0, nSigned).map(k => {
    const s = signers.find(x => x.address === k.address)
    if (!s) throw new Error('missing signer ' + k.address)
    return s.sign(message)
  })
  return {signature: b58encode(sigs[0]), wire: Buffer.concat([compactU16(nSigned), ...sigs, message]).toString('base64')}
}

export function createAccountIx(from, account, lamports, space, owner) {
  const data = Buffer.alloc(52)
  data.writeUInt32LE(0, 0); data.writeBigUInt64LE(BigInt(lamports), 4); data.writeBigUInt64LE(BigInt(space), 12); b58decode(owner).copy(data, 20)
  return {programId: SYSTEM_PROGRAM, accounts: [{address: from, signer: true, writable: true}, {address: account, signer: true, writable: true}], data}
}

export function transferIx(from, to, lamports) {
  const data = Buffer.alloc(12)
  data.writeUInt32LE(2, 0); data.writeBigUInt64LE(BigInt(lamports), 4)
  return {programId: SYSTEM_PROGRAM, accounts: [{address: from, signer: true, writable: true}, {address: to, writable: true}], data}
}

/** Sends, waits for confirmation and returns the fetched transaction. */
export async function sendAndFetch(rpc, wire, signature) {
  await rpc.call('sendTransaction', [wire, {encoding: 'base64', skipPreflight: true}])
  await rpc.waitFor([signature])
  return rpc.call('getTransaction', [signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
}
