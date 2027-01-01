// AI paints programs, backend side. Wraps the shared painter (dist/paintcore.js)
// with a real PNG file and a second, independent proof: the Solana compiler
// compiles the exact PNG bytes and its reference evaluator must agree with the
// browser interpreter on every proof input. A split can also be compiled into
// a settlement program with recipient addresses. Read-only: nothing is built
// into sBPF, deployed, signed or sent here.
//
//   node backend/paint/index.mjs "a 70/30 split between two wallets" [out.png]
import {createRequire} from 'node:module'
import {writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {paint as paintImage, normalise, AGENT_PROMPTS, strokeOrder} from '../../dist/paintcore.js'
import {PALETTE} from '../compiler/palette.mjs'
import {compile, compileSettlement, evaluate, CompileError, COMPILER} from '../compiler/index.mjs'
export {AGENT_PROMPTS, normalise}

const {PNG} = createRequire(import.meta.url)('pngjs')
const sha256 = b => createHash('sha256').update(b).digest('hex')

/** Opaque RGB PNG, one pixel per codel, no colour-management chunks. */
export function toPng({width, height, pixels}) {
  const png = new PNG({width, height})
  for (let i = 0; i < pixels.length; i++) { png.data.writeUIntBE(PALETTE[pixels[i]], i * 4, 3); png.data[i * 4 + 3] = 255 }
  return PNG.sync.write(png, {colorType: 2})
}

const inputWords = (ir, input) => {
  const words = input === '' ? [] : [BigInt(input)]
  return ir.kind === 'machine' ? words : (words[0] ?? 0n)
}

/** Compiler-side proof: compile the PNG bytes and evaluate each proof input. */
export function compilerProof(png, spec, runs, recipients) {
  // Solana programs return numbers; a picture that only writes text stays a browser program.
  if (spec.kind === 'text') return {ok: true, compiles: false, applies: false, reason: 'Text pictures run in the browser. A Solana program returns numbers, so the compiler only takes pictures that write numbers.'}
  let r
  try { r = recipients ? compileSettlement(png, recipients) : compile(png) } catch (e) {
    if (e instanceof CompileError) return {ok: false, compiles: false, error: {code: e.code, message: e.message, at: e.at ?? null}}
    throw e
  }
  const ir = r.ir, machine = ir.kind === 'machine'
  const checks = runs.map(run => {
    const e = evaluate(ir, inputWords(ir, run.input))
    if (!e.ok) return {input: run.input, fault: e.fault, agrees: false}
    // Numbers are what a Solana program returns; text only exists off chain.
    const got = spec.kind === 'text' ? e.text : e.numbers.map(String).join('\n')
    return {input: run.input, numbers: e.numbers.map(String), agrees: got === run.output}
  })
  const exact = machine ? ir.exact : true
  const outputs = ir.numberOutputs
  const out = {ok: checks.every(c => c.agrees), compiles: true, compiler: `${COMPILER.name} ${COMPILER.version}`,
    path: machine ? `state machine (${ir.states.length} states)` : 'straight line', exactOutputs: exact, numberOutputs: outputs,
    generatedRsSha256: r.manifest.generatedRsSha256, checks}
  if (spec.kind === 'split') {
    const conserves = checks.every(c => c.numbers && c.numbers.reduce((a, b) => a + BigInt(b), 0n) === BigInt(c.input))
    out.settlement = recipients
      ? {compiled: true, recipients: r.manifest.recipients, crateSha256: r.manifest.crateSha256, conserves,
        note: 'Recipients are compiled into the program. Build it with compile_png build: true, then deploy with your own wallet.'}
      : {ready: exact && outputs === spec.outputs && conserves, conserves, needs: `${outputs} recipient address${outputs === 1 ? '' : 'es'}, in output order`}
  }
  return out
}

/**
 * Paints a program and proves it twice (interpreter, then compiler).
 * Returns {ok, spec, png (Buffer), width, height, proof} or {ok: false, error}.
 */
export function paintProgram(spec, {recipients, start} = {}) {
  const r = paintImage(spec, {start})
  if (!r.ok) return r
  if (recipients != null) {
    if (r.spec.kind !== 'split') return {ok: false, spec: r.spec, error: 'Recipients only apply to a split.'}
    if (!Array.isArray(recipients) || recipients.length !== r.spec.outputs) return {ok: false, spec: r.spec, error: `This split has ${r.spec.outputs} shares, so give ${r.spec.outputs} recipient addresses in order.`}
  }
  const png = toPng(r.image)
  const compiler = compilerProof(png, r.spec, r.proof.runs, recipients ?? null)
  if (compiler.error?.code === 'recipients') return {ok: false, spec: r.spec, error: compiler.error.message}
  const {order} = strokeOrder(r.image, r.proof.runs[0].input)
  return {
    ok: r.proof.ok && compiler.ok, spec: r.spec, png, width: r.image.width, height: r.image.height, sha256: sha256(png),
    proof: {interpreter: r.proof, compiler, blocksVisited: order.length, candidatesTried: r.tried},
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [request = 'a 70/30 split between two wallets', out] = process.argv.slice(2)
  const r = paintProgram(request)
  if (!r.png) { console.error(r.error); process.exit(1) }
  console.log(`${r.spec.summary}: ${r.width}x${r.height}, ${r.ok ? 'proved' : 'NOT proved'}`)
  for (const run of r.proof.interpreter.runs) console.log(`  input ${JSON.stringify(run.input)} -> ${JSON.stringify(run.output)} ${run.match ? 'ok' : 'MISMATCH'}`)
  console.log(`  compiler: ${r.proof.compiler.compiles ? r.proof.compiler.path + (r.proof.compiler.ok ? ', agrees' : ', DISAGREES') : (r.proof.compiler.error?.message ?? r.proof.compiler.reason)}`)
  if (out) { writeFileSync(out, r.png); console.log('Wrote', out) }
}
