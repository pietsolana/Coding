#!/usr/bin/env node
// The Piet Index: a read-only scanner. For every Piet program it knows about
// (each record in backend/deployments/<network>/ plus backend/index/programs.json)
// it reads the program from the network, rebuilds the source from the recorded
// PNG and compares the deployed executable with the pinned build. Badges:
//
//   match                  deployed bytes = the pinned build of this picture, and nobody can change it
//   match-but-upgradeable  same bytes, but an upgrade authority can replace them at any time
//   differs                the deployed bytes (or the picture's compiled source) are not what was recorded
//   gone                   no program at that address on this network any more (closed, or the ledger was reset)
//   unreachable            the RPC could not be read; nothing is claimed
//
// Only read methods are used (backend/mcp/rpc.mjs refuses anything else).
//   node backend/index/scan.mjs [--network local] [--rpc URL] [--build] [--json]
import {readFileSync, readdirSync, existsSync, statSync} from 'node:fs'
import {join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {ReadOnlyRpc} from '../mcp/rpc.mjs'
import {compile, compileSettlement, CompileError} from '../compiler/index.mjs'
import {b58encode} from '../compiler/base58.mjs'
import {Machine, decode} from '../../dist/piet.js'
import {createRequire} from 'node:module'

const {PNG} = createRequire(import.meta.url)('pngjs')
export const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'
export const NETWORKS = {
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d': 'mainnet-beta',
  'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG': 'devnet',
  '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY': 'testnet',
}
export const BADGES = Object.freeze(['match', 'match-but-upgradeable', 'differs', 'gone', 'unreachable'])
const sha256 = b => createHash('sha256').update(b).digest('hex')
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

// ------------------------------------------------------------------ sources

/** Loads backend/index/programs.json, or the file named by PIET_INDEX_CONFIG. */
export function loadConfig(path = process.env.PIET_INDEX_CONFIG) {
  const file = path || join(ROOT, 'backend/index/programs.json')
  const c = JSON.parse(readFileSync(file, 'utf8'))
  if (!c.networks || typeof c.networks !== 'object') throw new Error('Index config needs a "networks" object.')
  return c
}

let pngIndex = null
/** sha256 -> repository path for every PNG the index can rebuild from. */
export function pngLibrary() {
  if (pngIndex) return pngIndex
  pngIndex = new Map()
  const walk = dir => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const p = join(dir, name), st = statSync(p)
      if (st.isDirectory()) walk(p)
      else if (name.toLowerCase().endsWith('.png') && st.size <= 1 << 20) pngIndex.set(sha256(readFileSync(p)), relative(ROOT, p).replace(/\\/g, '/'))
    }
  }
  for (const d of ['dist/art', 'tests/fixtures', 'backend/tests/fixtures', 'backend/artifacts']) walk(join(ROOT, d))
  return pngIndex
}

/** Index entries from deployment records and the config. */
export function loadEntries(config = loadConfig(), {deploymentsDir = join(ROOT, 'backend/deployments')} = {}) {
  const entries = []
  const nets = new Set([...Object.keys(config.networks), ...(existsSync(deploymentsDir) ? readdirSync(deploymentsDir) : [])])
  for (const network of nets) {
    const dir = join(deploymentsDir, network)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      for (const name of readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
        let r
        try { r = JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { continue }
        if (!r.programId || !r.manifest || !['calculator', 'settlement'].includes(r.kind)) continue
        const v = r.verification ?? {}
        entries.push({
          programId: r.programId, network, kind: r.kind, from: `backend/deployments/${network}/${name}`,
          png: {sha256: r.manifest.source?.pngSha256 ?? null, path: pngLibrary().get(r.manifest.source?.pngSha256) ?? null},
          recipients: (r.manifest.recipients ?? []).map(x => x.address),
          expected: {executableSha256: r.buildInfo?.executableSha256 ?? v.rebuiltExecutableSha256 ?? null, executableBytes: r.buildInfo?.executableBytes ?? v.buildBytes ?? null,
            generatedRsSha256: r.manifest.generatedRsSha256 ?? null, toolchain: r.buildInfo?.command ?? null},
          recorded: {status: v.status ?? null, upgradeAuthority: v.upgradeAuthority ?? null, immutable: v.immutable ?? null, slot: v.checkedSlot ?? r.deploySlot ?? null,
            genesis: r.genesis ?? v.genesis ?? null, deploySignature: r.deploySignature ?? null},
          rule: r.manifest.trace?.actions ?? v.rule ?? [],
        })
      }
    }
    for (const p of config.networks[network]?.programs ?? []) {
      if (!ADDRESS.test(p.programId ?? '')) continue
      if (entries.some(e => e.network === network && e.programId === p.programId)) continue
      const bytes = p.png && existsSync(join(ROOT, p.png)) ? readFileSync(join(ROOT, p.png)) : null
      entries.push({programId: p.programId, network, kind: p.recipients?.length ? 'settlement' : 'calculator', from: 'backend/index/programs.json',
        png: {sha256: bytes ? sha256(bytes) : null, path: bytes ? p.png : null}, recipients: p.recipients ?? [],
        expected: {executableSha256: p.expectedExecutableSha256 ?? null, executableBytes: p.expectedExecutableBytes ?? null, generatedRsSha256: p.generatedRsSha256 ?? null, toolchain: null},
        recorded: {status: null, upgradeAuthority: null, immutable: null, slot: null, genesis: p.genesis ?? null, deploySignature: null}, rule: [], title: p.title ?? null})
    }
  }
  return entries
}

// ------------------------------------------------------------------ rebuild

/** Recompiles the recorded PNG and compares the generated source with the record. */
export function rebuildSource(entry) {
  if (!entry.png.path) return {status: 'missing-png', note: 'The recorded PNG is not in this repository, so the source cannot be rebuilt.'}
  const bytes = readFileSync(join(ROOT, entry.png.path))
  let r
  try { r = entry.kind === 'settlement' ? compileSettlement(bytes, entry.recipients) : compile(bytes) } catch (e) {
    if (e instanceof CompileError) return {status: 'differs', note: `The recorded PNG no longer compiles: ${e.message}`}
    throw e
  }
  const want = entry.expected.generatedRsSha256
  const status = !want ? 'rebuilt' : r.manifest.generatedRsSha256 === want ? 'match' : 'differs'
  return {status, generatedRsSha256: r.manifest.generatedRsSha256, rule: r.manifest.trace.actions, recipients: r.manifest.recipients ?? null}
}

/** What the picture writes for an amount, from the reference interpreter. */
export function preview(entry, amount = '100') {
  if (!entry.png.path) return null
  const png = PNG.sync.read(readFileSync(join(ROOT, entry.png.path)))
  const m = new Machine(decode(png), amount)
  const numbers = []
  while (!m.done) { const before = m.output.length; m.step(); if (m.action.startsWith('Write number') && m.output.length > before) numbers.push(m.output.slice(before)) }
  return {amount, numbers, output: m.output}
}

// ------------------------------------------------------------------ chain

/** Reads the program and its programdata. Never throws for a missing account. */
export async function readProgram(rpc, programId) {
  const acct = (await rpc.call('getAccountInfo', [programId, {encoding: 'base64', commitment: 'confirmed'}])).value
  if (!acct) return {exists: false, reason: 'No account at this address on this network.'}
  if (!acct.executable) return {exists: false, reason: 'The account is no longer an executable program.'}
  const data = Buffer.from(acct.data[0], 'base64')
  if (acct.owner !== UPGRADEABLE) return {exists: true, loader: acct.owner, upgradeAuthority: null, elf: data}
  const programData = b58encode(data.subarray(4, 36))
  const res = await rpc.call('getAccountInfo', [programData, {encoding: 'base64', commitment: 'confirmed'}])
  if (!res.value) return {exists: false, reason: 'The program was closed: its program data account is gone.'}
  const pd = Buffer.from(res.value.data[0], 'base64')
  if (pd.length < 45) return {exists: false, reason: 'The program data account is empty (closed).'}
  return {exists: true, loader: UPGRADEABLE, programData, upgradeAuthority: pd[12] === 1 ? b58encode(pd.subarray(13, 45)) : null,
    lastDeploySlot: Number(pd.readBigUInt64LE(4)), elf: pd.subarray(45), slot: res.context?.slot ?? null}
}

/** Same bytes as the pinned build: the build, then only zero padding. */
export function sameExecutable(elf, expected) {
  if (!expected.executableSha256) return null
  const n = expected.executableBytes ?? elf.length
  if (elf.length < n) return false
  return sha256(elf.subarray(0, n)) === expected.executableSha256 && elf.subarray(n).every(b => b === 0)
}

/** Scans one entry. rpc: a ReadOnlyRpc. genesis: the RPC's genesis hash (already read). */
export async function scanEntry(entry, rpc, {genesis, build = false} = {}) {
  const source = rebuildSource(entry)
  const base = {programId: entry.programId, network: entry.network, kind: entry.kind, from: entry.from, png: entry.png, recipients: entry.recipients,
    rule: source.rule ?? entry.rule, source, preview: preview(entry), recorded: entry.recorded,
    image: entry.png.path ? 'data:image/png;base64,' + readFileSync(join(ROOT, entry.png.path)).toString('base64') : null}
  if (entry.recorded.genesis && genesis && entry.recorded.genesis !== genesis)
    return {...base, badge: 'gone', reason: entry.network === 'local' ? 'This local validator was reset since the program was deployed; that ledger no longer exists.' : 'The RPC is on a different cluster from the recorded deployment.'}
  let chain
  try { chain = await readProgram(rpc, entry.programId) } catch (e) { return {...base, badge: 'unreachable', reason: `Could not read the program: ${e.message}`} }
  if (!chain.exists) return {...base, badge: 'gone', reason: chain.reason}
  const out = {...base, loader: chain.loader, upgradeAuthority: chain.upgradeAuthority, immutable: chain.upgradeAuthority === null,
    deployedBytes: chain.elf.length, deployedSha256: sha256(chain.elf), lastDeploySlot: chain.lastDeploySlot ?? null, slot: chain.slot ?? null}
  let same = sameExecutable(chain.elf, entry.expected), how = 'recorded pinned build'
  if (build && entry.png.path) {
    try {
      const {verify} = await import('../deploy/piet-deploy.mjs')
      const v = await verify(rpc, entry.programId, readFileSync(join(ROOT, entry.png.path)), entry.kind === 'settlement' ? entry.recipients : undefined)
      if (v.status === 'match' || v.status === 'mismatch') { same = v.status === 'match'; how = 'fresh pinned build'; out.rebuiltExecutableSha256 = v.rebuiltExecutableSha256 }
    } catch (e) { out.buildNote = 'Fresh build unavailable here: ' + e.message.split('\n')[0] }
  }
  out.compared = how
  if (source.status === 'differs') return {...out, badge: 'differs', reason: source.note ?? 'The recorded picture now compiles to different source than was deployed.'}
  if (same === null) return {...out, badge: 'differs', reason: 'There is no recorded build to compare with, so the bytes are unverified.'}
  if (!same) return {...out, badge: 'differs', reason: `The deployed executable is not the ${how} of this picture.`}
  return chain.upgradeAuthority === null
    ? {...out, badge: 'match', reason: `Byte-for-byte the ${how} of this picture, and permanent: nobody can change it.`}
    : {...out, badge: 'match-but-upgradeable', reason: `Byte-for-byte the ${how} of this picture, but ${chain.upgradeAuthority} can replace it at any time.`}
}

/** Scans every network in the config. Returns the whole index. */
export async function scanAll({config = loadConfig(), network = null, rpcOverride = null, build = false, entries = null} = {}) {
  const all = entries ?? loadEntries(config)
  const nets = {}
  for (const name of new Set([...Object.keys(config.networks), ...all.map(e => e.network)])) {
    if (network && name !== network) continue
    const conf = config.networks[name] ?? {}
    const url = (network === name && rpcOverride) || conf.rpc || null
    const mine = all.filter(e => e.network === name)
    const n = {label: conf.label ?? name, rpc: url, reachable: false, genesis: null, entries: []}
    nets[name] = n
    if (!url) { n.entries = mine.map(e => ({programId: e.programId, network: name, kind: e.kind, badge: 'unreachable', reason: 'No RPC configured for this network.'})); continue }
    let rpc
    try {
      rpc = new ReadOnlyRpc(url, {timeoutMs: 8000})
      n.genesis = await rpc.call('getGenesisHash')
      n.slot = await rpc.call('getSlot').catch(() => null)
      n.reachable = true
      n.cluster = NETWORKS[n.genesis] ?? 'local or private cluster'
    } catch (e) {
      n.error = e.message
      n.entries = await Promise.all(mine.map(async e => ({...await scanEntry(e, {call: () => { throw new Error(n.error) }}), badge: 'unreachable', reason: `Could not reach ${url}.`})))
      continue
    }
    // A mainnet entry is only checked on mainnet: never trust a label over the genesis hash.
    if (name === 'mainnet-beta' && n.cluster !== 'mainnet-beta') { n.reachable = false; n.error = `${url} is not mainnet (genesis ${n.genesis}).`; continue }
    for (const e of mine) n.entries.push(await scanEntry(e, rpc, {genesis: n.genesis, build}))
  }
  return {checkedAt: new Date().toISOString(), readOnly: true, badges: BADGES, networks: nets}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf('--' + k); return i >= 0 ? a[i + 1] : null }
  const r = await scanAll({network: opt('network'), rpcOverride: opt('rpc'), build: a.includes('--build')})
  if (a.includes('--json')) console.log(JSON.stringify(r, null, 2))
  else for (const [name, n] of Object.entries(r.networks)) {
    console.log(`${n.label} (${name}) ${n.rpc ?? ''} ${n.reachable ? 'reachable, genesis ' + n.genesis : 'UNREACHABLE ' + (n.error ?? '')}`)
    if (!n.entries.length) console.log('  no Piet programs')
    for (const e of n.entries) console.log(`  ${e.badge.padEnd(22)} ${e.programId} ${e.kind} - ${e.reason}`)
  }
}
