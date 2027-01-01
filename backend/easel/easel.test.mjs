// Piet easel: checks that run with `npm test` (no validator, no Rust needed).
// The Rust host tests (cargo test) and the local-validator run
// (bash backend/easel/local-run.sh) are separate; this file checks their
// inputs and recorded results against dist/piet.js.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, existsSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {expected, codelText, fromCodelText, FAULTS, countBlocks, blockSizes} from './reference.mjs'
import {corpus, line, art} from './make-corpus.mjs'
import {canvasPlan, wire, canvasHash, sealBudgets, SEAL_WORK, MAX_SEAL_BLOCK, BLOCK_WORK, dataLen, runResult} from './client.mjs'
import {keypair} from '../verify/solana.mjs'
import * as web from '../../dist/onchain.js'

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('src/vm.rs is backend/program/src/vm.rs plus the marked easel additions', () => {
  const ours = read('./src/vm.rs'), theirs = read('../program/src/vm.rs')
  const body = ours.slice(ours.indexOf('//! Piet machine for pictures'), ours.indexOf('\n// ---- easel additions'))
  assert.equal(body.trimEnd(), theirs.trimEnd())
})

test('the Rust corpus is exactly what dist/piet.js gives today', () => {
  const lines = read('./fixtures/corpus.txt').split('\n').filter(l => l && !l.startsWith('#'))
  const now = corpus().map(line)
  assert.equal(lines.length, now.length)
  for (let i = 0; i < now.length; i++) assert.equal(lines[i], now[i], `corpus line ${i + 1}`)
  assert.ok(now.length >= 300)
})

test('fixtures hold the site pictures codel for codel', () => {
  for (const name of ['piet', 'loop']) {
    const [w, h, codels] = read(`./fixtures/${name}.codels`).trim().split(' ')
    const img = art(name)
    assert.deepEqual([+w, +h, codels], [img.width, img.height, codelText(img.pixels)])
  }
  assert.deepEqual(Array.from(fromCodelText('09aj')), [0, 9, 10, 19])
})

test('the fault table matches the Rust enum', () => {
  const src = read('./src/lib.rs')
  const enumBody = src.slice(src.indexOf('pub enum Fault {'), src.indexOf('}', src.indexOf('pub enum Fault {')))
  const rust = Object.fromEntries([...enumBody.matchAll(/^\s+(\w+) = (\d+),/gm)].map(m => [m[2], m[1]]))
  assert.deepEqual(rust, Object.fromEntries(Object.entries(FAULTS)))
})

test('reference: the logo, the 75/25 edit and the loop', () => {
  const piet = art('piet'), loop = art('loop')
  const edited = {...piet, pixels: piet.pixels.slice()}; edited.pixels[40] = edited.pixels[41]
  assert.deepEqual(expected(piet, [100]).numbers, [20n, 80n])
  assert.deepEqual(expected(edited, [100]).numbers, [25n, 75n])
  assert.equal(expected(loop, [5]).text, '54321')
  assert.equal(expected(piet, []).fault, 15)
})

test('client: every transaction fits a packet, the hash is the documented one', () => {
  const payer = keypair(), canvas = keypair(), program = keypair().address
  const bh = keypair().address
  const piet = art('piet')
  const plan = canvasPlan({image: piet, payer, canvas, program, rentLamports: 1})
  assert.equal(plan.transactions.length, 2)
  assert.equal(plan.capacity, countBlocks(piet))
  assert.equal(plan.dataLen, 88 + 3 * 256 + 36 * plan.capacity)
  const big = {width: 256, height: 256, pixels: new Uint8Array(65536).map((_, i) => [0, 4, 8, 12, 16, 1][(((i % 256) >> 3) + 2 * ((i >> 8) >> 3)) % 6])}
  for (const image of [piet, big]) for (const tx of canvasPlan({image, payer, canvas, program, rentLamports: 1}).transactions)
    assert.ok(wire(tx.signers, bh, tx.instructions).bytes <= 1232, tx.label)
  const dims = Buffer.from([16, 0, 16, 0])
  assert.equal(canvasHash(piet).toString('hex'), createHash('sha256').update(dims).update(Buffer.from(piet.pixels)).digest('hex'))
  assert.throws(() => dataLen(256, 257, 1))
})

test('client: Seal budgets follow canvas::label_step exactly', () => {
  // label_step: from the cursor, take whole codels while work < budget.
  const simulate = (image, budgets) => {
    const sizes = blockSizes(image)
    let seed = 0
    budgets.forEach((b, i) => {
      let work = 0
      while (seed < sizes.length && work < (b ?? Infinity)) { work += sizes[seed] > 0 ? sizes[seed] + BLOCK_WORK : 1; seed++ }
      if (i < budgets.length - 1) assert.ok(seed < sizes.length && work === b, 'a middle call stops exactly at its budget')
      assert.ok(b === null || b === 0xffffffff || b <= SEAL_WORK)
    })
    assert.equal(seed, sizes.length, 'the last call finishes')
  }
  const checker = side => ({width: side, height: side, pixels: new Uint8Array(side * side).map((_, i) => ((i % side) + ((i / side) | 0)) % 2 ? 1 : 4)})
  for (const img of [art('piet'), checker(48), checker(80), checker(200)]) {
    const budgets = sealBudgets(img)
    simulate(img, budgets.map((b, i) => i === budgets.length - 1 && budgets.length > 1 ? 0xffffffff : b))
  }
  assert.deepEqual(sealBudgets(art('piet')), [null])
  const solid = {width: 100, height: 100, pixels: new Uint8Array(10000)}
  assert.throws(() => sealBudgets(solid), new RegExp(`limit ${MAX_SEAL_BLOCK}`))
})

test('client: Run results are read from return data and logs', () => {
  const data = Buffer.alloc(16); data.writeBigUInt64LE(20n, 0); data.writeBigUInt64LE(80n, 8)
  const r = runResult({err: null, computeUnitsConsumed: 4000, returnData: {data: [data.toString('base64'), 'base64']},
    logMessages: ['Program log: piet: 10 steps, out 20 80', 'Program log: piet text: 20\n80']})
  assert.deepEqual([r.numbers, r.text, r.steps], [[20n, 80n], '20\n80', 10])
  assert.equal(runResult({err: {InstructionError: [1, {Custom: 15}]}}).faultName, 'InputMissing')
})

test('website module: simulate() agrees with the reference on the whole corpus', () => {
  for (const c of corpus()) {
    const got = web.simulate(c.image, c.words), want = c.want
    if (want.ok) {
      assert.ok(got.ok, c.label)
      assert.deepEqual([got.numbers, got.text, got.steps], [want.numbers, want.text, want.steps], c.label)
    } else assert.equal(got.fault, want.fault, c.label)
  }
})

test('website module: planned transactions match the backend client byte for byte in size', () => {
  const payer = keypair(), canvas = keypair(), program = keypair().address, bh = keypair().address
  for (const image of [art('piet'), art('loop'), {width: 64, height: 64, pixels: new Uint8Array(4096).map((_, i) => (i * 7) % 20)}]) {
    const ours = web.planUpload(image, [100n])
    const theirs = canvasPlan({image, payer, canvas, program, rentLamports: 1})
    assert.equal(ours.blocks, theirs.capacity)
    assert.equal(ours.dataLen, theirs.dataLen)
    assert.deepEqual(Array.from(web.blockSizes(image)), Array.from(blockSizes(image)))
    assert.deepEqual(web.sealBudgets(image), sealBudgets(image))
    assert.deepEqual(ours.transactions.slice(0, -1).map(t => t.bytes), theirs.transactions.map(t => wire(t.signers, bh, t.instructions).bytes))
    assert.ok(ours.transactions.every(t => t.bytes <= 1232))
  }
  assert.equal(web.status, 'built')
  assert.match(web.LABEL, /^Built \(local validator\) — not on mainnet yet$/)
})

const resultsFile = new URL('./artifacts/local-validator-results.json', import.meta.url)
test('recorded local-validator run: every on-chain answer equals dist/piet.js', {skip: !existsSync(resultsFile) && 'no recorded run'}, () => {
  const r = JSON.parse(readFileSync(resultsFile, 'utf8'))
  assert.equal(r.failures, 0)
  assert.ok(!/5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d|EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG/.test(r.genesis), 'not mainnet or devnet')
  const so = readFileSync(new URL('./artifacts/piet_easel.so', import.meta.url))
  const info = JSON.parse(readFileSync(new URL('./artifacts/build-info.json', import.meta.url), 'utf8'))
  assert.equal(createHash('sha256').update(so).digest('hex'), info.executableSha256)
  assert.equal(r.executableSha256, info.executableSha256, 'the recorded run used this build')
  let rechecked = 0
  for (const run of r.runs) {
    if (run.exhausted) continue
    assert.ok(run.match, `${run.label} ${run.words}`)
    if (!run.codels) continue
    const want = expected({width: run.width, height: run.height, pixels: fromCodelText(run.codels)}, run.words.map(BigInt))
    if (want.ok) assert.deepEqual([run.got.numbers, run.got.text, run.got.steps], [want.numbers.map(String), want.text, want.steps], run.label)
    else assert.equal(run.got.fault, want.fault, run.label)
    rechecked++
  }
  assert.ok(rechecked >= 60, `only ${rechecked} runs re-derived`)
  for (const label of ['logo 80/20', 'logo edit 75/25', 'loop']) assert.ok(r.runs.some(x => x.label === label && x.match))
  assert.equal(web.PROOF.checks, r.checks, 'dist/onchain.js shows the recorded number of checks')
  assert.equal(web.PROOF.cuPerStep, Math.round(r.cost.perStepFit.cuPerStep))
  assert.ok(r.seals.some(s => s.width === 256 && s.height === 256), 'the largest canvas was sealed')
})
