#!/usr/bin/env node
// Daily Paint Pay: pays one closed UTC day. Run it once a day (cron), any time
// after midnight UTC. Safe to run again: it never pays a wallet twice for a day.
//
//   node backend/rewards/payout.mjs --keypair <file outside the repo> [--day YYYY-MM-DD]
//                                   [--dry-run] [--confirm-mainnet] [--no-token-gate]
//
// Settings come from PIET_REWARDS_CONFIG (see config.mjs). The keypair is the
// payout key. With payVault/payProgram set, payouts come from the on-chain vault
// (backend/paypool/), which only lets this key pay up to the daily cap; the key
// itself then only needs fees. Without a vault it pays from its own balance.
//
// How a day is paid
// 1. Wallets that submitted a qualifying painting that day are listed.
// 2. Each must hold at least minHoldBps of the token supply now, at payout time.
//    With no token configured nobody qualifies (--no-token-gate works only off mainnet).
// 3. The pool is split equally. The plan (wallets and amount each) is written once
//    and never recomputed, so the day can never pay out more than its pool.
// 4. Transfers go out in batches. Each batch is logged as "sent" with its signature
//    before it is broadcast, then "confirmed" or "failed". A rerun settles any
//    "sent" batch from the chain first, and resends only what definitely did not land.
import {fileURLToPath} from 'node:url'
import {openSync, closeSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {loadConfig} from './config.mjs'
import {openStore, payoutState} from './store.mjs'
import {dayOf, isDay, split} from './rules.mjs'
import {tokenGate} from './token.mjs'
import {Rpc, buildTx, transferIx} from '../verify/solana.mjs'
import {loadKeypair, NETWORKS} from '../deploy/piet-deploy.mjs'
import {payIx, readVault, capLeft, faultOf} from './paypool.mjs'

export const BATCH = 20
const log = (...a) => console.log(...a)
const SOL = l => (Number(l) / 1e9).toFixed(9).replace(/\.?0+$/, '') + ' SOL'

export class PayoutRefused extends Error {}

/** Resolves "sent" records from the chain: confirmed, failed, or still unknown. */
async function settleSent(rpc, store, cluster, day) {
  const sent = [...payoutState(store).values()].filter(p => p.day === day && p.state === 'sent')
  if (!sent.length) return
  const sigs = [...new Set(sent.map(p => p.signature))]
  const {value} = await rpc.call('getSignatureStatuses', [sigs, {searchTransactionHistory: true}])
  const height = await rpc.call('getBlockHeight', [{commitment: 'confirmed'}])
  sigs.forEach((sig, i) => {
    const st = value[i]
    for (const p of sent.filter(x => x.signature === sig)) {
      if (st && !st.err && ['confirmed', 'finalized'].includes(st.confirmationStatus)) store.addPayout({...p, state: 'confirmed', slot: st.slot, at: new Date().toISOString()})
      else if (st?.err) store.addPayout({...p, state: 'failed', reason: JSON.stringify(st.err), at: new Date().toISOString()})
      else if (height > p.lastValidBlockHeight) store.addPayout({...p, state: 'failed', reason: 'blockhash expired before it landed', at: new Date().toISOString()})
      else throw new PayoutRefused(`Transaction ${sig} is still pending. Run again in a minute.`)
    }
  })
}

export async function payDay(opts) {
  if (opts.dryRun) return payDayUnlocked(opts)
  const lock = join(opts.store.dir, 'payout.lock')
  let fd
  try { fd = openSync(lock, 'wx') } catch { throw new PayoutRefused(`Another payout run holds ${lock}. If none is running, delete it and run again.`) }
  try { return await payDayUnlocked(opts) } finally { closeSync(fd); unlinkSync(lock) }
}

async function payDayUnlocked({config, store, rpc, payer, day, dryRun = false, confirmMainnet = false, noTokenGate = false, now = new Date()}) {
  if (!isDay(day)) throw new PayoutRefused('Give the day as YYYY-MM-DD.')
  if (day >= dayOf(now)) throw new PayoutRefused(`${day} has not closed yet (days close at midnight UTC).`)
  const genesis = await rpc.call('getGenesisHash')
  const cluster = NETWORKS[genesis] ?? 'local'
  log(`Daily Paint Pay for ${day} on ${cluster}, payout wallet ${payer.address}`)
  if (cluster === 'mainnet-beta' && !confirmMainnet && !dryRun) throw new PayoutRefused('This is Solana mainnet-beta. Real SOL will be sent. Nothing was sent. Re-run with --confirm-mainnet.')
  if (noTokenGate && cluster === 'mainnet-beta') throw new PayoutRefused('--no-token-gate is for test networks only.')

  if (!dryRun) await settleSent(rpc, store, cluster, day)
  let state = [...payoutState(store).values()].filter(p => p.day === day)

  if (!state.length) {
    // First run for this day: decide who qualifies and how much, once.
    const seen = new Set(), entries = []
    for (const s of store.submissions()) if (s.day === day && !seen.has(s.wallet)) { seen.add(s.wallet); entries.push(s.wallet) }
    log(`${entries.length} wallet(s) submitted a qualifying painting.`)
    let qualified = entries
    if (!noTokenGate) {
      const gate = await tokenGate(rpc, config)
      if (!gate.configured) throw new PayoutRefused('No token is configured (tokenMint), so nobody qualifies yet. Nothing was sent.')
      log(`Token ${config.tokenMint}: supply ${gate.supply}, must hold ≥ ${gate.threshold} (${config.minHoldBps / 100}%).`)
      qualified = []
      const snap = await gate.snapshot()
      for (const w of entries) { const held = snap.get(w) ?? 0n, ok = held >= gate.threshold && held > 0n; log(`  ${w}  holds ${held}  ${ok ? 'qualifies' : 'below minimum'}`); if (ok) qualified.push(w) }
    }
    // A program account (or anything the runtime will not credit) would make its whole batch fail on every retry.
    const payable = []
    for (let i = 0; i < qualified.length; i += 100) {
      const {value} = await rpc.call('getMultipleAccounts', [qualified.slice(i, i + 100), {encoding: 'base64', commitment: 'confirmed', dataSlice: {offset: 0, length: 0}}])
      value.forEach((a, j) => { if (a?.executable) log(`  ${qualified[i + j]} is a program, not a wallet; skipped.`); else payable.push(qualified[i + j]) })
    }
    qualified = payable
    let {each} = split(config.dailyPoolLamports, qualified.length)
    // A transfer to an empty wallet must leave it rent-exempt, or the whole batch fails.
    const rentMin = BigInt(await rpc.call('getMinimumBalanceForRentExemption', [0]))
    if (each < rentMin) {
      const funded = []
      for (const w of qualified) if (BigInt((await rpc.call('getBalance', [w, {commitment: 'confirmed'}])).value) > 0n) funded.push(w)
      if (funded.length < qualified.length) log(`  ${qualified.length - funded.length} wallet(s) hold no SOL and the share is below the rent minimum; they are skipped today.`)
      qualified = funded; each = split(config.dailyPoolLamports, qualified.length).each
    }
    const plan = qualified.sort().map(wallet => ({day, wallet, lamports: each.toString(), cluster, state: 'planned', at: now.toISOString()}))
    log(`Pool ${SOL(config.dailyPoolLamports)} split between ${plan.length}: ${SOL(each)} each.`)
    if (dryRun) return {day, cluster, each, plan, sent: []}
    for (const p of plan) store.addPayout(p)
    state = plan
  }

  const todo = state.filter(p => p.state === 'planned' || p.state === 'failed')
  const already = state.filter(p => p.state === 'confirmed').length
  if (!todo.length) { log(`Nothing to send: ${already} payout(s) for ${day} already confirmed.`); return {day, cluster, sent: [], confirmed: already} }
  const total = todo.reduce((s, p) => s + BigInt(p.lamports), 0n), fees = BigInt(Math.ceil(todo.length / BATCH) * 5000)
  const balance = BigInt((await rpc.call('getBalance', [payer.address, {commitment: 'confirmed'}])).value)
  const vault = config.payVault ? await readVault(rpc, config.payVault) : null
  if (vault) {
    // Paid from the on-chain vault: the program enforces the operator key and the daily cap.
    if (vault.programOwner !== config.payProgram) throw new PayoutRefused(`${config.payVault} is not owned by payProgram ${config.payProgram}. Nothing was sent.`)
    if (vault.operator !== payer.address) throw new PayoutRefused(`This key is not the vault's operator (${vault.operator}). Nothing was sent.`)
    const reserve = BigInt(await rpc.call('getMinimumBalanceForRentExemption', [96]))
    const left = capLeft(vault, Math.floor(now.getTime() / 86400000))
    log(`To send: ${todo.length} payout(s), ${SOL(total)} from vault ${config.payVault} (holds ${SOL(vault.lamports)}, daily cap ${SOL(vault.cap)}, ${SOL(left)} left today).`)
    if (dryRun) return {day, cluster, plan: todo, sent: []}
    if (total > vault.lamports - reserve) throw new PayoutRefused(`The vault needs ${SOL(total)} but can pay ${SOL(vault.lamports - reserve)}. Top it up. Nothing was sent.`)
    if (total > left) throw new PayoutRefused(`${SOL(total)} is over today's remaining cap of ${SOL(left)}. Nothing was sent.`)
    if (balance < fees) throw new PayoutRefused(`The operator key needs ${SOL(fees)} for fees. Nothing was sent.`)
  } else {
    log(`To send: ${todo.length} payout(s), ${SOL(total + fees)} with fees. Payout wallet holds ${SOL(balance)}.`)
    if (dryRun) return {day, cluster, plan: todo, sent: []}
    if (balance < total + fees) throw new PayoutRefused(`The payout wallet needs ${SOL(total + fees)} but holds ${SOL(balance)}. Top it up. Nothing was sent.`)
  }

  const sent = []
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH)
    const {value: bh} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
    const ixs = vault ? [payIx({program: config.payProgram, vault: config.payVault, operator: payer.address, payouts: batch})]
      : batch.map(p => transferIx(payer.address, p.wallet, BigInt(p.lamports)))
    const tx = buildTx([payer], bh.blockhash, ixs)
    for (const p of batch) store.addPayout({...p, state: 'sent', signature: tx.signature, lastValidBlockHeight: bh.lastValidBlockHeight, at: new Date().toISOString()})
    try { await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', preflightCommitment: 'confirmed'}]) }
    catch (e) {
      // Only a definite preflight rejection proves nothing moved. Anything else (timeout,
      // reset, 5xx) may have been forwarded: leave the batch "sent" and settle it next run.
      if (![-32002, -32003].includes(e.rpc?.code)) throw new PayoutRefused(`No clear answer for ${tx.signature} (${e.message}). It may have landed. Run again in a minute: it is checked on the chain first.`)
      // Rejected in preflight: the network did not accept it, so nothing moved.
      for (const p of batch) store.addPayout({...p, state: 'failed', signature: tx.signature, reason: 'rejected before broadcast: ' + e.message, at: new Date().toISOString()})
      log(`  batch ${i / BATCH + 1}: rejected before broadcast (${e.message})`)
      sent.push({signature: tx.signature, ok: false, count: batch.length})
      continue
    }
    await rpc.waitFor([tx.signature], 90000)
    const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
    if (!got) { log(`  batch ${i / BATCH + 1}: confirmed but not readable yet; left as sent  ${tx.signature}`); sent.push({signature: tx.signature, ok: false, count: batch.length}); continue }
    const ok = !got.meta.err
    const reason = ok ? undefined : faultOf(got?.meta?.err) ?? JSON.stringify(got?.meta?.err)
    for (const p of batch) store.addPayout({...p, state: ok ? 'confirmed' : 'failed', signature: tx.signature, slot: got?.slot, reason, at: new Date().toISOString()})
    log(`  batch ${i / BATCH + 1}: ${batch.length} payout(s) ${ok ? 'confirmed' : 'FAILED'}  ${tx.signature}`)
    sent.push({signature: tx.signature, ok, count: batch.length})
  }
  return {day, cluster, sent, confirmed: already + sent.filter(s => s.ok).reduce((n, s) => n + s.count, 0)}
}

function args(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const k = argv[i].slice(2); o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true }
  return o
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const o = args(process.argv.slice(2))
  const config = loadConfig()
  const day = o.day ?? dayOf(new Date(Date.now() - 86400000))
  if (!o.keypair) { console.error('--keypair <payout wallet file> is required'); process.exitCode = 1 }
  else payDay({config, store: openStore(config.dataDir), rpc: new Rpc(config.rpc), payer: loadKeypair(o.keypair), day,
    dryRun: !!o['dry-run'], confirmMainnet: !!o['confirm-mainnet'], noTokenGate: !!o['no-token-gate']})
    .then(r => { if (r.sent?.some(s => !s.ok)) process.exitCode = 1 })
    .catch(e => { console.error(e.message); process.exitCode = e instanceof PayoutRefused ? 4 : 1 })
}
