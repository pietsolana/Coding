#!/usr/bin/env node
// End-to-end check of Daily Paint Pay on a private local validator:
// a real SPL token (a stand-in for the project token), painters who sign their
// submissions with their own keys through the website service over HTTP, and
// a real payout of local SOL. Nothing touches a public network.
//   bash backend/verify/local-validator.sh   (in another terminal, Linux/WSL)
//   node backend/verify/rewards-flow.mjs [--rpc http://127.0.0.1:18899]
import {createServer} from 'node:http'
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Rpc, keypair, buildTx, createAccountIx, b58decode, b58encode} from './solana.mjs'
import {handler, useRewards} from '../service/server.mjs'
import {rewardsApi} from '../rewards/api.mjs'
import {openStore} from '../rewards/store.mjs'
import {loadConfig, TOKEN_PROGRAM} from '../rewards/config.mjs'
import {payDay} from '../rewards/payout.mjs'
import {submitMessage, sha256, dayOf} from '../rewards/rules.mjs'
import {buildPaypool, createVaultIxs, payIx, withdrawIx, configureIx, setOwnerIx, readVault, faultOf} from '../rewards/paypool.mjs'
import {createRequire} from 'node:module'
import * as S from '../../dist/solana.js'

const {PNG} = createRequire(import.meta.url)('pngjs')
/** A tiny valid program that prints k: a run of k red codels, dark red (push), light magenta (write number). */
function tiny(k) {
  const w = k + 3, px = Array(w * 3).fill(0)
  for (let x = 0; x < k; x++) px[x] = 0xff0000
  px[k] = 0xc00000; px[w + k] = 0xc00000
  for (const x of [k - 1, k, k + 1]) px[2 * w + x] = 0xffc0ff
  const img = new PNG({width: w, height: 3})
  px.forEach((c, i) => { img.data[i * 4] = c >> 16; img.data[i * 4 + 1] = (c >> 8) & 255; img.data[i * 4 + 2] = c & 255; img.data[i * 4 + 3] = 255 })
  return PNG.sync.write(img)
}
/** Sends without preflight and returns the program fault (or null on success). */
async function attempt(signers, ixs) {
  const {value} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const tx = buildTx(signers, value.blockhash, ixs)
  await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', skipPreflight: true}])
  await rpc.waitFor([tx.signature])
  const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
  return got.meta.err ? faultOf(got.meta.err) ?? JSON.stringify(got.meta.err) : null
}

const RPC = process.argv.includes('--rpc') ? process.argv[process.argv.indexOf('--rpc') + 1] : 'http://127.0.0.1:18899'
const rpc = new Rpc(RPC)
const results = []
const ok = (cond, what, detail = '') => { results.push({pass: !!cond, what, detail}); console.log(`${cond ? '  ok  ' : '  FAIL'} ${what}${detail ? ' — ' + detail : ''}`) }
const read = p => readFileSync(new URL('../../' + p, import.meta.url))
const balance = async a => BigInt((await rpc.call('getBalance', [a, {commitment: 'confirmed'}])).value)
async function send(signers, ixs) {
  const {value} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const tx = buildTx(signers, value.blockhash, ixs)
  await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', preflightCommitment: 'confirmed'}])
  await rpc.waitFor([tx.signature])
  const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
  if (got.meta.err) throw new Error('transaction failed: ' + JSON.stringify(got.meta.err))
  return tx.signature
}
async function airdrop(address, lamports) { const sig = await rpc.call('requestAirdrop', [address, lamports]); await rpc.waitFor([sig]) }

// SPL Token instructions, by hand (no dependencies).
const tok = (accounts, data) => ({programId: TOKEN_PROGRAM, accounts, data: Buffer.from(data)})
const initMint = (mint, authority, decimals) => tok([{address: mint, writable: true}], [20, decimals, ...b58decode(authority), 0])
const initAccount = (account, mint, owner) => tok([{address: account, writable: true}, {address: mint}], [18, ...b58decode(owner)])
const mintTo = (mint, dest, authority, amount) => { const d = Buffer.alloc(9); d[0] = 7; d.writeBigUInt64LE(amount, 1); return tok([{address: mint, writable: true}, {address: dest, writable: true}, {address: authority, signer: true}], d) }

const genesis = await rpc.call('getGenesisHash')
if (['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'].includes(genesis)) {
  console.error(`Refusing: ${RPC} is a public network. This check runs on a private local validator only.`); process.exit(2)
}
console.log(`Local validator ${RPC} (genesis ${genesis})`)

const owner = keypair(), payoutWallet = keypair()
await airdrop(owner.address, 10e9)
await airdrop(payoutWallet.address, 1e9)

console.log('== A stand-in project token: supply 1,000,000,000 raw units, so 0.3% = 3,000,000')
const mint = keypair()
const rentMint = await rpc.call('getMinimumBalanceForRentExemption', [82]), rentAcct = await rpc.call('getMinimumBalanceForRentExemption', [165])
await send([owner, mint], [createAccountIx(owner.address, mint.address, rentMint, 82, TOKEN_PROGRAM), initMint(mint.address, owner.address, 6)])
const painters = {exactly: keypair(), whale: keypair(), justUnder: keypair(), copycat: keypair()}
const holdings = {exactly: 3_000_000n, whale: 50_000_000n, justUnder: 2_999_999n, copycat: 5_000_000n}
let minted = 0n
for (const [name, k] of Object.entries(painters)) {
  await airdrop(k.address, 2_000_000) // painters already hold a little SOL for fees
  const acct = keypair()
  await send([owner, acct], [createAccountIx(owner.address, acct.address, rentAcct, 165, TOKEN_PROGRAM), initAccount(acct.address, mint.address, k.address), mintTo(mint.address, acct.address, owner.address, holdings[name])])
  minted += holdings[name]
}
const treasury = keypair()
await send([owner, treasury], [createAccountIx(owner.address, treasury.address, rentAcct, 165, TOKEN_PROGRAM), initAccount(treasury.address, mint.address, owner.address), mintTo(mint.address, treasury.address, owner.address, 1_000_000_000n - minted)])
const supply = BigInt((await rpc.call('getTokenSupply', [mint.address, {commitment: 'confirmed'}])).value.amount)
ok(supply === 1_000_000_000n, `Token ${mint.address} supply ${supply}`)

console.log('== Painters submit through the website service (HTTP), each signing with their own key')
const dataDir = mkdtempSync(join(tmpdir(), 'piet-rewards-flow-'))
const config = loadConfig(undefined, {rpc: RPC, dataDir, dailyPoolLamports: '50000000', tokenMint: mint.address, minHoldBps: 30})
const store = openStore(dataDir)
// Submissions are dated yesterday so that day can be paid out now.
const yesterday = () => new Date(Date.now() - 86400000)
const day = dayOf(yesterday())
useRewards(rewardsApi({config, store, rpc, now: yesterday}))
const server = await new Promise(r => { const s = createServer(handler).listen(0, '127.0.0.1', () => r(s)) })
const base = `http://127.0.0.1:${server.address().port}`
const submit = async (k, png) => {
  const signature = b58encode(k.sign(Buffer.from(submitMessage({wallet: k.address, day, pngSha256: sha256(png)}))))
  const r = await fetch(base + '/api/rewards/submit', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({wallet: k.address, png: png.toString('base64'), signature})})
  return {status: r.status, body: await r.json()}
}
try {
  const art = {exactly: read('dist/art/piet.png'), whale: read('tests/fixtures/piet-edited.png'), justUnder: read('backend/tests/fixtures/piet-push3.png')}
  for (const [name, png] of Object.entries(art)) {
    const r = await submit(painters[name], png)
    ok(r.status === 200, `${name}: painting accepted (${r.body.actions?.join(', ') ?? r.body.error})`)
  }
  const copy = await submit(painters.copycat, read('backend/tests/fixtures/piet-rgba.png'))
  ok(copy.status === 409 && copy.body.code === 'not-new', 'copycat: a re-encoded copy of the logo is refused as not new')
  const today = await (await fetch(base + '/api/rewards/today')).json()
  ok(today.painters === 3 && today.token.mint === mint.address, `Today: ${today.painters} painters, pool ${today.poolLamports} lamports`)
  const status = await (await fetch(base + '/api/rewards/wallet/' + painters.justUnder.address)).json()
  ok(status.token.ok === false && status.token.held === '2999999', 'A wallet below 0.3% sees that it does not qualify yet')

  console.log('== Payout for the closed day: equal split among wallets holding ≥ 0.3%')
  const before = Object.fromEntries(await Promise.all(Object.entries(painters).map(async ([n, k]) => [n, await balance(k.address)])))
  const r = await payDay({config, store, rpc, payer: payoutWallet, day})
  ok(r.cluster === 'local' && r.sent.length === 1 && r.sent[0].ok, `One transaction paid the day: ${r.sent[0]?.signature}`)
  const after = Object.fromEntries(await Promise.all(Object.entries(painters).map(async ([n, k]) => [n, await balance(k.address)])))
  ok(after.exactly - before.exactly === 25_000_000n, 'exactly 0.3%: paid 0.025 SOL')
  ok(after.whale - before.whale === 25_000_000n, '5%: paid the same 0.025 SOL (equal split, not by holdings)')
  ok(after.justUnder === before.justUnder, 'just under 0.3%: not paid')
  ok(after.copycat === before.copycat, 'copycat: not paid')
  const tx = await rpc.call('getTransaction', [r.sent[0].signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
  ok(tx && !tx.meta.err, `Transaction read back from the chain at slot ${tx?.slot}`)

  const again = await payDay({config, store, rpc, payer: payoutWallet, day})
  ok(again.sent.length === 0 && await balance(painters.exactly.address) === after.exactly, 'Running the payout again sends nothing')

  const wall = await (await fetch(base + '/api/rewards/paid')).json()
  ok(wall.payouts === 2 && wall.totalLamports === '50000000' && wall.recent.every(p => p.signature === r.sent[0].signature && p.pngSha256), 'The public paid wall lists both payouts with their transaction and picture')
  const pic = await fetch(base + '/api/rewards/picture/' + wall.recent[0].pngSha256 + '.png')
  ok(pic.status === 200 && pic.headers.get('content-type') === 'image/png', 'Each paid painting is served for the wall')

  console.log('== On-chain daily cap: payouts from a program-owned vault')
  const {so: paySo, buildInfo: payBuild} = await buildPaypool({timeoutMs: 600000})
  const deployer = {name: 'Test wallet', address: owner.address, async signTransaction(wire) {
    const t = S.parseTransaction(wire); t.signatures[t.signers.indexOf(owner.address)] = new Uint8Array(owner.sign(Buffer.from(t.message))); return S.serialize(t.signatures, t.message)
  }}
  const dep = await S.deployProgram({rpc: new S.Rpc(RPC), wallet: deployer, chain: 'solana:localnet', so: paySo})
  const cmp = await S.compareProgram(new S.Rpc(RPC), dep.program, paySo)
  ok(cmp.status === 'match', `Vault program ${dep.program} deployed and matches the pinned build (${paySo.length} bytes, sha256 ${payBuild.executableSha256.slice(0, 16)}…)`)
  const operator = keypair(), stranger = keypair(), vault = keypair()
  await airdrop(operator.address, 50_000_000); await airdrop(stranger.address, 50_000_000)
  const vaultRent = await rpc.call('getMinimumBalanceForRentExemption', [96])
  await send([owner, vault], createVaultIxs({payer: owner.address, vault: vault.address, program: dep.program, owner: owner.address, operator: operator.address, cap: 30_000_000n, rentLamports: vaultRent}))
  await send([owner], [{programId: '11111111111111111111111111111111', accounts: [{address: owner.address, signer: true, writable: true}, {address: vault.address, writable: true}], data: (() => { const d = Buffer.alloc(12); d.writeUInt32LE(2); d.writeBigUInt64LE(200_000_000n, 4); return d })()}])
  let v = await readVault(rpc, vault.address)
  ok(v.owner === owner.address && v.operator === operator.address && v.cap === 30_000_000n, 'Vault created and initialised in one transaction: owner, operator, cap 0.03 SOL/day')
  const takeover = createVaultIxs({payer: stranger.address, vault: vault.address, program: dep.program, owner: stranger.address, operator: stranger.address, cap: 1n, rentLamports: 0})[1]
  ok(await attempt([stranger], [{...takeover, accounts: [{address: vault.address, writable: true}]}]) === 'Unauthorised', 'Initialising a vault without its own signature is refused')
  ok(await attempt([owner, vault], [takeover]) === 'AlreadyInitialised', 'Re-initialising the vault to take it over is refused')

  // A second closed day, paid through the vault.
  const twoDaysAgo = () => new Date(Date.now() - 2 * 86400000)
  const day2 = dayOf(twoDaysAgo())
  useRewards(rewardsApi({config, store, rpc, now: twoDaysAgo}))
  for (const [name, k] of [['exactly', 7], ['whale', 8]]) {
    const png = tiny(k), signature = b58encode(painters[name].sign(Buffer.from(submitMessage({wallet: painters[name].address, day: day2, pngSha256: sha256(png)}))))
    const r = await fetch(base + '/api/rewards/submit', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({wallet: painters[name].address, png: png.toString('base64'), signature})})
    if (r.status !== 200) throw new Error('submit failed: ' + (await r.json()).error)
  }
  const vaultConfig = loadConfig(undefined, {rpc: RPC, dataDir, dailyPoolLamports: '50000000', tokenMint: mint.address, minHoldBps: 30, payProgram: dep.program, payVault: vault.address})
  let refused = null
  try { await payDay({config: vaultConfig, store, rpc, payer: operator, day: day2}) } catch (e) { refused = e.message }
  ok(/over today's remaining cap/.test(refused ?? ''), 'A day worth 0.05 SOL is refused before sending: over the 0.03 SOL daily cap')
  await send([owner], [configureIx({program: dep.program, vault: vault.address, owner: owner.address, operator: operator.address, cap: 60_000_000n})])
  ok((await readVault(rpc, vault.address)).cap === 60_000_000n, 'The owner raises the cap to 0.06 SOL/day')
  const b2 = {exactly: await balance(painters.exactly.address), whale: await balance(painters.whale.address), vault: await balance(vault.address), op: await balance(operator.address)}
  const r2 = await payDay({config: vaultConfig, store, rpc, payer: operator, day: day2})
  const a2 = {exactly: await balance(painters.exactly.address), whale: await balance(painters.whale.address), vault: await balance(vault.address), op: await balance(operator.address)}
  ok(r2.sent.length === 1 && r2.sent[0].ok && a2.exactly - b2.exactly === 25_000_000n && a2.whale - b2.whale === 25_000_000n, `Day ${day2} paid from the vault: 0.025 SOL each (${r2.sent[0]?.signature.slice(0, 16)}…)`)
  ok(b2.vault - a2.vault === 50_000_000n && b2.op - a2.op === 5000n, 'The vault paid the 0.05 SOL; the operator key paid only the 5,000-lamport fee')
  v = await readVault(rpc, vault.address)
  ok(v.spent === 50_000_000n, `The program recorded 0.05 SOL spent today (day ${v.day})`)
  ok(await attempt([operator], [payIx({program: dep.program, vault: vault.address, operator: operator.address, payouts: [{wallet: stranger.address, lamports: 10_000_001n}]})]) === 'OverDailyCap', 'Operator key trying to pay out 0.010000001 SOL more today: OverDailyCap')
  ok(await attempt([stranger], [payIx({program: dep.program, vault: vault.address, operator: stranger.address, payouts: [{wallet: stranger.address, lamports: 1n}]})]) === 'Unauthorised', 'Any other key trying to pay: Unauthorised')
  ok(await attempt([operator], [withdrawIx({program: dep.program, vault: vault.address, owner: operator.address, destination: operator.address, lamports: 1n})]) === 'Unauthorised', 'Operator key trying to withdraw: Unauthorised')
  ok(await attempt([operator], [configureIx({program: dep.program, vault: vault.address, owner: operator.address, operator: operator.address, cap: 10n ** 18n})]) === 'Unauthorised', 'Operator key trying to raise its own cap: Unauthorised')
  ok(await attempt([operator], [payIx({program: dep.program, vault: vault.address, operator: operator.address, payouts: [{wallet: stranger.address, lamports: 10_000_000n}]})]) === null && (await readVault(rpc, vault.address)).spent === 60_000_000n, 'Paying exactly up to the cap is allowed (0.06 SOL spent today)')
  const ownerBefore = await balance(owner.address)
  ok(await attempt([owner], [withdrawIx({program: dep.program, vault: vault.address, owner: owner.address, destination: owner.address, lamports: 100_000_000n})]) === null && await balance(owner.address) - ownerBefore === 100_000_000n - 5000n, 'The owner withdraws 0.1 SOL (owner is not limited by the cap)')
  const heir = keypair()
  await airdrop(heir.address, 10_000_000)
  ok(await attempt([operator], [setOwnerIx({program: dep.program, vault: vault.address, owner: operator.address, newOwner: operator.address})]) === 'Unauthorised', 'Operator key trying to make itself owner: Unauthorised')
  ok(await attempt([owner], [setOwnerIx({program: dep.program, vault: vault.address, owner: owner.address, newOwner: '11111111111111111111111111111111'})]) === 'ZeroKey', 'Handing the vault to an all-zero key is refused')
  ok(await attempt([owner], [setOwnerIx({program: dep.program, vault: vault.address, owner: owner.address, newOwner: heir.address})]) === null && (await readVault(rpc, vault.address)).owner === heir.address, 'The owner hands the vault to a new owner key')
  ok(await attempt([owner], [withdrawIx({program: dep.program, vault: vault.address, owner: owner.address, destination: owner.address, lamports: 1n})]) === 'Unauthorised', 'The old owner can no longer withdraw')
  const left = await balance(vault.address)
  ok(await attempt([heir], [withdrawIx({program: dep.program, vault: vault.address, owner: heir.address, destination: heir.address, lamports: left})]) === 'InsufficientFunds', 'Withdrawing below the rent reserve is refused')

  const out = new URL('../artifacts/rewards/', import.meta.url)
  mkdirSync(out, {recursive: true})
  writeFileSync(new URL('local-rewards-results.json', out), JSON.stringify({
    network: 'local', genesis, rpc: RPC, day, tokenMint: mint.address, supply: supply.toString(), minHoldBps: 30,
    poolLamports: '50000000', payoutSignature: r.sent[0].signature, slot: tx.slot,
    vault: {program: dep.program, executableSha256: payBuild.executableSha256, executableBytes: paySo.length, vault: vault.address, owner: owner.address, operator: operator.address, day: day2, payoutSignature: r2.sent[0].signature},
    painters: Object.fromEntries(Object.entries(painters).map(([n, k]) => [n, {wallet: k.address, held: holdings[n].toString(), paidLamports: (after[n] - before[n]).toString()}])),
    checks: results,
  }, null, 2) + '\n')
} finally {
  server.close(); rmSync(dataDir, {recursive: true, force: true})
}
const failed = results.filter(r => !r.pass).length
console.log(`\n${results.length - failed} of ${results.length} Daily Paint Pay checks passed. Local validator only; nothing was sent to a public network.`)
if (failed) process.exitCode = 1
