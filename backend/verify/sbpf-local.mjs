#!/usr/bin/env node
// Direct sBPF backend on a real Solana runtime. Linux/WSL only. Nothing leaves
// this machine: a private solana-test-validator on 127.0.0.1 with a throwaway
// ledger; keys are generated for this run and deleted afterwards.
//
//   node backend/verify/sbpf-local.mjs
//   PIET_RPC_PORT=28899 PIET_FAUCET_PORT=29900 PIET_GOSSIP_PORT=28000 PIET_DYNAMIC_PORTS=28100-28400 node backend/verify/sbpf-local.mjs
//
// 1. Compiles every picture local.mjs uses, plus unseen random pictures, logo
//    edits and synthetic op chains, straight to sBPF with no Rust (twice, to
//    check the bytes are identical).
// 2. Deploys every executable with `solana program deploy` (the upgradeable
//    loader's real deployment path) and reads the bytes back.
// 3. Loads the Rust builds from backend/artifacts at genesis, side by side.
// 4. Sends the same transactions to both and compares the return data and
//    error codes with each other, the JS reference and the browser
//    interpreter; records compute units and sizes.
import {spawn, spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, mkdtempSync, existsSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {compile, renderText} from '../compiler/index.mjs'
import {analyse} from '../compiler/core.mjs'
import {compileSbpf} from '../compiler/sbpf-build.mjs'
import {emitSbpf, SBPF_BACKEND} from '../compiler/sbpf/index.mjs'
import {browser, browserImage, rng, linePicture} from '../tests/helpers.mjs'
import {randomMachines, inputText, BROWSER_ERROR} from '../tests/machine-helpers.mjs'
import {expected, chainMachine, edgyU64, U64_MAX} from '../tests/sbpf-helpers.mjs'
import {runMachine} from '../compiler/machine.mjs'
import {Rpc, keypair, transaction, localProgramAddress, COMPUTE_BUDGET, SYSVAR_CLOCK, b58encode} from './solana.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const ART = join(ROOT, 'backend/artifacts')
const OUT = join(ART, 'sbpf')
const env = process.env
const RPC_PORT = Number(env.PIET_RPC_PORT ?? 18899), FAUCET = env.PIET_FAUCET_PORT ?? '19900', GOSSIP = env.PIET_GOSSIP_PORT ?? '18000', DYN = env.PIET_DYNAMIC_PORTS ?? '18100-18400'
const URL_ = `http://127.0.0.1:${RPC_PORT}`
const BIN = join(env.HOME, '.local/share/solana/install/active_release/bin')
const sha = b => createHash('sha256').update(b).digest('hex')
const log = (...a) => console.log(...a)
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'
const W = (...a) => a.map(BigInt)
const failures = []
const check = (ok, what) => { if (!ok) { failures.push(what); log('  FAIL ' + what) } return ok }

const work = mkdtempSync(join(tmpdir(), 'piet-sbpf-verify-'))
const renamed = join(work, 'piet.png')
copyFileSync(join(ROOT, 'tests/fixtures/piet-edited.png'), renamed)

// ---------------------------------------------------------------- programs
const programs = [] // {name, kind, ir, image?, so, sbpfSha, inputs, rustSo?, group}
const add = p => {
  const again = Buffer.from(emitSbpf(p.ir).elf)
  check(again.equals(p.so), `${p.name}: two compilations differ`)
  p.sbpfSha = sha(p.so)
  programs.push(p)
}
const {fixtures} = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/split.json'), 'utf8'))
const r = rng(20261231)
const randomAmounts = Array.from({length: 8}, (_, i) => r.u64() >> BigInt(i * 8))
const fromPng = (name, file, group, inputs) => {
  const bytes = readFileSync(file.startsWith('/') ? file : join(ROOT, file))
  const {so, manifest, listing, ir} = compileSbpf(bytes)
  const rustPath = join(ART, name, 'piet_program.so'), rustManifest = join(ART, name, 'manifest.json')
  let rustSo = null
  if (existsSync(rustPath) && existsSync(rustManifest) &&
    JSON.parse(readFileSync(rustManifest, 'utf8')).source.canonicalPixelsSha256 === manifest.source.canonicalPixelsSha256) rustSo = readFileSync(rustPath)
  add({name, file, group, kind: ir.kind === 'machine' ? 'machine' : 'line', ir, image: browserImage(bytes), so, manifest, listing, rustSo, inputs, bytes})
}

const LINES = [
  ['original', 'dist/art/piet.png', 5n], ['edited', 'tests/fixtures/piet-edited.png', 4n], ['push3', 'backend/tests/fixtures/piet-push3.png', 3n],
  ['reencoded-rgba', 'backend/tests/fixtures/piet-rgba.png', 5n], ['reencoded-paletted', 'backend/tests/fixtures/piet-paletted.png', 5n],
  ['renamed-edited-as-piet', renamed, 4n],
]
for (const [name, file, divisor] of LINES) {
  const bytes = readFileSync(file.startsWith('/') ? file : join(ROOT, file))
  const fx = fixtures.find(f => f.fileSha256 === sha(bytes))
  const amounts = [...new Set([...(fx ? fx.cases : fixtures[0].cases).map(c => BigInt(c.input)), 0n, 1n, 2n, U64_MAX, ...randomAmounts])]
  fromPng(name, file, 'existing', amounts.map(a => [a]))
  programs.at(-1).divisor = divisor
  programs.at(-1).fixture = fx
}
const MACHINES = [
  ['loop-sum', 'backend/tests/fixtures/loop-sum.png', [W(0), W(1), W(2), W(3), W(10), W(100), W(101), W(433), W(434), W(435), W(), W(5, 6)]],
  ['loop-countdown', 'backend/tests/fixtures/loop-countdown.png', [W(0), W(1), W(3), W(10), W(32), W(33)]],
  ['loop-split3', 'backend/tests/fixtures/loop-split3.png', [W(0), W(1), W(2), W(3), W(100), W(101), [U64_MAX], [U64_MAX - 1n], W(123456789)]],
]
const FUZZ_INPUTS = [W(), W(0), W(1, 2, 3), W(5, 65, 7, 9), [U64_MAX, 97n, 1n], W(3, 3, 3, 3, 3, 3, 3, 3)]
for (const [name, file, inputs] of MACHINES) fromPng(name, file, 'existing', inputs)
const fuzzDir = join(ART, 'machine-fuzz')
for (const d of existsSync(fuzzDir) ? readdirSync(fuzzDir).sort() : []) fromPng(`machine-fuzz/${d}`, join('backend/artifacts/machine-fuzz', d, 'source.png'), 'existing', FUZZ_INPUTS)

// Unseen: random straight-line pictures, random looping pictures, logo edits, synthetic chains.
{
  const OPS = [1, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 14, 16]
  let k = 0
  for (let t = 0; t < 20000 && k < 10; t++) {
    const ops = Array.from({length: 4 + r.int(16)}, () => OPS[r.int(OPS.length)]); ops.push(16)
    const image = linePicture(ops, r.int(18)), a = analyse(image)
    if (!a.ok || a.ir.kind === 'machine' || !a.ir.values.some(v => v.kind === 'op')) continue
    const so = Buffer.from(emitSbpf(a.ir).elf)
    add({name: `unseen-line/${++k}`, group: 'unseen', kind: 'line', ir: a.ir, image, so, inputs: [0n, 1n, 7n, 100n, 101n, U64_MAX, edgyU64(r), edgyU64(r), edgyU64(r)].map(x => [x])})
  }
  k = 0
  for (const m of randomMachines(rng(5150), 400)) {
    if (!FUZZ_INPUTS.some(w => { const e = runMachine(m.ir, w); return e.ok && e.numbers.length })) continue
    add({name: `unseen-machine/${++k}`, group: 'unseen', kind: 'machine', ir: m.ir, image: m.image, so: Buffer.from(emitSbpf(m.ir).elf),
      inputs: [...FUZZ_INPUTS, [edgyU64(r), edgyU64(r), edgyU64(r)]]})
    if (k >= 10) break
  }
  const logo = browserImage(readFileSync(join(ROOT, 'dist/art/piet.png')))
  k = 0
  for (let t = 0; t < 400 && k < 10; t++) {
    const pixels = new Uint8Array(logo.pixels), i = r.int(pixels.length)
    pixels[i] = r.int(20)
    if (pixels[i] === logo.pixels[i]) continue
    const image = {...logo, pixels}, a = analyse(image)
    if (!a.ok) continue
    const so = Buffer.from(emitSbpf(a.ir).elf)
    if (programs.some(p => p.sbpfSha === sha(so))) continue
    const amounts = [0n, 3n, 100n, 101n, 1000n, U64_MAX, edgyU64(r)]
    add({name: `logo-edit/${++k}-pixel-${i}`, group: 'unseen', kind: a.ir.kind === 'machine' ? 'machine' : 'line', ir: a.ir, image, so,
      inputs: a.ir.kind === 'machine' ? amounts.map(x => [x, x]) : amounts.map(x => [x])})
  }
  for (k = 1; k <= 4; k++) {
    const ir = chainMachine(r, 20 + r.int(30))
    add({name: `chain/${k}`, group: 'unseen', kind: 'machine', ir, image: null, so: Buffer.from(emitSbpf(ir).elf),
      inputs: Array.from({length: 6}, () => Array.from({length: r.int(17)}, () => edgyU64(r)))})
  }
}
log(`== Compiled ${programs.length} pictures straight to sBPF (no Rust, no LLVM); every one compiled twice to identical bytes`)

// One deployment per distinct executable.
const deploys = new Map() // sbpfSha -> {so, path, keypairPath, address, members}
for (const p of programs) {
  if (!deploys.has(p.sbpfSha)) {
    const path = join(work, `sbpf-${deploys.size}.so`)
    writeFileSync(path, p.so)
    deploys.set(p.sbpfSha, {so: p.so, path, members: []})
  }
  deploys.get(p.sbpfSha).members.push(p)
}
const rust = new Map() // rustSha -> {so, path, address}
for (const p of programs) {
  if (!p.rustSo) continue
  const h = sha(p.rustSo)
  if (!rust.has(h)) { const path = join(work, `rust-${rust.size}.so`); writeFileSync(path, p.rustSo); rust.set(h, {so: p.rustSo, path, address: localProgramAddress('rust:' + h)}) }
  p.rustAddress = rust.get(h).address
}

// ---------------------------------------------------------------- validator
const ledger = join(work, 'ledger')
const args = ['--ledger', ledger, '--reset', '--quiet', '--bind-address', '127.0.0.1', '--rpc-port', String(RPC_PORT), '--faucet-port', FAUCET,
  '--gossip-port', GOSSIP, '--dynamic-port-range', DYN]
for (const x of rust.values()) args.push('--bpf-program', x.address, x.path)
log(`== Private validator on 127.0.0.1:${RPC_PORT}: ${rust.size} Rust builds at genesis; ${deploys.size} direct-sBPF executables to deploy`)
const validator = spawn(join(BIN, 'solana-test-validator'), args, {stdio: ['ignore', 'pipe', 'pipe']})
let vlog = ''
validator.stdout.on('data', d => { vlog += d }); validator.stderr.on('data', d => { vlog += d })
const rpc = new Rpc(URL_)
const report = {network: 'local solana-test-validator (private, 127.0.0.1, throwaway ledger)', backend: SBPF_BACKEND, deployments: [], pairs: [], transactions: []}
const cli = (a, opts = {}) => {
  const res = spawnSync(join(BIN, a[0]), a.slice(1), {encoding: 'utf8', maxBuffer: 64 << 20, ...opts})
  if (res.status !== 0) throw new Error(`${a.join(' ')}\n${res.stdout}\n${res.stderr}`)
  return res.stdout
}
const runAsync = a => new Promise(resolve => {
  const c = spawn(join(BIN, a[0]), a.slice(1), {stdio: ['ignore', 'pipe', 'pipe']})
  let out = '', err = ''
  c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { err += d })
  c.on('exit', code => resolve({code, out, err}))
})

try {
  for (let i = 0; ; i++) {
    try { if ((await rpc.call('getHealth')) === 'ok') break } catch {}
    if (validator.exitCode !== null || i > 240) throw new Error('Validator did not start:\n' + vlog)
    await new Promise(res => setTimeout(res, 500))
  }
  report.validatorVersion = await rpc.call('getVersion')
  report.genesisHash = await rpc.call('getGenesisHash')
  log('  version', report.validatorVersion['solana-core'], 'genesis', report.genesisHash)

  // Deployer key (file, for the CLI) funded by the local faucet.
  const payerPath = join(work, 'deployer.json')
  cli(['solana-keygen', 'new', '--no-bip39-passphrase', '--silent', '-o', payerPath])
  const payerAddr = cli(['solana-keygen', 'pubkey', payerPath]).trim()
  await rpc.waitFor([await rpc.call('requestAirdrop', [payerAddr, 400_000_000_000, {commitment: 'confirmed'}])])
  const list = [...deploys.values()]
  list.forEach((d, i) => {
    d.keypairPath = join(work, `program-${i}.json`)
    cli(['solana-keygen', 'new', '--no-bip39-passphrase', '--silent', '-o', d.keypairPath])
    d.address = cli(['solana-keygen', 'pubkey', d.keypairPath]).trim()
  })
  log(`\n== solana program deploy x ${list.length}`)
  const t0 = Date.now()
  for (let i = 0; i < list.length; i += 4) {
    const batch = list.slice(i, i + 4)
    const res = await Promise.all(batch.map(d => runAsync(['solana', 'program', 'deploy', d.path, '--program-id', d.keypairPath, '--keypair', payerPath,
      '--url', URL_, '--output', 'json', '--commitment', 'confirmed'])))
    res.forEach((x, k) => {
      const d = batch[k]
      if (check(x.code === 0, `deploy ${d.members[0].name}: ${x.err || x.out}`)) d.signature = JSON.parse(x.out.slice(x.out.indexOf('{'))).signature
    })
  }
  log(`  deployed in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  // Wait until every deployment is usable (slot after the deploy slot), then read each back.
  const slot0 = await rpc.call('getSlot', [{commitment: 'confirmed'}])
  while (await rpc.call('getSlot', [{commitment: 'confirmed'}]) <= slot0 + 2) await new Promise(res => setTimeout(res, 300))
  for (const d of list) {
    const acct = (await rpc.call('getAccountInfo', [d.address, {encoding: 'base64', commitment: 'confirmed'}])).value
    if (!check(acct && acct.executable, `${d.members[0].name}: no executable account at ${d.address}`)) continue
    const pdAddr = b58encode(Buffer.from(acct.data[0], 'base64').subarray(4, 36))
    const pd = Buffer.from((await rpc.call('getAccountInfo', [pdAddr, {encoding: 'base64', commitment: 'confirmed'}])).value.data[0], 'base64')
    const elf = pd.subarray(45)
    const match = elf.subarray(0, d.so.length).equals(d.so) && elf.subarray(d.so.length).every(b => b === 0)
    check(match, `${d.members[0].name}: deployed bytes differ from the build`)
    report.deployments.push({address: d.address, loader: acct.owner, programData: pdAddr, deploySignature: d.signature, executableSha256: sha(d.so),
      bytes: d.so.length, deployedBytesMatchBuild: match, pictures: d.members.map(p => p.name)})
  }
  log(`  ${report.deployments.filter(x => x.deployedBytesMatchBuild).length} of ${list.length} deployed executables read back byte-for-byte (owner ${report.deployments[0]?.loader})`)

  // The deploy tool's verifier rebuilds with the pinned direct backend: match / mismatch.
  {
    const {verify} = await import('../deploy/piet-deploy.mjs')
    const logo = programs.find(p => p.name === 'original'), edited = programs.find(p => p.name === 'edited')
    const addr = deploys.get(logo.sbpfSha).address
    const yes = await verify(rpc, addr, logo.bytes, null, 'sbpf'), no = await verify(rpc, addr, edited.bytes, null, 'sbpf')
    check(yes.status === 'match' && no.status === 'mismatch', `piet-deploy verify --backend sbpf: ${yes.status} / ${no.status}`)
    report.verify = {program: addr, logo: yes.status, editedPicture: no.status, backend: yes.toolchain?.backend}
    log(`  piet-deploy verify --backend sbpf: logo ${yes.status}, edited picture ${no.status}`)
  }

  // ---------------------------------------------------------------- transactions
  const payer = keypair()
  await rpc.waitFor([await rpc.call('requestAirdrop', [payer.address, 100_000_000_000, {commitment: 'confirmed'}])])
  const {value: {blockhash}} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const u64le = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b }
  const cuMax = Buffer.alloc(5); cuMax[0] = 2; cuMax.writeUInt32LE(1_400_000, 1)
  const pending = []
  let nonce = 0
  const send = async (p, address, side, kind, words, data, accounts = []) => {
    // A distinct compute-unit price per transaction keeps identical sends to the two backends unique.
    const price = Buffer.alloc(9); price[0] = 3; price.writeBigUInt64LE(BigInt(++nonce), 1)
    const ixs = [{programId: COMPUTE_BUDGET, accounts: [], data: cuMax}, {programId: COMPUTE_BUDGET, accounts: [], data: price}, {programId: address, accounts, data}]
    const tx = transaction(payer, blockhash, ixs)
    await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', skipPreflight: true}])
    pending.push({p, address, side, kind, words, signature: tx.signature})
  }
  const seen = new Set()
  for (const p of programs) {
    const d = deploys.get(p.sbpfSha)
    const key = p.sbpfSha + (p.rustAddress ?? '')
    const dup = seen.has(key); seen.add(key)
    if (dup) continue // re-encoded and renamed copies: same executable, already exercised
    for (const w of p.inputs) {
      const data = Buffer.concat(w.map(u64le))
      await send(p, d.address, 'sbpf', 'run', w, data)
      if (p.rustAddress) await send(p, p.rustAddress, 'rust', 'run', w, data)
    }
    const lens = p.kind === 'line' ? [0, 7, 9, 16] : [7, 9, 136]
    for (const len of lens) {
      await send(p, d.address, 'sbpf', `data-length-${len}`, null, Buffer.alloc(len, 1))
      if (p.rustAddress) await send(p, p.rustAddress, 'rust', `data-length-${len}`, null, Buffer.alloc(len, 1))
    }
    await send(p, d.address, 'sbpf', 'with-account', null, u64le(100n), [SYSVAR_CLOCK])
    if (p.rustAddress) await send(p, p.rustAddress, 'rust', 'with-account', null, u64le(100n), [SYSVAR_CLOCK])
  }
  log(`\n== Sent ${pending.length} transactions; reading each back by signature`)
  await rpc.waitFor(pending.map(t => t.signature), 180000)

  let ok = 0
  const byKey = new Map()
  for (const t of pending) {
    const tx = await rpc.call('getTransaction', [t.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
    const logs = tx.meta.logMessages ?? []
    const ret = logs.find(l => l.startsWith(`Program return: ${t.address} `))
    const full = ret ? Buffer.from(ret.split(' ').at(-1), 'base64') : Buffer.alloc(0)
    const used = logs.map(l => l.match(new RegExp(`^Program ${t.address} consumed ([0-9]+) of`))).find(Boolean)
    const got = {err: tx.meta.err, returnHex: full.toString('hex'), computeUnits: used ? Number(used[1]) : null, transactionComputeUnits: tx.meta.computeUnitsConsumed}
    const where = `${t.p.name} ${t.side} ${t.kind} ${t.words ? '[' + t.words.join(',') + ']' : ''}`
    let want
    if (t.kind === 'run') {
      const e = expected(t.p.ir, t.words)
      want = e.code !== undefined ? {err: {InstructionError: [2, {Custom: e.code}]}, returnHex: ''} : {err: null, returnHex: Buffer.concat(e.numbers.map(u64le)).toString('hex')}
      t.expectedText = e.text
      t.fault = e.fault ?? null
      // Browser oracle.
      if (t.p.image) {
        let b = null
        if (t.p.kind === 'line') b = browser(t.p.image, t.words[0])
        else { const rr = runMachine(t.p.ir, t.words); const text = rr.reads ? inputText(rr.reads) : null; if (text !== null) b = browser(t.p.image, text) }
        if (b) {
          if (e.code === undefined) {
            const numbers = e.numbers
            const text = t.p.kind === 'line' ? (t.p.manifest ? renderText(t.p.manifest, numbers) : e.text) : e.text
            check(b.error === '' && b.output === text, `${where}: browser ${JSON.stringify(b.output)} ${b.error} vs ${JSON.stringify(text)}`)
            t.browser = b.output
          } else if (t.p.kind === 'machine' && BROWSER_ERROR[e.fault]) {
            check(BROWSER_ERROR[e.fault].test(b.error), `${where}: browser error ${JSON.stringify(b.error)} for ${e.fault}`)
            t.browser = b.error
          }
        }
        if (t.p.divisor && e.code === undefined) check(e.numbers[0] === t.words[0] / t.p.divisor && e.numbers[1] === t.words[0] - e.numbers[0], `${where}: oracle divisor`)
        const fc = t.p.fixture?.cases.find(c => t.words && c.input === String(t.words[0]))
        if (fc && e.code === undefined) check(renderText(t.p.manifest, e.numbers) === fc.stdout, `${where}: split.json`)
      }
    } else if (t.kind === 'with-account') want = {err: {InstructionError: [2, {Custom: 1}]}, returnHex: ''}
    else want = {err: {InstructionError: [2, {Custom: 2}]}, returnHex: ''}
    const pass = check(JSON.stringify(got.err) === JSON.stringify(want.err), `${where}: err ${JSON.stringify(got.err)} want ${JSON.stringify(want.err)}`) &&
      check(got.returnHex === want.returnHex, `${where}: return ${got.returnHex} want ${want.returnHex}`)
    if (pass) ok++
    const entry = {picture: t.p.name, group: t.p.group, backend: t.side, kind: t.kind, input: t.words?.map(String) ?? null, signature: t.signature, slot: tx.slot,
      err: got.err, returnDataHex: got.returnHex, computeUnits: got.computeUnits, fault: t.fault ?? null, browser: t.browser ?? null}
    report.transactions.push(entry)
    const k = `${t.p.name}|${t.kind}|${t.words?.join(',')}`
    if (!byKey.has(k)) byKey.set(k, {})
    byKey.get(k)[t.side] = entry
  }
  // Rust vs direct: same result on every shared transaction.
  let pairs = 0, pairOk = 0
  for (const [k, v] of byKey) {
    if (!v.rust || !v.sbpf) continue
    pairs++
    const same = JSON.stringify(v.rust.err) === JSON.stringify(v.sbpf.err) && v.rust.returnDataHex === v.sbpf.returnDataHex
    if (check(same, `${k}: Rust ${JSON.stringify(v.rust.err)} ${v.rust.returnDataHex} vs sBPF ${JSON.stringify(v.sbpf.err)} ${v.sbpf.returnDataHex}`)) pairOk++
    report.pairs.push({key: k, same, rustComputeUnits: v.rust.computeUnits, sbpfComputeUnits: v.sbpf.computeUnits})
  }
  // Program units only, from the runtime's own "consumed" log line.
  const BUDGET = 0
  const stats = (side, filter) => {
    const xs = report.transactions.filter(t => t.backend === side && filter(t)).map(t => t.computeUnits - BUDGET)
    return xs.length ? {n: xs.length, min: Math.min(...xs), max: Math.max(...xs), mean: Math.round(xs.reduce((a, b) => a + b, 0) / xs.length)} : null
  }
  const sizes = []
  for (const p of programs) if (p.group === 'existing' && p.rustSo && !p.name.startsWith('re'))
    sizes.push({picture: p.name, kind: p.kind, rustBytes: p.rustSo.length, sbpfBytes: p.so.length,
      rustCU: stats('rust', t => t.picture === p.name && t.kind === 'run'), sbpfCU: stats('sbpf', t => t.picture === p.name && t.kind === 'run')})
  const sumRuns = name => report.transactions.filter(t => t.picture === 'loop-sum' && t.kind === 'run' && t.backend === name && t.err === null)
  const perStep = name => {
    const runs = sumRuns(name).map(t => ({steps: runMachine(programs.find(p => p.name === 'loop-sum').ir, t.input.map(BigInt)).steps, cu: t.computeUnits})).sort((a, b) => a.steps - b.steps)
    const lo = runs[0], hi = runs.at(-1)
    return {perStep: Number(((hi.cu - lo.cu) / (hi.steps - lo.steps)).toFixed(2)), longest: {steps: hi.steps, computeUnits: hi.cu - BUDGET}}
  }
  report.summary = {
    pictures: programs.length, executables: deploys.size, deployed: report.deployments.length,
    deployedMatching: report.deployments.filter(x => x.deployedBytesMatchBuild).length,
    transactions: pending.length, passed: ok, failed: pending.length - ok,
    rustVsSbpf: {pairs, identical: pairOk},
    sizes, loopSum: {rust: perStep('rust'), sbpf: perStep('sbpf')},
    checkedSlot: await rpc.call('getSlot', [{commitment: 'confirmed'}]),
  }
  log(`  ${ok} of ${pending.length} transactions behaved exactly as expected (JS reference, browser, split.json)`)
  log(`  Rust vs direct sBPF on the same inputs: ${pairOk} of ${pairs} identical (return data and error codes)`)
  log('\n  picture                  kind     Rust bytes  sBPF bytes  Rust CU (mean)  sBPF CU (mean)')
  for (const s of sizes) log(`  ${s.picture.padEnd(24)} ${s.kind.padEnd(8)} ${String(s.rustBytes).padStart(10)}  ${String(s.sbpfBytes).padStart(10)}  ${String(s.rustCU?.mean).padStart(14)}  ${String(s.sbpfCU?.mean).padStart(14)}`)
  log(`  loop-sum: Rust ${report.summary.loopSum.rust.perStep} CU/step, direct ${report.summary.loopSum.sbpf.perStep} CU/step (longest run ${report.summary.loopSum.sbpf.longest.steps} steps: Rust ${report.summary.loopSum.rust.longest.computeUnits}, direct ${report.summary.loopSum.sbpf.longest.computeUnits} CU)`)
} finally {
  validator.kill('SIGTERM')
  await new Promise(res => validator.once('exit', res))
  rmSync(work, {recursive: true, force: true})
}

// Executables, manifests and listings for the named pictures.
rmSync(OUT, {recursive: true, force: true})
for (const p of programs) {
  if (p.group !== 'existing' || p.name.startsWith('renamed')) continue
  const dir = join(OUT, p.name)
  mkdirSync(dir, {recursive: true})
  writeFileSync(join(dir, 'piet_program.so'), p.so)
  writeFileSync(join(dir, 'manifest.json'), json(p.manifest))
  writeFileSync(join(dir, 'instructions.txt'), p.listing)
}
report.failures = failures
writeFileSync(join(OUT, 'local-validator-results.json'), json(report))
log(`\nWrote ${join(OUT, 'local-validator-results.json')}`)
if (failures.length) { log(`\n${failures.length} FAILURE(S)`); process.exitCode = 1 }
else log('\nAll direct-sBPF checks passed. Local validator only; nothing was deployed to any public network.')
