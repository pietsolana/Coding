// Piet → Solana compiler. Pure function of the PNG bytes: no file names,
// paths, timestamps or input amounts influence the output.
import {readFileSync} from 'node:fs'
import {readPietPng, canonicalPixels, sha256, LIMITS as PNG_LIMITS} from './png.mjs'
import {trace, actionText, TRACE_LIMITS} from './trace.mjs'
import {LOWER_LIMITS} from './lower.mjs'
import {emitRust, listing, emitMachineRust, machineListing} from './emit.mjs'
import {MACHINE_LIMITS, stateAction} from './machine.mjs'
import {CompileError} from './errors.mjs'
import {analyse, evaluate} from './core.mjs'
export {CompileError}
export {evaluate}

export const COMPILER = Object.freeze({name: 'piet-solana-compiler', version: '0.2.0', ir: 'piet-ir-1', machineIr: 'piet-machine-1', pixels: 'PIETPX1'})

const TEMPLATE_URL = new URL('../program/', import.meta.url)
export const TEMPLATE_FILES = ['Cargo.toml', 'Cargo.lock', 'src/lib.rs', 'src/sys.rs', 'src/vm.rs']
export const readTemplate = () => Object.fromEntries(TEMPLATE_FILES.map(f => [f, readFileSync(new URL(f, TEMPLATE_URL), 'utf8').replace(/\r\n/g, '\n')]))

const jsonIr = ir => ir.kind === 'machine'
  ? {kind: 'machine', exact: ir.exact, numberOutputs: ir.numberOutputs, writesCharacters: ir.writesCharacters, proof: ir.proof, states: ir.states}
  : {
    values: ir.values.map(v => ({...v, ...(v.value !== undefined ? {value: v.value.toString()} : {})})),
    outputs: ir.outputs.map(o => ({...o})),
  }

/**
 * Compiles PNG bytes. Returns the manifest, the readable listing, the IR and
 * the complete crate (template + generated.rs) as {path: text}.
 */
export function compile(pngBytes) {
  const image = readPietPng(pngBytes)
  const pixelBytes = canonicalPixels(image)
  const a = analyse(image)
  if (!a.ok) throw a.exception
  const {ir} = a, machine = ir.kind === 'machine', t = a.trace
  const pixelDigest = sha256(pixelBytes)
  const generated = machine
    ? emitMachineRust(ir, [
      `${COMPILER.name} ${COMPILER.version}, ${COMPILER.machineIr}`,
      `canonical pixels (${COMPILER.pixels}) sha256 ${pixelDigest}`,
      `${image.width}x${image.height} codels, ${ir.states.length} states`,
    ])
    : emitRust(ir, [
      `${COMPILER.name} ${COMPILER.version}, ${COMPILER.ir}`,
      `canonical pixels (${COMPILER.pixels}) sha256 ${pixelDigest}`,
      `${image.width}x${image.height} codels, ${t.steps.length} steps`,
    ])
  const template = readTemplate()
  const crate = {...template, 'src/generated.rs': generated}
  const manifest = {
    compiler: COMPILER,
    limits: machine ? {png: PNG_LIMITS, machine: MACHINE_LIMITS} : {png: PNG_LIMITS, trace: TRACE_LIMITS, lower: LOWER_LIMITS},
    source: {
      pngSha256: sha256(pngBytes),
      width: image.width,
      height: image.height,
      canonicalPixelsSha256: pixelDigest,
    },
    interface: machine ? {
      instructionData: `0 to ${MACHINE_LIMITS.maxInputs} u64 little-endian words, read in order by Read number and Read character`,
      accounts: 'none',
      returnData: ir.exact ? `${ir.numberOutputs} × u64 little-endian, in Write number order`
        : `0 to ${ir.numberOutputs} × u64 little-endian, in Write number order (the count depends on the input)`,
    } : {
      instructionData: 'u64 little-endian amount, exactly 8 bytes',
      accounts: 'none',
      returnData: `${ir.numberOutputs} × u64 little-endian, in Write number order`,
    },
    // For a state machine the "trace" lists each compiled instruction once,
    // in state order (the path itself depends on the input).
    trace: machine
      ? {ending: 'state-machine', actions: ir.states.map(stateAction).filter(Boolean), steps: ir.states.filter(st => st.kind === 'op' || st.kind === 'white')}
      : {ending: t.ending, actions: t.steps.map(actionText), steps: t.steps},
    ...(machine ? {machine: {states: ir.states.length, exactOutputs: ir.exact, outputCounts: ir.proof.counts, proofComplete: ir.proof.complete}} : {}),
    ir: jsonIr(ir),
    // Characters are not returned on chain. Without Write character the text
    // is the returned numbers in order; otherwise use evaluate() for text.
    textTemplate: machine ? (ir.writesCharacters ? null : 'numbers')
      : ir.outputs.map(o => o.kind === 'char' ? {char: o.code} : {number: ir.outputs.filter(x => x.kind === 'number').indexOf(o)}),
    generatedRsSha256: sha256(generated),
    crateSha256: sha256(Object.keys(crate).sort().map(k => k + '\0' + crate[k]).join('\0')),
  }
  return {manifest, listing: machine ? machineListing(ir) : listing(t, ir), ir, crate, image}
}

export const compileFile = path => compile(readFileSync(path))

/** Text output exactly as the browser prints it, from u64 return values. */
export function renderText(manifest, numbers) {
  if (manifest.textTemplate === 'numbers') return numbers.map(String).join('')
  if (manifest.textTemplate === null) return null
  return manifest.textTemplate.map(p => 'char' in p ? String.fromCharCode(p.char) : numbers[p.number].toString()).join('')
}

// ---------------------------------------------------------------- settlement
import {address as decodeAddress, b58encode} from './base58.mjs'

const SETTLEMENT_URL = new URL('../settlement/', import.meta.url)
export const readSettlementTemplate = () => Object.fromEntries(TEMPLATE_FILES.map(f => [f, readFileSync(new URL(f, SETTLEMENT_URL), 'utf8').replace(/\r\n/g, '\n')]))

/**
 * Compiles a picture into a fee-distribution program. `recipients` lists one
 * Solana address per Write number, in output order (for the logo: community,
 * then creator). Addresses are compiled into the executable; nothing at run
 * time can redirect funds.
 */
export function compileSettlement(pngBytes, recipients) {
  const base = compile(pngBytes)
  if (base.ir.kind === 'machine' && !base.ir.exact)
    throw new CompileError('variable-outputs', 'This picture can write a different number of numbers depending on the input, so it cannot pay a fixed list of recipients. It can still be built as a calculator.')
  const n = base.ir.numberOutputs
  if (!Array.isArray(recipients) || recipients.length !== n)
    throw new CompileError('recipients', `This picture writes ${n} number${n === 1 ? '' : 's'}, so it needs exactly ${n} recipient address${n === 1 ? '' : 'es'}.`)
  const keys = recipients.map(r => {
    try { return decodeAddress(r) } catch (e) { throw new CompileError('recipients', e.message) }
  })
  if (new Set(keys.map(k => k.toString('hex'))).size !== keys.length) throw new CompileError('recipients', 'Recipient addresses must be different.')
  const lines = ['// @generated by the Piet compiler. Do not edit.', '#![forbid(unsafe_code)]', 'use super::OUTPUT_COUNT;', '', 'pub const RECIPIENTS: [[u8; 32]; OUTPUT_COUNT] = [']
  keys.forEach((k, i) => lines.push(`    // output ${i}: ${b58encode(k)}`, `    [${[...k].join(', ')}],`))
  lines.push('];', '')
  const recipientsRs = lines.join('\n')
  const crate = {...readSettlementTemplate(), 'src/generated.rs': base.crate['src/generated.rs'], 'src/recipients.rs': recipientsRs}
  const manifest = {
    ...base.manifest,
    kind: 'settlement',
    interface: {
      calculate: 'data [0, u64 LE amount], no accounts; return data: outputs as u64 LE',
      distribute: `data [1]; accounts: vault (writable, owned by the program, no data), then ${n} recipient(s) (writable) in output order; return data: amount then outputs as u64 LE`,
      amount: 'vault lamports above its rent-exempt minimum',
      conservation: 'outputs must add up to exactly the amount, or the transaction fails',
    },
    recipients: keys.map((k, i) => ({output: i, address: b58encode(k)})),
    recipientsRsSha256: sha256(recipientsRs),
    crateSha256: sha256(Object.keys(crate).sort().map(k => k + '\0' + crate[k]).join('\0')),
  }
  return {...base, manifest, crate}
}
