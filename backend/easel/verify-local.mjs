#!/usr/bin/env node
// Runs pictures on the easel program on a PRIVATE local validator and checks
// every result against the browser interpreter (dist/piet.js). Refuses public
// networks. Writes backend/easel/artifacts/local-validator-results.json.
//   bash backend/easel/local-run.sh        (starts a validator, deploys, runs this)
//   node backend/easel/verify-local.mjs --rpc http://127.0.0.1:38899 --program <id>
import {writeFileSync, readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {Rpc, keypair, buildTx} from '../verify/solana.mjs'
import {makeProgram} from '../../dist/namecode.js'
import {expected, codelText} from './reference.mjs'
import {corpus, art, prng, randomPicture} from './make-corpus.mjs'
import {canvasPlan, wire, runCanvas, readCanvasData, canvasHash, dataLen, writeIx, sealIx, initIx, closeIx, runIx,
  computeLimitIx, heapFrameIx, sealHeap, MAX_CU, CHUNK} from './client.mjs'
import {createAccountIx} from '../verify/solana.mjs'

const arg = (name, dflt) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : dflt
const RPC = arg('--rpc', 'http://127.0.0.1:38899'), PROGRAM = arg('--program')
if (!PROGRAM) { console.error('--program <address> required'); process.exit(2) }
const rpc = new Rpc(RPC)
const genesis = await rpc.call('getGenesisHash')
if (['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'].includes(genesis)) {
  console.error(`Refusing: ${RPC} is a public network. This check runs on a private local validator only.`); process.exit(2)
}
const results = {network: 'local solana-test-validator (private, 127.0.0.1, throwaway ledger)', genesis, rpc: RPC, program: PROGRAM,
  runs: [], negatives: [], seals: [], cost: {}, checks: 0, failures: 0,
  executableSha256: createHash('sha256').update(readFileSync(new URL('./artifacts/piet_easel.so', import.meta.url))).digest('hex')}
const ok = (cond, what, detail = '') => { if (!cond) results.failures++; else results.checks++; console.log(`${cond ? '  ok  ' : '  FAIL'} ${what}${detail ? ' — ' + detail : ''}`); return cond }

const payer = keypair()
async function airdrop(address, lamports) { const sig = await rpc.call('requestAirdrop', [address, lamports]); await rpc.waitFor([sig]) }
await airdrop(payer.address, 500e9)

async function submit(signers, instructions) {
  const {value} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const tx = wire(signers, value.blockhash, instructions)
  await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', skipPreflight: true}])
  await rpc.waitFor([tx.signature])
  const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
  return {signature: tx.signature, meta: got.meta, bytes: tx.bytes}
}
const faultOf = meta => meta.err?.InstructionError?.[1]?.Custom ?? (meta.err ? JSON.stringify(meta.err) : null)

/** Uploads and seals a picture; returns {canvas, sealCu, txs}. */
async function upload(image, label) {
  const canvas = keypair()
  const plan = canvasPlan({image, payer, canvas, program: PROGRAM, rentLamports: 0})
  const rent = await rpc.call('getMinimumBalanceForRentExemption', [plan.dataLen])
  plan.transactions[0].instructions[0] = createAccountIx(payer.address, canvas.address, rent, plan.dataLen, PROGRAM)
  const sigs = []
  let sealCu = null, sealReturn = null, sealMax = 0
  for (const tx of plan.transactions) {
    const r = await submit(tx.signers, tx.instructions)
    if (r.meta.err) throw new Error(`${label}: ${tx.label} failed: ${JSON.stringify(r.meta.err)} after ${r.meta.computeUnitsConsumed} CU · ${r.meta.logMessages?.slice(-2).join(' | ')}`)
    sigs.push(r.signature)
    if (tx.label.startsWith('Seal')) {
      sealCu = (sealCu ?? 0) + r.meta.computeUnitsConsumed
      sealMax = Math.max(sealMax, r.meta.computeUnitsConsumed)
      if (tx.label.startsWith('Seal (')) sealReturn = Buffer.from(r.meta.returnData.data[0], 'base64')
    }
  }
  const {value} = await rpc.call('getAccountInfo', [canvas.address, {encoding: 'base64', commitment: 'confirmed'}])
  const onchain = readCanvasData(Buffer.from(value.data[0], 'base64'))
  const hash = canvasHash(image)
  const same = onchain.sealed && onchain.hash.equals(hash) && sealReturn.equals(hash) && Buffer.from(onchain.pixels).equals(Buffer.from(image.pixels)) && value.owner === PROGRAM
  ok(same, `${label}: canvas ${image.width}×${image.height} sealed, codels and sha256 match the PNG`, `${plan.transactions.length} txs, Seal ${sealCu} CU${sealCu !== sealMax ? ` (largest Seal tx ${sealMax})` : ''}, ${onchain.blocks} blocks`)
  results.seals.push({label, width: image.width, height: image.height, blocks: onchain.blocks, transactions: plan.transactions.length, sealCu, sealMaxTxCu: sealMax,
    rentLamports: rent, dataLen: plan.dataLen, hash: hash.toString('hex'), canvas: canvas.address, signatures: sigs})
  return {canvas: canvas.address, sealCu, sealMax, transactions: plan.transactions.length}
}

const show = r => r.ok ? `[${r.numbers.join(', ')}] text ${JSON.stringify(r.text)}` : `fault ${r.fault}`
async function check(canvas, image, words, label) {
  const want = expected(image, words)
  const got = await runCanvas(rpc, {payer, program: PROGRAM, canvas, words: words.map(BigInt)})
  let match
  if (want.ok) match = got.ok && got.numbers.join() === want.numbers.join() && got.text === want.text && got.steps === want.steps
  else match = !got.ok && got.fault === want.fault
  const exhausted = !got.ok && got.fault === null && /exceeded CUs|ComputationalBudgetExceeded/i.test(JSON.stringify(got.logs) + got.faultName)
  results.runs.push({label, width: image.width, height: image.height, codels: image.width * image.height <= 1024 ? codelText(image.pixels) : undefined, words: words.map(String), expected: want.ok ? {numbers: want.numbers.map(String), text: want.text, steps: want.steps} : {fault: want.fault},
    got: got.ok ? {numbers: got.numbers.map(String), text: got.text, steps: got.steps} : {fault: got.fault, error: got.faultName}, cu: got.cu, match, exhausted, signature: got.signature})
  if (exhausted) console.log(`  info ${label} ${words.join(' ')}: ran out of compute (${got.cu} CU) before ${want.ok ? 'finishing' : 'fault ' + want.fault}`)
  else ok(match, `${label} input [${words.join(' ')}]`, `${show(got)}${match ? '' : ' expected ' + show(want.ok ? {...want, ok: true} : want)} · ${got.cu} CU`)
  return got
}

console.log(`Local validator ${RPC} (genesis ${genesis}), easel program ${PROGRAM}`)

console.log('== The site\'s pictures')
const piet = art('piet'), loop = art('loop')
const edited = {...piet, pixels: piet.pixels.slice()}; edited.pixels[40] = edited.pixels[41]
const logo = await upload(piet, 'logo')
await check(logo.canvas, piet, [100], 'logo 80/20')
const ed = await upload(edited, '75/25 edit')
await check(ed.canvas, edited, [100], 'logo edit 75/25')
const lp = await upload(loop, 'loop')
await check(lp.canvas, loop, [5], 'loop')
await check(lp.canvas, loop, [9], 'loop')
for (const name of ['heart', 'bot', 'flower']) { const img = art(name); const c = await upload(img, name); await check(c.canvas, img, [name === 'flower' ? 65 : 21], name) }

console.log('== Name pictures')
for (const text of ['Ada', 'Piet Mondrian', 'é ü ñ', 'Solana!']) {
  const img = makeProgram(text); const c = await upload(img, `name "${text}"`)
  const got = await check(c.canvas, img, [], `name "${text}"`)
  ok(got.text === text, `name "${text}" prints itself on chain`, JSON.stringify(got.text))
}

console.log('== Unseen inputs')
// A fixed seed, different from the corpus's, so the run is reproducible but
// its inputs and pictures are not ones the Rust tests saw.
const r = prng(7_000_001)
for (let k = 0; k < 8; k++) { const n = r.int(1e9); await check(logo.canvas, piet, [n], 'logo random'); await check(ed.canvas, edited, [n], 'edit random') }
for (let k = 0; k < 4; k++) await check(lp.canvas, loop, [r.int(30)], 'loop random')

console.log('== Unseen pictures (corpus subset + fresh random pictures)')
const cases = corpus().filter(c => c.label === 'random' || c.label === 'logo edit')
for (const c of cases.filter((_, i) => i % 12 === 0)) { const u = await upload(c.image, c.label); await check(u.canvas, c.image, c.words, c.label) }
for (let k = 0; k < 10;) {
  const img = randomPicture(r), words = [r.int(50), r.int(50)]
  if (!expected(img, words)) continue
  k++
  const u = await upload(img, 'fresh random'); await check(u.canvas, img, words, 'fresh random')
}

console.log('== Refusals')
async function refuse(what, signers, ixs, want) {
  const res = await submit(signers, ixs)
  const got = faultOf(res.meta)
  results.negatives.push({what, want, got})
  ok(got === want, what, `fault ${got}`)
}
const stranger = keypair(); await airdrop(stranger.address, 2e9)
await refuse('WriteChunk after Seal', [payer], [writeIx({program: PROGRAM, canvas: logo.canvas, authority: payer.address, offset: 0, codels: [1]})], 25)
await refuse('Seal twice', [payer], [sealIx({program: PROGRAM, canvas: logo.canvas, authority: payer.address})], 25)
await refuse('Close a sealed canvas', [payer], [closeIx({program: PROGRAM, canvas: logo.canvas, authority: payer.address, destination: payer.address})], 25)
{
  const cv = keypair(), len = dataLen(4, 4, 16), rent = await rpc.call('getMinimumBalanceForRentExemption', [len])
  const c = {program: PROGRAM, canvas: cv.address, authority: payer.address}
  await submit([payer, cv], [createAccountIx(payer.address, cv.address, rent, len, PROGRAM), initIx({...c, width: 4, height: 4, capacity: 16})])
  await refuse('Run before Seal', [payer], [runIx({program: PROGRAM, canvas: cv.address})], 26)
  await refuse('WriteChunk by a stranger', [stranger], [writeIx({...c, authority: stranger.address, offset: 0, codels: [1]})], 23)
  await refuse('Seal by a stranger', [stranger], [sealIx({...c, authority: stranger.address})], 23)
  await refuse('Codel value 20', [payer], [writeIx({...c, offset: 0, codels: [20]})], 28)
  await refuse('Chunk past the last codel', [payer], [writeIx({...c, offset: 15, codels: [1, 2]})], 29)
  await refuse('InitCanvas twice', [payer, cv], [initIx({...c, width: 4, height: 4, capacity: 16})], 24)
  await refuse('Run with too many input words', [payer], [{...runIx({program: PROGRAM, canvas: logo.canvas}), data: Buffer.alloc(1 + 17 * 8, 3).fill(3, 0, 1)}], 2)
  await refuse('Unknown instruction', [payer], [{programId: PROGRAM, accounts: [{address: cv.address}], data: Buffer.from([9])}], 1)
  const before = BigInt((await rpc.call('getBalance', [payer.address, {commitment: 'confirmed'}])).value)
  const res = await submit([payer], [closeIx({...c, destination: payer.address})])
  const after = BigInt((await rpc.call('getBalance', [payer.address, {commitment: 'confirmed'}])).value)
  const gone = (await rpc.call('getAccountInfo', [cv.address, {commitment: 'confirmed'}])).value === null
  ok(!res.meta.err && gone && after > before, 'Close an unsealed canvas returns its rent to the authority', `${after - before} lamports back`)
}
{
  // Too many blocks: capacity 1 for a picture with 2 blocks.
  const cv = keypair(), len = dataLen(2, 1, 1), rent = await rpc.call('getMinimumBalanceForRentExemption', [len])
  const c = {program: PROGRAM, canvas: cv.address, authority: payer.address}
  await submit([payer, cv], [createAccountIx(payer.address, cv.address, rent, len, PROGRAM), initIx({...c, width: 2, height: 1, capacity: 1}), writeIx({...c, offset: 0, codels: [0, 1]})])
  await refuse('Seal with more blocks than the declared capacity', [payer], [sealIx(c)], 30)
  // InitCanvas without the canvas key signing (an account someone else created).
  const cv2 = keypair(), len2 = dataLen(1, 1, 1), rent2 = await rpc.call('getMinimumBalanceForRentExemption', [len2])
  await submit([payer, cv2], [createAccountIx(payer.address, cv2.address, rent2, len2, PROGRAM)])
  await refuse('InitCanvas without the canvas signature', [stranger], [{...initIx({program: PROGRAM, canvas: cv2.address, authority: stranger.address, width: 1, height: 1, capacity: 1}),
    accounts: [{address: cv2.address, writable: true}, {address: stranger.address, signer: true}]}], 23)
  // Writes stop once a stepwise Seal has started.
  const cv3 = keypair(), len3 = dataLen(3, 1, 3), rent3 = await rpc.call('getMinimumBalanceForRentExemption', [len3])
  const c3 = {program: PROGRAM, canvas: cv3.address, authority: payer.address}
  await submit([payer, cv3], [createAccountIx(payer.address, cv3.address, rent3, len3, PROGRAM), initIx({...c3, width: 3, height: 1, capacity: 3}), writeIx({...c3, offset: 0, codels: [0, 1, 2]})])
  await submit([payer], [sealIx({...c3, budget: 1})])
  await refuse('WriteChunk after a partial Seal', [payer], [writeIx({...c3, offset: 0, codels: [5]})], 32)
  // A look-alike canvas not owned by the easel: the payer's own wallet.
  await refuse('Run on an account the easel does not own', [payer], [runIx({program: PROGRAM, canvas: stranger.address})], 22)
}

console.log('== Compute cost per step')
{
  // A picture that loops until the step budget: measure CU vs steps at several sizes.
  const rows = []
  for (const run of results.runs.filter(x => x.got.steps != null && !x.exhausted)) rows.push([run.got.steps, run.cu])
  rows.sort((a, b) => a[0] - b[0])
  const n = rows.length, mx = rows.reduce((s, r) => s + r[0], 0) / n, my = rows.reduce((s, r) => s + r[1], 0) / n
  const slope = rows.reduce((s, r) => s + (r[0] - mx) * (r[1] - my), 0) / rows.reduce((s, r) => s + (r[0] - mx) ** 2, 0)
  results.cost.perStepFit = {samples: n, cuPerStep: +slope.toFixed(1), baseCu: Math.round(my - slope * mx), maxSteps: rows.at(-1)}
  const limitRuns = results.runs.filter(x => x.expected.fault === 13)
  results.cost.stepLimitRuns = limitRuns.map(x => ({cu: x.cu, reached: !x.exhausted}))
  console.log(`  info ~${slope.toFixed(1)} CU per step + ~${Math.round(my - slope * mx)} CU base (${n} successful runs, up to ${rows.at(-1)?.[0]} steps)`)
}

console.log('== Largest picture')
const pictures = [
  ...[48, 64, 72, 80].map(side => ({name: `${side}×${side} checkerboard (every codel its own block, worst case)`, key: `checker${side}`,
    img: {width: side, height: side, pixels: new Uint8Array(side * side).map((_, i) => ((i % side) + Math.floor(i / side)) % 2 ? 1 : 4)}})),
  ...[64, 128, 256].map(side => ({name: `${side}×${side} tiles of 8×8 (typical)`, key: `tiles${side}`,
    img: {width: side, height: side, pixels: new Uint8Array(side * side).map((_, i) => [0, 4, 8, 12, 16, 1][(((i % side) >> 3) + 2 * (((i / side) | 0) >> 3)) % 6])}})),
]
for (const {name, key, img} of pictures) {
  try {
    const u = await upload(img, name)
    results.cost[key] = {codels: img.width * img.height, sealCu: u.sealCu, largestSealTxCu: u.sealMax, transactions: u.transactions}
    await check(u.canvas, img, [], name)
  } catch (e) {
    results.cost[key] = {codels: img.width * img.height, failed: e.message.slice(0, 600)}
    console.log(`  info ${name}: does not fit — ${e.message.slice(0, 400)}`)
  }
}

results.passed = results.failures === 0
writeFileSync(new URL('./artifacts/local-validator-results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n')
console.log(results.failures ? `\n${results.failures} FAILURE(S)` : '\nAll easel checks passed on the local validator. Nothing was deployed to any public network.')
process.exitCode = results.failures ? 1 : 0
