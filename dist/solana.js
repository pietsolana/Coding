// Minimal Solana client for the browser. No dependencies.
// Wallets are found through the Wallet Standard (Phantom, Solflare, Backpack…).
// The site never sees a wallet's private key: the wallet signs, this file
// builds the transactions and sends them to the RPC the user picked.

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function b58encode(bytes) {
  let n = 0n
  for (const b of bytes) n = n * 256n + BigInt(b)
  let s = ''
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n }
  for (const b of bytes) { if (b) break; s = '1' + s }
  return s
}
export function b58decode(str) {
  let n = 0n
  for (const c of str) {
    const i = ALPHABET.indexOf(c)
    if (i < 0) throw new Error('Not a valid Solana address')
    n = n * 58n + BigInt(i)
  }
  const out = []
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n }
  for (const c of str) { if (c !== '1') break; out.unshift(0) }
  return Uint8Array.from(out)
}
export const isAddress = s => { try { return typeof s === 'string' && b58decode(s).length === 32 } catch { return false } }

export const SYSTEM = '11111111111111111111111111111111'
export const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111'
export const SYSVAR_RENT = 'SysvarRent111111111111111111111111111111111'
export const SYSVAR_CLOCK = 'SysvarC1ock11111111111111111111111111111111'
export const GENESIS = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet-beta',
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG': 'devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet',
}
export const NETWORKS = {
  'mainnet-beta': {label: 'Mainnet', rpc: 'https://solana-rpc.publicnode.com', chain: 'solana:mainnet'},
  devnet: {label: 'Devnet', rpc: 'https://api.devnet.solana.com', chain: 'solana:devnet'},
  local: {label: 'Local validator', rpc: 'http://127.0.0.1:18899', chain: 'solana:localnet'},
}
export const LAMPORTS = 1_000_000_000
export const sol = lamports => (Number(lamports) / LAMPORTS).toLocaleString('en', {maximumFractionDigits: 9})

const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length } return out }
const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b }
const u64 = n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b }
const compactU16 = n => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); return Uint8Array.from(out) } } }
function readCompactU16(bytes, at) { let n = 0, shift = 0, i = at; for (;;) { const b = bytes[i++]; n |= (b & 0x7f) << shift; if (!(b & 0x80)) return [n, i]; shift += 7 } }
export const toBase64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s) }
export const fromBase64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
export const sha256 = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
export const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')

// Ed25519: is a 32-byte string a valid compressed point? Program addresses must not be.
const P = 2n ** 255n - 19n
const mod = a => { a %= P; return a < 0n ? a + P : a }
const pow = (b, e) => { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n } return r }
const D = mod(-121665n * pow(121666n, P - 2n))
export function onCurve(bytes) {
  let y = 0n
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i])
  y = mod(y)
  const u = mod(y * y - 1n), v = mod(D * y * y + 1n)
  const v3 = v * v % P * v % P
  const x = u * v3 % P * pow(u * v3 % P * v3 % P * v % P, (P - 5n) / 8n) % P
  const vx2 = v * x % P * x % P
  return vx2 === u || vx2 === mod(-u)
}
export async function findProgramAddress(seeds, programId) {
  const enc = new TextEncoder()
  for (let bump = 255; bump >= 0; bump--) {
    const h = await sha256(concat(...seeds, Uint8Array.of(bump), b58decode(programId), enc.encode('ProgramDerivedAddress')))
    if (!onCurve(h)) return [b58encode(h), bump]
  }
  throw new Error('No program address found')
}

/** A key made in this page for one job (buffer, program id, fee helper). It never leaves memory. */
export async function ephemeralKey() {
  const k = await crypto.subtle.generateKey({name: 'Ed25519'}, false, ['sign'])
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey))
  return {address: b58encode(pub), sign: async message => new Uint8Array(await crypto.subtle.sign('Ed25519', k.privateKey, message))}
}

/** Legacy message. Instruction accounts are {address, signer?, writable?}. */
export function compileMessage(feePayer, blockhash, instructions) {
  const meta = new Map()
  const note = (address, signer, writable) => { const m = meta.get(address) ?? {address, signer: false, writable: false}; m.signer ||= signer; m.writable ||= writable; meta.set(address, m) }
  note(feePayer, true, true)
  for (const ix of instructions) { for (const a of ix.accounts) note(a.address, !!a.signer, !!a.writable); note(ix.programId, false, false) }
  const all = [...meta.values()]
  const rank = m => (m.signer ? 0 : 2) + (m.writable ? 0 : 1)
  const keys = [all[0], ...all.slice(1).sort((a, b) => rank(a) - rank(b))]
  const index = a => keys.findIndex(k => k.address === a)
  const nSigned = keys.filter(k => k.signer).length
  const parts = [Uint8Array.of(nSigned, keys.filter(k => k.signer && !k.writable).length, keys.filter(k => !k.signer && !k.writable).length), compactU16(keys.length), ...keys.map(k => b58decode(k.address)), b58decode(blockhash), compactU16(instructions.length)]
  for (const ix of instructions) parts.push(Uint8Array.of(index(ix.programId)), compactU16(ix.accounts.length), Uint8Array.from(ix.accounts.map(a => index(a.address))), compactU16(ix.data.length), ix.data)
  return {message: concat(...parts), signers: keys.slice(0, nSigned).map(k => k.address)}
}
/** Splits a wire transaction (legacy or v0) into its signatures, signer addresses and message. */
export function parseTransaction(wire) {
  let [count, at] = readCompactU16(wire, 0)
  const signatures = []
  for (let i = 0; i < count; i++, at += 64) signatures.push(wire.slice(at, at + 64))
  const message = wire.slice(at)
  let m = message[0] & 0x80 ? 1 : 0
  const required = message[m]
  let [nKeys, k] = readCompactU16(message, m + 3)
  const signers = []
  for (let i = 0; i < required; i++) signers.push(b58encode(message.slice(k + 32 * i, k + 32 * i + 32)))
  return {signatures, signers, message}
}
export const serialize = (signatures, message) => concat(compactU16(signatures.length), ...signatures, message)

export const ix = {
  createAccount: (from, account, lamports, space, owner) => ({programId: SYSTEM, accounts: [{address: from, signer: true, writable: true}, {address: account, signer: true, writable: true}], data: concat(u32(0), u64(lamports), u64(space), b58decode(owner))}),
  transfer: (from, to, lamports) => ({programId: SYSTEM, accounts: [{address: from, signer: true, writable: true}, {address: to, writable: true}], data: concat(u32(2), u64(lamports))}),
  computeLimit: units => ({programId: COMPUTE_BUDGET, accounts: [], data: concat(Uint8Array.of(2), u32(units))}),
  computePrice: microLamports => ({programId: COMPUTE_BUDGET, accounts: [], data: concat(Uint8Array.of(3), u64(microLamports))}),
  initializeBuffer: (buffer, authority) => ({programId: LOADER, accounts: [{address: buffer, writable: true}, {address: authority}], data: u32(0)}),
  write: (buffer, authority, offset, bytes) => ({programId: LOADER, accounts: [{address: buffer, writable: true}, {address: authority, signer: true}], data: concat(u32(1), u32(offset), u64(bytes.length), bytes)}),
  deploy: (payer, programData, program, buffer, authority, maxLen) => ({programId: LOADER, accounts: [
    {address: payer, signer: true, writable: true}, {address: programData, writable: true}, {address: program, writable: true}, {address: buffer, writable: true},
    {address: SYSVAR_RENT}, {address: SYSVAR_CLOCK}, {address: SYSTEM}, {address: authority, signer: true}], data: concat(u32(2), u64(maxLen))}),
  setAuthority: (account, current, next) => ({programId: LOADER, accounts: [{address: account, writable: true}, {address: current, signer: true}, ...(next ? [{address: next}] : [])], data: u32(4)}),
  distribute: (program, vault, recipients) => ({programId: program, accounts: [{address: vault, writable: true}, ...recipients.map(address => ({address, writable: true}))], data: Uint8Array.of(1)}),
  calculate: (program, amount) => ({programId: program, accounts: [], data: concat(Uint8Array.of(0), u64(amount))}),
}

export class Rpc {
  constructor(url) { this.url = url; this.id = 0 }
  async call(method, params = []) {
    let res
    try { res = await fetch(this.url, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: ++this.id, method, params})}) }
    catch { throw new Error(`Could not reach ${this.url}.`) }
    if (res.status === 429) throw new Error(`${this.url} is rate limiting requests. Wait a moment or use your own RPC address.`)
    const body = await res.json().catch(() => null)
    if (!body) throw new Error(`${this.url} sent an unreadable reply (HTTP ${res.status}).`)
    if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), {rpc: body.error})
    return body.result
  }
  async network() { const g = await this.call('getGenesisHash'); return {genesis: g, name: GENESIS[g] ?? 'local'} }
  balance = async a => (await this.call('getBalance', [a, {commitment: 'confirmed'}])).value
  rent = async space => this.call('getMinimumBalanceForRentExemption', [space])
  blockhash = async () => (await this.call('getLatestBlockhash', [{commitment: 'confirmed'}])).value
  async account(a) {
    const {value, context} = await this.call('getAccountInfo', [a, {encoding: 'base64', commitment: 'confirmed'}])
    return value && {owner: value.owner, lamports: value.lamports, executable: value.executable, data: fromBase64(value.data[0]), slot: context.slot}
  }
  async send(wire) { return this.call('sendTransaction', [toBase64(wire), {encoding: 'base64', preflightCommitment: 'confirmed'}]) }
  async confirm(signature, lastValidBlockHeight, timeoutMs = 90000) {
    const end = Date.now() + timeoutMs
    for (;;) {
      const {value: [s]} = await this.call('getSignatureStatuses', [[signature]])
      if (s?.err) throw Object.assign(new Error(`Transaction ${signature} failed: ${JSON.stringify(s.err)}`), {chainError: s.err, signature})
      if (s && (s.confirmationStatus === 'confirmed' || s.confirmationStatus === 'finalized')) return s
      if (Date.now() > end) throw new Error(`Transaction ${signature} was not confirmed in time.`)
      if (lastValidBlockHeight && (await this.call('getBlockHeight', [{commitment: 'confirmed'}])) > lastValidBlockHeight)
        throw Object.assign(new Error(`Transaction ${signature} expired before it landed.`), {expired: true})
      await new Promise(r => setTimeout(r, 500))
    }
  }
  async transaction(signature) {
    for (let i = 0; i < 20; i++) {
      const t = await this.call('getTransaction', [signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
      if (t) return t
      await new Promise(r => setTimeout(r, 500))
    }
    throw new Error(`Transaction ${signature} could not be read back.`)
  }
}

// ---------- Wallets (Wallet Standard) ----------
const found = new Set(), listeners = new Set()
function register(...wallets) { for (const w of wallets) found.add(w); for (const f of listeners) f(); return () => {} }
if (typeof window !== 'undefined') {
  window.addEventListener('wallet-standard:register-wallet', e => { try { e.detail({register}) } catch {} })
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', {detail: {register}}))
}
export const solanaWallets = () => [...found].filter(w => w.features?.['standard:connect'] && w.features?.['solana:signTransaction'] && w.chains?.some(c => c.startsWith('solana:')))
export const onWallets = f => { listeners.add(f); return () => listeners.delete(f) }

/** Connects a Wallet Standard wallet. Returns a signer the deploy and vault code can use. */
export async function connectWallet(wallet) {
  const {accounts} = await wallet.features['standard:connect'].connect()
  const account = accounts?.[0]
  if (!account) throw new Error(`${wallet.name} did not share an account.`)
  return {
    name: wallet.name, icon: wallet.icon, address: account.address,
    async signTransaction(wire, chain) {
      const input = {transaction: wire, account}
      if (wallet.chains.includes(chain)) input.chain = chain
      const [out] = await wallet.features['solana:signTransaction'].signTransaction(input)
      return out.signedTransaction
    },
    /** Signs plain bytes (no transaction, no fee). Used by Daily pay to prove the wallet is yours. */
    async signMessage(bytes) {
      const f = wallet.features['solana:signMessage']
      if (!f) throw new Error(`${wallet.name} cannot sign messages.`)
      const [out] = await f.signMessage({account, message: bytes})
      return out.signature
    },
    disconnect: () => wallet.features['standard:disconnect']?.disconnect(),
  }
}

/**
 * Builds, has the wallet sign first (it may add its own instructions), then adds
 * this page's one-off keys, sends and waits. Returns the confirmed signature.
 */
export async function sendWithWallet(rpc, wallet, chain, instructions, extraSigners = []) {
  const {blockhash, lastValidBlockHeight} = await rpc.blockhash()
  const {message, signers} = compileMessage(wallet.address, blockhash, instructions)
  const signed = parseTransaction(await wallet.signTransaction(serialize(signers.map(() => new Uint8Array(64)), message), chain))
  const sigs = signed.signatures.slice()
  for (const s of extraSigners) {
    const i = signed.signers.indexOf(s.address)
    if (i < 0) throw new Error('The wallet changed the transaction signers.')
    sigs[i] = await s.sign(signed.message)
  }
  const w = signed.signers.indexOf(wallet.address)
  if (w < 0 || sigs[w].every(b => b === 0)) throw new Error('The wallet did not sign.')
  const signature = b58encode(sigs[0])
  await rpc.send(serialize(sigs, signed.message))
  await rpc.confirm(signature, lastValidBlockHeight)
  return signature
}
/** Sends a transaction signed only by keys made in this page. Retries with a fresh blockhash. */
async function sendLocal(rpc, payer, instructions, others = []) {
  for (let attempt = 0; ; attempt++) {
    const {blockhash, lastValidBlockHeight} = await rpc.blockhash()
    const {message, signers} = compileMessage(payer.address, blockhash, instructions)
    const all = [payer, ...others]
    const sigs = await Promise.all(signers.map(a => all.find(s => s.address === a).sign(message)))
    const signature = b58encode(sigs[0])
    try { await rpc.send(serialize(sigs, message)); await rpc.confirm(signature, lastValidBlockHeight); return signature }
    catch (e) { if (!e.expired && !/blockhash|not confirmed/i.test(e.message) || attempt >= 3) throw e }
  }
}

// ---------- Programs ----------
export const BUFFER_HEADER = 37, PROGRAM_SIZE = 36, PROGRAMDATA_HEADER = 45
export const WRITE_CHUNK = 900
const FEE = 5000

/** What a deployment will cost, from live rent figures. */
export async function deployCost(rpc, size, {vault = false} = {}) {
  const writes = Math.ceil(size / WRITE_CHUNK)
  const [programData, program, buffer, helper, vaultRent] = await Promise.all([rpc.rent(PROGRAMDATA_HEADER + size), rpc.rent(PROGRAM_SIZE), rpc.rent(BUFFER_HEADER + size), rpc.rent(0), vault ? rpc.rent(0) : 0])
  const fees = (2 + 2 + 1 + writes) * FEE + (vault ? 2 * FEE : 0)
  return {writes, programData, program, buffer, helper, vault: vaultRent, fees, kept: programData + program + vaultRent, peak: programData + program + buffer + helper + writes * FEE + fees + vaultRent}
}

/**
 * Deploys an sBPF executable with the upgradeable loader, the same accounts
 * `solana program deploy` creates. The wallet pays and signs twice. Keys made in
 * this page hold the new program id and write the buffer; the helper's leftover
 * SOL returns to the wallet. Upgrade authority ends as the wallet, or none.
 */
export async function deployProgram({rpc, wallet, chain, so, final = false, progress = () => {}}) {
  const [buffer, program, helper] = await Promise.all([ephemeralKey(), ephemeralKey(), ephemeralKey()])
  const cost = await deployCost(rpc, so.length)
  const [programData] = await findProgramAddress([b58decode(program.address)], LOADER)
  const record = {program: program.address, programData, buffer: buffer.address, executableBytes: so.length, upgradeAuthority: final ? null : wallet.address, signatures: {}}

  progress({step: 'setup', text: `Approve 1 of 2 in ${wallet.name}: reserve ${sol(cost.buffer + cost.helper + cost.writes * FEE)} SOL to upload the program.`})
  record.signatures.setup = await sendWithWallet(rpc, wallet, chain, [
    ix.createAccount(wallet.address, buffer.address, cost.buffer, BUFFER_HEADER + so.length, LOADER),
    ix.initializeBuffer(buffer.address, helper.address),
    ix.transfer(wallet.address, helper.address, cost.helper + (cost.writes + 2) * FEE),
  ], [buffer])

  const chunks = []
  for (let o = 0; o < so.length; o += WRITE_CHUNK) chunks.push(o)
  record.signatures.writes = []
  let done = 0
  for (let i = 0; i < chunks.length; i += 6) {
    const batch = await Promise.all(chunks.slice(i, i + 6).map(async o => {
      const s = await sendLocal(rpc, helper, [ix.write(buffer.address, helper.address, o, so.subarray(o, o + WRITE_CHUNK))])
      progress({step: 'write', text: `Uploading the program: ${++done} of ${chunks.length} parts.`})
      return s
    }))
    record.signatures.writes.push(...batch)
  }
  const uploaded = await rpc.account(buffer.address)
  if (!uploaded || !uploaded.data.subarray(BUFFER_HEADER).every((b, i) => b === so[i])) throw new Error('The uploaded bytes do not match the build. Nothing was deployed.')

  const helperLeft = await rpc.balance(helper.address)
  progress({step: 'deploy', text: `Approve 2 of 2 in ${wallet.name}: create the program for ${sol(cost.programData + cost.program)} SOL in rent. The upload reserve comes back.`})
  record.signatures.deploy = await sendWithWallet(rpc, wallet, chain, [
    ix.computeLimit(400_000),
    ix.createAccount(wallet.address, program.address, cost.program, PROGRAM_SIZE, LOADER),
    ix.deploy(wallet.address, programData, program.address, buffer.address, helper.address, so.length),
    ix.setAuthority(programData, helper.address, final ? null : wallet.address),
    ix.transfer(helper.address, wallet.address, helperLeft),
  ], [program, helper])
  return record
}

/** Reads a deployed upgradeable program: executable bytes, authority and slot. */
export async function readProgram(rpc, address) {
  const acct = await rpc.account(address)
  if (!acct) return {status: 'unavailable', reason: 'No account exists at this address on this network.'}
  if (acct.owner !== LOADER || !acct.executable || acct.data.length !== PROGRAM_SIZE || acct.data[0] !== 2) return {status: 'unavailable', reason: 'This address is not an upgradeable Solana program.'}
  const programData = b58encode(acct.data.subarray(4, 36))
  const pd = await rpc.account(programData)
  if (!pd || pd.data[0] !== 3) return {status: 'unavailable', reason: 'The program has been closed.'}
  const view = new DataView(pd.data.buffer, pd.data.byteOffset)
  return {status: 'found', programData, lastDeploySlot: Number(view.getBigUint64(4, true)), upgradeAuthority: pd.data[12] ? b58encode(pd.data.subarray(13, 45)) : null, elf: pd.data.subarray(PROGRAMDATA_HEADER), slot: pd.slot}
}
/** Compares a deployed program with an executable byte for byte. */
export async function compareProgram(rpc, address, so) {
  const d = await readProgram(rpc, address)
  if (d.status !== 'found') return d
  const same = d.elf.length >= so.length && d.elf.subarray(0, so.length).every((b, i) => b === so[i]) && d.elf.subarray(so.length).every(b => b === 0)
  return {...d, status: same ? 'match' : 'mismatch', deployedSha256: hex(await sha256(d.elf.subarray(0, Math.min(so.length, d.elf.length)))), expectedSha256: hex(await sha256(so))}
}

/** Creates a fee vault: an empty account owned by the settlement program. */
export async function createVault({rpc, wallet, chain, program}) {
  const vault = await ephemeralKey()
  const signature = await sendWithWallet(rpc, wallet, chain, [ix.createAccount(wallet.address, vault.address, await rpc.rent(0), 0, program)], [vault])
  return {vault: vault.address, signature}
}
export const deposit = ({rpc, wallet, chain, vault, lamports}) => sendWithWallet(rpc, wallet, chain, [ix.transfer(wallet.address, vault, lamports)])
export async function distribute({rpc, wallet, chain, program, vault, recipients}) {
  // Looping programs can need more than the default 200,000 compute units.
  const signature = await sendWithWallet(rpc, wallet, chain, [ix.computeLimit(1_400_000), ix.distribute(program, vault, recipients)])
  const t = await rpc.transaction(signature)
  const keys = t.transaction.message.accountKeys
  const change = a => { const i = keys.indexOf(a); return i < 0 ? 0 : t.meta.postBalances[i] - t.meta.preBalances[i] }
  return {signature, slot: t.slot, paid: recipients.map(a => ({address: a, lamports: change(a)})), vaultChange: change(vault), fee: t.meta.fee}
}
/** Vault status: balance, what Distribute would split now, and whether it belongs to the program. */
export async function vaultStatus(rpc, vault, program) {
  const a = await rpc.account(vault)
  if (!a) return {exists: false}
  const reserve = await rpc.rent(a.data.length)
  return {exists: true, owned: a.owner === program && a.data.length === 0, lamports: a.lamports, reserve, available: Math.max(0, a.lamports - reserve)}
}
export const explorer = (kind, id, network, rpc) => `https://explorer.solana.com/${kind}/${id}` + (network === 'mainnet-beta' ? '' : network === 'devnet' ? '?cluster=devnet' : '?cluster=custom&customUrl=' + encodeURIComponent(rpc))
