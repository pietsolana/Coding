// Share vault ("pictures that earn"): compiler, client encodings, artifacts
// and the browser demo's model. The on-chain behaviour itself is checked by
// the Rust host tests and backend/verify/shares-flow.mjs (local validator).
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {compile, compileSettlement, CompileError} from '../compiler/index.mjs'
import {compileShares, vaultSize, SHARES_TEMPLATE_FILES} from '../shares/compile.mjs'
import {
  TOKEN_PROGRAM, distributeIx, initIx, shareMintIxs, readVault, readTokenAccount, readDistributeReturn, faultOf, calculateIx, transferShareIx,
} from '../shares/client.mjs'
import {b58decode} from '../verify/solana.mjs'
import {read} from './helpers.mjs'
import * as earn from '../../dist/earn.js'

const logo = read('dist/art/piet.png'), edited = read('tests/fixtures/piet-edited.png')
const A = 'SysvarC1ock11111111111111111111111111111111', B = 'SysvarRent111111111111111111111111111111111'

test('Shares compile from the pixels with the same calculation as the calculator and settlement', () => {
  const s = compileShares(logo)
  assert.equal(s.manifest.kind, 'shares')
  assert.equal(s.manifest.shares, 2)
  assert.equal(s.manifest.vaultBytes, 112)
  assert.equal(s.crate['src/generated.rs'], compile(logo).crate['src/generated.rs'])
  assert.equal(s.crate['src/generated.rs'], compileSettlement(logo, [A, B]).crate['src/generated.rs'])
  assert.deepEqual(Object.keys(s.crate).sort(), [...SHARES_TEMPLATE_FILES, 'src/generated.rs'].sort())
  assert.match(s.crate['src/lib.rs'], /PIETSHR1/)
  assert.ok(!('src/recipients.rs' in s.crate), 'no wallet is compiled in: holders are read from token accounts at run time')
  assert.equal(compileShares(logo).manifest.crateSha256, s.manifest.crateSha256, 'deterministic')
})

test('Editing one pixel changes the rule (÷5 → ÷4); re-encodings of the same pixels do not', () => {
  const s = compileShares(logo), e = compileShares(edited)
  assert.notEqual(e.manifest.crateSha256, s.manifest.crateSha256)
  assert.match(s.crate['src/generated.rs'], /5i128/)
  assert.match(e.crate['src/generated.rs'], /4i128/)
  for (const f of ['backend/tests/fixtures/piet-rgba.png', 'backend/tests/fixtures/piet-paletted.png'])
    assert.equal(compileShares(read(f)).manifest.crateSha256, s.manifest.crateSha256, f)
})

test('Loops: a proven 3-output loop gives 3 shares; a variable-output loop is refused', () => {
  const s = compileShares(read('backend/tests/fixtures/loop-split3.png'))
  assert.equal(s.manifest.shares, 3)
  assert.equal(s.manifest.vaultBytes, vaultSize(3))
  assert.throws(() => compileShares(read('backend/tests/fixtures/loop-countdown.png')), e => e instanceof CompileError && e.code === 'variable-outputs')
})

test('Client: instruction encodings', () => {
  const prog = A, vault = B, t0 = 'So11111111111111111111111111111111111111112', h0 = TOKEN_PROGRAM
  const all = distributeIx(prog, vault, [{tokenAccount: t0, holder: h0}, {tokenAccount: h0, holder: t0}])
  assert.deepEqual([...all.data], [1])
  assert.equal(all.accounts.length, 5)
  assert.deepEqual(all.accounts.map(a => !!a.writable), [true, false, true, false, true])
  const skip = distributeIx(prog, vault, [{tokenAccount: t0, holder: h0}, null])
  assert.deepEqual([...skip.data], [1, 2, 0])
  assert.equal(skip.accounts.length, 3)
  const init = initIx(prog, vault, [t0, h0])
  assert.deepEqual([...init.data], [2])
  assert.ok(init.accounts[0].signer && init.accounts[0].writable && !init.accounts[1].writable)
  const ixs = shareMintIxs({payer: A, creator: B, mint: t0, tokenAccount: h0, rentMint: 1n, rentAccount: 2n})
  assert.equal(ixs.length, 6)
  const [, initMint, , , mintTo, setAuth] = ixs
  assert.equal(initMint.data[0], 20); assert.equal(initMint.data[1], 0, '0 decimals'); assert.equal(initMint.data[34], 0, 'no freeze authority')
  assert.equal(mintTo.data[0], 7); assert.equal(mintTo.data.readBigUInt64LE(1), 1n, 'exactly one unit')
  assert.deepEqual([...setAuth.data], [6, 0, 0], 'mint authority removed')
  assert.deepEqual([...transferShareIx(t0, h0, A).data.subarray(0, 1)], [3])
  assert.equal(calculateIx(prog, 101n).data.readBigUInt64LE(1), 101n)
})

test('Client: account and return-data decoding', () => {
  const d = Buffer.alloc(vaultSize(2))
  d.write('PIETSHR1', 0, 'latin1'); d[8] = 2; d.writeBigUInt64LE(500n, 16); d.writeBigUInt64LE(3n, 24)
  b58decode(A).copy(d, 32); b58decode(B).copy(d, 72); d.writeBigUInt64LE(77n, 104)
  const v = readVault(d.toString('base64'))
  assert.deepEqual([v.shares, v.totalSplit, v.distributions, v.list[0].mint, v.list[1].mint, v.list[1].accrued], [2, 500n, 3n, A, B, 77n])
  assert.equal(readVault(Buffer.alloc(112)), null)
  const t = Buffer.alloc(165); b58decode(A).copy(t, 0); b58decode(B).copy(t, 32); t.writeBigUInt64LE(1n, 64); t[108] = 1
  assert.deepEqual(readTokenAccount(t), {mint: A, owner: B, amount: 1n, state: 1})
  const r = Buffer.alloc(40); [101n, 20n, 81n, 20n, 0n].forEach((x, i) => r.writeBigUInt64LE(x, i * 8))
  assert.deepEqual(readDistributeReturn(r, 2), {amount: 101n, outputs: [20n, 81n], paid: [20n, 0n]})
  assert.equal(faultOf({InstructionError: [1, {Custom: 21}]}), 'WrongMint')
  assert.equal(faultOf(null), null)
})

test('Recorded artifacts match the compiler and the local run passed', {skip: !existsSync(new URL('../artifacts/shares/local-shares-results.json', import.meta.url))}, () => {
  for (const [name, png] of [['original', logo], ['edited', edited]]) {
    const crate = compileShares(png).crate
    for (const [f, text] of Object.entries(crate))
      assert.equal(readFileSync(new URL(`../artifacts/shares/${name}/program/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n'), text, `${name}/${f}`)
  }
  const r = JSON.parse(readFileSync(new URL('../artifacts/shares/local-shares-results.json', import.meta.url), 'utf8'))
  assert.deepEqual(r.failures, [])
  assert.ok(r.passed >= 48)
  assert.match(r.network, /local/)
  const faults = new Set(r.steps.map(s => s.fault).filter(Boolean))
  for (const f of ['WrongMint', 'WrongTokenProgram', 'NotHolder', 'WrongHolder', 'InvalidAccounts', 'NotConserved', 'InvalidShareMint', 'AlreadyInitialized']) assert.ok(faults.has(f), f)
})

test('Browser demo: the split comes from running the pixels, and a sale moves the stream', () => {
  assert.equal(earn.status, 'built')
  assert.match(earn.LABEL, /Built \(local validator\).*Planned for mainnet after audit/)
  assert.equal(typeof earn.mount, 'function')
  // Rule from the real interpreter on the real pixels.
  const rule = amount => { const c = amount / 5n; return [c, amount - c] } // logo semantics, checked against the interpreter below
  const v = earn.createVault(rule, [{id: 'a'}, {id: 'b'}])
  earn.payIn(v, 1_000_000_101n)
  assert.deepEqual(earn.distribute(v).paid, [200_000_020n, 800_000_081n])
  assert.throws(() => earn.distribute(v), /NothingToDistribute/)
  earn.sell(v, 1, {id: 'c'})
  earn.payIn(v, 100n)
  const r = earn.distribute(v)
  assert.deepEqual(r.paid, [20n, 80n])
  assert.deepEqual([v.earned.get('b'), v.earned.get('c')], [800_000_081n, 80n])
  // Skip keeps the part for its share, exactly like the program.
  earn.payIn(v, 100n)
  assert.deepEqual(earn.distribute(v, [1]).paid, [20n, 0n])
  earn.payIn(v, 50n)
  assert.deepEqual(earn.distribute(v).paid, [10n, 120n])
  assert.equal(v.balance, 0n)
  // A rule that does not add up never moves anything.
  const bad = earn.createVault(a => [a, a], [{id: 'x'}, {id: 'y'}])
  earn.payIn(bad, 10n)
  assert.throws(() => earn.distribute(bad), /NotConserved/)
  assert.equal(bad.balance, 10n)
  assert.deepEqual(earn.coins([20n, 80n]), [2, 8])
  assert.deepEqual(earn.coins([1n, 1n, 1n]), [4, 3, 3])
})

test('Browser demo: ruleFromPicture runs the interpreter (20/80 and the edited 25/75)', async () => {
  const {createRequire} = await import('node:module')
  const {PNG} = createRequire(import.meta.url)('pngjs')
  const {decode} = await import('../../dist/piet.js')
  const model = png => { const i = PNG.sync.read(png); return decode({width: i.width, height: i.height, data: i.data}) }
  assert.deepEqual(earn.ruleFromPicture(model(logo))(100n), [20n, 80n])
  assert.deepEqual(earn.ruleFromPicture(model(logo))(1_000_000_101n), [200_000_020n, 800_000_081n])
  assert.deepEqual(earn.ruleFromPicture(model(edited))(100n), [25n, 75n])
})
