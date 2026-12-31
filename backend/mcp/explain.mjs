// Maps Solana transaction errors and Piet program fault codes to names and
// plain-English meanings. Fault names are read from the program sources at
// load time so they cannot drift from the Rust enums.
import {readFileSync} from 'node:fs'
import {FAULTS as PAYPOOL_FAULTS} from '../rewards/paypool.mjs'

/** Parses `pub enum Fault { /// doc \n Name = N, ... }` from a Rust file. */
export function parseFaultEnum(source) {
  const body = source.match(/pub enum Fault\s*\{([\s\S]*?)\n\}/)?.[1]
  if (!body) return {}
  const out = {}
  let doc = []
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('///')) { doc.push(line.slice(3).trim()); continue }
    const m = line.match(/^([A-Za-z]\w*)\s*=\s*(\d+)\s*,?$/)
    if (m) out[Number(m[2])] = {name: m[1], doc: doc.join(' ') || null}
    if (line && !line.startsWith('#')) doc = []
  }
  return out
}

const readEnum = rel => { try { return parseFaultEnum(readFileSync(new URL(rel, import.meta.url), 'utf8')) } catch { return {} } }

// Short meanings for faults whose Rust source has no doc comment.
const PLAIN = {
  AccountsNotAccepted: 'The calculate instruction was sent with accounts. It takes none.',
  InvalidInstructionLength: 'The instruction data has the wrong length (calculator: exactly 8 bytes, the amount as u64 little-endian).',
  Overflow: 'A number left the checked range. Nothing was paid.',
  OutputOutOfRange: 'A written number was negative or larger than u64::MAX.',
  DivisionByZero: 'Division by zero (the compiler rejects this; kept as a guard).',
  UnknownInstruction: 'The first byte of the instruction data is not an instruction this program knows.',
  RentUnavailable: 'The program could not read the Rent sysvar.',
  ClockUnavailable: 'The program could not read the Clock sysvar.',
  AlreadyInitialised: 'The vault was already initialised.',
  ZeroCap: 'A daily cap of zero is not allowed.',
  ClockWentBackwards: 'The cluster clock reported an earlier day than the vault has recorded.',
}

export const PROGRAMS = Object.freeze({
  calculator: {label: 'Piet calculator program (backend/program)', faults: readEnum('../program/src/lib.rs')},
  settlement: {label: 'Piet settlement program (backend/settlement)', faults: readEnum('../settlement/src/lib.rs')},
  paypool: {label: 'Daily Paint Pay vault (backend/paypool)', faults: (() => {
    const docs = readEnum('../paypool/src/lib.rs')
    return Object.fromEntries(Object.entries(PAYPOOL_FAULTS).map(([k, name]) => [k, {name, doc: docs[k]?.name === name ? docs[k].doc : null}]))
  })()},
})

// Common Solana runtime and RPC errors: [pattern, name, meaning].
export const COMMON = [
  [/insufficient (funds|lamports)/i, 'InsufficientFunds', 'An account does not hold enough SOL for the transfer or fee.'],
  [/Attempt to debit an account but found no record of a prior credit/i, 'AccountNotFound', 'The fee payer has never been funded on this cluster.'],
  [/Blockhash not found|BlockhashNotFound/i, 'BlockhashNotFound', 'The transaction used an expired or unknown blockhash. Rebuild it with a fresh one.'],
  [/already been processed|AlreadyProcessed/i, 'AlreadyProcessed', 'The same signed transaction was sent twice.'],
  [/exceeded CUs meter|Computational budget exceeded|ComputationalBudgetExceeded/i, 'ComputationalBudgetExceeded', 'The program ran out of compute units.'],
  [/MissingRequiredSignature|missing required signature/i, 'MissingRequiredSignature', 'An account that must sign did not sign.'],
  [/IncorrectProgramId|incorrect program id/i, 'IncorrectProgramId', 'An account is owned by a different program than expected.'],
  [/InvalidAccountData|invalid account data/i, 'InvalidAccountData', 'An account holds data the program does not accept.'],
  [/AccountDataTooSmall/i, 'AccountDataTooSmall', 'An account is too small for the data being written.'],
  [/already in use/i, 'AccountAlreadyInUse', 'The account to create already exists.'],
  [/InvalidProgramForExecution|ProgramAccountNotFound|Unsupported program id|program that does not exist/i, 'ProgramNotFound', 'The program id is not an executable program on this cluster (wrong address or wrong cluster).'],
  [/InvalidInstructionData|invalid instruction data/i, 'InvalidInstructionData', 'The instruction data could not be decoded by the program.'],
  [/ExecutableAccountNotRentExempt|InsufficientFundsForRent|insufficient funds for rent/i, 'InsufficientFundsForRent', 'An account would fall below its rent-exempt minimum.'],
  [/ReadonlyLamportChange|readonly account|ReadonlyDataModified/i, 'ReadonlyAccountModified', 'The program changed an account the transaction marked read-only.'],
  [/ExternalAccountLamportSpend|spent from the balance of an account it does not own/i, 'ExternalAccountLamportSpend', 'A program took lamports from an account it does not own.'],
  [/UnbalancedInstruction|sum of account balances before and after/i, 'UnbalancedInstruction', 'Lamports were created or destroyed by an instruction.'],
  [/AccountInUse|account in use/i, 'AccountInUse', 'Another transaction is using the same writable account. Retry.'],
  [/Transaction simulation failed/i, 'SimulationFailed', 'Preflight simulation failed. The logs below it name the real cause.'],
  [/Node is behind|NodeUnhealthy/i, 'NodeUnhealthy', 'The RPC node is behind the cluster. Retry or use another RPC.'],
  [/429|Too many requests|rate limit/i, 'RateLimited', 'The RPC provider is rate-limiting requests.'],
]

const BASE58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/

/** Extracts custom error codes, failing program ids and known error names. */
export function explainText(text) {
  const s = typeof text === 'string' ? text : JSON.stringify(text)
  const codes = new Set()
  for (const m of s.matchAll(/custom program error:\s*0x([0-9a-f]+)/gi)) codes.add(parseInt(m[1], 16))
  for (const m of s.matchAll(/"Custom"\s*:\s*(\d+)/g)) codes.add(Number(m[1]))
  for (const m of s.matchAll(/\bCustom\((\d+)\)/g)) codes.add(Number(m[1]))
  const failing = [...new Set([...s.matchAll(new RegExp(`Program (${BASE58.source}) failed`, 'g'))].map(m => m[1]))]
  const instruction = s.match(/"InstructionError"\s*:\s*\[\s*(\d+)/)?.[1] ?? s.match(/Error processing Instruction (\d+)/)?.[1]
  return {
    instructionIndex: instruction != null ? Number(instruction) : null,
    failingPrograms: failing,
    customErrors: [...codes].sort((a, b) => a - b).map(explainCode),
    common: COMMON.filter(([re]) => re.test(s)).map(([, name, meaning]) => ({name, meaning})),
  }
}

/** All interpretations of one custom code across the three Piet programs. */
export function explainCode(code) {
  const out = {code, hex: '0x' + code.toString(16)}
  for (const [key, {faults}] of Object.entries(PROGRAMS)) {
    const f = faults[code]
    out[key] = f ? {name: f.name, meaning: f.doc ?? PLAIN[f.name] ?? null} : null
  }
  return out
}

export function summarise(r) {
  const lines = []
  if (r.err) lines.push('Transaction error: ' + JSON.stringify(r.err))
  if (r.instructionIndex != null) lines.push(`Failed at instruction ${r.instructionIndex}.`)
  if (r.failingPrograms.length) lines.push('Failing program: ' + r.failingPrograms.join(', '))
  for (const c of r.customErrors) {
    lines.push(`Custom error ${c.code} (${c.hex}):`)
    for (const k of Object.keys(PROGRAMS)) if (c[k]) lines.push(`  if this is the ${k} program: ${c[k].name}${c[k].meaning ? ' - ' + c[k].meaning : ''}`)
    if (!Object.keys(PROGRAMS).some(k => c[k])) lines.push('  not a Piet program fault code')
  }
  for (const c of r.common) lines.push(`${c.name}: ${c.meaning}`)
  if (!lines.length) lines.push('No known error found in the text.')
  return lines.join('\n')
}
