// Piet MCP tools. Every tool is read-only: nothing here signs, sends a
// transaction, or reads a key file. PNG paths must name a .png file whose
// bytes start with the PNG signature.
import {openSync, readSync, closeSync, fstatSync, existsSync, readFileSync} from 'node:fs'
import {resolve, join, extname} from 'node:path'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {Machine, decode, NAMES, PALETTE as BROWSER_PALETTE, WHITE, BLACK} from '../../dist/piet.js'
import {compile, compileSettlement, CompileError, evaluate, renderText, COMPILER} from '../compiler/index.mjs'
import {loadConfig} from '../rewards/config.mjs'
import {programKey, dayOf} from '../rewards/rules.mjs'
import {ReadOnlyRpc} from './rpc.mjs'
import {explainText, summarise} from './explain.mjs'
import {paintTools, PAINT_PROMPTS, RESOURCES} from './paint-tools.mjs'
export {RESOURCES}

const {PNG} = createRequire(import.meta.url)('pngjs')
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
export const MAX_PNG_BYTES = 1 << 20
const MAX_RUN_CODELS = 1024 * 1024
const sha256 = b => createHash('sha256').update(b).digest('hex')
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'

/** A tool failure shown to the assistant as isError, not a protocol error. */
export class ToolError extends Error {
  constructor(message, data) { super(message); this.data = data }
}

// ------------------------------------------------------------------- input

/** PNG bytes from base64 (optionally a data: URL) or a path to a .png file. */
export function loadPng(value) {
  if (typeof value !== 'string' || !value.trim()) throw new ToolError('png is required: base64 PNG bytes or a path to a .png file.')
  let v = value.trim()
  const dataUrl = v.match(/^data:image\/png;base64,/i)
  if (dataUrl) v = v.slice(dataUrl[0].length)
  if (dataUrl || /^iVBORw0KGg/.test(v)) {
    const bytes = Buffer.from(v.replace(/\s+/g, ''), 'base64')
    if (bytes.length > MAX_PNG_BYTES) throw new ToolError(`The PNG is ${bytes.length} bytes. The limit is ${MAX_PNG_BYTES}.`)
    if (!bytes.subarray(0, 8).equals(SIGNATURE)) throw new ToolError('The base64 data is not a PNG.')
    return {bytes, source: 'base64'}
  }
  const path = resolve(v)
  if (extname(path).toLowerCase() !== '.png') throw new ToolError('Only .png files can be read. Pass the picture as base64 or as a path ending in .png.')
  let fd
  try { fd = openSync(path, 'r') } catch (e) { throw new ToolError(`Cannot open ${path}: ${e.code ?? e.message}`) }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new ToolError(`${path} is not a file.`)
    if (st.size > MAX_PNG_BYTES) throw new ToolError(`${path} is ${st.size} bytes. The limit is ${MAX_PNG_BYTES}.`)
    const head = Buffer.alloc(8)
    if (readSync(fd, head, 0, 8, 0) !== 8 || !head.equals(SIGNATURE)) throw new ToolError(`${path} is not a PNG file.`)
    const bytes = Buffer.alloc(st.size)
    let at = 0
    while (at < st.size) { const n = readSync(fd, bytes, at, st.size - at, at); if (!n) break; at += n }
    return {bytes: bytes.subarray(0, at), source: path}
  } finally { closeSync(fd) }
}

function decodeRgba(bytes) {
  let png
  try { png = PNG.sync.read(bytes, {checkCRC: true}) } catch (e) { throw new ToolError('The PNG could not be decoded: ' + e.message) }
  if (png.width * png.height > MAX_RUN_CODELS) throw new ToolError(`The picture is ${png.width}x${png.height}. The limit here is ${MAX_RUN_CODELS} codels.`)
  return png
}

const compileErrorData = e => ({code: e.code, message: e.message, at: e.at ?? null, ...(e.detail !== undefined ? {detail: e.detail} : {})})
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x)

// ------------------------------------------------------------------- inspect

const RGB_INDEX = new Map(BROWSER_PALETTE.map((s, i) => [parseInt(s.slice(1), 16), i]))

/** Largest k > 1 such that the picture looks like 1-codel art scaled up k times. */
function apparentScale(width, height, pixels) {
  const g = (a, b) => b ? g(b, a % b) : a
  let k = g(width, height)
  // Shrink k to the gcd of all horizontal and vertical run lengths.
  for (let y = 0; y < height && k > 1; y++) {
    let run = 1
    for (let x = 1; x <= width; x++) {
      if (x < width && pixels[y * width + x] === pixels[y * width + x - 1]) run++
      else { k = g(k, run); run = 1 }
    }
  }
  for (let x = 0; x < width && k > 1; x++) {
    let run = 1
    for (let y = 1; y <= height; y++) {
      if (y < height && pixels[y * width + x] === pixels[(y - 1) * width + x]) run++
      else { k = g(k, run); run = 1 }
    }
  }
  return k
}

export function inspectPng({png}) {
  const {bytes, source} = loadPng(png)
  const img = decodeRgba(bytes)
  const {width, height, data} = img
  const pixels = new Int16Array(width * height)
  const bad = [], counts = new Array(20).fill(0)
  let badCount = 0
  for (let i = 0; i < pixels.length; i++) {
    const p = i * 4, c = RGB_INDEX.get((data[p] << 16) | (data[p + 1] << 8) | data[p + 2])
    if (c === undefined || data[p + 3] !== 255) {
      pixels[i] = -1; badCount++
      if (bad.length < 10) bad.push({x: i % width, y: Math.floor(i / width), rgba: '#' + [data[p], data[p + 1], data[p + 2], data[p + 3]].map(v => v.toString(16).padStart(2, '0')).join('')})
    } else { pixels[i] = c; counts[c]++ }
  }
  // Colour blocks: 4-connected codels of one colour (white and black excluded).
  const label = new Int32Array(pixels.length).fill(-1), blocks = []
  for (let seed = 0; seed < pixels.length; seed++) {
    if (label[seed] >= 0 || pixels[seed] < 0 || pixels[seed] >= WHITE) continue
    const cells = [seed], id = blocks.length
    label[seed] = id
    for (let k = 0; k < cells.length; k++) {
      const x = cells[k] % width, y = (cells[k] - x) / width
      for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
        const nx = x + dx, ny = y + dy, n = ny * width + nx
        if (nx >= 0 && ny >= 0 && nx < width && ny < height && label[n] < 0 && pixels[n] === pixels[seed]) { label[n] = id; cells.push(n) }
      }
    }
    blocks.push({colour: NAMES[pixels[seed]], size: cells.length, x: seed % width, y: Math.floor(seed / width)})
  }
  let compilerHeader
  try { compile(bytes); compilerHeader = {compiles: true} } catch (e) {
    compilerHeader = e instanceof CompileError ? {compiles: false, error: compileErrorData(e)} : {compiles: false, error: {message: e.message}}
  }
  const scale = badCount ? 1 : apparentScale(width, height, pixels)
  return {
    source, bytes: bytes.length, sha256: sha256(bytes),
    size: {width, height, codels: width * height},
    codelSize: 1,
    codelNote: scale > 1
      ? `Piet Studio reads 1 pixel as 1 codel. This picture looks like ${scale}x${scale}-pixel codels; it will run as is, but every block is ${scale * scale} times larger, so Push values change. Shrink it by ${scale} to get 1-pixel codels.`
      : 'Piet Studio reads 1 pixel as 1 codel.',
    apparentCodelSize: scale,
    palette: {ok: badCount === 0, nonPietPixels: badCount, examples: bad,
      note: badCount ? 'Only the 20 opaque Piet colours are allowed. Repaint the listed pixels.' : 'All pixels are opaque Piet colours.'},
    blocks: {
      count: blocks.length,
      white: counts[WHITE], black: counts[BLACK],
      largest: [...blocks].sort((a, b) => b.size - a.size || a.y - b.y || a.x - b.x).slice(0, 10),
      startsOn: pixels[0] >= 0 ? NAMES[pixels[0]] : 'not a Piet colour',
    },
    colours: Object.fromEntries(counts.map((n, i) => [NAMES[i], n]).filter(([, n]) => n)),
    compiler: compilerHeader,
  }
}

// ------------------------------------------------------------------- run

export function runPng({png, input, maxSteps}) {
  const {bytes, source} = loadPng(png)
  const img = decodeRgba(bytes)
  let image
  try { image = decode(img) } catch (e) { throw new ToolError(e.message) }
  if (input !== undefined && input !== null && typeof input !== 'number' && typeof input !== 'string') throw new ToolError('input must be a number or a string.')
  const limit = maxSteps === undefined ? 10000 : Number(maxSteps)
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) throw new ToolError('maxSteps must be a whole number from 1 to 10000.')
  const m = new Machine(image, input === undefined || input === null ? '' : String(input))
  const numbers = [], trace = []
  while (!m.done && m.steps < limit) {
    const before = m.output.length
    if (!m.step()) { if (m.action.startsWith('Write number') && m.output.length > before) numbers.push(m.output.slice(before)); break }
    if (m.action.startsWith('Write number')) numbers.push(m.output.slice(before))
    if (trace.length < 200) trace.push(m.action)
  }
  const stoppedByLimit = !m.done && m.steps >= limit
  return {
    source, interpreter: 'dist/piet.js (reference)',
    input: input ?? '', output: m.output, numbers, steps: m.steps,
    finished: m.done && !m.error, error: m.error || (stoppedByLimit ? `Stopped at maxSteps (${limit}).` : null),
    actions: trace, actionsTruncated: m.steps > trace.length,
  }
}

// ------------------------------------------------------------------- compile

export async function compilePng({png, recipients, build, amount}) {
  const {bytes, source} = loadPng(png)
  let r
  try { r = recipients ? compileSettlement(bytes, recipients) : compile(bytes) } catch (e) {
    if (e instanceof CompileError) throw new ToolError(`Compile error [${e.code}]: ${e.message}`, {ok: false, source, error: compileErrorData(e)})
    throw e
  }
  const out = {
    ok: true, source, compiler: COMPILER, kind: recipients ? 'settlement' : 'calculator',
    programKey: programKey(r.manifest),
    actions: r.manifest.trace.actions,
    listing: r.listing,
    generatedRust: r.crate['src/generated.rs'],
    ...(r.crate['src/recipients.rs'] ? {recipientsRust: r.crate['src/recipients.rs']} : {}),
    manifest: {...r.manifest, trace: {ending: r.manifest.trace.ending, actions: r.manifest.trace.actions, steps: r.manifest.trace.steps.length}},
  }
  if (amount !== undefined) {
    if (!/^[0-9]{1,20}$/.test(String(amount))) throw new ToolError('amount must be an unsigned 64-bit whole number.')
    const e = evaluate(r.ir, BigInt(amount))
    out.evaluation = e.ok ? {amount: String(amount), numbers: e.numbers.map(String), text: renderText(r.manifest, e.numbers)} : {amount: String(amount), fault: e.fault}
  }
  out.build = build ? await buildSbf(r.crate) : {status: 'skipped', note: 'Pass build: true to build the sBPF executable with the pinned toolchain (Linux, or WSL on Windows).'}
  return out
}

async function buildSbf(crate) {
  let buildCrate
  try { ({buildCrate} = await import('../scripts/build.mjs')) } catch (e) { return {status: 'unavailable', reason: 'Build script missing: ' + e.message} }
  try {
    const {so, buildInfo} = await buildCrate(crate, {timeoutMs: 300000})
    return {status: 'built', bytes: so.length, sha256: sha256(so), buildInfo}
  } catch (e) {
    const reason = e.message.replace(/\0/g, '').trim() // wsl.exe writes UTF-16 to stderr
    // An empty reason on Windows usually means the WSL distro is missing.
    const missing = /unavailable|ENOENT|no distribution|not installed|command not found|No such file/i.test(reason) || (process.platform === 'win32' && /^Build failed:?$/.test(reason))
    return {status: missing ? 'unavailable' : 'failed', reason,
      note: 'The pinned Solana toolchain (backend/toolchain.env) is needed. On Windows it runs in WSL (PIET_WSL_DISTRO, default Ubuntu).'}
  }
}

// ------------------------------------------------------------------- is_new

const readJsonl = path => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })

export function isNew({png}) {
  const {bytes, source} = loadPng(png)
  let r
  try { r = compile(bytes) } catch (e) {
    if (e instanceof CompileError) return {source, compiles: false, error: compileErrorData(e), programKey: null, isNew: false,
      note: 'Only pictures that compile can be submitted to Daily Paint Pay.'}
    throw e
  }
  const key = programKey(r.manifest)
  const base = {source, compiles: true, programKey: key, day: dayOf(), actions: r.manifest.trace.actions,
    printsNumber: r.manifest.ir.outputs.some(o => o.kind === 'number')}
  let config
  try { config = loadConfig() } catch (e) { return {...base, isNew: 'unknown', reason: 'Rewards config could not be read: ' + e.message} }
  const file = join(config.dataDir, 'submissions.jsonl')
  if (!existsSync(config.dataDir)) return {...base, isNew: 'unknown', reason: `No rewards data folder at ${config.dataDir} (set PIET_REWARDS_CONFIG to point at the service's config).`}
  const subs = existsSync(file) ? readJsonl(file) : []
  const taken = subs.find(s => s.programKey === key)
  return {...base, isNew: !taken, submissionsChecked: subs.length, dataDir: config.dataDir,
    ...(taken ? {firstSubmitted: taken.day, note: 'This calculation was submitted before. Recolouring or moving pixels does not make a new program.'} : {})}
}

// ------------------------------------------------------------------- verify

export async function verifyProgram({address, rpc, png, recipients}) {
  if (typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new ToolError('address must be a base58 Solana program address.')
  if (recipients !== undefined && (!Array.isArray(recipients) || !recipients.every(r => typeof r === 'string'))) throw new ToolError('recipients must be an array of addresses in output order.')
  let client
  try { client = new ReadOnlyRpc(rpc) } catch (e) { throw new ToolError(e.message) }
  const deploy = await import('../deploy/piet-deploy.mjs')
  try {
    const genesis = await client.call('getGenesisHash')
    const network = deploy.NETWORKS[genesis] ?? 'unknown (local or private cluster)'
    const acct = (await client.call('getAccountInfo', [address, {encoding: 'base64', commitment: 'confirmed'}])).value
    const out = {address, rpc: client.url, network, genesis}
    if (!acct) return {...out, status: 'not-found', reason: 'No account at this address on this cluster.'}
    out.owner = acct.owner; out.executable = acct.executable; out.lamports = acct.lamports
    if (!acct.executable) return {...out, status: 'not-a-program', reason: 'The account is not an executable program.'}
    if (acct.owner !== UPGRADEABLE) {
      const d = Buffer.from(acct.data[0], 'base64')
      return {...out, status: 'found', loader: acct.owner, upgradeAuthority: null, permanent: true, size: d.length, sha256: sha256(d),
        note: 'Not owned by the upgradeable loader, so it cannot be upgraded. Comparison with a build covers upgradeable-loader programs only.'}
    }
    const d = await deploy.deployed(client, address)
    if (d.status !== 'found') return {...out, status: 'unavailable', reason: d.reason}
    let end = d.elf.length
    while (end > 0 && d.elf[end - 1] === 0) end--
    Object.assign(out, {status: 'found', loader: UPGRADEABLE, programData: d.programData, upgradeAuthority: d.upgradeAuthority,
      permanent: d.upgradeAuthority === null, lastDeploySlot: d.lastDeploySlot, checkedSlot: d.contextSlot,
      size: d.elf.length, sha256: sha256(d.elf), sha256Trimmed: sha256(d.elf.subarray(0, end)), trimmedSize: end,
      authorityNote: d.upgradeAuthority === null ? 'Permanent: nobody can change this program.' : `Upgradeable: ${d.upgradeAuthority} can replace this program at any time.`})
    if (png === undefined) return {...out, comparison: {status: 'not-requested', note: 'Pass png (and recipients for a settlement program) to compare with a fresh pinned build.'}}
    const {bytes} = loadPng(png)
    try {
      const v = await deploy.verify(client, address, bytes, recipients)
      out.comparison = {status: v.status, rebuiltExecutableSha256: v.rebuiltExecutableSha256, deployedExecutableSha256: v.deployedExecutableSha256,
        buildBytes: v.buildBytes, toolchain: v.toolchain, rule: v.rule, recipients: v.recipients, note: v.note ?? v.reason}
    } catch (e) {
      if (e instanceof CompileError) out.comparison = {status: 'compile-error', error: compileErrorData(e)}
      else out.comparison = {status: 'unavailable', reason: e.message, note: 'Comparing needs the pinned Solana toolchain (Linux, or WSL on Windows).'}
    }
    return out
  } catch (e) {
    if (e instanceof ToolError) throw e
    throw new ToolError(e.message)
  }
}

// ------------------------------------------------------------------- explain

export async function explainError({log, signature, rpc}) {
  if (log !== undefined && log !== null) {
    const r = explainText(log)
    return {...r, summary: summarise(r)}
  }
  if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new ToolError('Pass log (error text or logs), or signature with rpc.')
  let client
  try { client = new ReadOnlyRpc(rpc) } catch (e) { throw new ToolError(e.message) }
  let tx
  try { tx = await client.call('getTransaction', [signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}]) } catch (e) { throw new ToolError(e.message) }
  if (!tx) return {signature, found: false, summary: 'The RPC has no record of this transaction (wrong cluster, too old for this node, or not confirmed).'}
  const err = tx.meta?.err ?? null, logs = tx.meta?.logMessages ?? []
  const r = explainText(json(err) + '\n' + logs.join('\n'))
  return {signature, found: true, slot: tx.slot, succeeded: err === null, err, logs, ...r, summary: err === null ? 'The transaction succeeded.' : summarise({...r, err})}
}

// ------------------------------------------------------------------- registry

const pngProp = {type: 'string', description: 'The picture: base64 PNG bytes (a data:image/png;base64, prefix is fine) or a path to a .png file.'}
const ro = {readOnlyHint: true, destructiveHint: false, idempotentHint: true}

export const TOOLS = [
  {name: 'inspect_png', title: 'Inspect a Piet picture',
    description: 'Reads a Piet PNG: size, codel size (1 pixel = 1 codel), colour blocks, colour counts, and whether every pixel is one of the 20 Piet colours. Also says whether the compiler accepts it.',
    inputSchema: {type: 'object', properties: {png: pngProp}, required: ['png'], additionalProperties: false},
    annotations: {...ro, openWorldHint: false}, run: inspectPng},
  {name: 'run_png', title: 'Run a Piet picture',
    description: 'Runs the picture with the reference browser interpreter (dist/piet.js), exactly as Piet Studio does. Returns the text output, each written number in order, and the step count. The Piet logo with input 100 prints 20 then 80.',
    inputSchema: {type: 'object', properties: {png: pngProp, input: {type: ['number', 'string'], description: 'Input read by Read number / Read character, e.g. 100.'},
      maxSteps: {type: 'integer', minimum: 1, maximum: 10000, description: 'Stop after this many steps (default and maximum 10000).'}}, required: ['png'], additionalProperties: false},
    annotations: {...ro, openWorldHint: false}, run: runPng},
  {name: 'compile_png', title: 'Compile a Piet picture for Solana',
    description: 'Compiles the picture with the Piet to Solana compiler: manifest, readable instruction listing, and the generated Rust. A picture the compiler cannot handle gives a compile error with a code and codel position. Does not build sBPF unless build is true (needs the pinned toolchain; reported as unavailable otherwise). Never deploys.',
    inputSchema: {type: 'object', properties: {png: pngProp,
      recipients: {type: 'array', items: {type: 'string'}, description: 'Optional: one Solana address per written number, in output order, to compile a settlement program instead of a calculator.'},
      amount: {type: ['integer', 'string'], description: 'Optional: evaluate the compiled calculation for this u64 amount.'},
      build: {type: 'boolean', description: 'Also build the sBPF executable with the pinned toolchain. Default false. Slow.'}}, required: ['png'], additionalProperties: false},
    annotations: {...ro, openWorldHint: false}, run: compilePng},
  {name: 'is_new', title: 'Check if a painting is a new program',
    description: 'Computes the program key (the compiled calculation, independent of colours and pixel positions) and checks the local Daily Paint Pay records for an earlier submission. Says "unknown" if no rewards data is available here. Submits nothing.',
    inputSchema: {type: 'object', properties: {png: pngProp}, required: ['png'], additionalProperties: false},
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false}, run: isNew},
  {name: 'verify_program', title: 'Verify a deployed Piet program',
    description: 'Reads a program account over Solana JSON-RPC (read-only methods only): owner, upgrade authority or permanent, size and SHA-256. With png, also rebuilds the picture with the pinned toolchain and reports match or mismatch. Never signs or sends anything.',
    inputSchema: {type: 'object', properties: {address: {type: 'string', description: 'Program address (base58).'},
      rpc: {type: 'string', description: 'RPC URL, or mainnet-beta, devnet, testnet or localnet.'}, png: pngProp,
      recipients: {type: 'array', items: {type: 'string'}, description: 'For a settlement program: the compiled recipient addresses, in output order.'}},
    required: ['address', 'rpc'], additionalProperties: false},
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true}, run: verifyProgram},
  {name: 'explain_error', title: 'Explain a Solana or Piet program error',
    description: 'Explains a failed transaction: maps custom program error codes to the Piet calculator, settlement and Daily Paint Pay vault fault names, and recognises common Solana errors. Pass log (error text, JSON error or program logs), or signature with rpc to fetch the transaction read-only.',
    inputSchema: {type: 'object', properties: {log: {type: ['string', 'object'], description: 'Error message, err JSON or program logs.'},
      signature: {type: 'string', description: 'Transaction signature to look up instead of log.'}, rpc: {type: 'string', description: 'RPC URL or cluster name, with signature.'}},
    additionalProperties: false},
    annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true}, run: explainError},
  ...paintTools({loadPng, decodeRgba, ToolError}),
]

export const PROMPTS = [
  {name: 'explain_picture', title: 'Explain a Piet picture',
    description: 'Inspect, run and compile a picture, then explain what it calculates in plain English.',
    arguments: [{name: 'png', description: 'Path to a .png file', required: true}, {name: 'input', description: 'Amount to run it with (default 100)', required: false}],
    render: a => `Use the Piet tools on the picture at ${a.png}. Call inspect_png, then run_png with input ${a.input || 100}, then compile_png. Explain in plain English what the picture calculates, list its outputs in order, and if it does not compile, say which codel to change and why.`},
  {name: 'check_deployment', title: 'Check a deployed Piet program',
    description: 'Verify a program address against its picture before trusting it with funds.',
    arguments: [{name: 'address', description: 'Program address', required: true}, {name: 'rpc', description: 'RPC URL or cluster name', required: true}, {name: 'png', description: 'Path to the source .png', required: false}],
    render: a => `Call verify_program with address ${a.address} and rpc ${a.rpc}${a.png ? ` and png ${a.png}` : ''}. Report whether the program is permanent or who can upgrade it, its size and SHA-256${a.png ? ', and whether it matches a fresh build of the picture' : ''}. Do not send or sign anything.`},
  ...PAINT_PROMPTS,
]

export const toolJson = json
