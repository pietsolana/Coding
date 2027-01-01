#!/usr/bin/env node
// "Pictures that earn": share-vault verification on a private local validator
// (Linux/WSL only).   node backend/verify/shares-flow.mjs
//
// Compiles the logo (÷5: share 0 gets 20%, share 1 gets 80%) and a
// deliberately non-conserving picture into share-vault programs, builds them
// with the pinned toolchain, loads them into a throwaway solana-test-validator
// and moves real (local) lamports: mint 2 share tokens, pay in, distribute,
// sell a share to a new wallet, pay in again and check that the new holder is
// paid. Then every attack we know of is tried and must move nothing.
// Ports 48899/49900/48000/48100-48400 (Agent E's range). Keys live in memory.
import {spawn, spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {compileShares, vaultSize} from '../shares/compile.mjs'
import {linePicture, toPng} from '../tests/helpers.mjs'
import {Rpc, keypair, buildTx, createAccountIx, transferIx, sendAndFetch, localProgramAddress, b58decode} from './solana.mjs'
import {
  TOKEN_PROGRAM, TOKEN_2022_PROGRAM, MINT_LEN, TOKEN_ACCOUNT_LEN, faultOf, shareMintIxs, tokenAccountIxs, transferShareIx,
  createVaultIx, initIx, distributeIx, calculateIx, readVault, readTokenAccount, readDistributeReturn, findShareHolder,
  distributeForVault, initMintIx, mintToIx, removeMintAuthorityIx,
} from '../shares/client.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ART = join(ROOT, 'backend/artifacts/shares')
const PORTS = {rpc: 48899, faucet: 49900, gossip: 48000, dyn: '48100-48400'}
const LEDGER = '/tmp/agentE-shares-ledger'
const sha = b => createHash('sha256').update(b).digest('hex')
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'
const log = (...a) => console.log(...a)
const failures = []
let passed = 0
const check = (ok, what) => { if (!ok) { failures.push(what); log('  FAIL ' + what) } else { passed++; log('  ok   ' + what) } return ok }

const work = mkdtempSync(join(tmpdir(), 'piet-shares-'))
const PROGRAMS = [
  {name: 'original', png: readFileSync(join(ROOT, 'dist/art/piet.png')), builds: 2},
  // Pixel 40 (8,2) edited light magenta -> magenta: the rule becomes ÷4 (25/75). No file name or hash selects it.
  {name: 'edited', png: readFileSync(join(ROOT, 'tests/fixtures/piet-edited.png')), builds: 1},
  // Read, Duplicate, Write, Write: both outputs equal the amount, so the sum is 2× the amount.
  {name: 'not-conserving', png: toPng(linePicture([14, 12, 16, 16])), builds: 1},
]

log('== Compile the pictures into share-vault programs and build them (pinned toolchain)')
rmSync(ART, {recursive: true, force: true})
for (const p of PROGRAMS) {
  const result = compileShares(p.png)
  check(result.manifest.shares === 2 && result.manifest.vaultBytes === vaultSize(2), `${p.name}: compiled from the pixels into ${result.manifest.shares} shares (vault ${result.manifest.vaultBytes} bytes)`)
  const out = join(ART, p.name)
  for (const [f, text] of Object.entries(result.crate)) { mkdirSync(dirname(join(out, 'program', f)), {recursive: true}); writeFileSync(join(out, 'program', f), text) }
  writeFileSync(join(out, 'manifest.json'), json(result.manifest))
  writeFileSync(join(out, 'instructions.txt'), result.listing)
  const sos = Array.from({length: p.builds}, (_, k) => {
    const dir = join(work, p.name + k)
    const r = spawnSync('bash', [join(ROOT, 'backend/scripts/build-sbf.sh'), join(out, 'program'), dir], {encoding: 'utf8'})
    if (r.status) throw new Error(r.stderr)
    if (k === 0) writeFileSync(join(out, 'build-info.json'), readFileSync(join(dir, 'build-info.json')))
    return readFileSync(join(dir, 'piet_program.so'))
  })
  writeFileSync(join(out, 'piet_program.so'), sos[0])
  if (p.builds > 1) check(sos[0].equals(sos[1]), `${p.name}: two clean builds are byte-identical (${sha(sos[0]).slice(0, 16)}…, ${sos[0].length} bytes)`)
  p.so = join(out, 'piet_program.so')
  p.exeSha = sha(sos[0])
  p.address = localProgramAddress('shares:' + p.exeSha)
}
const logo = PROGRAMS[0], edited = PROGRAMS[1], nc = PROGRAMS[2]

// Keys (in memory only).
const payer = keypair(), creator = keypair(), community = keypair(), buyer = keypair(), attacker = keypair()
const mints = [keypair(), keypair()], accts = [keypair(), keypair()]

// Counterfeits, loaded at genesis because no real program would write them:
// byte-for-byte copies of a genuine share-0 token account (right mint, amount
// 1, initialised) held by the attacker, but owned by Token-2022 or by a
// made-up program. And a perfect-looking share mint owned by a made-up program.
const fakeProgram = keypair().address
const tokenBytes = (mint, owner, amount = 1n) => {
  const d = Buffer.alloc(TOKEN_ACCOUNT_LEN)
  b58decode(mint).copy(d, 0); b58decode(owner).copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1
  return d
}
const mintBytes = () => { const d = Buffer.alloc(MINT_LEN); d.writeBigUInt64LE(1n, 36); d[45] = 1; return d }
const counterfeit = {
  token2022: {key: keypair().address, owner: TOKEN_2022_PROGRAM, data: tokenBytes(mints[0].address, attacker.address)},
  fakeProgram: {key: keypair().address, owner: fakeProgram, data: tokenBytes(mints[0].address, attacker.address)},
  fakeMint: {key: keypair().address, owner: fakeProgram, data: mintBytes()},
}
const accountArgs = []
for (const [name, c] of Object.entries(counterfeit)) {
  const file = join(work, name + '.json')
  writeFileSync(file, JSON.stringify({pubkey: c.key, account: {lamports: 10_000_000, data: [c.data.toString('base64'), 'base64'], owner: c.owner, executable: false, rentEpoch: 0, space: c.data.length}}))
  accountArgs.push('--account', c.key, file)
}

rmSync(LEDGER, {recursive: true, force: true})
const args = ['--ledger', LEDGER, '--reset', '--quiet', '--bind-address', '127.0.0.1', '--rpc-port', String(PORTS.rpc),
  '--faucet-port', String(PORTS.faucet), '--gossip-port', String(PORTS.gossip), '--dynamic-port-range', PORTS.dyn, ...accountArgs]
for (const p of PROGRAMS) args.push('--bpf-program', p.address, p.so)
const validator = spawn(join(process.env.HOME, '.local/share/solana/install/active_release/bin/solana-test-validator'), args, {stdio: 'ignore'})
const rpc = new Rpc(`http://127.0.0.1:${PORTS.rpc}`)
const report = {
  network: 'local solana-test-validator (private, throwaway ledger); nothing was sent to any public network',
  programs: PROGRAMS.map(p => ({name: p.name, address: p.address, executableSha256: p.exeSha})),
  wallets: {creator: creator.address, community: community.address, buyer: buyer.address, attacker: attacker.address},
  shareMints: mints.map(m => m.address), steps: [],
}

try {
  for (let i = 0; ; i++) {
    try { if ((await rpc.call('getHealth')) === 'ok') break } catch {}
    if (validator.exitCode !== null || i > 240) throw new Error('validator did not start')
    await new Promise(r => setTimeout(r, 500))
  }
  const genesis = await rpc.call('getGenesisHash')
  if (['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'].includes(genesis)) throw new Error('refusing: public network')
  await rpc.waitFor([await rpc.call('requestAirdrop', [payer.address, 100_000_000_000, {commitment: 'confirmed'}])])
  const rent = n => rpc.call('getMinimumBalanceForRentExemption', [n]).then(BigInt)
  const rentMin = await rent(0), rentMint = await rent(MINT_LEN), rentAcct = await rent(TOKEN_ACCOUNT_LEN), rentVault = await rent(vaultSize(2))
  const bh = async () => (await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])).value.blockhash
  let nonce = 0
  const unique = () => { const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(++nonce), 1); return {programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: d} }
  const send = async (label, signers, ixs) => {
    const tx = buildTx(signers, await bh(), [unique(), ...ixs])
    const t = await sendAndFetch(rpc, tx.wire, tx.signature)
    const keys = t.transaction.message.accountKeys
    const delta = Object.fromEntries(keys.map((k, i) => [k, BigInt(t.meta.postBalances[i]) - BigInt(t.meta.preBalances[i])]))
    const ret = t.meta.returnData ? Buffer.from(t.meta.returnData.data[0], 'base64') : null
    report.steps.push({label, signature: tx.signature, slot: t.slot, err: t.meta.err, fault: faultOf(t.meta.err), fee: t.meta.fee, computeUnits: t.meta.computeUnitsConsumed,
      delta: Object.fromEntries(Object.entries(delta).filter(([, v]) => v !== 0n)), returnDataHex: ret?.toString('hex') ?? null})
    return {t, delta, ret, err: t.meta.err, fault: faultOf(t.meta.err), d: a => delta[a] ?? 0n}
  }
  const account = async a => (await rpc.call('getAccountInfo', [a, {encoding: 'base64', commitment: 'confirmed'}])).value
  const balance = async a => BigInt((await rpc.call('getBalance', [a, {commitment: 'confirmed'}])).value)
  const vaultState = async v => readVault((await account(v)).data)
  const deposit = (v, n) => send(`pay ${n} lamports into vault`, [payer], [transferIx(payer.address, v, n)])
  // Every rejected attempt: the expected fault, and not one lamport moved anywhere except the fee.
  const refused = async (label, r, fault, vault) => {
    const moved = Object.entries(r.delta).filter(([k, v]) => k !== payer.address && v !== 0n)
    return check(r.fault === fault && moved.length === 0 && (!vault || r.d(vault) === 0n), `${label}: refused (${r.fault ?? JSON.stringify(r.err)}), nothing moved`)
  }

  log('\n== Wallets and the two share tokens (supply 1, 0 decimals, mint authority removed)')
  await send('fund wallets', [payer], [creator, community, buyer, attacker].map(k => transferIx(payer.address, k.address, 2_000_000_000n)))
  const holders0 = [community, creator] // share 0 = 20% (community), share 1 = 80% (creator)
  for (let i = 0; i < 2; i++) {
    const r = await send(`mint share ${i}`, [payer, mints[i], accts[i], creator], shareMintIxs({payer: payer.address, creator: creator.address, mint: mints[i].address, tokenAccount: accts[i].address, holder: holders0[i].address, rentMint, rentAccount: rentAcct}))
    const m = Buffer.from((await account(mints[i].address)).data[0], 'base64')
    const t = readTokenAccount((await account(accts[i].address)).data)
    check(r.err === null && m.readUInt32LE(0) === 0 && m.readBigUInt64LE(36) === 1n && m[44] === 0 && m.readUInt32LE(46) === 0 && t.owner === holders0[i].address && t.amount === 1n,
      `share ${i}: mint ${mints[i].address.slice(0, 8)}… supply 1, decimals 0, no mint/freeze authority; held by ${i ? 'creator' : 'community'}`)
  }

  log('\n== Create the vault from the logo program and record the share mints')
  const vault = keypair()
  const cv = await send('create + init vault', [payer, vault], [createVaultIx({payer: payer.address, vault: vault.address, programId: logo.address, shares: 2, rent: rentVault}), initIx(logo.address, vault.address, mints.map(m => m.address))])
  let st = await vaultState(vault.address)
  check(cv.err === null && st && st.shares === 2 && st.list[0].mint === mints[0].address && st.list[1].mint === mints[1].address && await balance(vault.address) === rentVault,
    `vault ${vault.address.slice(0, 8)}… owned by the program, ${vaultSize(2)} bytes, records both mints, holds only its rent (${rentVault})`)
  const reinit = await send('re-init vault', [payer, vault], [initIx(logo.address, vault.address, [mints[1].address, mints[0].address])])
  await refused('initialising the vault a second time (to swap the mints)', reinit, 'AlreadyInitialized', vault.address)

  log('\n== Pay in and distribute 80/20 to the current holders')
  const shareAccts = [{tokenAccount: accts[0].address, holder: community.address}, {tokenAccount: accts[1].address, holder: creator.address}]
  for (const amount of [1_000_000_101n, 101n, 7n]) {
    await deposit(vault.address, amount)
    const r = await send(`distribute ${amount}`, [payer], [distributeIx(logo.address, vault.address, shareAccts)])
    const c = amount / 5n, k = amount - c, rd = r.ret && readDistributeReturn(r.ret, 2)
    check(r.err === null && r.d(vault.address) === -amount && r.d(community.address) === c && r.d(creator.address) === k && rd?.amount === amount && rd.paid[0] === c && rd.paid[1] === k,
      `${amount} lamports -> share 0 holder (community) +${c}, share 1 holder (creator) +${k}, vault -${amount} (${r.t.meta.computeUnitsConsumed} CU)`)
  }
  check(await balance(vault.address) === rentVault, 'vault is back to exactly its rent-exempt minimum')
  const none = await send('distribute with nothing new', [payer], [distributeIx(logo.address, vault.address, shareAccts)])
  await refused('a repeat distribution with no new lamports', none, 'NothingToDistribute', vault.address)

  log('\n== The creator sells share 1 (80%) to a new wallet')
  const buyerAcct = keypair()
  const sale = await send('transfer share 1 to buyer', [payer, buyerAcct, creator], [...tokenAccountIxs({payer: payer.address, account: buyerAcct.address, mint: mints[1].address, owner: buyer.address, rent: rentAcct}), transferShareIx(accts[1].address, buyerAcct.address, creator.address)])
  const found = await findShareHolder(rpc, mints[1].address)
  check(sale.err === null && found?.holder === buyer.address && found.tokenAccount === buyerAcct.address && readTokenAccount((await account(accts[1].address)).data).amount === 0n,
    `share 1 token moved: the client now finds holder ${buyer.address.slice(0, 8)}… (buyer); creator's token account holds 0`)
  await deposit(vault.address, 1_000_000_000n)
  const built = await distributeForVault(rpc, logo.address, vault.address)
  const paid = await send('distribute after sale (built from on-chain holders)', [payer], [built.ix])
  check(paid.err === null && paid.d(buyer.address) === 800_000_000n && paid.d(community.address) === 200_000_000n && paid.d(creator.address) === 0n && paid.d(vault.address) === -1_000_000_000n,
    'after the sale the 80% stream follows the token: buyer +800000000, community +200000000, creator +0')

  log('\n== Attacks (each must be refused and move nothing)')
  await deposit(vault.address, 5_000n)
  const buyerShare = {tokenAccount: buyerAcct.address, holder: buyer.address}, communityShare = shareAccts[0]
  const dist = (shares, opts) => distributeIx(logo.address, vault.address, shares, opts)
  await refused('old holder claims with the token account they emptied (amount 0)', await send('stale token account', [payer], [dist([communityShare, {tokenAccount: accts[1].address, holder: creator.address}])]), 'NotHolder', vault.address)
  await refused('right token account, wrong wallet (creator instead of buyer)', await send('wrong holder wallet', [payer], [dist([communityShare, {tokenAccount: buyerAcct.address, holder: creator.address}])]), 'WrongHolder', vault.address)
  // Attacker's own single-unit token, same shape as a share, different mint.
  const evilMint = keypair(), evilAcct = keypair()
  await send('attacker mints a look-alike share', [payer, evilMint, evilAcct, attacker], shareMintIxs({payer: payer.address, creator: attacker.address, mint: evilMint.address, tokenAccount: evilAcct.address, rentMint, rentAccount: rentAcct}))
  await refused('wrong mint: attacker\'s own supply-1 token in place of share 1', await send('wrong mint', [payer], [dist([communityShare, {tokenAccount: evilAcct.address, holder: attacker.address}])]), 'WrongMint', vault.address)
  check(readTokenAccount((await account(counterfeit.token2022.key)).data).mint === mints[0].address, 'counterfeit token accounts carry the real share-0 mint, amount 1, owner attacker')
  await refused('fake token program: a byte-perfect share-0 account owned by Token-2022', await send('counterfeit (Token-2022 owner)', [payer], [dist([{tokenAccount: counterfeit.token2022.key, holder: attacker.address}, buyerShare])]), 'WrongTokenProgram', vault.address)
  await refused('fake token program: a byte-perfect share-0 account owned by a made-up program', await send('counterfeit (fake program owner)', [payer], [dist([{tokenAccount: counterfeit.fakeProgram.key, holder: attacker.address}, buyerShare])]), 'WrongTokenProgram', vault.address)
  await refused('a share mint passed where its token account belongs', await send('mint as token account', [payer], [dist([{tokenAccount: mints[0].address, holder: community.address}, buyerShare])]), 'NotHolder', vault.address)
  await refused('duplicate accounts: the same token account for both shares', await send('duplicate token account', [payer], [dist([communityShare, communityShare])]), 'InvalidAccounts', vault.address)
  await refused('duplicate accounts: the vault itself as a holder wallet', await send('vault as holder', [payer], [dist([communityShare, {tokenAccount: buyerAcct.address, holder: vault.address}])]), 'InvalidAccounts', vault.address)
  await refused('duplicate accounts: a token account repeated as a holder wallet', await send('token account as holder', [payer], [dist([communityShare, {tokenAccount: buyerAcct.address, holder: accts[0].address}])]), 'InvalidAccounts', vault.address)
  await refused('read-only holder wallets', await send('read-only holders', [payer], [dist([communityShare, buyerShare], {holderWritable: false})]), 'InvalidAccounts', vault.address)
  await refused('a missing share', await send('missing share accounts', [payer], [{...dist([communityShare, buyerShare]), accounts: dist([communityShare, buyerShare]).accounts.slice(0, 3)}]), 'InvalidAccounts', vault.address)
  await refused('shares in the wrong order', await send('swapped shares', [payer], [dist([buyerShare, communityShare])]), 'WrongMint', vault.address)
  await refused('a skip mask naming a share that does not exist', await send('bad skip mask', [payer], [{programId: logo.address, accounts: dist([communityShare, buyerShare]).accounts, data: Buffer.from([1, 4, 0])}]), 'InvalidSkip', vault.address)
  await refused('a vault the program does not own', await send('system-owned vault', [payer], [distributeIx(logo.address, attacker.address, [communityShare, buyerShare])]), 'InvalidVault')
  const blank = keypair()
  await send('create a vault but never init it', [payer, blank], [createVaultIx({payer: payer.address, vault: blank.address, programId: logo.address, shares: 2, rent: rentVault + 1000n})])
  await refused('an uninitialised vault', await send('distribute uninitialised vault', [payer], [distributeIx(logo.address, blank.address, [communityShare, buyerShare])]), 'InvalidVault', blank.address)
  const ok = await send('distribute after all attacks', [payer], [dist([communityShare, buyerShare])])
  check(ok.err === null && ok.d(vault.address) === -5_000n && ok.d(community.address) === 1_000n && ok.d(buyer.address) === 4_000n, 'after every attack the 5000 lamports are still there and split 1000/4000 to the real holders')

  log('\n== Init attacks (bad share tokens are refused before any vault exists)')
  const tryInit = async (label, mintList, fault, extraSigners = [], extraIxs = []) => {
    const v = keypair()
    const r = await send(label, [payer, v, ...extraSigners], [...extraIxs, createVaultIx({payer: payer.address, vault: v.address, programId: logo.address, shares: 2, rent: rentVault}), initIx(logo.address, v.address, mintList)])
    return refused(label, r, fault)
  }
  const mkMint = async (label, ixsFor) => { const m = keypair(), a = keypair(); await send(label, [payer, m, a, attacker], ixsFor(m.address, a.address)); return m.address }
  const base = (m, a) => [createAccountIx(payer.address, m, rentMint, MINT_LEN, TOKEN_PROGRAM), initMintIx(m, attacker.address), ...tokenAccountIxs({payer: payer.address, account: a, mint: m, owner: attacker.address, rent: rentAcct})]
  const withAuthority = await mkMint('mint keeping its authority', (m, a) => [...base(m, a), mintToIx(m, a, attacker.address, 1n)])
  const supply2 = await mkMint('mint with supply 2', (m, a) => [...base(m, a), mintToIx(m, a, attacker.address, 2n), removeMintAuthorityIx(m, attacker.address)])
  const withFreeze = await mkMint('mint with a freeze authority', (m, a) => [createAccountIx(payer.address, m, rentMint, MINT_LEN, TOKEN_PROGRAM),
    {programId: TOKEN_PROGRAM, accounts: [{address: m, writable: true}], data: Buffer.from([20, 0, ...b58decode(attacker.address), 1, ...b58decode(attacker.address)])},
    ...tokenAccountIxs({payer: payer.address, account: a, mint: m, owner: attacker.address, rent: rentAcct}), mintToIx(m, a, attacker.address, 1n), removeMintAuthorityIx(m, attacker.address)])
  const fresh = [keypair(), keypair()]
  for (let i = 0; i < 2; i++) await send(`mint fresh share ${i}`, [payer, fresh[i], accts[i] = keypair(), creator], shareMintIxs({payer: payer.address, creator: creator.address, mint: fresh[i].address, tokenAccount: accts[i].address, rentMint, rentAccount: rentAcct}))
  await tryInit('a mint that still has a mint authority (could print a second share)', [withAuthority, fresh[1].address], 'InvalidShareMint')
  await tryInit('a mint with supply 2', [supply2, fresh[1].address], 'InvalidShareMint')
  await tryInit('a mint with a freeze authority (could freeze the holder)', [withFreeze, fresh[1].address], 'InvalidShareMint')
  await tryInit('a perfect-looking mint owned by a made-up program', [counterfeit.fakeMint.key, fresh[1].address], 'WrongTokenProgram')
  await tryInit('the same mint for both shares', [fresh[0].address, fresh[0].address], 'InvalidAccounts')
  {
    const v = keypair()
    await send('create vault (separately)', [payer, v], [createVaultIx({payer: payer.address, vault: v.address, programId: logo.address, shares: 2, rent: rentVault})])
    const r = await send('init without the vault signing', [payer], [{...initIx(logo.address, v.address, fresh.map(m => m.address)), accounts: [{address: v.address, writable: true}, ...fresh.map(m => ({address: m.address}))]}])
    await refused('init without the vault\'s signature (front-running someone\'s vault)', r, 'InvalidAccounts')
  }

  log('\n== Non-conserving rule (outputs add up to twice the amount)')
  const ncVault = keypair()
  const ncInit = await send('create + init non-conserving vault', [payer, ncVault], [createVaultIx({payer: payer.address, vault: ncVault.address, programId: nc.address, shares: 2, rent: rentVault}), initIx(nc.address, ncVault.address, fresh.map(m => m.address))])
  check(ncInit.err === null, 'a vault for the non-conserving picture can be created')
  await deposit(ncVault.address, 1_000n)
  const ncShares = [0, 1].map(i => ({tokenAccount: accts[i].address, holder: creator.address}))
  await refused('a rule whose outputs (1000, 1000) do not add up to 1000', await send('distribute non-conserving', [payer], [distributeIx(nc.address, ncVault.address, ncShares)]), 'NotConserved', ncVault.address)

  log('\n== Skip: a share that cannot be paid right now keeps its part')
  await deposit(vault.address, 1_000n)
  const sk = await send('distribute skipping share 1', [payer], [dist([communityShare, null])])
  st = await vaultState(vault.address)
  check(sk.err === null && sk.d(community.address) === 200n && sk.d(buyer.address) === 0n && sk.d(vault.address) === -200n && st.list[1].accrued === 800n && st.list[0].accrued === 0n,
    'share 0 paid +200; share 1 skipped: its 800 stays in the vault, earmarked for share 1')
  await deposit(vault.address, 500n)
  const sk2 = await send('distribute skipping share 1 again', [payer], [dist([communityShare, null])])
  check(sk2.err === null && sk2.d(community.address) === 100n && (await vaultState(vault.address)).list[1].accrued === 1_200n, 'the earmarked 800 is not split again: a new 500 pays share 0 +100 and share 1 accrues 1200')

  log('\n== One wallet holding both shares (holder wallet repeated)')
  const buyerAcct0 = keypair()
  await send('community sells share 0 to buyer too', [payer, buyerAcct0, community], [...tokenAccountIxs({payer: payer.address, account: buyerAcct0.address, mint: mints[0].address, owner: buyer.address, rent: rentAcct}), transferShareIx(communityShare.tokenAccount, buyerAcct0.address, community.address)])
  await deposit(vault.address, 500n)
  const both = await send('distribute to one wallet holding both shares', [payer], [dist([{tokenAccount: buyerAcct0.address, holder: buyer.address}, buyerShare])])
  const rd = both.ret && readDistributeReturn(both.ret, 2)
  check(both.err === null && both.d(buyer.address) === 1_700n && both.d(vault.address) === -1_700n && rd.paid[0] === 100n && rd.paid[1] === 1_600n,
    'buyer holds both: +100 (share 0) +400 new +1200 earmarked (share 1) = +1700 in one transaction')
  st = await vaultState(vault.address)
  check(await balance(vault.address) === rentVault && st.list.every(s => s.accrued === 0n), 'vault back to exactly its rent; nothing earmarked')
  check(st.distributions === 8n && st.totalSplit === 1_000_000_101n + 101n + 7n + 1_000_000_000n + 5_000n + 1_000n + 500n + 500n, `vault counters: ${st.distributions} distributions, ${st.totalSplit} lamports split in total`)
  await deposit(vault.address, 10n)
  await refused('community, no longer a holder, claims share 0 with money in the vault', await send('ex-holder claims (funded)', [payer], [dist([communityShare, buyerShare])]), 'NotHolder', vault.address)

  log('\n== The edited picture (one pixel changed) pays 25/75 to its holders')
  const ev = keypair()
  const evInit = await send('create + init edited vault', [payer, ev], [createVaultIx({payer: payer.address, vault: ev.address, programId: edited.address, shares: 2, rent: rentVault}), initIx(edited.address, ev.address, fresh.map(m => m.address))])
  await deposit(ev.address, 100n)
  const er = await send('distribute edited 100', [payer], [distributeIx(edited.address, ev.address, ncShares)])
  const erd = er.ret && readDistributeReturn(er.ret, 2)
  check(evInit.err === null && er.err === null && erd.outputs[0] === 25n && erd.outputs[1] === 75n && er.d(creator.address) === 100n && er.d(ev.address) === -100n,
    'edited logo: 100 lamports -> share 0 +25, share 1 +75 (both held by creator here)')

  log('\n== Calculate instruction')
  const calc = await send('calculate 101', [payer], [calculateIx(logo.address, 101n)])
  check(calc.err === null && calc.ret?.readBigUInt64LE(0) === 20n && calc.ret?.readBigUInt64LE(8) === 81n, 'calculate(101) returns 20 then 81 (the logo\'s output order) without moving funds')
} catch (e) {
  failures.push('aborted: ' + e.message); log('ABORTED', e)
} finally {
  validator.kill('SIGTERM')
  await new Promise(r => validator.exitCode !== null ? r() : validator.once('exit', r))
  rmSync(work, {recursive: true, force: true})
  rmSync(LEDGER, {recursive: true, force: true})
}
report.passed = passed
report.failures = failures
writeFileSync(join(ART, 'local-shares-results.json'), json(report))
log(`\n${failures.length ? failures.length + ' FAILURE(S)' : `All ${passed} share-vault checks passed.`} Local validator only; nothing was deployed to any network.`)
if (failures.length) process.exitCode = 1
