#!/usr/bin/env node
// Deploy, verify and operate Piet programs on any Solana cluster (Linux/WSL).
// Keys are read from files you name; none are stored in this repository.
// On mainnet every command that signs refuses to run without --confirm-mainnet.
//
//   deploy      --url U --keypair K --png P [--recipients a,b] [--program-keypair PK] [--final | --upgradeable] [--confirm-mainnet]
//               A fee split (--recipients) is permanent unless --upgradeable; a calculator is upgradeable unless --final.
//   verify      --url U --program ADDR --png P [--recipients a,b]
//   --backend sbpf (deploy, verify): build with the direct sBPF backend (no Rust toolchain; calculators only)
//   create-vault --url U --keypair K --program ADDR [--confirm-mainnet]
//   distribute  --url U --keypair K --program ADDR --vault V [--confirm-mainnet]
//   calculate   --url U --keypair K --program ADDR --amount N [--confirm-mainnet]
//
// deploy and the operating commands write a JSON record to backend/deployments/<network>/.
import {spawnSync} from 'node:child_process'
import {readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync} from 'node:fs'
import {join, dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash, createPrivateKey, sign} from 'node:crypto'
import {compile, compileSettlement} from '../compiler/index.mjs'
import {b58encode, b58decode} from '../compiler/base58.mjs'
import {Rpc, buildTx, createAccountIx, keypair as freshKeypair, COMPUTE_BUDGET} from '../verify/solana.mjs'
import {buildCrate} from '../scripts/build.mjs'
import {compileSbpf} from '../compiler/sbpf-build.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SOLANA_BIN = join(process.env.HOME ?? '', '.local/share/solana/install/active_release/bin')
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'
export const NETWORKS = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet-beta',
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG': 'devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet',
}
const sha = b => createHash('sha256').update(b).digest('hex')
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x, 2) + '\n'
const log = (...a) => console.log(...a)

function args(argv) {
  const o = {_: []}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { const k = argv[i].slice(2); o[k] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? true : argv[++i] }
    else o._.push(argv[i])
  }
  return o
}

/** Loads a Solana CLI keypair file (64-byte JSON array) without copying it anywhere. */
export function loadKeypair(path) {
  const bytes = Buffer.from(JSON.parse(readFileSync(path, 'utf8')))
  if (bytes.length !== 64) throw new Error('Keypair file must hold 64 bytes')
  const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), bytes.subarray(0, 32)]), format: 'der', type: 'pkcs8'})
  const pub = bytes.subarray(32)
  return {publicKey: pub, address: b58encode(pub), sign: msg => sign(null, msg, key)}
}

async function network(rpc) {
  const genesis = await rpc.call('getGenesisHash')
  return {genesis, name: NETWORKS[genesis] ?? 'local'}
}

// Thrown (not process.exit) so open RPC sockets close cleanly; exit code 4.
class MainnetRefused extends Error {}

function guard(net, opts) {
  if (net.name === 'mainnet-beta' && !opts['confirm-mainnet']) {
    log('\nThis is Solana mainnet-beta. Real SOL will be spent. Nothing was sent.')
    log('Re-run with --confirm-mainnet once the plan above is approved.')
    throw new MainnetRefused()
  }
}

/** Builds the exact program for a PNG with the pinned toolchain. */
export async function build(png, recipients, backend = 'rust') {
  if (backend === 'sbpf') {
    if (recipients) throw new Error('The direct sBPF backend builds calculators only; build settlements with the Rust backend.')
    const r = compileSbpf(png)
    return {result: {manifest: r.manifest}, so: r.so, buildInfo: {backend: r.manifest.backend, executableSha256: r.manifest.executableSha256, executableBytes: r.so.length}}
  }
  if (backend !== 'rust') throw new Error('--backend must be rust or sbpf')
  const result = recipients ? compileSettlement(png, recipients) : compile(png)
  const {so, buildInfo} = await buildCrate(result.crate)
  return {result, so, buildInfo}
}

/** Reads the deployed executable and authority for an upgradeable program. */
export async function deployed(rpc, address) {
  const acct = (await rpc.call('getAccountInfo', [address, {encoding: 'base64', commitment: 'confirmed'}])).value
  if (!acct) return {status: 'unavailable', reason: 'No account at this address on this cluster.'}
  if (!acct.executable) return {status: 'unavailable', reason: 'The account is not an executable program.'}
  if (acct.owner !== UPGRADEABLE) return {status: 'unavailable', reason: `Program is owned by ${acct.owner}; only the upgradeable loader is supported.`}
  const programData = b58encode(Buffer.from(acct.data[0], 'base64').subarray(4, 36))
  const res = await rpc.call('getAccountInfo', [programData, {encoding: 'base64', commitment: 'confirmed'}])
  const pd = Buffer.from(res.value.data[0], 'base64')
  const slot = pd.readBigUInt64LE(4)
  const authority = pd[12] === 1 ? b58encode(pd.subarray(13, 45)) : null
  return {status: 'found', programData, lastDeploySlot: slot, upgradeAuthority: authority, elf: pd.subarray(45), contextSlot: res.context.slot}
}

/** Compares a deployed program with a fresh build of the PNG: match, mismatch or unavailable. */
export async function verify(rpc, address, png, recipients, backend = 'rust') {
  const net = await network(rpc)
  const d = await deployed(rpc, address)
  if (d.status !== 'found') return {network: net.name, program: address, status: 'unavailable', reason: d.reason}
  const {so, result, buildInfo} = await build(png, recipients, backend)
  const match = d.elf.subarray(0, so.length).equals(so) && d.elf.subarray(so.length).every(b => b === 0)
  return {
    network: net.name, genesis: net.genesis, program: address, status: match ? 'match' : 'mismatch',
    rebuiltExecutableSha256: sha(so), deployedExecutableSha256: sha(d.elf.subarray(0, so.length)), deployedBytes: d.elf.length, buildBytes: so.length,
    toolchain: buildInfo, upgradeAuthority: d.upgradeAuthority, immutable: d.upgradeAuthority === null, lastDeploySlot: d.lastDeploySlot, checkedSlot: d.contextSlot,
    source: result.manifest.source, rule: result.manifest.trace.actions, recipients: result.manifest.recipients ?? null,
    note: recipients ? 'Recipients are compiled into the executable, so a match also verifies them.' : 'Calculation only: a match verifies the rule, not any recipients or transfers.',
  }
}

async function fetchTx(rpc, signature) {
  await rpc.waitFor([signature], 90000)
  return rpc.call('getTransaction', [signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}])
}

async function sendIx(rpc, signers, ixs) {
  const {value: {blockhash}} = await rpc.call('getLatestBlockhash', [{commitment: 'confirmed'}])
  const tx = buildTx(signers, blockhash, ixs)
  await rpc.call('sendTransaction', [tx.wire, {encoding: 'base64', preflightCommitment: 'confirmed'}])
  const t = await fetchTx(rpc, tx.signature)
  const keys = t.transaction.message.accountKeys
  return {signature: tx.signature, slot: t.slot, err: t.meta.err, fee: t.meta.fee, computeUnits: t.meta.computeUnitsConsumed,
    invoked: t.transaction.message.instructions.map(i => keys[i.programIdIndex]),
    returnData: t.meta.returnData ? Buffer.from(t.meta.returnData.data[0], 'base64') : null,
    balanceChanges: Object.fromEntries(keys.map((k, i) => [k, t.meta.postBalances[i] - t.meta.preBalances[i]]).filter(([, v]) => v))}
}

function record(net, name, data) {
  const dir = join(ROOT, 'backend/deployments', net.name)
  mkdirSync(dir, {recursive: true})
  const path = join(dir, name + '.json')
  const prev = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  writeFileSync(path, json({...prev, ...data}))
  log('Recorded', path)
}

async function main() {
  const o = args(process.argv.slice(2))
  const cmd = o._[0]
  if (!o.url) throw new Error('--url is required')
  const rpc = new Rpc(o.url)
  const net = await network(rpc)
  log(`Cluster ${o.url}: ${net.name} (genesis ${net.genesis})`)
  const recipients = o.recipients ? String(o.recipients).split(',') : null

  if (cmd === 'verify') {
    const v = await verify(rpc, o.program, readFileSync(o.png), recipients, o.backend ?? 'rust')
    log(json(v))
    if (v.status !== 'match') process.exitCode = 1
    return
  }

  const payer = loadKeypair(o.keypair)
  const balance = (await rpc.call('getBalance', [payer.address, {commitment: 'confirmed'}])).value
  log(`Signer ${payer.address}, balance ${balance / 1e9} SOL`)

  if (cmd === 'deploy') {
    const png = readFileSync(o.png)
    const {so, result, buildInfo} = await build(png, recipients, o.backend ?? 'rust')
    const rent = await rpc.call('getMinimumBalanceForRentExemption', [so.length + 45])
    const name = (o.name ?? (recipients ? 'settlement-' : 'calculator-') + result.manifest.source.canonicalPixelsSha256.slice(0, 12))
    log(`\nPlan: deploy ${recipients ? 'settlement' : 'calculator'} program "${name}" to ${net.name}`)
    log(`  rule        ${result.manifest.trace.actions.join(', ')}`)
    if (recipients) result.manifest.recipients.forEach(r => log(`  output ${r.output} -> ${r.address}`))
    log(`  executable  ${so.length} bytes, sha256 ${sha(so)}`)
    log(`  cost        about ${(rent / 1e9).toFixed(6)} SOL program rent (refundable on close) + ~${((rent + 10000) / 1e9).toFixed(6)} SOL temporary buffer + fees`)
    if (o.final && o.upgradeable) throw new Error('Choose --final or --upgradeable, not both')
    o.final = o.final || (!!recipients && !o.upgradeable)
    log(`  authority   ${o.final ? 'none (immutable after deploy)' : payer.address + ' (upgradeable)'}`)
    guard(net, o)
    let programKeypairPath = o['program-keypair']
    if (!programKeypairPath) throw new Error('--program-keypair is required (create one with solana-keygen new -o <path outside the repo>)')
    const programId = loadKeypair(programKeypairPath).address
    const dir = mkdtempSync(join(tmpdir(), 'piet-so-'))
    writeFileSync(join(dir, 'program.so'), so)
    const cli = ['program', 'deploy', join(dir, 'program.so'), '--program-id', programKeypairPath, '--keypair', o.keypair, '--url', o.url, '--output', 'json', '--commitment', 'confirmed']
    if (o.final) cli.push('--final')
    const r = spawnSync(join(SOLANA_BIN, 'solana'), cli, {encoding: 'utf8'})
    rmSync(dir, {recursive: true, force: true})
    if (r.status) throw new Error('solana program deploy failed:\n' + r.stdout + r.stderr)
    const out = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')))
    log(`Deployed ${out.programId}, signature ${out.signature}`)
    const deployTx = await fetchTx(rpc, out.signature)
    // A program deployed in slot N can be invoked only from slot N+1 onwards.
    for (let i = 0; i < 75 && deployTx?.slot != null && await rpc.call('getSlot', [{commitment: 'confirmed'}]) <= deployTx.slot + 1; i++) await new Promise(r => setTimeout(r, 400))
    const v = await verify(rpc, programId, png, recipients, o.backend ?? 'rust')
    log(`Verification: ${v.status}, authority ${v.upgradeAuthority}, checked at slot ${v.checkedSlot}`)
    // Invoke the calculation for two amounts and read each transaction back.
    const calls = []
    for (const amount of [100n, 101n]) {
      const data = Buffer.alloc(recipients ? 9 : 8)
      if (recipients) { data[0] = 0; data.writeBigUInt64LE(amount, 1) } else data.writeBigUInt64LE(amount)
      const c = await sendIx(rpc, [payer], [{programId, accounts: [], data}])
      const numbers = c.returnData && c.returnData.length >= 16 ? [c.returnData.readBigUInt64LE(0), c.returnData.readBigUInt64LE(8)] : null
      calls.push({amount, signature: c.signature, slot: c.slot, err: c.err, invoked: c.invoked, returnDataHex: c.returnData?.toString('hex') ?? null, outputs: numbers, computeUnits: c.computeUnits})
      log(`  calculate(${amount}) -> ${numbers?.join(', ')}  ${c.err ? 'ERROR ' + JSON.stringify(c.err) : 'ok'}  ${c.signature}`)
    }
    record(net, name, {
      kind: recipients ? 'settlement' : 'calculator', cluster: net.name, genesis: net.genesis, rpc: o.url, programId,
      deploySignature: out.signature, deploySlot: deployTx?.slot, deployErr: deployTx?.meta?.err ?? null, deployer: payer.address,
      verification: v, invocations: calls, manifest: result.manifest, buildInfo,
    })
    if (v.status !== 'match' || calls.some(c => c.err)) process.exitCode = 1
    return
  }

  if (cmd === 'create-vault') {
    const rent = await rpc.call('getMinimumBalanceForRentExemption', [0])
    log(`\nPlan: create a fee vault owned by program ${o.program} on ${net.name} (${rent / 1e9} SOL rent-exempt reserve stays in the vault)`)
    guard(net, o)
    const vault = freshKeypair() // the vault key has no power once the program owns the account
    const c = await sendIx(rpc, [payer, vault], [createAccountIx(payer.address, vault.address, rent, 0, o.program)])
    log(`Vault ${vault.address}: ${c.err ? 'ERROR ' + JSON.stringify(c.err) : 'created'} (${c.signature})`)
    record(net, 'vault-' + vault.address, {program: o.program, vault: vault.address, createSignature: c.signature, slot: c.slot, err: c.err})
    if (c.err) process.exitCode = 1
    return
  }

  if (cmd === 'distribute' || cmd === 'calculate') {
    guard(net, o)
    let ix
    if (cmd === 'distribute') {
      const d = await deployed(rpc, o.program)
      if (d.status !== 'found') throw new Error(d.reason)
      const manifestRecipients = recipients
      if (!manifestRecipients) throw new Error('--recipients is required (in output order, as compiled)')
      ix = {programId: o.program, accounts: [{address: o.vault, writable: true}, ...manifestRecipients.map(a => ({address: a, writable: true}))], data: Buffer.from([1])}
    } else {
      const data = Buffer.alloc(9); data.writeBigUInt64LE(BigInt(o.amount), 1)
      ix = {programId: o.program, accounts: [], data}
    }
    // Looping programs can need more than the default 200,000 compute units; asking costs nothing extra.
    const cuLimit = {programId: COMPUTE_BUDGET, accounts: [], data: Buffer.from([2, 0xc0, 0x5c, 0x15, 0x00])} // 1,400,000
    const c = await sendIx(rpc, [payer], [cuLimit, ix])
    log(json(c))
    record(net, `${cmd}-${c.signature.slice(0, 16)}`, {program: o.program, vault: o.vault ?? null, ...c, returnData: c.returnData?.toString('hex') ?? null})
    if (c.err) process.exitCode = 1
    return
  }
  throw new Error('Unknown command ' + cmd)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch(e => { if (e instanceof MainnetRefused) { process.exitCode = 4; return } console.error(e.message); process.exitCode = 1 })
