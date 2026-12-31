// Internal security review of the Daily Paint Pay payout job (see backend/review/VAULT-REVIEW.md).
// Each test asserts the SAFE behaviour. Tests for findings that are still open are
// The fixes have landed; these now guard against regressions.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {keypair, b58encode} from '../verify/solana.mjs'
import {loadConfig} from '../rewards/config.mjs'
import {openStore} from '../rewards/store.mjs'
import {payDay} from '../rewards/payout.mjs'

const DAY = '2026-12-21', NOW = new Date('2026-12-22T00:05:00Z')
const tempDir = () => mkdtempSync(join(tmpdir(), 'piet-review-'))
const quiet = fn => async () => { const log = console.log; console.log = () => {}; try { await fn() } finally { console.log = log } }

/** In-memory chain. Hooks let a test lose a reply after the transaction landed. */
function chain({payer, holdings = {}, balances = {}, supply = 1_000_000n}) {
  const sol = new Map(Object.entries(balances).map(([k, v]) => [k, BigInt(v)]))
  sol.set(payer, 10n ** 12n)
  const txs = new Map(), hooks = {}
  let height = 100
  const tick = () => new Promise(r => setImmediate(r))
  const rpc = {
    hooks, txs,
    async call(method, params = []) {
      await tick()
      switch (method) {
        case 'getGenesisHash': return 'local-genesis'
        case 'getTokenSupply': return {value: {amount: String(supply)}}
        case 'getTokenAccountsByOwner': {
          const held = holdings[params[0]]
          hooks.afterHoldingRead?.(params[0])
          return {context: {slot: height}, value: held != null ? [{pubkey: params[0] + ':ta', account: {data: {parsed: {info: {owner: params[0], tokenAmount: {amount: String(held)}}}}}}] : []}
        }
        case 'getProgramAccounts': {
          // One call answers at one slot: an atomic snapshot of every token account of the mint.
          return Object.entries(holdings).map(([owner, amount]) => ({pubkey: owner + ':ta', account: {data: {parsed: {info: {owner, tokenAmount: {amount: String(amount)}}}}}}))
        }
        case 'getMinimumBalanceForRentExemption': return 890880
        case 'getBalance': return {value: Number(sol.get(params[0]) ?? 0n)}
        case 'getLatestBlockhash': return {value: {blockhash: b58encode(Buffer.alloc(32, ++height)), lastValidBlockHeight: height + 150}}
        case 'getBlockHeight': return height
        case 'sendTransaction': {
          const wire = Buffer.from(params[0], 'base64'), msg = wire.subarray(65), sig = b58encode(wire.subarray(1, 65))
          let o = 3; const nKeys = msg[o++], keys = []
          for (let i = 0; i < nKeys; i++) { keys.push(b58encode(msg.subarray(o, o + 32))); o += 32 }
          o += 32; const nIx = msg[o++]
          for (let i = 0; i < nIx; i++) {
            o++; const na = msg[o++], acc = [...msg.subarray(o, o + na)]; o += na; const nd = msg[o++], data = msg.subarray(o, o + nd); o += nd
            const lamports = data.readBigUInt64LE(4), from = keys[acc[0]], to = keys[acc[1]]
            sol.set(from, sol.get(from) - lamports); sol.set(to, (sol.get(to) ?? 0n) + lamports)
          }
          txs.set(sig, {slot: height, meta: {err: null}})
          // The transaction has landed. A hook may now lose the HTTP reply.
          if (hooks.loseSendReply?.()) throw new Error('fetch failed')
          return sig
        }
        case 'getSignatureStatuses': return {value: params[0].map(s => txs.has(s) ? {confirmationStatus: 'confirmed', err: null, slot: txs.get(s).slot} : null)}
        case 'getTransaction': return hooks.hideTransaction?.() ? null : txs.get(params[0]) ?? null
        case 'getMultipleAccounts': return {value: params[0].map(a => sol.has(a) ? {executable: false, lamports: Number(sol.get(a))} : null)}
        default: throw new Error('fake chain: ' + method)
      }
    },
    async waitFor(sigs) { for (const s of sigs) if (!txs.has(s)) throw new Error('never landed') },
    balance: a => sol.get(a) ?? 0n,
  }
  return rpc
}

function setup(n, extra = {}) {
  const dir = tempDir(), store = openStore(dir), payer = keypair()
  const wallets = Array.from({length: n}, () => keypair().address)
  const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: String(n * 1_000_000), tokenMint: keypair().address})
  const rpc = chain({payer: payer.address, holdings: Object.fromEntries(wallets.map(w => [w, 10_000])), balances: Object.fromEntries(wallets.map(w => [w, 1])), ...extra})
  wallets.forEach((w, i) => store.addSubmission({day: DAY, wallet: w, programKey: 'k' + i, pngSha256: 'p' + i, at: DAY + 'T12:00:00Z'}))
  return {dir, store, payer, wallets, config, rpc, done: () => rmSync(dir, {recursive: true, force: true})}
}
const paidOnce = (rpc, wallets) => wallets.every(w => rpc.balance(w) === 1n + 1_000_000n)

test('R1: a lost sendTransaction reply after the tx landed must not lead to a second payment',
  quiet(async () => {
    const s = setup(3)
    try {
      let lost = false
      s.rpc.hooks.loseSendReply = () => !lost && (lost = true)
      await payDay({config: s.config, store: s.store, rpc: s.rpc, payer: s.payer, day: DAY, now: NOW}).catch(() => {})
      s.rpc.hooks.loseSendReply = null
      await payDay({config: s.config, store: s.store, rpc: s.rpc, payer: s.payer, day: DAY, now: NOW}).catch(() => {})
      assert.ok(paidOnce(s.rpc, s.wallets), 'every wallet is paid exactly once; got ' + s.wallets.map(w => s.rpc.balance(w)).join(', '))
    } finally { s.done() }
  }))

test('R2: getTransaction returning null for a confirmed tx must not lead to a second payment',
  quiet(async () => {
    const s = setup(3)
    try {
      let hidden = false
      s.rpc.hooks.hideTransaction = () => !hidden && (hidden = true)
      await payDay({config: s.config, store: s.store, rpc: s.rpc, payer: s.payer, day: DAY, now: NOW}).catch(() => {})
      s.rpc.hooks.hideTransaction = null
      await payDay({config: s.config, store: s.store, rpc: s.rpc, payer: s.payer, day: DAY, now: NOW}).catch(() => {})
      assert.ok(paidOnce(s.rpc, s.wallets), 'every wallet is paid exactly once; got ' + s.wallets.map(w => s.rpc.balance(w)).join(', '))
    } finally { s.done() }
  }))

test('R3: two payout runs started at the same time must not both pay the day',
  quiet(async () => {
    const s = setup(3)
    try {
      const run = () => payDay({config: s.config, store: s.store, rpc: s.rpc, payer: s.payer, day: DAY, now: NOW}).catch(e => e)
      await Promise.all([run(), run()])
      assert.ok(paidOnce(s.rpc, s.wallets), 'every wallet is paid exactly once; got ' + s.wallets.map(w => s.rpc.balance(w)).join(', '))
    } finally { s.done() }
  }))

test('R4: one token balance moved between wallets during the checks must not qualify both',
  quiet(async () => {
    // supply 1,000,000 at 0.3% -> threshold 3,000. One bag of 3,000 tokens, two wallets.
    const dir = tempDir(), store = openStore(dir), payer = keypair()
    const [a, b] = [keypair().address, keypair().address]
    const holdings = {[a]: 3000, [b]: 0}
    const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '2000000', tokenMint: keypair().address})
    const rpc = chain({payer: payer.address, holdings, balances: {[a]: 1, [b]: 1}})
    // The holder moves the bag as soon as a wallet has been checked.
    rpc.hooks.afterHoldingRead = w => { if (w === a) { holdings[b] = holdings[a]; holdings[a] = 0 } }
    store.addSubmission({day: DAY, wallet: a, programKey: 'ka', pngSha256: 'pa', at: DAY + 'T10:00:00Z'})
    store.addSubmission({day: DAY, wallet: b, programKey: 'kb', pngSha256: 'pb', at: DAY + 'T11:00:00Z'})
    try {
      const r = await payDay({config, store, rpc, payer, day: DAY, now: NOW, dryRun: true})
      assert.ok(r.plan.length <= 1, `one 0.3% bag qualified ${r.plan.length} wallets`)
    } finally { rmSync(dir, {recursive: true, force: true}) }
  }))
