// Token gate: does a wallet hold at least minHoldBps of the token's supply?
// Reads only public chain data through RPC. Amounts are raw integer units.
import {holdThreshold} from './rules.mjs'

export async function tokenSupply(rpc, mint) {
  const {value} = await rpc.call('getTokenSupply', [mint, {commitment: 'confirmed'}])
  return BigInt(value.amount)
}

/** Sum of the wallet's balances of this mint across all its token accounts. */
export async function holding(rpc, mint, owner) {
  const {value} = await rpc.call('getTokenAccountsByOwner', [owner, {mint}, {encoding: 'jsonParsed', commitment: 'confirmed'}])
  return value.reduce((sum, a) => sum + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n)
}

/**
 * Returns {configured, supply, threshold, check(owner) -> {held, ok}}.
 * With no mint configured, nobody qualifies: payouts must not run before the token exists.
 */
export async function tokenGate(rpc, config) {
  if (!config.tokenMint) return {configured: false, supply: 0n, threshold: 0n, check: async () => ({held: 0n, ok: false})}
  const supply = await tokenSupply(rpc, config.tokenMint)
  const threshold = holdThreshold(supply, config.minHoldBps)
  return {
    configured: true, supply, threshold,
    /** Every holder's balance from one getProgramAccounts call: one slot, so tokens cannot be counted twice. */
    async snapshot() {
      const accts = await rpc.call('getProgramAccounts', [config.tokenProgram, {encoding: 'jsonParsed', commitment: 'confirmed', filters: [{memcmp: {offset: 0, bytes: config.tokenMint}}]}])
      const m = new Map()
      for (const a of accts) { const i = a.account.data.parsed.info; m.set(i.owner, (m.get(i.owner) ?? 0n) + BigInt(i.tokenAmount.amount)) }
      return m
    },
    async check(owner) { const held = await holding(rpc, config.tokenMint, owner); return {held, ok: held >= threshold && held > 0n} },
  }
}
