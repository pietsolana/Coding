#!/usr/bin/env node
// Benchmarks and the site's proof numbers.
//
//   node backend/verify/bench.mjs            writes dist/proof.json from committed
//                                            evidence (any OS, no network)
//   node backend/verify/bench.mjs --measure  Linux/WSL: builds the hand-written Rust
//                                            baseline with the pinned toolchain, loads it
//                                            and the Piet-compiled 80/20 split into a
//                                            private solana-test-validator (127.0.0.1,
//                                            throwaway ledger, ports 58899/59900), sends
//                                            the same amounts to both and records size and
//                                            compute units in backend/artifacts/bench/.
//
// Only measured numbers are written. Nothing touches a public network.
import {spawn, spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {proofFacts, ARTIFACTS} from './proof.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const BENCH = join(ARTIFACTS, 'bench')
const RESULTS = join(BENCH, 'bench-results.json')
const sha = b => createHash('sha256').update(b).digest('hex')

/** The site's proof file: committed evidence plus the last measured benchmark. */
export function proofFile() {
  const facts = proofFacts()
  const bench = existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, 'utf8')) : null
  return {...facts, bench: bench && {
    measuredOn: bench.network, validator: bench.validator,
    piet: {bytes: bench.piet.bytes, computeUnits: bench.piet.computeUnits},
    handwritten: {bytes: bench.handwritten.bytes, computeUnits: bench.handwritten.computeUnits},
    amounts: bench.amounts.length, sameAnswers: bench.amounts.every(a => a.same),
  }}
}

async function measure() {
  const {Rpc, keypair, transaction, localProgramAddress} = await import('./solana.mjs')
  const bin = join(process.env.HOME, '.local/share/solana/install/active_release/bin')
  mkdirSync(join(BENCH, 'handwritten'), {recursive: true})
  console.log('== Build the hand-written baseline with the pinned toolchain')
  const b = spawnSync('bash', [join(ROOT, 'backend/scripts/build-sbf.sh'), join(ROOT, 'backend/verify/bench/handwritten'), join(BENCH, 'handwritten')], {stdio: 'inherit', env: {...process.env, CARGO_BUILD_JOBS: '4'}})
  if (b.status !== 0) throw new Error('build failed')
  const hand = readFileSync(join(BENCH, 'handwritten/piet_program.so'))
  const piet = readFileSync(join(ARTIFACTS, 'original/piet_program.so'))
  const programs = {piet: {so: piet, path: join(ARTIFACTS, 'original/piet_program.so')}, handwritten: {so: hand, path: join(BENCH, 'handwritten/piet_program.so')}}
  for (const [k, p] of Object.entries(programs)) p.address = localProgramAddress('bench-' + k + '-' + sha(p.so))

  const ledger = mkdtempSync(join(tmpdir(), 'piet-bench-'))
  const args = ['--ledger', ledger, '--reset', '--quiet', '--bind-address', '127.0.0.1', '--rpc-port', '58899', '--faucet-port', '59900', '--gossip-port', '58000', '--dynamic-port-range', '58100-58400']
  for (const p of Object.values(programs)) args.push('--bpf-program', p.address, p.path)
  console.log('== Private local validator on 127.0.0.1:58899')
  const validator = spawn(join(bin, 'solana-test-validator'), args, {stdio: 'ignore'})
  const rpc = new Rpc('http://127.0.0.1:58899')
  try {
    for (let i = 0; ; i++) { try { await rpc.call('getHealth'); break } catch { if (i > 120) throw new Error('validator did not start'); await new Promise(r => setTimeout(r, 500)) } }
    const payer = keypair()
    const drop = await rpc.call('requestAirdrop', [payer.address, 10e9])
    await rpc.waitFor([drop])
    const amounts = [0n, 1n, 7n, 100n, 101n, 999999n, 1000000007n, (1n << 64n) - 1n]
    const rows = []
    for (const a of amounts) {
      const row = {amount: a.toString()}
      for (const [k, p] of Object.entries(programs)) {
        const data = Buffer.alloc(8); data.writeBigUInt64LE(a)
        const {blockhash} = (await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])).value
        const tx = transaction(payer, blockhash, [{programId: p.address, accounts: [], data}])
        await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', preflightCommitment: 'confirmed'}])
        await rpc.waitFor([tx.signature])
        const got = await rpc.call('getTransaction', [tx.signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
        const ret = Buffer.from(got.meta.returnData?.data?.[0] ?? '', 'base64')
        row[k] = {signature: tx.signature, err: got.meta.err, computeUnits: got.meta.computeUnitsConsumed, returned: ret.length === 16 ? [ret.readBigUInt64LE(0).toString(), ret.readBigUInt64LE(8).toString()] : null}
      }
      const want = [(a / 5n).toString(), (a - a / 5n).toString()]
      row.same = JSON.stringify(row.piet.returned) === JSON.stringify(want) && JSON.stringify(row.handwritten.returned) === JSON.stringify(want)
      rows.push(row)
      console.log(a.toString().padStart(20), 'piet', row.piet.computeUnits, 'CU  hand-written', row.handwritten.computeUnits, 'CU ', row.same ? 'same answer' : 'DIFFERENT')
    }
    const version = await rpc.call('getVersion')
    const cu = k => ({min: Math.min(...rows.map(r => r[k].computeUnits)), max: Math.max(...rows.map(r => r[k].computeUnits))})
    const out = {
      network: 'local solana-test-validator (private, 127.0.0.1, throwaway ledger)', validator: version['solana-core'], measuredAt: new Date().toISOString(),
      piet: {source: 'dist/art/piet.png compiled by backend/compiler', bytes: piet.length, sha256: sha(piet), computeUnits: cu('piet')},
      handwritten: {source: 'backend/verify/bench/handwritten (Rust, no Piet)', bytes: hand.length, sha256: sha(hand), computeUnits: cu('handwritten'), build: JSON.parse(readFileSync(join(BENCH, 'handwritten/build-info.json'), 'utf8'))},
      amounts: rows,
    }
    writeFileSync(RESULTS, JSON.stringify(out, null, 2) + '\n')
    console.log('Wrote', RESULTS)
  } finally {
    validator.kill('SIGTERM')
    await new Promise(r => setTimeout(r, 1500))
    rmSync(ledger, {recursive: true, force: true})
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--measure')) await measure()
  const file = proofFile()
  writeFileSync(join(ROOT, 'dist/proof.json'), JSON.stringify(file, null, 2) + '\n')
  console.log('Wrote dist/proof.json:', file.vectors.matched + '/' + file.vectors.total, 'vectors,', file.programs, 'programs,', file.split?.bytes, 'bytes,', file.split?.computeUnits, 'CU', file.bench ? `· hand-written ${file.bench.handwritten.bytes} bytes, ${file.bench.handwritten.computeUnits.max} CU` : '· no benchmark measured yet')
}
