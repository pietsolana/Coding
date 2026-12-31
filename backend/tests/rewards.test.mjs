// Daily Paint Pay: rules, the submission API and the payout job.
// The payout job runs against an in-memory fake chain here; the real local
// validator run is backend/verify/rewards-flow.mjs.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, appendFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {read, PNG, linePicture, toPng, browserImage} from './helpers.mjs'
import {compile} from '../compiler/index.mjs'
import {PALETTE} from '../compiler/palette.mjs'
import {keypair} from '../verify/solana.mjs'
import {dayOf, isDay, split, holdThreshold, programKey, submitMessage, verifyWalletSignature, sha256, b58encode} from '../rewards/rules.mjs'
import {loadConfig} from '../rewards/config.mjs'
import {openStore, payoutState} from '../rewards/store.mjs'
import {rewardsApi} from '../rewards/api.mjs'
import {payDay, PayoutRefused} from '../rewards/payout.mjs'

const ORIGINAL = read('dist/art/piet.png'), EDITED = read('tests/fixtures/piet-edited.png'), PUSH3 = read('backend/tests/fixtures/piet-push3.png')
const RGBA = read('backend/tests/fixtures/piet-rgba.png')
/** piet.png with one pixel repainted. */
function repaint(png, x, y, colour) {
  const img = PNG.sync.read(png), i = (y * img.width + x) * 4, c = PALETTE[colour]
  img.data[i] = c >> 16; img.data[i + 1] = (c >> 8) & 255; img.data[i + 2] = c & 255; img.data[i + 3] = 255
  return PNG.sync.write(img)
}
const tempDir = () => mkdtempSync(join(tmpdir(), 'piet-rewards-'))
const silence = fn => async () => { const log = console.log; console.log = () => {}; try { await fn() } finally { console.log = log } }

test('Days, equal split and the 0.3% token threshold', () => {
  assert.equal(dayOf(new Date('2026-12-21T23:59:59Z')), '2026-12-21')
  assert.ok(isDay('2026-12-21')); assert.ok(!isDay('2026-02-30')); assert.ok(!isDay('21-12-2026'))
  assert.deepEqual(split(50_000_000n, 3), {each: 16_666_666n, paid: 49_999_998n, kept: 2n})
  assert.deepEqual(split(50_000_000n, 0), {each: 0n, paid: 0n, kept: 50_000_000n})
  assert.equal(split(7n, 1000).paid <= 7n, true)
  assert.equal(holdThreshold(1_000_000_000n, 30), 3_000_000n)
  assert.equal(holdThreshold(1_000n, 30), 3n) // 0.3% of 1,000 is exactly 3
  assert.equal(holdThreshold(1_001n, 30), 4n) // 3.003 rounds up: holding less than 0.3% never qualifies
})

test('A program is identified by its calculation, not its pixels or encoding', () => {
  const key = png => programKey(compile(png).manifest)
  assert.equal(key(ORIGINAL), key(RGBA), 're-encoded PNG is the same program')
  assert.equal(key(ORIGINAL), key(repaint(ORIGINAL, 0, 13, 7)), 'repainting an unused pixel is the same program')
  assert.notEqual(key(ORIGINAL), key(EDITED), 'the one-pixel edit (÷5 → ÷4) is a new program')
  assert.notEqual(key(EDITED), key(PUSH3))
})

test('Wallet signatures must match the wallet, the painting and the day', () => {
  const k = keypair(), other = keypair()
  const msg = submitMessage({wallet: k.address, day: '2026-12-21', pngSha256: sha256(ORIGINAL)})
  const sig = b58encode(k.sign(Buffer.from(msg)))
  assert.ok(verifyWalletSignature(k.address, msg, sig))
  assert.ok(verifyWalletSignature(k.address, msg, Buffer.from(k.sign(Buffer.from(msg))).toString('base64')))
  assert.ok(!verifyWalletSignature(other.address, msg, sig), 'another wallet')
  assert.ok(!verifyWalletSignature(k.address, msg.replace('2026-12-21', '2026-12-22'), sig), 'another day')
  assert.ok(!verifyWalletSignature(k.address, msg, 'not-a-signature'))
})

function apiFor(clock, config = {}) {
  const dir = tempDir(), store = openStore(dir)
  const cfg = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '50000000', ...config})
  const handle = rewardsApi({config: cfg, store, rpc: null, now: () => clock.now})
  const call = async (method, url, body) => handle({method, url}, async () => Buffer.from(JSON.stringify(body)))
  const submit = (k, png, day = dayOf(clock.now)) => call('POST', '/api/rewards/submit', {
    wallet: k.address, png: png.toString('base64'),
    signature: b58encode(k.sign(Buffer.from(submitMessage({wallet: k.address, day, pngSha256: sha256(png)})))),
  })
  return {dir, store, cfg, call, submit, done: () => rmSync(dir, {recursive: true, force: true})}
}

test('Submissions: one new program per wallet per day, checked by the compiler', async () => {
  const clock = {now: new Date('2026-12-21T10:00:00Z')}
  const a = keypair(), b = keypair(), api = apiFor(clock)
  try {
    let r = await api.submit(a, ORIGINAL)
    assert.equal(r.status, 200, r.body.error); assert.equal(r.body.painters, 1)
    assert.equal(r.body.eachIfPaidNowLamports, 50_000_000n)
    r = await api.submit(a, EDITED)
    assert.equal(r.status, 409); assert.equal(r.body.code, 'already-today')
    r = await api.submit(b, RGBA)
    assert.equal(r.status, 409); assert.equal(r.body.code, 'not-new', 'same program re-encoded by another wallet')
    r = await api.submit(b, repaint(ORIGINAL, 0, 13, 7))
    assert.equal(r.body.code, 'not-new', 'same program with a repainted unused pixel')
    r = await api.submit(b, EDITED)
    assert.equal(r.status, 200); assert.equal(r.body.painters, 2); assert.equal(r.body.eachIfPaidNowLamports, 25_000_000n)
    r = await api.submit(keypair(), ORIGINAL, '2026-12-20')
    assert.equal(r.status, 401, 'a signature for another day is refused')
    r = await api.call('POST', '/api/rewards/submit', {wallet: a.address, png: read('backend/tests/fixtures/piet-translucent.png').toString('base64'), signature: 'x'})
    assert.equal(r.status, 401)
    clock.now = new Date('2026-12-22T00:00:01Z')
    r = await api.submit(a, PUSH3)
    assert.equal(r.status, 200, 'a new day, a new program'); assert.equal(r.body.painters, 1)
    const today = (await api.call('GET', '/api/rewards/today')).body
    assert.equal(today.day, '2026-12-22'); assert.equal(today.closesAt, '2026-12-23T00:00:00.000Z'); assert.equal(today.token.configured, false)
    assert.equal(today.token.minHoldPercent, 0.3)
    const pic = await api.call('GET', `/api/rewards/picture/${sha256(PUSH3)}.png`)
    assert.equal(pic.type, 'image/png'); assert.deepEqual(pic.raw, PUSH3)
    const me = (await api.call('GET', `/api/rewards/wallet/${a.address}`)).body
    assert.equal(me.submittedToday, true); assert.equal(me.daysPainted, 2); assert.equal(me.earnedLamports, 0n)
  } finally { api.done() }
})

test('Submissions: invalid paintings get the compiler’s reason and position', async () => {
  const clock = {now: new Date('2026-12-21T10:00:00Z')}
  const api = apiFor(clock)
  try {
    const blackStart = repaint(ORIGINAL, 0, 0, 19)
    const r = await api.submit(keypair(), blackStart)
    assert.equal(r.status, 422); assert.ok(r.body.code); assert.ok(r.body.error)
    assert.equal(api.store.submissions().length, 0)
  } finally { api.done() }
})

/** In-memory chain: balances, a token, and transactions that land. */
function fakeChain({genesis = 'local-genesis', supply = 1_000_000n, holdings = {}, balances = {}, payerBalance = 10n ** 9n, payer, programs = new Set()}) {
  const sol = new Map(Object.entries(balances).map(([k, v]) => [k, BigInt(v)]))
  sol.set(payer, payerBalance)
  const txs = new Map(), calls = []
  let height = 100
  const rpc = {
    calls, txs,
    async call(method, params = []) {
      calls.push(method)
      switch (method) {
        case 'getGenesisHash': return genesis
        case 'getTokenSupply': return {value: {amount: String(supply)}}
        case 'getTokenAccountsByOwner': return {value: holdings[params[0]] != null ? [{account: {data: {parsed: {info: {tokenAmount: {amount: String(holdings[params[0]])}}}}}}] : []}
        case 'getProgramAccounts': return Object.entries(holdings).map(([owner, amount]) => ({pubkey: owner + ':ta', account: {data: {parsed: {info: {owner, tokenAmount: {amount: String(amount)}}}}}}))
        case 'getMultipleAccounts': return {value: params[0].map(a => (programs.has(a) ? {executable: true, lamports: 1} : sol.has(a) ? {executable: false, lamports: Number(sol.get(a))} : null))}
        case 'getMinimumBalanceForRentExemption': return 890880
        case 'getBalance': return {value: Number(sol.get(params[0]) ?? 0n)}
        case 'getLatestBlockhash': return {value: {blockhash: b58encode(Buffer.alloc(32, ++height)), lastValidBlockHeight: height + 150}}
        case 'getBlockHeight': return height
        case 'sendTransaction': {
          if (rpc.dropNext) { rpc.dropNext = false; throw new Error('connection reset') }
          const wire = Buffer.from(params[0], 'base64'), msg = wire.subarray(65)
          const sig = b58encode(wire.subarray(1, 65))
          // Decode transfers: header(3) | keys | blockhash | ixs. Each ix: program idx, accounts [from,to], data (u32 2, u64 lamports).
          let o = 3; const nKeys = msg[o++]; const keys = []; for (let i = 0; i < nKeys; i++) { keys.push(b58encode(msg.subarray(o, o + 32))); o += 32 }
          o += 32; const nIx = msg[o++]
          for (let i = 0; i < nIx; i++) {
            o++; const na = msg[o++]; const acc = [...msg.subarray(o, o + na)]; o += na; const nd = msg[o++]; const data = msg.subarray(o, o + nd); o += nd
            const lamports = data.readBigUInt64LE(4), from = keys[acc[0]], to = keys[acc[1]]
            sol.set(from, sol.get(from) - lamports); sol.set(to, (sol.get(to) ?? 0n) + lamports)
          }
          sol.set(keys[0], sol.get(keys[0]) - 5000n)
          txs.set(sig, {slot: height, meta: {err: null}})
          return sig
        }
        case 'getSignatureStatuses': return {value: params[0].map(s => txs.has(s) ? {confirmationStatus: 'confirmed', err: null, slot: txs.get(s).slot} : null)}
        case 'getTransaction': return txs.get(params[0]) ?? null
        default: throw new Error('fake chain: ' + method)
      }
    },
    async waitFor(sigs) { for (const s of sigs) if (!txs.has(s)) throw new Error('never landed ' + s) },
    balance: a => sol.get(a) ?? 0n,
    expire: () => { height += 1000 },
  }
  return rpc
}

async function seedDay(store, day, wallets) {
  for (const [i, w] of wallets.entries()) store.addSubmission({day, wallet: w, programKey: 'k' + i + day, pngSha256: 'p' + i, at: day + 'T12:00:00Z'})
}

test('Payout: equal split among token holders, once per day, never over the pool', silence(async () => {
  const dir = tempDir(), store = openStore(dir), payer = keypair()
  const [a, b, c] = [keypair(), keypair(), keypair()].map(k => k.address)
  const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '50000001', tokenMint: keypair().address, minHoldBps: 30})
  // supply 1,000,000 → must hold ≥ 3,000. c holds too little.
  const rpc = fakeChain({payer: payer.address, holdings: {[a]: 3000, [b]: 500000, [c]: 2999}, balances: {[a]: 1, [b]: 1, [c]: 1}})
  const now = new Date('2026-12-22T00:05:00Z')
  try {
    await seedDay(store, '2026-12-21', [a, b, c])
    await assert.rejects(payDay({config, store, rpc, payer, day: '2026-12-22', now}), PayoutRefused, 'today has not closed')
    const r = await payDay({config, store, rpc, payer, day: '2026-12-21', now})
    assert.equal(r.confirmed, 2)
    assert.equal(rpc.balance(a), 1n + 25_000_000n); assert.equal(rpc.balance(b), 1n + 25_000_000n); assert.equal(rpc.balance(c), 1n)
    const again = await payDay({config, store, rpc, payer, day: '2026-12-21', now})
    assert.equal(again.sent.length, 0, 'a second run sends nothing')
    assert.equal(rpc.balance(a), 25_000_001n)
    const paid = [...payoutState(store).values()].filter(p => p.state === 'confirmed')
    assert.equal(paid.reduce((s, p) => s + BigInt(p.lamports), 0n) <= config.dailyPoolLamports, true)
    // Holdings change after the plan is written: the day is not recomputed.
    rpc.calls.length = 0
    await payDay({config, store, rpc, payer, day: '2026-12-21', now})
    assert.ok(!rpc.calls.includes('getTokenSupply'), 'the plan is fixed once written')
  } finally { rmSync(dir, {recursive: true, force: true}) }
}))

test('Payout: a crash after broadcast is settled from the chain, not paid twice', silence(async () => {
  const dir = tempDir(), store = openStore(dir), payer = keypair()
  const wallets = Array.from({length: 45}, () => keypair().address)
  const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '45000000', tokenMint: keypair().address})
  const rpc = fakeChain({payer: payer.address, holdings: Object.fromEntries(wallets.map(w => [w, 10000])), balances: Object.fromEntries(wallets.map(w => [w, 1]))})
  const now = new Date('2026-12-22T00:05:00Z')
  try {
    await seedDay(store, '2026-12-21', wallets)
    // The second batch's send gets no clear answer (connection reset): it may have landed, so the run
    // stops with that batch still "sent" instead of guessing.
    const realSend = rpc.call
    let sends = 0
    rpc.call = async (m, p) => { if (m === 'sendTransaction' && ++sends === 2) throw new Error('connection reset'); return realSend(m, p) }
    await assert.rejects(payDay({config, store, rpc, payer, day: '2026-12-21', now}), /may have landed/)
    rpc.call = realSend
    // Next run, after the blockhash expired: the chain shows it never landed, so it and the third batch go out.
    rpc.expire()
    const second = await payDay({config, store, rpc, payer, day: '2026-12-21', now})
    assert.equal(second.sent.length, 2, 'the unanswered batch and the unsent one'); assert.equal(second.confirmed, 45)
    for (const w of wallets) assert.equal(rpc.balance(w), 1n + 1_000_000n, 'every wallet paid exactly once')
    // A batch logged as "sent" whose fate is unknown: settled from the chain first.
    store.addPayout({day: '2026-12-21', wallet: wallets[0], lamports: '1000000', state: 'sent', signature: 'unknown-signature', lastValidBlockHeight: 0})
    rpc.expire()
    const third = await payDay({config, store, rpc, payer, day: '2026-12-21', now})
    assert.equal(third.sent.length, 1, 'expired and never landed, so it is safe to send again')
  } finally { rmSync(dir, {recursive: true, force: true}) }
}))

test('Payout refuses: no token configured, mainnet without confirmation, an empty payout wallet', silence(async () => {
  const dir = tempDir(), store = openStore(dir), payer = keypair(), a = keypair().address
  const now = new Date('2026-12-22T00:05:00Z')
  try {
    await seedDay(store, '2026-12-21', [a])
    const noToken = loadConfig(undefined, {dataDir: dir})
    await assert.rejects(payDay({config: noToken, store, rpc: fakeChain({payer: payer.address}), payer, day: '2026-12-21', now}), /No token is configured/)
    const withToken = loadConfig(undefined, {dataDir: dir, tokenMint: keypair().address})
    const mainnet = fakeChain({payer: payer.address, genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', holdings: {[a]: 10000}})
    await assert.rejects(payDay({config: withToken, store, rpc: mainnet, payer, day: '2026-12-21', now}), /mainnet-beta/)
    assert.ok(!mainnet.calls.includes('sendTransaction'))
    await assert.rejects(payDay({config: withToken, store, rpc: mainnet, payer, day: '2026-12-21', now, confirmMainnet: true, noTokenGate: true}), /test networks only/)
    const broke = fakeChain({payer: payer.address, payerBalance: 1000n, holdings: {[a]: 10000}, balances: {[a]: 1}})
    await assert.rejects(payDay({config: withToken, store, rpc: broke, payer, day: '2026-12-21', now}), /Top it up/)
    assert.ok(!broke.calls.includes('sendTransaction'))
  } finally { rmSync(dir, {recursive: true, force: true}) }
}))

test('Payout: program accounts are skipped, so one bad entry cannot block a batch', silence(async () => {
  const dir = tempDir(), store = openStore(dir), payer = keypair()
  const [a, b, prog] = [keypair().address, keypair().address, keypair().address]
  const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '3000000', tokenMint: keypair().address})
  const rpc = fakeChain({payer: payer.address, holdings: {[a]: 10000, [b]: 10000, [prog]: 10000}, balances: {[a]: 1, [b]: 1, [prog]: 1}, programs: new Set([prog])})
  try {
    await seedDay(store, '2026-12-21', [a, b, prog])
    const r = await payDay({config, store, rpc, payer, day: '2026-12-21', now: new Date('2026-12-22T00:05:00Z')})
    assert.equal(r.confirmed, 2)
    assert.equal(rpc.balance(a), 1n + 1_500_000n); assert.equal(rpc.balance(prog), 1n)
  } finally { rmSync(dir, {recursive: true, force: true}) }
}))

test('Store: a half-written last line from a crash is skipped, not fatal', () => {
  const dir = tempDir(), store = openStore(dir)
  try {
    store.addPayout({day: '2026-12-21', wallet: 'w', state: 'planned'})
    appendFileSync(join(dir, 'payouts.jsonl'), '{"day":"2026-12-21","wal')
    const err = console.error; console.error = () => {}
    try { assert.equal(store.payouts().length, 1) } finally { console.error = err }
  } finally { rmSync(dir, {recursive: true, force: true}) }
})

test('Payout: shares below the rent minimum skip wallets that hold no SOL', silence(async () => {
  const dir = tempDir(), store = openStore(dir), payer = keypair()
  const funded = keypair().address, empty = keypair().address
  const config = loadConfig(undefined, {dataDir: dir, dailyPoolLamports: '1000000', tokenMint: keypair().address})
  const rpc = fakeChain({payer: payer.address, holdings: {[funded]: 10000, [empty]: 10000}, balances: {[funded]: 5}})
  try {
    await seedDay(store, '2026-12-21', [funded, empty])
    await payDay({config, store, rpc, payer, day: '2026-12-21', now: new Date('2026-12-22T01:00:00Z')})
    assert.equal(rpc.balance(funded), 5n + 1_000_000n, 'the share is recomputed among payable wallets')
    assert.equal(rpc.balance(empty), 0n)
  } finally { rmSync(dir, {recursive: true, force: true}) }
}))

test('Vault client: instruction encoding, remaining cap and fault names', async () => {
  const {payIx, withdrawIx, configureIx, createVaultIxs, capLeft, faultOf, paypoolCrate} = await import('../rewards/paypool.mjs')
  const [program, vault, op, owner, w] = [keypair(), keypair(), keypair(), keypair(), keypair()].map(k => k.address)
  const pay = payIx({program, vault, operator: op, payouts: [{wallet: w, lamports: 7n}, {wallet: owner, lamports: 2n ** 63n}]})
  assert.equal(pay.data.length, 17); assert.equal(pay.data[0], 1); assert.equal(pay.data.readBigUInt64LE(9), 2n ** 63n)
  assert.deepEqual(pay.accounts.map(a => [!!a.signer, !!a.writable]), [[false, true], [true, false], [false, true], [false, true]])
  assert.throws(() => payIx({program, vault, operator: op, payouts: Array(25).fill({wallet: w, lamports: 1n})}), /1-24/)
  assert.equal(withdrawIx({program, vault, owner, destination: w, lamports: 5n}).data.length, 9)
  assert.equal(configureIx({program, vault, owner, operator: op, cap: 9n}).data.length, 41)
  const [create, init] = createVaultIxs({payer: owner, vault, program, owner, operator: op, cap: 100n, rentLamports: 1})
  assert.equal(create.data.readBigUInt64LE(12), 96n); assert.equal(init.data.length, 73)
  const st = {cap: 100n, day: 20808n, spent: 60n}
  assert.equal(capLeft(st, 20808), 40n); assert.equal(capLeft(st, 20809), 100n)
  assert.equal(faultOf({InstructionError: [0, {Custom: 7}]}), 'OverDailyCap'); assert.equal(faultOf(null), null)
  assert.ok(/no_std/.test(paypoolCrate()['src/lib.rs']) && !/\[dependencies\]\s*\S+\s*=/.test(paypoolCrate()['Cargo.toml']), 'the vault program has no dependencies')
  assert.throws(() => loadConfig(undefined, {payProgram: program}), /both payProgram and payVault/)
})

test('Program key: what a program does, not how it is painted', () => {
  const key = ops => programKey(compile(toPng(linePicture(ops))).manifest)
  const key2 = (ops, start) => programKey(compile(toPng(linePicture(ops, start))).manifest)
  const echo = key([14, 16])                         // Read number, Write number
  assert.equal(key2([14, 16], 7), echo, 'other colours, same program')
  assert.equal(key([1, 2, 14, 16]), echo, 'a Push/Pop detour does not make a copy new')
  assert.notEqual(key([14, 12, 16, 16]), echo, 'printing the amount twice is a different program')
  // A looping painting is identified the same way: re-encoding it changes nothing.
  const loop = read('backend/tests/fixtures/loop-sum.png'), m = compile(loop).manifest
  assert.equal(m.ir.kind, 'machine')
  assert.equal(programKey(compile(toPng(browserImage(loop), 6)).manifest), programKey(m))
  assert.notEqual(programKey(m), programKey(compile(read('backend/tests/fixtures/loop-countdown.png')).manifest))
})

test('Check before wallet: compiles and new, duplicate, invalid; stores nothing', async () => {
  const clock = {now: new Date('2026-12-21T10:00:00Z')}
  const api = apiFor(clock)
  const check = png => api.call('POST', '/api/rewards/check', {png: Buffer.from(png).toString('base64')})
  try {
    let r = await check(ORIGINAL)
    assert.equal(r.status, 200)
    assert.deepEqual(r.body, {compiles: true, printsNumber: true, programKey: programKey(compile(ORIGINAL).manifest), isNew: true, day: '2026-12-21'})
    assert.equal(api.store.submissions().length, 0, 'a check stores nothing')
    assert.equal(api.store.picture(sha256(ORIGINAL)), null)
    assert.equal((await api.submit(keypair(), ORIGINAL)).status, 200)
    r = await check(RGBA)
    assert.equal(r.body.compiles, true); assert.equal(r.body.isNew, false, 'already painted, even re-encoded'); assert.equal(r.body.firstDay, '2026-12-21')
    r = await check(repaint(ORIGINAL, 0, 13, 7))
    assert.equal(r.body.isNew, false, 'recolouring an unused pixel is not new')
    r = await check(EDITED)
    assert.equal(r.body.isNew, true, 'the one-pixel ÷4 edit is a new program')
    r = await check(repaint(ORIGINAL, 0, 0, 19))
    assert.equal(r.status, 200); assert.equal(r.body.compiles, false); assert.equal(r.body.isNew, false); assert.equal(r.body.programKey, null)
    assert.ok(r.body.error && r.body.code)
    r = await check(read('backend/tests/fixtures/piet-translucent.png'))
    assert.equal(r.body.compiles, false); assert.ok(r.body.error)
    assert.equal((await check(Buffer.alloc(0))).status, 400)
    assert.equal((await api.call('POST', '/api/rewards/check', {})).status, 400)
    assert.equal(api.store.submissions().length, 1, 'checks never add submissions')
  } finally { api.done() }
})

test('Today’s board: pool, painters, estimate, countdown and yesterday’s paid paintings', async () => {
  const clock = {now: new Date('2026-12-21T10:00:00Z')}
  const a = keypair(), b = keypair(), api = apiFor(clock)
  try {
    await api.submit(a, ORIGINAL); await api.submit(b, EDITED)
    clock.now = new Date('2026-12-22T09:30:00Z')
    api.store.addPayout({day: '2026-12-21', wallet: a.address, lamports: '25000000', signature: 'sigA', cluster: 'devnet', state: 'confirmed', at: '2026-12-22T00:10:00Z'})
    api.store.addPayout({day: '2026-12-21', wallet: b.address, lamports: '25000000', signature: 'sigB', cluster: 'devnet', state: 'sent', at: '2026-12-22T00:10:00Z'})
    await api.submit(keypair(), PUSH3)
    const t = (await api.call('GET', '/api/rewards/today')).body
    assert.equal(t.day, '2026-12-22'); assert.equal(t.now, '2026-12-22T09:30:00.000Z'); assert.equal(t.closesAt, '2026-12-23T00:00:00.000Z')
    assert.equal(t.poolLamports, 50_000_000n); assert.equal(t.painters, 1); assert.equal(t.eachIfPaidNowLamports, 50_000_000n)
    assert.equal(t.yesterday.day, '2026-12-21'); assert.equal(t.yesterday.painters, 2)
    assert.deepEqual(t.yesterday.paid, [{wallet: a.address, lamports: '25000000', signature: 'sigA', cluster: 'devnet', pngSha256: sha256(ORIGINAL)}], 'only confirmed payouts')
  } finally { api.done() }
})

test('Share card: JSON and 1200×630 SVG, only for submitted paintings', async () => {
  const clock = {now: new Date('2026-12-21T10:00:00Z')}
  const a = keypair(), api = apiFor(clock), sha = sha256(ORIGINAL)
  try {
    assert.equal((await api.call('GET', `/api/rewards/card/${sha}`)).status, 404)
    assert.equal((await api.call('GET', `/api/rewards/card/${sha}.svg`)).status, 404, 'no card before it is submitted')
    assert.equal((await api.call('GET', '/api/rewards/card/../../x.svg')).status, 404)
    await api.submit(a, ORIGINAL)
    let c = (await api.call('GET', `/api/rewards/card/${sha}`)).body
    assert.equal(c.day, '2026-12-21'); assert.equal(c.wallet, a.address); assert.equal(c.width, 16); assert.equal(c.payout, null)
    assert.deepEqual(c.sample, {input: '100', output: '20\n80'}, 'the 80/20 split in its output order'); assert.equal(c.image, undefined)
    api.store.addPayout({day: '2026-12-21', wallet: a.address, lamports: '50000000', signature: 'sigX', cluster: 'mainnet-beta', state: 'confirmed', at: '2026-12-22T00:10:00Z'})
    c = (await api.call('GET', `/api/rewards/card/${sha}`)).body
    assert.deepEqual(c.payout, {day: '2026-12-21', lamports: '50000000', signature: 'sigX', cluster: 'mainnet-beta'})
    const svg = await api.call('GET', `/api/rewards/card/${sha}.svg`)
    assert.equal(svg.status, 200); assert.match(svg.type, /^image\/svg\+xml/); assert.match(svg.headers['content-security-policy'], /default-src 'none'/)
    const text = svg.raw.toString()
    assert.match(text, /^<svg [^>]*width="1200" height="630"/)
    assert.ok(!/<script|href=/i.test(text), 'no scripts or links')
    assert.ok((text.match(/<rect /g) ?? []).length > 20, 'pixels drawn as rectangles')
    const used = new Set([...text.matchAll(/<rect x="\d+" y="\d+" width="\d+" height="\d+" fill="(#[0-9a-f]{6})"/g)].map(m => m[1]))
    assert.ok(used.size >= 5, 'the painting’s own colours')
    assert.match(text, />20</); assert.match(text, />80</); assert.match(text, /Paid 0\.05 SOL/)
  } finally { api.done() }
})
