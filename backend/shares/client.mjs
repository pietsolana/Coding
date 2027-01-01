// Share vault client: create a vault, mint its share tokens, distribute.
// No dependencies; instructions are built by hand like backend/verify/solana.mjs.
// Keys are the caller's; nothing here reads key files or picks a network.
import {b58decode, b58encode, createAccountIx} from '../verify/solana.mjs'
import {vaultSize} from './compile.mjs'
export {vaultSize}

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
export const MINT_LEN = 82, TOKEN_ACCOUNT_LEN = 165

export const FAULTS = Object.freeze({
  1: 'AccountsNotAccepted', 2: 'InvalidInstructionLength', 3: 'Overflow', 4: 'OutputOutOfRange', 5: 'DivisionByZero',
  6: 'NotConserved', 7: 'InvalidAccounts', 8: 'InvalidVault', 10: 'NothingToDistribute', 11: 'UnknownInstruction',
  12: 'RentUnavailable', 13: 'StepLimit', 14: 'StackLimit', 15: 'InputMissing', 16: 'OutputCount', 17: 'OutputLimit',
  18: 'InvalidCharacter', 19: 'WhitePathLimit', 20: 'WrongTokenProgram', 21: 'WrongMint', 22: 'NotHolder',
  23: 'WrongHolder', 24: 'InvalidShareMint', 25: 'AlreadyInitialized', 26: 'InvalidSkip',
})
/** Program fault name from a transaction error ({InstructionError: [i, {Custom: n}]}), or null. */
export const faultOf = err => {
  const c = err?.InstructionError?.[1]?.Custom
  return c === undefined ? null : FAULTS[c] ?? `Custom(${c})`
}

// ---------------------------------------------------------------- SPL Token
const tok = (accounts, data) => ({programId: TOKEN_PROGRAM, accounts, data: Buffer.from(data)})
/** InitializeMint2 (20): decimals 0, mint authority, no freeze authority. */
export const initMintIx = (mint, authority) => tok([{address: mint, writable: true}], [20, 0, ...b58decode(authority), 0])
/** InitializeAccount3 (18). */
export const initTokenAccountIx = (account, mint, owner) => tok([{address: account, writable: true}, {address: mint}], [18, ...b58decode(owner)])
/** MintTo (7). */
export const mintToIx = (mint, dest, authority, amount = 1n) => {
  const d = Buffer.alloc(9); d[0] = 7; d.writeBigUInt64LE(BigInt(amount), 1)
  return tok([{address: mint, writable: true}, {address: dest, writable: true}, {address: authority, signer: true}], d)
}
/** SetAuthority (6), MintTokens (0) → None: the supply can never change again. */
export const removeMintAuthorityIx = (mint, authority) => tok([{address: mint, writable: true}, {address: authority, signer: true}], [6, 0, 0])
/** Transfer (3): moves the share (amount 1) to another token account. */
export const transferShareIx = (source, dest, owner, amount = 1n) => {
  const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(amount), 1)
  return tok([{address: source, writable: true}, {address: dest, writable: true}, {address: owner, signer: true}], d)
}
/** Creates and initialises a token account (a keypair account) for `owner`. */
export const tokenAccountIxs = ({payer, account, mint, owner, rent}) =>
  [createAccountIx(payer, account, rent, TOKEN_ACCOUNT_LEN, TOKEN_PROGRAM), initTokenAccountIx(account, mint, owner)]

/**
 * One share token: a mint with supply 1, 0 decimals and no mint or freeze
 * authority, held by `holder`'s token account. Signers: payer, mint,
 * tokenAccount, creator (temporary mint authority, removed in the same
 * transaction).
 */
export const shareMintIxs = ({payer, creator, mint, tokenAccount, holder = creator, rentMint, rentAccount}) => [
  createAccountIx(payer, mint, rentMint, MINT_LEN, TOKEN_PROGRAM),
  initMintIx(mint, creator),
  ...tokenAccountIxs({payer, account: tokenAccount, mint, owner: holder, rent: rentAccount}),
  mintToIx(mint, tokenAccount, creator, 1n),
  removeMintAuthorityIx(mint, creator),
]

// ---------------------------------------------------------------- share vault
/** Creates the vault account (signers: payer, vault). */
export const createVaultIx = ({payer, vault, programId, shares, rent}) => createAccountIx(payer, vault, rent, vaultSize(shares), programId)

/** Init [2]: records the share mints. The vault must sign. */
export const initIx = (programId, vault, mints) => ({
  programId,
  accounts: [{address: vault, writable: true, signer: true}, ...mints.map(m => ({address: m}))],
  data: Buffer.from([2]),
})

/**
 * Distribute [1] / [1, skip u16]. `shares[i]` is {tokenAccount, holder} for
 * share i, or null to skip it (its part stays earmarked in the vault).
 */
export function distributeIx(programId, vault, shares, {holderWritable = true} = {}) {
  let mask = 0
  const accounts = [{address: vault, writable: true}]
  shares.forEach((s, i) => {
    if (!s) { mask |= 1 << i; return }
    accounts.push({address: s.tokenAccount}, {address: s.holder, writable: holderWritable})
  })
  const data = mask ? Buffer.from([1, mask & 0xff, mask >> 8]) : Buffer.from([1])
  return {programId, accounts, data}
}

/** Calculate [0, u64]: the compiled split for an amount, no accounts. */
export const calculateIx = (programId, amount) => {
  const d = Buffer.alloc(9); d[0] = 0; d.writeBigUInt64LE(BigInt(amount), 1)
  return {programId, accounts: [], data: d}
}

const buf = d => Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.from(d[0], d[1] ?? 'base64') : Buffer.from(d, 'base64')

/** Decodes vault account data. */
export function readVault(data) {
  const d = buf(data)
  if (d.length < 32 || d.subarray(0, 8).toString('latin1') !== 'PIETSHR1') return null
  const shares = d[8]
  if (d.length !== vaultSize(shares)) return null
  const list = Array.from({length: shares}, (_, i) => ({
    mint: b58encode(d.subarray(32 + 40 * i, 64 + 40 * i)),
    accrued: d.readBigUInt64LE(64 + 40 * i),
  }))
  return {shares, totalSplit: d.readBigUInt64LE(16), distributions: d.readBigUInt64LE(24), list}
}

/** Decodes a classic SPL Token account. */
export function readTokenAccount(data) {
  const d = buf(data)
  if (d.length !== TOKEN_ACCOUNT_LEN) return null
  return {mint: b58encode(d.subarray(0, 32)), owner: b58encode(d.subarray(32, 64)), amount: d.readBigUInt64LE(64), state: d[108]}
}

/** Decodes Distribute return data: amount, outputs, paid. */
export function readDistributeReturn(data, shares) {
  const d = buf(data)
  const at = i => d.readBigUInt64LE(i * 8)
  return {amount: at(0), outputs: Array.from({length: shares}, (_, i) => at(1 + i)), paid: Array.from({length: shares}, (_, i) => at(1 + shares + i))}
}

/**
 * Finds who holds a share right now: the one classic SPL token account with
 * amount 1 for the mint. Returns {tokenAccount, holder} or null (burned).
 */
export async function findShareHolder(rpc, mint, commitment = 'confirmed') {
  const {value} = await rpc.call('getTokenLargestAccounts', [mint, {commitment}])
  for (const a of value ?? []) {
    if (a.amount !== '1') continue
    const info = (await rpc.call('getAccountInfo', [a.address, {encoding: 'base64', commitment}])).value
    if (!info || info.owner !== TOKEN_PROGRAM) continue
    const t = readTokenAccount(info.data)
    if (t && t.mint === mint && t.amount === 1n && t.state === 1) return {tokenAccount: a.address, holder: t.owner}
  }
  return null
}

/**
 * Builds a Distribute for a vault by reading its mints and current holders.
 * Shares with no findable holder are skipped (their part is kept for them).
 */
export async function distributeForVault(rpc, programId, vault, commitment = 'confirmed') {
  const info = (await rpc.call('getAccountInfo', [vault, {encoding: 'base64', commitment}])).value
  const state = info && info.owner === programId ? readVault(info.data) : null
  if (!state) throw new Error(`${vault} is not an initialised share vault of ${programId}`)
  const shares = []
  for (const s of state.list) shares.push(await findShareHolder(rpc, s.mint, commitment))
  return {ix: distributeIx(programId, vault, shares), state, shares}
}
