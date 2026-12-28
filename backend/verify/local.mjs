#!/usr/bin/env node
// End-to-end local verification. Linux/WSL only. Nothing leaves this machine:
// the validator is a private solana-test-validator on 127.0.0.1 with a fresh
// throwaway ledger, and the fee payer is an in-memory key funded by that
// validator's own faucet.
//
//   node backend/verify/local.mjs
//
// For each source PNG: compile -> build sBPF twice in clean dirs -> compare
// -> native Rust tests. Then load each distinct executable into the local
// validator, send real transactions, read back each transaction by signature
// and compare return data with the browser interpreter and exact arithmetic.
import {spawn, spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, mkdtempSync, existsSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {compile, evaluate, renderText} from '../compiler/index.mjs'
import {browser, browserImage, rng, toPng} from '../tests/helpers.mjs'
import {randomMachines, inputText, BROWSER_ERROR} from '../tests/machine-helpers.mjs'
import {Rpc, keypair, transaction, localProgramAddress, COMPUTE_BUDGET, SYSVAR_CLOCK} from './solana.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ART = join(ROOT, 'backend/artifacts')
const BUILD = join(ROOT, 'backend/scripts/build-sbf.sh')
const RPC_PORT = 18899
const sha = b => createHash('sha256').update(b).digest('hex')
const U64_MAX = (1n << 64n) - 1n
const log = (...a) => console.log(...a)
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'

const work = mkdtempSync(join(tmpdir(), 'piet-verify-'))
const renamedDir = join(work, 'renamed')
mkdirSync(renamedDir)
copyFileSync(join(ROOT, 'tests/fixtures/piet-edited.png'), join(renamedDir, 'piet.png'))

// The oracle divisor for each source comes from BACKEND.md and the fixture
// notes, not from the compiler.
const SOURCES = [
  {name: 'original', file: 'dist/art/piet.png', divisor: 5n},
  {name: 'edited', file: 'tests/fixtures/piet-edited.png', divisor: 4n},
  {name: 'push3', file: 'backend/tests/fixtures/piet-push3.png', divisor: 3n},
  {name: 'reencoded-rgba', file: 'backend/tests/fixtures/piet-rgba.png', divisor: 5n},
  {name: 'reencoded-paletted', file: 'backend/tests/fixtures/piet-paletted.png', divisor: 5n},
  {name: 'renamed-edited-as-piet', file: join(renamedDir, 'piet.png'), divisor: 4n, label: '(copy of tests/fixtures/piet-edited.png named piet.png)'},
]
const {fixtures} = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/split.json'), 'utf8'))
const failures = []
const check = (ok, what) => { if (!ok) { failures.push(what); log('  FAIL ' + what) } return ok }

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {encoding: 'utf8', maxBuffer: 64 << 20, ...opts})
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`)
  return r.stdout
}

// ---------------------------------------------------------------- build
log('== Compile and build (two clean builds per source)')
for (const s of SOURCES) {
  const bytes = readFileSync(s.file.startsWith('/') ? s.file : join(ROOT, s.file))
  const result = compile(bytes)
  const out = join(ART, s.name)
  rmSync(out, {recursive: true, force: true})
  for (const [f, text] of Object.entries(result.crate)) {
    mkdirSync(dirname(join(out, 'program', f)), {recursive: true})
    writeFileSync(join(out, 'program', f), text)
  }
  writeFileSync(join(out, 'manifest.json'), json(result.manifest))
  writeFileSync(join(out, 'instructions.txt'), result.listing)
  const builds = ['a', 'b'].map(k => {
    const dir = join(work, s.name + '-' + k)
    run('bash', [BUILD, join(out, 'program'), dir])
    return {dir, info: JSON.parse(readFileSync(join(dir, 'build-info.json'), 'utf8')), so: readFileSync(join(dir, 'piet_program.so'))}
  })
  copyFileSync(join(builds[0].dir, 'piet_program.so'), join(out, 'piet_program.so'))
  const reproducible = builds[0].so.equals(builds[1].so)
  check(reproducible, `${s.name}: clean rebuilds differ (${builds[0].info.executableSha256} vs ${builds[1].info.executableSha256})`)
  check(builds[0].info.generatedRsSha256 === result.manifest.generatedRsSha256, `${s.name}: built generated.rs differs from compiler output`)
  // Native Rust unit tests of the template + this generated calculation (host target, not sBPF).
  const host = join(work, s.name + '-host')
  run('cp', ['-R', join(out, 'program'), host])
  const native = run('bash', ['-lc', `source "$HOME/.cargo/env"; cd "${host}" && cargo test --release --offline --locked 2>&1`])
  const nativePassed = /test result: ok\. (\d+) passed; 0 failed/.exec(native)
  check(!!nativePassed, `${s.name}: native cargo test failed\n${native}`)
  const buildInfo = {...builds[0].info, reproducible, rebuildExecutableSha256: builds[1].info.executableSha256, nativeRustTests: nativePassed ? Number(nativePassed[1]) : 0}
  writeFileSync(join(out, 'build-info.json'), json(buildInfo))
  s.result = result
  s.so = builds[0].so
  s.exeSha = sha(s.so)
  s.bytes = bytes
  log(`  ${s.name.padEnd(24)} ${result.manifest.trace.actions[2].padEnd(7)} pixels ${result.manifest.source.canonicalPixelsSha256.slice(0, 12)}  exe ${s.exeSha.slice(0, 16)}  ${s.so.length} B  reproducible=${reproducible}`)
}
check(SOURCES[0].exeSha === SOURCES[3].exeSha && SOURCES[0].exeSha === SOURCES[4].exeSha, 'Re-encoded PNGs must build the same executable as the original')
check(SOURCES[1].exeSha === SOURCES[5].exeSha, 'The renamed copy of the edited PNG must build the edited executable')
check(new Set([0, 1, 2].map(i => SOURCES[i].exeSha)).size === 3, 'Divisors 5, 4 and 3 must build three different executables')

// ---------------------------------------------------------------- state machines
// Looping pictures (Pointer, Switch, Roll, several reads). The oracle is the
// browser interpreter, run on the same reads as text; the compiler's
// reference evaluation must agree with both.
const FAULT_CODE = {overflow: 3, 'output-range': 4, 'step-limit': 13, 'stack-limit': 14, 'input-missing': 15, 'output-count': 16,
  'text-limit': 17, 'invalid-char': 18, 'white-limit': 19, 'input-count': 2}
const W = (...a) => a.map(BigInt)
const MACHINES = [
  {name: 'loop-sum', file: 'backend/tests/fixtures/loop-sum.png', native: true,
    inputs: [W(0), W(1), W(2), W(3), W(10), W(100), W(101), W(433), W(434), W(435), W(), W(5, 6)]},
  {name: 'loop-countdown', file: 'backend/tests/fixtures/loop-countdown.png', native: true, inputs: [W(0), W(1), W(3), W(10), W(32), W(33)]},
  {name: 'loop-split3', file: 'backend/tests/fixtures/loop-split3.png', native: true,
    inputs: [W(0), W(1), W(2), W(3), W(100), W(101), [U64_MAX], [U64_MAX - 1n], W(123456789)]},
]
// Seeded random looping programs, chosen so that between them they use every
// operation, including Pointer, Switch, Roll, Read character and Write character.
{
  rmSync(join(ART, 'machine-fuzz'), {recursive: true, force: true})
  const have = new Set(), FUZZ_INPUTS = [W(), W(0), W(1, 2, 3), W(5, 65, 7, 9), [U64_MAX, 97n, 1n], W(3, 3, 3, 3, 3, 3, 3, 3)]
  let k = 0
  for (const m of randomMachines(rng(777), 600)) {
    const ops = new Set(m.ir.states.filter(s => s.kind === 'op').map(s => s.op))
    const runs = FUZZ_INPUTS.map(w => evaluate(m.ir, w))
    if (!runs.some(r => r.ok && r.numbers.length) || ![...ops].some(o => !have.has(o))) continue
    ops.forEach(o => have.add(o))
    const name = `machine-fuzz/${String(++k).padStart(2, '0')}`
    mkdirSync(join(ART, name), {recursive: true})
    writeFileSync(join(ART, name, 'source.png'), toPng(m.image))
    MACHINES.push({name, file: join('backend/artifacts', name, 'source.png'), native: false, inputs: FUZZ_INPUTS, source: m.source})
    if (k >= 12) break
  }
  log(`\n== Random looping programs picked: ${k}, operations covered: ${[...have].sort((a, b) => a - b).join(' ')}`)
}
log('== Compile and build state machines (two clean builds each)')
for (const m of MACHINES) {
  const bytes = readFileSync(join(ROOT, m.file))
  const result = compile(bytes)
  check(result.ir.kind === 'machine', `${m.name}: expected a state machine`)
  const out = join(ART, m.name)
  rmSync(join(out, 'program'), {recursive: true, force: true})
  for (const [f, text] of Object.entries(result.crate)) {
    mkdirSync(dirname(join(out, 'program', f)), {recursive: true})
    writeFileSync(join(out, 'program', f), text)
  }
  writeFileSync(join(out, 'manifest.json'), json(result.manifest))
  writeFileSync(join(out, 'instructions.txt'), result.listing)
  const builds = ['a', 'b'].map(k => {
    const dir = join(work, m.name.replace('/', '-') + '-' + k)
    run('bash', [BUILD, join(out, 'program'), dir])
    return {dir, info: JSON.parse(readFileSync(join(dir, 'build-info.json'), 'utf8')), so: readFileSync(join(dir, 'piet_program.so'))}
  })
  copyFileSync(join(builds[0].dir, 'piet_program.so'), join(out, 'piet_program.so'))
  const reproducible = builds[0].so.equals(builds[1].so)
  check(reproducible, `${m.name}: clean rebuilds differ`)
  let nativeRustTests = null
  if (m.native) {
    const host = join(work, m.name + '-host')
    run('cp', ['-R', join(out, 'program'), host])
    const native = run('bash', ['-lc', `source "$HOME/.cargo/env"; cd "${host}" && cargo test --release --offline --locked 2>&1`])
    const passed = /test result: ok\. (\d+) passed; 0 failed/.exec(native)
    check(!!passed, `${m.name}: native cargo test failed\n${native}`)
    nativeRustTests = passed ? Number(passed[1]) : 0
  }
  writeFileSync(join(out, 'build-info.json'), json({...builds[0].info, reproducible, rebuildExecutableSha256: builds[1].info.executableSha256, nativeRustTests}))
  Object.assign(m, {result, bytes, image: browserImage(bytes), so: builds[0].so, exeSha: sha(builds[0].so), machine: true})
  log(`  ${m.name.padEnd(24)} ${String(result.ir.states.length).padStart(4)} states  outputs ${result.ir.exact ? 'exactly ' + result.ir.numberOutputs : 'up to ' + result.ir.numberOutputs}  exe ${m.exeSha.slice(0, 16)}  ${m.so.length} B  reproducible=${reproducible}`)
}

// ---------------------------------------------------------------- validator
const programs = new Map() // exeSha -> {address, so, sources}
for (const s of SOURCES) {
  if (!programs.has(s.exeSha)) programs.set(s.exeSha, {address: localProgramAddress(s.exeSha), so: s.so, soPath: join(ART, s.name, 'piet_program.so'), sources: []})
  programs.get(s.exeSha).sources.push(s)
  s.address = programs.get(s.exeSha).address
}
for (const m of MACHINES) {
  if (!programs.has(m.exeSha)) programs.set(m.exeSha, {address: localProgramAddress(m.exeSha), so: m.so, soPath: join(ART, m.name, 'piet_program.so'), sources: [], machine: true})
  programs.get(m.exeSha).sources.push(m)
  m.address = programs.get(m.exeSha).address
}
const ledger = join(work, 'test-ledger')
const validatorArgs = ['--ledger', ledger, '--reset', '--quiet', '--bind-address', '127.0.0.1', '--rpc-port', String(RPC_PORT),
  '--faucet-port', '19900', '--gossip-port', '18000', '--dynamic-port-range', '18100-18400']
for (const p of programs.values()) validatorArgs.push('--bpf-program', p.address, p.soPath)
log(`\n== Local validator: solana-test-validator on 127.0.0.1:${RPC_PORT}, ${programs.size} programs`)
const validatorBin = join(process.env.HOME, '.local/share/solana/install/active_release/bin/solana-test-validator')
const validator = spawn(validatorBin, validatorArgs, {stdio: ['ignore', 'pipe', 'pipe']})
let validatorLog = ''
validator.stdout.on('data', d => { validatorLog += d })
validator.stderr.on('data', d => { validatorLog += d })
const rpc = new Rpc(`http://127.0.0.1:${RPC_PORT}`)
const report = {network: 'local solana-test-validator (private, 127.0.0.1, throwaway ledger)', programs: [], transactions: []}

try {
  for (let i = 0; ; i++) {
    try { if ((await rpc.call('getHealth')) === 'ok') break } catch {}
    if (validator.exitCode !== null || i > 240) throw new Error('Validator did not start:\n' + validatorLog)
    await new Promise(r => setTimeout(r, 500))
  }
  report.validatorVersion = await rpc.call('getVersion')
  report.genesisHash = await rpc.call('getGenesisHash')
  log('  version', report.validatorVersion['solana-core'], 'genesis', report.genesisHash)

  // Compare each loaded executable with its build.
  for (const p of programs.values()) {
    const acct = (await rpc.call('getAccountInfo', [p.address, {encoding: 'base64', commitment: 'confirmed'}])).value
    let elf, loader = acct.owner, programData = null
    const data = Buffer.from(acct.data[0], 'base64')
    if (loader === 'BPFLoaderUpgradeab1e11111111111111111111111') {
      const {b58encode} = await import('./solana.mjs')
      programData = b58encode(data.subarray(4, 36))
      const pd = Buffer.from((await rpc.call('getAccountInfo', [programData, {encoding: 'base64', commitment: 'confirmed'}])).value.data[0], 'base64')
      elf = pd.subarray(45) // u32 tag, u64 slot, Option<Pubkey> authority
    } else elf = data
    const matches = elf.subarray(0, p.so.length).equals(p.so) && elf.subarray(p.so.length).every(b => b === 0)
    check(acct.executable && matches, `${p.address}: loaded executable does not match build`)
    report.programs.push({address: p.address, loader, programData, executable: acct.executable, executableSha256: sha(p.so),
      loadedBytesMatchBuild: matches, loadedPadding: elf.length - p.so.length, sources: p.sources.map(s => s.name)})
    log(`  ${p.address}  ${loader.slice(0, 18)}…  matches build: ${matches}  (${p.sources.map(s => s.name).join(', ')})`)
  }

  // Fee payer: in-memory key, funded by the local faucet.
  const payer = keypair()
  const airdrop = await rpc.call('requestAirdrop', [payer.address, 100_000_000_000, {commitment: 'confirmed'}])
  await rpc.waitFor([airdrop])

  // ---------------------------------------------------------------- cases
  const r = rng(424242)
  const randomInputs = Array.from({length: 16}, (_, i) => r.u64() >> BigInt(i * 4))
  const pending = []
  const {value: {blockhash}} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const send = async (s, kind, ixs, expect) => {
    const tx = transaction(payer, blockhash, ixs)
    await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', skipPreflight: true}])
    pending.push({source: s, kind, signature: tx.signature, expect})
  }
  const u64le = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b }
  for (const p of programs.values()) {
    if (p.machine) continue
    const s = p.sources[0]
    const image = browserImage(s.bytes)
    const fixture = fixtures.find(f => f.fileSha256 === sha(s.bytes))
    const inputs = [...new Set([...(fixture ? fixture.cases.map(c => BigInt(c.input)) : fixtures[0].cases.map(c => BigInt(c.input))), 0n, 1n, 2n, U64_MAX, ...randomInputs])]
    for (const amount of inputs) {
      const community = amount / s.divisor
      const expect = {amount, numbers: [community, amount - community], browser: browser(image, amount).output,
        fixture: fixture?.cases.find(c => c.input === String(amount))?.stdout, compiler: evaluate(s.result.ir, amount)}
      await send(s, 'calculate', [{programId: p.address, accounts: [], data: u64le(amount)}], expect)
    }
    for (const len of [0, 7, 9, 16]) await send(s, `data-length-${len}`, [{programId: p.address, accounts: [], data: Buffer.alloc(len, 1)}], {error: {InstructionError: [0, {Custom: 2}]}})
    await send(s, 'with-account', [{programId: p.address, accounts: [SYSVAR_CLOCK], data: u64le(100n)}], {error: {InstructionError: [0, {Custom: 1}]}})
    const limit = Buffer.alloc(5); limit[0] = 2; limit.writeUInt32LE(160, 1) // SetComputeUnitLimit(160)
    await send(s, 'compute-limit-160', [{programId: COMPUTE_BUDGET, accounts: [], data: limit}, {programId: p.address, accounts: [], data: u64le(12345n)}], {error: 'ComputationalBudgetExceeded'})
  }
  // State machines: up to 16 input words, compute limit raised to the 1.4M maximum.
  const cuMax = Buffer.alloc(5); cuMax[0] = 2; cuMax.writeUInt32LE(1_400_000, 1)
  for (const m of MACHINES) {
    for (const words of m.inputs) {
      const e = evaluate(m.result.ir, words), text = e.reads ? inputText(e.reads) : null
      await send(m, 'machine', [{programId: COMPUTE_BUDGET, accounts: [], data: cuMax}, {programId: m.address, accounts: [], data: Buffer.concat(words.map(u64le))}],
        {machine: true, words, compiler: e, browserInput: text, browser: text === null ? null : browser(m.image, text)})
    }
    for (const len of [7, 9, 136]) await send(m, `data-length-${len}`, [{programId: m.address, accounts: [], data: Buffer.alloc(len, 1)}], {error: {InstructionError: [0, {Custom: 2}]}})
  }
  log(`\n== Sent ${pending.length} transactions; reading each back by signature`)
  await rpc.waitFor(pending.map(t => t.signature))

  let ok = 0
  for (const t of pending) {
    const tx = await rpc.call('getTransaction', [t.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
    const keys = tx.transaction.message.accountKeys
    const invoked = tx.transaction.message.instructions.map(ix => keys[ix.programIdIndex])
    const logs = tx.meta.logMessages ?? []
    const entry = {source: t.source.name, kind: t.kind, signature: t.signature, slot: tx.slot, programId: t.source.address,
      invoked, err: tx.meta.err, computeUnits: tx.meta.computeUnitsConsumed}
    const where = `${t.source.name} ${t.kind}`
    check(invoked.at(-1) === t.source.address, `${where}: wrong program invoked`)
    if (t.expect.machine) {
      const e = t.expect.compiler, b = t.expect.browser, input = t.expect.words.map(String)
      const retLog = logs.find(l => l.startsWith(`Program return: ${t.source.address} `))
      const full = retLog ? Buffer.from(retLog.split(' ').at(-1), 'base64') : Buffer.alloc(0)
      const numbers = Array.from({length: full.length / 8}, (_, i) => full.readBigUInt64LE(i * 8))
      let pass
      if (e.ok) {
        pass = check(tx.meta.err === null, `${where} ${input}: failed ${JSON.stringify(tx.meta.err)}`) &&
          check(numbers.join() === e.numbers.join(), `${where} ${input}: got [${numbers}] want [${e.numbers}]`) &&
          check(!b || (b.error === '' && b.output === e.text), `${where} ${input}: browser ${JSON.stringify(b?.output)} ${b?.error} vs ${JSON.stringify(e.text)}`)
      } else {
        const want = {InstructionError: [1, {Custom: FAULT_CODE[e.fault]}]}
        pass = check(JSON.stringify(tx.meta.err) === JSON.stringify(want), `${where} ${input}: expected ${e.fault} ${JSON.stringify(want)}, got ${JSON.stringify(tx.meta.err)}`) &&
          check(!b || !BROWSER_ERROR[e.fault] || BROWSER_ERROR[e.fault].test(b.error), `${where} ${input}: browser error ${JSON.stringify(b?.error)} for ${e.fault}`)
      }
      if (pass) ok++
      Object.assign(entry, {input, returnDataHex: full.toString('hex'), numbers: numbers.map(String), fault: e.ok ? null : e.fault,
        expectedNumbers: e.numbers.map(String), steps: e.steps, text: e.ok ? e.text : null, browserInput: t.expect.browserInput,
        browserStdout: b?.output ?? null, browserError: b?.error ?? null})
      report.transactions.push(entry)
      continue
    }
    if (t.expect.error) {
      const got = JSON.stringify(tx.meta.err)
      const want = t.expect.error === 'ComputationalBudgetExceeded'
        ? got.includes('ComputationalBudgetExceeded') || got.includes('ProgramFailedToComplete')
        : got === JSON.stringify(t.expect.error)
      if (check(want, `${where}: expected ${JSON.stringify(t.expect.error)}, got ${got}`)) ok++
      entry.expected = t.expect.error
      report.transactions.push(entry)
      continue
    }
    const amount = t.expect.amount
    const retLog = logs.find(l => l.startsWith(`Program return: ${t.source.address} `))
    const full = retLog ? Buffer.from(retLog.split(' ').at(-1), 'base64') : Buffer.alloc(0)
    const meta = tx.meta.returnData ? Buffer.from(tx.meta.returnData.data[0], 'base64') : Buffer.alloc(0)
    // Some runtime versions store return data with trailing zero bytes
    // removed. Accept either form and record which one this validator used.
    const trimmed = full.subarray(0, full.findLastIndex(b => b !== 0) + 1)
    const numbers = full.length === 16 ? [full.readBigUInt64LE(0), full.readBigUInt64LE(8)] : null
    const text = numbers && renderText(t.source.result.manifest, numbers)
    const pass =
      check(tx.meta.err === null, `${where} ${amount}: failed ${JSON.stringify(tx.meta.err)}`) &&
      check(!tx.meta.returnData || tx.meta.returnData.programId === t.source.address, `${where} ${amount}: return data from another program`) &&
      check(meta.equals(full) || meta.equals(trimmed), `${where} ${amount}: meta.returnData ${meta.toString('hex')} differs from logged return data ${full.toString('hex')}`) &&
      check(numbers && numbers[0] === t.expect.numbers[0] && numbers[1] === t.expect.numbers[1], `${where} ${amount}: got ${numbers} want ${t.expect.numbers}`) &&
      check(text === t.expect.browser, `${where} ${amount}: text ${JSON.stringify(text)} vs browser ${JSON.stringify(t.expect.browser)}`) &&
      check(t.expect.fixture === undefined || text === t.expect.fixture, `${where} ${amount}: differs from split.json`) &&
      check(t.expect.compiler.ok && t.expect.compiler.text === text, `${where} ${amount}: differs from compiler reference evaluation`)
    if (pass) ok++
    Object.assign(entry, {input: amount.toString(), returnDataHex: full.toString('hex'), metaReturnDataHex: meta.toString('hex'), metaReturnDataTrimmed: !meta.equals(full), community: numbers?.[0].toString(), creator: numbers?.[1].toString(), stdout: text, browserStdout: t.expect.browser, fixtureStdout: t.expect.fixture ?? null})
    report.transactions.push(entry)
  }
  const cu = report.transactions.filter(t => t.kind === 'calculate').map(t => t.computeUnits)  // straight-line programs
  report.summary = {transactions: pending.length, passed: ok, failed: pending.length - ok, computeUnits: {min: Math.min(...cu), max: Math.max(...cu)}, checkedSlot: await rpc.call('getSlot', [{commitment: 'confirmed'}])}
  log(`  ${ok} of ${pending.length} transactions behaved exactly as expected. Compute units per calculation: ${report.summary.computeUnits.min}-${report.summary.computeUnits.max}`)
  // Compute units of the state machines, against the steps each run took.
  const mt = report.transactions.filter(t => t.kind === 'machine')
  const sumRuns = mt.filter(t => t.source === 'loop-sum' && t.fault === null).sort((a, b) => a.steps - b.steps)
  const lo = sumRuns[0], hi = sumRuns.at(-1)
  report.summary.machine = {
    transactions: mt.length,
    computeUnits: {min: Math.min(...mt.map(t => t.computeUnits)), max: Math.max(...mt.map(t => t.computeUnits))},
    loopSum: sumRuns.map(t => ({input: t.input[0], steps: t.steps, computeUnits: t.computeUnits})),
    computeUnitsPerStep: Number(((hi.computeUnits - lo.computeUnits) / (hi.steps - lo.steps)).toFixed(2)),
    stepLimitRun: mt.find(t => t.fault === 'step-limit')?.computeUnits ?? null,
  }
  log(`  State machines: ${mt.length} transactions, ${report.summary.machine.computeUnits.min}-${report.summary.machine.computeUnits.max} compute units; loop-sum ${report.summary.machine.computeUnitsPerStep} CU per step (${lo.steps} steps ${lo.computeUnits} CU, ${hi.steps} steps ${hi.computeUnits} CU); a run stopped at the 10,000-step limit used ${report.summary.machine.stepLimitRun} CU`)
  for (const name of ['original', 'edited', 'push3']) {
    const t = report.transactions.find(x => x.source === name && x.input === '101')
    log(`  ${name.padEnd(9)} input 101 -> return data ${t.returnDataHex} -> ${JSON.stringify(t.stdout)}  tx ${t.signature.slice(0, 20)}… slot ${t.slot}`)
  }
} finally {
  validator.kill('SIGTERM')
  await new Promise(r => validator.once('exit', r))
  rmSync(work, {recursive: true, force: true})
}

report.failures = failures
writeFileSync(join(ART, 'local-validator-results.json'), json(report))
log(`\nWrote ${join(ART, 'local-validator-results.json')}`)
if (failures.length) { log(`\n${failures.length} FAILURE(S)`); process.exitCode = 1 } else log('\nAll local checks passed. This is local execution only; nothing was deployed to any network.')
