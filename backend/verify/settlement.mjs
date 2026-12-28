#!/usr/bin/env node
// Settlement verification on a private local validator (Linux/WSL only).
//   node backend/verify/settlement.mjs
// Compiles settlement programs for the logo (÷5), the edited logo (÷4) and a
// deliberately non-conserving picture, builds them twice, loads them into a
// throwaway solana-test-validator and moves real (local) lamports through
// them. Every balance change is read back from the confirmed transaction.
import {spawn, spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, rmSync, mkdtempSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {compileSettlement} from '../compiler/index.mjs'
import {linePicture, toPng} from '../tests/helpers.mjs'
import {ringPicture, OP} from '../scripts/make-loop-fixtures.mjs'
import {Rpc, keypair, buildTx, createAccountIx, transferIx, sendAndFetch, localProgramAddress} from './solana.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ART = join(ROOT, 'backend/artifacts/settlement')
const RPC_PORT = 18899
const sha = b => createHash('sha256').update(b).digest('hex')
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'
const log = (...a) => console.log(...a)
const failures = []
const check = (ok, what) => { if (!ok) { failures.push(what); log('  FAIL ' + what) } else log('  ok   ' + what); return ok }

const work = mkdtempSync(join(tmpdir(), 'piet-settle-'))
const payer = keypair(), creator = keypair(), community = keypair()
const recipients = [community.address, creator.address] // output order: community, then creator
const third = keypair()
const three = [community.address, creator.address, third.address] // looping 3-way split: a third, a third, the rest

const PROGRAMS = [
  {name: 'original', png: readFileSync(join(ROOT, 'dist/art/piet.png')), divisor: 5n},
  {name: 'edited', png: readFileSync(join(ROOT, 'tests/fixtures/piet-edited.png')), divisor: 4n},
  // Read, Duplicate, Write, Write: both outputs equal the amount, so the sum is 2× the amount.
  {name: 'not-conserving', png: toPng(linePicture([14, 12, 16, 16])), divisor: null},
  // A loop (Pointer exit, runs twice) that the compiler proves writes 3 numbers.
  {name: 'loop-split3', png: readFileSync(join(ROOT, 'backend/tests/fixtures/loop-split3.png')), divisor: null, recipients: three},
  // The same loop, but the last number is the whole amount: 3 outputs, sum ≠ amount.
  {name: 'loop-not-conserving', divisor: null, recipients: three, png: toPng(ringPicture({
    init: [OP.readNumber, OP.dup, OP.push, OP.dup, OP.dup, OP.add, OP.add, OP.div, OP.push, OP.dup, OP.add],
    body: [OP.dup, OP.not, OP.pointer, OP.push, OP.dup, OP.add, OP.push, OP.roll, OP.dup, OP.writeNumber, OP.push, OP.dup, OP.add, OP.push, OP.roll, OP.push, OP.sub],
    exit: [OP.pop, OP.pop, OP.writeNumber], start: 12}))},
]

log('== Compile and build settlement programs (two clean builds each)')
rmSync(ART, {recursive: true, force: true})
for (const p of PROGRAMS) {
  const result = compileSettlement(p.png, p.recipients ?? recipients)
  if (p.recipients) check(result.ir.kind === 'machine' && result.ir.exact && result.ir.numberOutputs === 3, `${p.name}: compiled as a state machine with exactly 3 outputs`)
  const out = join(ART, p.name)
  for (const [f, text] of Object.entries(result.crate)) { mkdirSync(dirname(join(out, 'program', f)), {recursive: true}); writeFileSync(join(out, 'program', f), text) }
  writeFileSync(join(out, 'manifest.json'), json({...result.manifest, note: 'Recipients are throwaway keys from a local test run.'}))
  writeFileSync(join(out, 'instructions.txt'), result.listing)
  const sos = ['a', 'b'].map(k => {
    const dir = join(work, p.name + k)
    const r = spawnSync('bash', [join(ROOT, 'backend/scripts/build-sbf.sh'), join(out, 'program'), dir], {encoding: 'utf8'})
    if (r.status) throw new Error(r.stderr)
    return readFileSync(join(dir, 'piet_program.so'))
  })
  writeFileSync(join(out, 'piet_program.so'), sos[0])
  check(sos[0].equals(sos[1]), `${p.name}: two clean builds are byte-identical (${sha(sos[0]).slice(0, 16)})`)
  p.so = join(out, 'piet_program.so')
  p.exeSha = sha(sos[0])
  p.address = localProgramAddress('settlement:' + p.exeSha)
}

const args = ['--ledger', join(work, 'ledger'), '--reset', '--quiet', '--bind-address', '127.0.0.1', '--rpc-port', String(RPC_PORT),
  '--faucet-port', '19900', '--gossip-port', '18000', '--dynamic-port-range', '18100-18400']
for (const p of PROGRAMS) args.push('--bpf-program', p.address, p.so)
const validator = spawn(join(process.env.HOME, '.local/share/solana/install/active_release/bin/solana-test-validator'), args, {stdio: 'ignore'})
const rpc = new Rpc(`http://127.0.0.1:${RPC_PORT}`)
const report = {network: 'local solana-test-validator (private, throwaway ledger)', programs: PROGRAMS.map(p => ({name: p.name, address: p.address, executableSha256: p.exeSha})), recipients: {community: community.address, creator: creator.address, third: third.address}, steps: []}

try {
  for (let i = 0; ; i++) {
    try { if ((await rpc.call('getHealth')) === 'ok') break } catch {}
    if (validator.exitCode !== null || i > 240) throw new Error('validator did not start')
    await new Promise(r => setTimeout(r, 500))
  }
  await rpc.waitFor([await rpc.call('requestAirdrop', [payer.address, 50_000_000_000, {commitment: 'confirmed'}])])
  const rentMin = BigInt(await rpc.call('getMinimumBalanceForRentExemption', [0]))
  const bh = async () => (await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])).value.blockhash
  let nonce = 0
  // A distinct memo-free nonce: vary a tiny transfer to the payer itself is not allowed, so vary compute budget price.
  const unique = () => { const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(++nonce), 1); return {programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: d} }
  const send = async (label, signers, ixs) => {
    const tx = buildTx(signers, await bh(), [unique(), ...ixs])
    const t = await sendAndFetch(rpc, tx.wire, tx.signature)
    const keys = t.transaction.message.accountKeys
    const delta = Object.fromEntries(keys.map((k, i) => [k, BigInt(t.meta.postBalances[i]) - BigInt(t.meta.preBalances[i])]))
    const ret = t.meta.returnData ? Buffer.from(t.meta.returnData.data[0], 'base64') : null
    const entry = {label, signature: tx.signature, slot: t.slot, err: t.meta.err, fee: t.meta.fee, computeUnits: t.meta.computeUnitsConsumed, delta: Object.fromEntries(Object.entries(delta).filter(([, v]) => v !== 0n)), returnDataHex: ret?.toString('hex') ?? null}
    report.steps.push(entry)
    return {t, delta, ret, err: t.meta.err}
  }
  const distributeIx = (p, vault, order = recipients, writable = true) => ({programId: p.address, accounts: [{address: vault, writable: true}, ...order.map(a => ({address: a, writable}))], data: Buffer.from([1])})
  const custom = (r, code) => JSON.stringify(r.err) === JSON.stringify({InstructionError: [1, {Custom: code}]})

  log('\n== Setup: rent-exempt recipients and one vault per program')
  await send('fund recipients', [payer], [transferIx(payer.address, creator.address, rentMin), transferIx(payer.address, community.address, rentMin), transferIx(payer.address, third.address, rentMin)])
  for (const p of PROGRAMS) {
    p.vault = keypair()
    const r = await send(`create vault for ${p.name}`, [payer, p.vault], [createAccountIx(payer.address, p.vault.address, rentMin, 0, p.address)])
    check(r.err === null, `${p.name}: vault ${p.vault.address} created, owned by the program`)
    const info = (await rpc.call('getAccountInfo', [p.vault.address, {encoding: 'base64', commitment: 'confirmed'}])).value
    check(info.owner === p.address && info.data[0] === '', `${p.name}: vault owner is the program and it holds no data`)
  }

  log('\n== Distribute real lamports')
  for (const p of PROGRAMS.filter(p => p.divisor)) {
    for (const deposit of [1_000_000_101n, 101n, 7n, 4n]) {
      await send(`deposit ${deposit} into ${p.name} vault`, [payer], [transferIx(payer.address, p.vault.address, deposit)])
      const r = await send(`distribute ${p.name} (${deposit})`, [payer], [distributeIx(p, p.vault.address)])
      const c = deposit / p.divisor, k = deposit - c
      check(r.err === null &&
        r.delta[p.vault.address] === -deposit && r.delta[community.address] === c && r.delta[creator.address] === k &&
        r.ret?.length === 24 && r.ret.readBigUInt64LE(0) === deposit && r.ret.readBigUInt64LE(8) === c && r.ret.readBigUInt64LE(16) === k,
        `${p.name}: ${deposit} lamports -> community +${c}, creator +${k}, vault -${deposit}`)
      const after = BigInt(await rpc.call('getBalance', [p.vault.address, {commitment: 'confirmed'}]).then(x => x.value))
      check(after === rentMin, `${p.name}: vault back to its rent-exempt minimum (${after})`)
    }
    const again = await send(`distribute ${p.name} with nothing new`, [payer], [distributeIx(p, p.vault.address)])
    check(custom(again, 10), `${p.name}: a repeat distribution with no new fees fails (NothingToDistribute) and moves nothing`)
  }

  const p = PROGRAMS[0]
  await send('deposit 500 for negative tests', [payer], [transferIx(payer.address, p.vault.address, 500n)])
  log('\n== Rejections (funds must not move)')
  const swapped = await send('recipients swapped', [payer], [distributeIx(p, p.vault.address, [creator.address, community.address])])
  check(custom(swapped, 9), 'recipients in the wrong order are rejected (WrongRecipient)')
  const stranger = keypair()
  await send('fund stranger', [payer], [transferIx(payer.address, stranger.address, rentMin)])
  const wrong = await send('stranger as creator', [payer], [distributeIx(p, p.vault.address, [community.address, stranger.address])])
  check(custom(wrong, 9), 'an unlisted recipient address is rejected (WrongRecipient)')
  const notOwned = await send('system-owned vault', [payer], [distributeIx(p, payer.address)])
  check(JSON.stringify(notOwned.err).includes('InstructionError'), 'a vault the program does not own is rejected')
  const withData = keypair()
  await send('vault with data', [payer, withData], [createAccountIx(payer.address, withData.address, rentMin * 2n, 8, p.address)])
  const dataVault = await send('distribute from vault with data', [payer], [distributeIx(p, withData.address)])
  check(custom(dataVault, 8), 'a program-owned account with data is not a vault (InvalidVault)')
  const readonly = await send('read-only recipients', [payer], [distributeIx(p, p.vault.address, recipients, false)])
  check(custom(readonly, 7), 'read-only recipients are rejected (InvalidAccounts)')
  const missing = await send('missing recipient', [payer], [{programId: p.address, accounts: [{address: p.vault.address, writable: true}, {address: community.address, writable: true}], data: Buffer.from([1])}])
  check(custom(missing, 7), 'a missing recipient is rejected (InvalidAccounts)')
  const dup = await send('duplicate recipient', [payer], [{programId: p.address, accounts: [{address: p.vault.address, writable: true}, {address: community.address, writable: true}, {address: community.address, writable: true}], data: Buffer.from([1])}])
  check(custom(dup, 7) || custom(dup, 9), 'a duplicated account is rejected')
  const ok = await send('distribute after rejections', [payer], [distributeIx(p, p.vault.address)])
  check(ok.err === null && ok.delta[p.vault.address] === -500n && ok.delta[community.address] === 100n && ok.delta[creator.address] === 400n, 'after all rejections the 500 lamports are still there and split 100/400')

  log('\n== Conservation guard')
  const nc = PROGRAMS[2]
  await send('deposit 1000 into non-conserving vault', [payer], [transferIx(payer.address, nc.vault.address, 1000n)])
  const bad = await send('distribute non-conserving', [payer], [distributeIx(nc, nc.vault.address)])
  check(custom(bad, 6) && !bad.delta[nc.vault.address], 'a rule whose outputs do not add up to the amount cannot move funds (NotConserved)')

  log('\n== Looping settlement (state machine)')
  const loop = PROGRAMS.find(p => p.name === 'loop-split3')
  for (const deposit of [1_000_000_101n, 101n, 7n, 2n]) {
    await send(`deposit ${deposit} into loop-split3 vault`, [payer], [transferIx(payer.address, loop.vault.address, deposit)])
    const r = await send(`distribute loop-split3 (${deposit})`, [payer], [distributeIx(loop, loop.vault.address, three)])
    const q = deposit / 3n, rest = deposit - 2n * q
    check(r.err === null && r.delta[loop.vault.address] === -deposit && r.delta[community.address] === q && r.delta[creator.address] === q && r.delta[third.address] === rest &&
      r.ret?.length === 32 && r.ret.readBigUInt64LE(8) === q && r.ret.readBigUInt64LE(24) === rest,
      `loop-split3: ${deposit} lamports -> +${q}, +${q}, +${rest} (${r.t.meta.computeUnitsConsumed} CU)`)
  }
  const loopSwapped = await send('loop-split3 recipients reordered', [payer], [distributeIx(loop, loop.vault.address, [third.address, creator.address, community.address])])
  check(custom(loopSwapped, 9), 'loop-split3: recipients in the wrong order are rejected (WrongRecipient)')
  const lnc = PROGRAMS.find(p => p.name === 'loop-not-conserving')
  await send('deposit 1000 into loop-not-conserving vault', [payer], [transferIx(payer.address, lnc.vault.address, 1000n)])
  const lbad = await send('distribute loop-not-conserving', [payer], [distributeIx(lnc, lnc.vault.address, three)])
  check(custom(lbad, 6) && !lbad.delta[lnc.vault.address], 'a looping rule whose 3 outputs (333, 333, 1000) do not add up cannot move funds (NotConserved)')
  try {
    compileSettlement(readFileSync(join(ROOT, 'backend/tests/fixtures/loop-countdown.png')), three)
    check(false, 'loop-countdown must not compile as a settlement')
  } catch (e) { check(e.code === 'variable-outputs', 'a loop whose number of outputs depends on the input is refused at compile time (variable-outputs)') }

  log('\n== Calculate instruction')
  const calc = await send('calculate 101', [payer], [{programId: p.address, accounts: [], data: Buffer.concat([Buffer.from([0]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(101n); return b })()])}])
  check(calc.err === null && calc.ret?.readBigUInt64LE(0) === 20n && calc.ret?.readBigUInt64LE(8) === 81n, 'calculate(101) returns community 20, creator 81 without moving funds')
} finally {
  validator.kill('SIGTERM')
  await new Promise(r => validator.once('exit', r))
  rmSync(work, {recursive: true, force: true})
}
report.failures = failures
writeFileSync(join(ART, 'local-settlement-results.json'), json(report))
log(`\n${failures.length ? failures.length + ' FAILURE(S)' : 'All settlement checks passed.'} Local validator only; nothing was deployed to any network.`)
if (failures.length) process.exitCode = 1
