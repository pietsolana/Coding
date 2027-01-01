#!/usr/bin/env node
// Piet → Solana compiler CLI.
//   node backend/cli.mjs compile <png> --out <dir>   write crate, manifest and listing
//   node backend/cli.mjs compile <png> --out <dir> --backend sbpf
//                                                    write the sBPF executable directly (no Rust, no LLVM)
//   node backend/cli.mjs run <png> <amount>          compile, then evaluate locally (JS reference)
//   node backend/cli.mjs inspect <png>               print the readable instructions
//   node backend/cli.mjs settlement <png> --recipients <addr>,<addr> --out <dir>
//                                                    fee-distribution program (one address per output)
import {readFileSync, writeFileSync, mkdirSync, rmSync, existsSync} from 'node:fs'
import {join, dirname, resolve} from 'node:path'
import {compile, compileSettlement, evaluate, renderText, CompileError} from './compiler/index.mjs'
import {compileSbpf} from './compiler/sbpf-build.mjs'

const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'

function writeOutput(result, out) {
  out = resolve(out)
  if (existsSync(join(out, 'program'))) rmSync(join(out, 'program'), {recursive: true})
  for (const [file, text] of Object.entries(result.crate)) {
    const path = join(out, 'program', file)
    mkdirSync(dirname(path), {recursive: true})
    writeFileSync(path, text)
  }
  writeFileSync(join(out, 'manifest.json'), json(result.manifest))
  writeFileSync(join(out, 'instructions.txt'), result.listing)
  return out
}

function main([cmd, file, ...rest]) {
  const usage = 'Usage: cli.mjs compile <png> --out <dir> [--backend rust|sbpf] | run <png> <amount> | inspect <png> [--backend sbpf]'
  if (!cmd || !file) { console.error(usage); return 2 }
  if (cmd === 'settlement') {
    const r = rest.indexOf('--recipients'), o = rest.indexOf('--out')
    if (r < 0 || o < 0 || !rest[r + 1] || !rest[o + 1]) { console.error(usage); return 2 }
    const result = compileSettlement(readFileSync(file), rest[r + 1].split(','))
    const out = writeOutput(result, rest[o + 1])
    console.log(`Compiled settlement program for ${file}`)
    for (const x of result.manifest.recipients) console.log(`  output ${x.output} -> ${x.address}`)
    console.log(`  written to ${out}`)
    return 0
  }
  const b = rest.indexOf('--backend'), backend = b < 0 ? 'rust' : rest[b + 1]
  if (backend !== 'rust' && backend !== 'sbpf') { console.error('--backend must be rust (default) or sbpf'); return 2 }
  if (backend === 'sbpf' && (cmd === 'compile' || cmd === 'inspect')) {
    const r = compileSbpf(readFileSync(file))
    if (cmd === 'inspect') { process.stdout.write(r.listing); return 0 }
    const i = rest.indexOf('--out')
    if (i < 0 || !rest[i + 1]) { console.error(usage); return 2 }
    const out = resolve(rest[i + 1])
    mkdirSync(out, {recursive: true})
    if (existsSync(join(out, 'program'))) rmSync(join(out, 'program'), {recursive: true})
    writeFileSync(join(out, 'piet_program.so'), r.so)
    writeFileSync(join(out, 'manifest.json'), json(r.manifest))
    writeFileSync(join(out, 'instructions.txt'), r.listing)
    console.log(`Compiled ${file} directly to sBPF (${r.manifest.backend.name} ${r.manifest.backend.version}, ${r.manifest.backend.sbpf})`)
    console.log(`  canonical pixels  ${r.manifest.source.canonicalPixelsSha256}`)
    console.log(`  executable        ${r.manifest.executableSha256}  ${r.so.length} bytes, ${r.manifest.instructions} instructions`)
    console.log(`  written to        ${out}`)
    return 0
  }
  const result = compile(readFileSync(file))
  if (cmd === 'inspect') { process.stdout.write(result.listing); return 0 }
  if (cmd === 'compile') {
    const i = rest.indexOf('--out')
    if (i < 0 || !rest[i + 1]) { console.error(usage); return 2 }
    const out = writeOutput(result, rest[i + 1])
    console.log(`Compiled ${file}`)
    console.log(`  canonical pixels  ${result.manifest.source.canonicalPixelsSha256}`)
    console.log(`  generated.rs      ${result.manifest.generatedRsSha256}`)
    console.log(`  operations        ${result.manifest.trace.actions.join(', ')}`)
    console.log(`  written to        ${out}`)
    return 0
  }
  if (cmd === 'run') {
    if (!/^[0-9]{1,20}$/.test(rest[0] ?? '')) { console.error('Amount must be an unsigned 64-bit decimal integer.'); return 2 }
    const r = evaluate(result.ir, BigInt(rest[0]))
    if (!r.ok) { console.error('Fault: ' + r.fault); return 1 }
    process.stdout.write(renderText(result.manifest, r.numbers) + '\n')
    return 0
  }
  console.error(usage)
  return 2
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (e) {
  if (e instanceof CompileError) { console.error(`Compile error [${e.code}]: ${e.message}`); process.exitCode = 1 }
  else throw e
}
