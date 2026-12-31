// Daily Paint Pay: the rules, as pure functions so they can be tested alone.
//
// - A day is a UTC calendar day, "YYYY-MM-DD".
// - A painting counts once per wallet per day, and only if its program has
//   never been submitted before by anyone. "Program" means the compiled
//   calculation without pixel positions, so recolouring unused pixels,
//   re-encoding the PNG or moving the picture does not make a new program.
// - The day's pool is split equally between that day's qualifying wallets.
//   The remainder of the integer division is never paid out.
// - A wallet qualifies at payout time only if it holds at least
//   minHoldBps / 10000 of the token's supply.
import {createHash, createPublicKey, verify as edVerify} from 'node:crypto'
import {b58decode, b58encode} from '../verify/solana.mjs'
import {behaviour} from '../compiler/core.mjs'

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export const dayOf = (date = new Date()) => date.toISOString().slice(0, 10)

/** The UTC instant a day closes (start of the next day). */
export const dayEnds = day => new Date(Date.parse(day + 'T00:00:00Z') + 86400000)

export const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && dayOf(new Date(s + 'T00:00:00Z')) === s

export const isAddress = s => { try { return typeof s === 'string' && b58decode(s).length === 32 } catch { return false } }

/** Drops every `at` (pixel position) at any depth, so nested node kinds (loops, branches) are covered too. */
/**
 * Identity of a compiled program: what it does, not how it is painted. The
 * program is run on a fixed set of inputs (compiler behaviour()), so moving,
 * recolouring, adding detours or wrapping a calculation in a loop does not
 * make a copy count as new.
 */
export function programKey(manifest) {
  return sha256(JSON.stringify(behaviour(manifest.ir)))
}

/** The exact text a wallet signs to submit a painting. */
export const submitMessage = ({wallet, day, pngSha256}) =>
  `Piet daily pay\nSubmit painting ${pngSha256}\nWallet ${wallet}\nDay ${day}`

/** Checks an ed25519 signature (base58 or base64) by the wallet over the message. */
export function verifyWalletSignature(wallet, message, signature) {
  let sig
  try { sig = /^[1-9A-HJ-NP-Za-km-z]+$/.test(signature) ? b58decode(signature) : Buffer.from(signature, 'base64') } catch { return false }
  if (sig.length !== 64 || !isAddress(wallet)) return false
  const key = createPublicKey({key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), b58decode(wallet)]), format: 'der', type: 'spki'})
  return edVerify(null, Buffer.from(message, 'utf8'), key, sig)
}

/** Equal split of a pool in lamports. */
export function split(poolLamports, count) {
  const pool = BigInt(poolLamports)
  if (count <= 0) return {each: 0n, paid: 0n, kept: pool}
  const each = pool / BigInt(count)
  return {each, paid: each * BigInt(count), kept: pool - each * BigInt(count)}
}

/** Smallest raw token amount that qualifies: ceil(supply * bps / 10000). */
export const holdThreshold = (supply, bps) => (BigInt(supply) * BigInt(bps) + 9999n) / 10000n

export {b58encode, b58decode}
