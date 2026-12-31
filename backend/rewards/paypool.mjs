// Client for the Daily Paint Pay vault program (backend/paypool/): builds it
// with the pinned toolchain, creates vaults and encodes its instructions.
import {readFileSync} from 'node:fs'
import {buildCrate} from '../scripts/build.mjs'
import {b58decode, b58encode, createAccountIx} from '../verify/solana.mjs'

export const DATA_LEN = 96
export const MAX_RECIPIENTS = 24
export const FAULTS = Object.freeze({1: 'UnknownInstruction', 2: 'InvalidInstructionLength', 3: 'InvalidAccounts', 4: 'InvalidVault', 5: 'AlreadyInitialised',
  6: 'Unauthorised', 7: 'OverDailyCap', 8: 'InsufficientFunds', 9: 'Overflow', 10: 'ClockUnavailable', 11: 'RentUnavailable', 12: 'ZeroCap', 13: 'ClockWentBackwards', 14: 'ZeroKey'})

const FILES = ['Cargo.toml', 'Cargo.lock', 'src/lib.rs', 'src/sys.rs']
export const paypoolCrate = () => Object.fromEntries(FILES.map(f => [f, readFileSync(new URL('../paypool/' + f, import.meta.url), 'utf8').replace(/\r\n/g, '\n')]))
export const buildPaypool = opts => buildCrate(paypoolCrate(), opts)

const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }

/** Create the vault account and initialise it in one transaction. The vault key signs both. */
export function createVaultIxs({payer, vault, program, owner, operator, cap, rentLamports}) {
  return [
    createAccountIx(payer, vault, rentLamports, DATA_LEN, program),
    {programId: program, accounts: [{address: vault, writable: true, signer: true}], data: Buffer.concat([Buffer.from([0]), b58decode(owner), b58decode(operator), u64(cap)])},
  ]
}

export function payIx({program, vault, operator, payouts}) {
  if (!payouts.length || payouts.length > MAX_RECIPIENTS) throw new Error(`Pay takes 1-${MAX_RECIPIENTS} recipients`)
  return {programId: program, accounts: [{address: vault, writable: true}, {address: operator, signer: true}, ...payouts.map(p => ({address: p.wallet, writable: true}))],
    data: Buffer.concat([Buffer.from([1]), ...payouts.map(p => u64(p.lamports))])}
}

export const withdrawIx = ({program, vault, owner, destination, lamports}) => ({programId: program,
  accounts: [{address: vault, writable: true}, {address: owner, signer: true}, {address: destination, writable: true}], data: Buffer.concat([Buffer.from([2]), u64(lamports)])})

export const configureIx = ({program, vault, owner, operator, cap}) => ({programId: program,
  accounts: [{address: vault, writable: true}, {address: owner, signer: true}], data: Buffer.concat([Buffer.from([3]), b58decode(operator), u64(cap)])})

/** Reads a vault: {owner, operator, cap, day, spent, lamports, programOwner}. */
export const setOwnerIx = ({program, vault, owner, newOwner}) => ({programId: program,
  accounts: [{address: vault, writable: true}, {address: owner, signer: true}], data: Buffer.concat([Buffer.from([4]), b58decode(newOwner)])})

export async function readVault(rpc, vault) {
  const {value} = await rpc.call('getAccountInfo', [vault, {encoding: 'base64', commitment: 'confirmed'}])
  if (!value) throw new Error(`No vault at ${vault}`)
  const d = Buffer.from(value.data[0], 'base64')
  if (d.length !== DATA_LEN || d.subarray(0, 8).toString() !== 'PIETPAY1') throw new Error(`${vault} is not a Daily Paint Pay vault`)
  return {owner: b58encode(d.subarray(8, 40)), operator: b58encode(d.subarray(40, 72)), cap: d.readBigUInt64LE(72), day: d.readBigUInt64LE(80),
    spent: d.readBigUInt64LE(88), lamports: BigInt(value.lamports), programOwner: value.owner}
}

/** Lamports the vault may still pay today, given the chain's current day. */
export function capLeft(state, today) {
  const spent = BigInt(today) === state.day ? state.spent : 0n
  return state.cap > spent ? state.cap - spent : 0n
}

/** Maps a failed transaction's error to the program's fault name. */
export function faultOf(err) {
  const code = err?.InstructionError?.[1]?.Custom
  return code != null ? FAULTS[code] ?? `Custom(${code})` : null
}
