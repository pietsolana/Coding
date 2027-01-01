// Client for the Piet easel (backend/easel/): PNG -> codels -> canvas account
// -> Seal -> Run. No dependencies beyond the repo's own Solana helpers.
//
//   const image = pngImage(bytes)
//   const plan = canvasPlan({image, payer, canvas, program, rentLamports})
//   for (const tx of plan.transactions) await send(tx.signers, tx.instructions)
//   const result = await runCanvas(rpc, {payer, program, canvas, words: [100n]})
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {decode} from '../../dist/piet.js'
import {buildTx, createAccountIx, b58decode, COMPUTE_BUDGET} from '../verify/solana.mjs'
import {countBlocks, blockSizes, FAULTS, MAX_INPUTS} from './reference.mjs'

const {PNG} = createRequire(import.meta.url)('pngjs')

export const HEADER = 88, BLOCK_BYTES = 36, MAX_CODELS = 65536
export const IX = Object.freeze({INIT: 0, WRITE: 1, SEAL: 2, RUN: 3, CLOSE: 4})
/** Codels per WriteChunk transaction, and in the creating transaction. */
export const CHUNK = 1000, FIRST_CHUNK = 800
/** Compute units the client asks for (the per-transaction maximum). */
export const MAX_CU = 1_400_000
/** Default program heap; Seal needs 2 bytes per codel. */
export const DEFAULT_HEAP = 32 * 1024

/** PNG bytes -> {width, height, pixels} using the browser's own decoder (exact colours only). */
export const pngImage = bytes => decode(PNG.sync.read(bytes))

export function dataLen(width, height, capacity) {
  const n = width * height
  if (!n || n > MAX_CODELS || capacity > n || capacity > 0xfffe) throw new Error(`Unsupported canvas ${width}×${height}`)
  return HEADER + 3 * n + BLOCK_BYTES * capacity
}

/** The hash Seal stores: sha256(width u16 LE ‖ height u16 LE ‖ codels). Match it to a PNG with this. */
export function canvasHash({width, height, pixels}) {
  const dims = Buffer.alloc(4); dims.writeUInt16LE(width, 0); dims.writeUInt16LE(height, 2)
  return createHash('sha256').update(dims).update(Buffer.from(pixels)).digest()
}

const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b }
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b }
const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b }

export const computeLimitIx = units => ({programId: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.from([2]), u32(units)])})
export const heapFrameIx = bytes => ({programId: COMPUTE_BUDGET, accounts: [], data: Buffer.concat([Buffer.from([1]), u32(bytes)])})

export const initIx = ({program, canvas, authority, width, height, capacity}) => ({programId: program,
  accounts: [{address: canvas, writable: true, signer: true}, {address: authority, signer: true}],
  data: Buffer.concat([Buffer.from([IX.INIT]), u16(width), u16(height), u16(capacity)])})
export const writeIx = ({program, canvas, authority, offset, codels}) => ({programId: program,
  accounts: [{address: canvas, writable: true}, {address: authority, signer: true}],
  data: Buffer.concat([Buffer.from([IX.WRITE]), u32(offset), Buffer.from(codels)])})
export const sealIx = ({program, canvas, authority, budget}) => ({programId: program,
  accounts: [{address: canvas, writable: true}, {address: authority, signer: true}],
  data: budget == null ? Buffer.from([IX.SEAL]) : Buffer.concat([Buffer.from([IX.SEAL]), u32(budget)])})

/** Seal work per transaction. Measured on the local validator: about 155 CU
 * per codel in large blocks and 430 CU per single-codel block. */
export const SEAL_WORK = 6000
/** Extra work per block, as canvas::BLOCK_WORK. */
export const BLOCK_WORK = 2
/** The largest single colour block one Seal transaction can label. */
export const MAX_SEAL_BLOCK = 7000

/**
 * Splits Seal into transactions, mirroring canvas::label_step: whole blocks,
 * at most SEAL_WORK work each. Returns [null] when one plain Seal is enough,
 * otherwise the budget for each Seal call in order.
 */
export function sealBudgets(image, limit = SEAL_WORK) {
  const sizes = blockSizes(image), budgets = []
  // The first call also checks every colour and clears the labels.
  let work = 0, room = limit - Math.ceil(sizes.length / 32)
  for (let seed = 0; seed < sizes.length; seed++) {
    const cost = sizes[seed] > 0 ? sizes[seed] + BLOCK_WORK : 1
    if (sizes[seed] > MAX_SEAL_BLOCK) throw new Error(`A colour block of ${sizes[seed]} codels is too big to seal in one transaction (limit ${MAX_SEAL_BLOCK})`)
    if (work > 0 && work + cost > room) { budgets.push(work); work = 0; room = limit }
    work += cost
  }
  budgets.push(work)
  return budgets.length === 1 ? [null] : budgets
}
export const runIx = ({program, canvas, words = []}) => {
  if (words.length > MAX_INPUTS) throw new Error(`Run takes at most ${MAX_INPUTS} input words`)
  return {programId: program, accounts: [{address: canvas}], data: Buffer.concat([Buffer.from([IX.RUN]), ...words.map(u64)])}
}
export const closeIx = ({program, canvas, authority, destination}) => ({programId: program,
  accounts: [{address: canvas, writable: true}, {address: authority, signer: true, writable: true}, {address: destination, writable: true}],
  data: Buffer.from([IX.CLOSE])})

/** Heap Seal needs, rounded up to whole KiB (RequestHeapFrame wants multiples of 1,024). */
export const sealHeap = n => Math.max(DEFAULT_HEAP, Math.ceil(2 * n / 1024) * 1024)

/**
 * Every transaction to put a picture on chain, in order. payer and canvas are
 * keypairs ({address, sign}); the payer is the canvas authority.
 * Returns {capacity, dataLen, hash, transactions: [{label, signers, instructions}]}.
 */
export function canvasPlan({image, payer, canvas, program, rentLamports}) {
  const {width, height} = image, pixels = Uint8Array.from(image.pixels), n = width * height
  const capacity = countBlocks(image)
  const len = dataLen(width, height, capacity)
  const c = {program, canvas: canvas.address, authority: payer.address}
  const transactions = []
  const first = pixels.subarray(0, Math.min(FIRST_CHUNK, n))
  transactions.push({label: 'Create canvas account + InitCanvas + first codels', signers: [payer, canvas], instructions: [
    createAccountIx(payer.address, canvas.address, rentLamports, len, program),
    initIx({...c, width, height, capacity}),
    writeIx({...c, offset: 0, codels: first}),
  ]})
  for (let at = first.length; at < n; at += CHUNK)
    transactions.push({label: `WriteChunk codels ${at}–${Math.min(n, at + CHUNK) - 1}`, signers: [payer],
      instructions: [writeIx({...c, offset: at, codels: pixels.subarray(at, Math.min(n, at + CHUNK))})]})
  const seal = [computeLimitIx(MAX_CU)]
  if (sealHeap(n) > DEFAULT_HEAP) seal.push(heapFrameIx(sealHeap(n)))
  const budgets = sealBudgets(image)
  budgets.forEach((budget, i) => transactions.push({
    label: i === budgets.length - 1 ? 'Seal (blocks + sha256, then frozen)' : `Seal part ${i + 1} of ${budgets.length} (blocks)`,
    signers: [payer], instructions: [...seal, sealIx({...c, budget: i === budgets.length - 1 && budgets.length > 1 ? 0xffffffff : budget})]}))
  return {capacity, dataLen: len, hash: canvasHash(image), transactions}
}

/** Builds a transaction and checks it fits Solana's 1,232-byte packet. */
export function wire(signers, blockhash, instructions) {
  const tx = buildTx(signers, blockhash, instructions)
  const bytes = Buffer.from(tx.wire, 'base64').length
  if (bytes > 1232) throw new Error(`Transaction is ${bytes} bytes (limit 1,232)`)
  return {...tx, bytes}
}

/** Decodes a canvas account's data. */
export function readCanvasData(d) {
  d = Buffer.from(d)
  if (d.length < HEADER || d.subarray(0, 8).toString('latin1') !== 'PIETCNV1') throw new Error('Not a Piet canvas')
  const width = d.readUInt16LE(40), height = d.readUInt16LE(42), n = width * height
  return {authority: d.subarray(8, 40), width, height, capacity: d.readUInt16LE(44), sealed: d[46] === 1, blocks: d.readUInt16LE(48),
    hash: d.subarray(56, 88), pixels: d.subarray(HEADER, HEADER + n)}
}

/** Parses a Run transaction's result: numbers from return data, text and steps from the logs. */
export function runResult(meta) {
  if (meta.err) {
    const code = meta.err?.InstructionError?.[1]?.Custom
    return {ok: false, fault: code ?? null, faultName: code != null ? FAULTS[code] : JSON.stringify(meta.err), cu: meta.computeUnitsConsumed, logs: meta.logMessages}
  }
  const raw = meta.returnData ? Buffer.from(meta.returnData.data[0], 'base64') : Buffer.alloc(0)
  const numbers = []
  for (let i = 0; i + 8 <= raw.length; i += 8) numbers.push(raw.readBigUInt64LE(i))
  const logs = meta.logMessages || []
  const stepsLine = logs.find(l => l.startsWith('Program log: piet: '))
  const textLine = logs.find(l => l.startsWith('Program log: piet text: '))
  return {ok: true, numbers, text: textLine ? textLine.slice('Program log: piet text: '.length) : null,
    steps: stepsLine ? Number(stepsLine.match(/piet: (\d+) steps/)[1]) : null, cu: meta.computeUnitsConsumed, logs}
}

/** Sends one Run and returns runResult(). */
export async function runCanvas(rpc, {payer, program, canvas, words = [], units = MAX_CU}) {
  const {value} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const tx = wire([payer], value.blockhash, [computeLimitIx(units), runIx({program, canvas, words})])
  await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', skipPreflight: true}])
  await rpc.waitFor([tx.signature])
  const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
  return {...runResult(got.meta), signature: tx.signature}
}

export {b58decode}
