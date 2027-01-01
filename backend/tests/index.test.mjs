// The Piet Index: badges from a fake read-only RPC that serves the real pinned
// build of the logo calculator, the service routes, and the static snapshot.
// A live check against a local validator runs with PIET_INDEX_CONFIG pointing
// at a config listing deployed programs (see backend/artifacts/index/).
import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {b58encode} from '../compiler/base58.mjs'
import {loadEntries, loadConfig, scanAll, rebuildSource, sameExecutable, BADGES} from '../index/scan.mjs'
import {snapshotText, SNAPSHOT_PATH} from '../index/snapshot.mjs'
import {read} from './helpers.mjs'

const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'
const key = s => createHash('sha256').update(s).digest()
const sha = b => createHash('sha256').update(b).digest('hex')
const SO = read('backend/artifacts/original/piet_program.so')
const BUILD = JSON.parse(read('backend/artifacts/original/build-info.json'))
const OTHER = read('backend/artifacts/settlement/original/piet_program.so')
const GENESIS = b58encode(key('fake-local-genesis'))
const ids = Object.fromEntries(['final', 'upgradeable', 'differs', 'closed', 'missing'].map(k => [k, b58encode(key('program-' + k))]))
const rpcCalls = []

const account = (data, owner, executable) => ({context: {slot: 42}, value: {data: [data.toString('base64'), 'base64'], owner, executable, lamports: 1, rentEpoch: 0}})
const programAccount = pd => { const b = Buffer.alloc(36); b.writeUInt32LE(2, 0); pd.copy(b, 4); return b }
const programData = (elf, authority) => {
  const h = Buffer.alloc(45); h.writeUInt32LE(3, 0); h.writeBigUInt64LE(7n, 4)
  if (authority) { h[12] = 1; authority.copy(h, 13) }
  return Buffer.concat([h, elf, Buffer.alloc(64)]) // the loader pads the executable
}
const ACCOUNTS = {}
const add = (id, elf, authority, closed = false) => {
  const pd = key('pd-' + id)
  ACCOUNTS[id] = account(programAccount(pd), UPGRADEABLE, true)
  if (!closed) ACCOUNTS[b58encode(pd)] = account(programData(elf, authority), UPGRADEABLE, false)
}
add(ids.final, SO, null)
add(ids.upgradeable, SO, key('authority'))
add(ids.differs, OTHER, null)
add(ids.closed, SO, key('authority'), true)

function rpcHandler(req, res) {
  let body = ''
  req.on('data', d => body += d).on('end', () => {
    const {id, method, params} = JSON.parse(body)
    rpcCalls.push(method)
    const result = method === 'getGenesisHash' ? GENESIS : method === 'getSlot' ? 42
      : method === 'getAccountInfo' ? (ACCOUNTS[params[0]] ?? {context: {slot: 42}, value: null}) : undefined
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(result === undefined ? {jsonrpc: '2.0', id, error: {code: -32601, message: 'not in fake'}} : {jsonrpc: '2.0', id, result}))
  })
}

let rpc, rpcUrl, dir, configPath
const logo = {png: 'dist/art/piet.png', expectedExecutableSha256: BUILD.executableSha256, expectedExecutableBytes: BUILD.executableBytes, generatedRsSha256: BUILD.generatedRsSha256}
before(async () => {
  await new Promise(ok => { rpc = createServer(rpcHandler).listen(0, '127.0.0.1', ok) })
  rpcUrl = `http://127.0.0.1:${rpc.address().port}`
  dir = mkdtempSync(join(tmpdir(), 'piet-index-'))
  configPath = join(dir, 'programs.json')
  writeFileSync(configPath, JSON.stringify({networks: {
    'mainnet-beta': {label: 'Mainnet', rpc: rpcUrl, programs: []}, // not mainnet's genesis: must be refused
    local: {label: 'Local validator', rpc: rpcUrl, programs: Object.values(ids).map(programId => ({programId, ...logo}))},
  }}))
})
after(async () => {
  await new Promise(ok => rpc.close(ok))
  rmSync(dir, {recursive: true, force: true})
  assert.deepEqual(rpcCalls.filter(m => !['getGenesisHash', 'getSlot', 'getAccountInfo'].includes(m)), [], 'the index used only read methods')
})

test('Deployment records become index entries with their PNG found by hash', () => {
  const entries = loadEntries(loadConfig())
  const calc = entries.find(e => e.programId === '7rPqBMpMAAr35bo8MftVfG616cZbN4zo3t3YtsERQfKH')
  assert.equal(calc.kind, 'calculator')
  assert.equal(calc.png.path, 'dist/art/piet.png')
  assert.equal(rebuildSource(calc).status, 'match')
  const split = entries.find(e => e.kind === 'settlement')
  assert.equal(split.recipients.length, 2)
  assert.equal(rebuildSource(split).status, 'match')
})

test('Badges: match, match-but-upgradeable, differs, gone, from the real pinned executable', async () => {
  const r = await scanAll({config: loadConfig(configPath)})
  assert.equal(r.readOnly, true)
  const local = r.networks.local
  assert.equal(local.reachable, true)
  const badge = Object.fromEntries(local.entries.map(e => [e.programId, e]))
  assert.equal(badge[ids.final].badge, 'match')
  assert.equal(badge[ids.final].immutable, true)
  assert.equal(badge[ids.upgradeable].badge, 'match-but-upgradeable')
  assert.equal(badge[ids.upgradeable].upgradeAuthority, b58encode(key('authority')))
  assert.equal(badge[ids.differs].badge, 'differs')
  assert.equal(badge[ids.closed].badge, 'gone')
  assert.match(badge[ids.closed].reason, /closed/)
  assert.equal(badge[ids.missing].badge, 'gone')
  // The repository's own records name another ledger: the reset validator shows them as gone.
  assert.equal(badge['7rPqBMpMAAr35bo8MftVfG616cZbN4zo3t3YtsERQfKH'].badge, 'gone')
  assert.match(badge['7rPqBMpMAAr35bo8MftVfG616cZbN4zo3t3YtsERQfKH'].reason, /reset/)
  for (const e of local.entries) assert.ok(BADGES.includes(e.badge))
  assert.deepEqual(badge[ids.final].preview.numbers, ['20', '80'])
  assert.match(badge[ids.final].image, /^data:image\/png;base64,/)
  // A network labelled mainnet whose genesis is not mainnet's is never trusted.
  assert.equal(r.networks['mainnet-beta'].reachable, false)
  assert.match(r.networks['mainnet-beta'].error, /not mainnet/)
})

test('An unreachable RPC claims nothing', async () => {
  const r = await scanAll({config: {networks: {local: {label: 'Local validator', rpc: 'http://127.0.0.1:9', programs: [{programId: ids.final, ...logo}]}}}, entries: null, network: 'local'})
  assert.equal(r.networks.local.reachable, false)
  assert.ok(r.networks.local.entries.every(e => e.badge === 'unreachable'))
})

test('sameExecutable allows only zero padding after the build', () => {
  const exp = {executableSha256: sha(SO), executableBytes: SO.length}
  assert.equal(sameExecutable(Buffer.concat([SO, Buffer.alloc(10)]), exp), true)
  assert.equal(sameExecutable(Buffer.concat([SO, Buffer.from([1])]), exp), false)
  assert.equal(sameExecutable(SO.subarray(1), exp), false)
  assert.equal(sameExecutable(SO, {}), null)
})

test('Service routes GET /api/index and /api/index/:id', async () => {
  process.env.PIET_INDEX_CONFIG = configPath
  const {handler} = await import('../service/server.mjs')
  const {resetIndexCache} = await import('../index/api.mjs')
  resetIndexCache()
  const server = createServer(handler)
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const all = await (await fetch(base + '/api/index')).json()
    assert.equal(all.networks.local.entries.find(e => e.programId === ids.final).badge, 'match')
    const one = await fetch(base + '/api/index/' + ids.upgradeable)
    assert.equal(one.status, 200)
    assert.equal((await one.json()).entries[0].badge, 'match-but-upgradeable')
    assert.equal((await fetch(base + '/api/index/' + b58encode(key('unknown')))).status, 404)
    assert.equal((await fetch(base + '/api/index/not-an-address')).status, 400)
    assert.equal((await fetch(base + '/api/index', {method: 'POST'})).status, 405)
  } finally {
    delete process.env.PIET_INDEX_CONFIG
    resetIndexCache()
    await new Promise(ok => server.close(ok))
  }
})

test('The static snapshot in dist/index/local.json is up to date and honest', () => {
  assert.equal(readFileSync(SNAPSHOT_PATH, 'utf8'), snapshotText(), 'run: node backend/index/snapshot.mjs')
  const s = JSON.parse(snapshotText())
  assert.deepEqual(s.networks['mainnet-beta'].entries, [])
  assert.match(s.networks['mainnet-beta'].note, /No Piet programs on mainnet yet/)
  assert.equal(s.networks.local.label, 'Local validator')
  for (const e of [...s.networks.local.recorded, ...(s.networks.local.scan?.entries ?? [])]) {
    assert.ok(BADGES.includes(e.badge), e.title)
    assert.match(e.png, /^data:image\/png;base64,/)
    assert.deepEqual(e.preview.numbers, ['20', '80'])
  }
  const scanned = s.networks.local.scan.entries.map(e => e.badge).sort()
  assert.deepEqual(scanned, ['differs', 'gone', 'match', 'match-but-upgradeable'])
})
