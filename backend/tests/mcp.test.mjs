// Drives the MCP server (backend/mcp/server.mjs) as a real child process over
// stdio, like an AI assistant would. A fake Solana RPC records every method;
// the test fails if any tool ever calls sendTransaction or another write method.
import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {mkdtempSync, writeFileSync, mkdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {read, PNG} from './helpers.mjs'
import {b58encode} from '../verify/solana.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SERVER = join(ROOT, 'backend/mcp/server.mjs')
const LOGO = join(ROOT, 'dist/art/piet.png')
const EDITED = join(ROOT, 'tests/fixtures/piet-edited.png')
const WRITE_METHODS = /^(sendTransaction|sendRawTransaction|requestAirdrop|simulateTransaction)$/
const sha = b => createHash('sha256').update(b).digest('hex')

// ---------------------------------------------------------------- fake RPC
const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111'
const key = s => createHash('sha256').update(s).digest()
const PROGRAM = b58encode(key('program')), PROGRAM_DATA = key('programdata'), AUTHORITY = key('authority')
const PERMANENT = b58encode(key('permanent')), PERMANENT_DATA = key('permanent-data')
const ELF = Buffer.concat([Buffer.from('\x7fELF fake executable'), Buffer.alloc(12)])
const SIG = b58encode(Buffer.alloc(64, 7))
const rpcCalls = []
const programAccount = pd => { const b = Buffer.alloc(36); b.writeUInt32LE(2, 0); pd.copy(b, 4); return b }
const programData = authority => {
  const b = Buffer.alloc(45); b.writeUInt32LE(3, 0); b.writeBigUInt64LE(1234n, 4)
  if (authority) { b[12] = 1; authority.copy(b, 13) }
  return Buffer.concat([b, ELF])
}
const account = (data, owner, executable) => ({value: {data: [data.toString('base64'), 'base64'], owner, executable, lamports: 1000, rentEpoch: 0}, context: {slot: 99}})
const ACCOUNTS = {
  [PROGRAM]: account(programAccount(PROGRAM_DATA), UPGRADEABLE, true),
  [b58encode(PROGRAM_DATA)]: account(programData(AUTHORITY), UPGRADEABLE, false),
  [PERMANENT]: account(programAccount(PERMANENT_DATA), UPGRADEABLE, true),
  [b58encode(PERMANENT_DATA)]: account(programData(null), UPGRADEABLE, false),
}
function rpcHandler(req, res) {
  let body = ''
  req.on('data', d => body += d).on('end', () => {
    const {id, method, params} = JSON.parse(body)
    rpcCalls.push(method)
    let result
    if (WRITE_METHODS.test(method)) {
      res.end(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32000, message: 'write method called on read-only test RPC'}}))
      return
    }
    if (method === 'getGenesisHash') result = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
    else if (method === 'getAccountInfo') result = ACCOUNTS[params[0]] ?? {value: null, context: {slot: 99}}
    else if (method === 'getTransaction') result = params[0] !== SIG ? null : {slot: 77, meta: {err: {InstructionError: [0, {Custom: 10}]},
      logMessages: [`Program ${PROGRAM} invoke [1]`, `Program ${PROGRAM} failed: custom program error: 0xa`]}}
    else { res.end(JSON.stringify({jsonrpc: '2.0', id, error: {code: -32601, message: 'not in fake'}})); return }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({jsonrpc: '2.0', id, result}))
  })
}

// ---------------------------------------------------------------- MCP client
function startServer(env = {}) {
  const child = spawn(process.execPath, [SERVER], {cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, ...env}})
  const waiting = new Map(), stray = []
  let stderr = ''
  child.stderr.on('data', d => stderr += d)
  createInterface({input: child.stdout}).on('line', line => {
    const msg = JSON.parse(line) // every stdout line must be one JSON-RPC message
    const w = waiting.get(msg.id)
    if (w) { waiting.delete(msg.id); w(msg) } else stray.push(msg)
  })
  let nextId = 1
  const send = obj => child.stdin.write(JSON.stringify(obj) + '\n')
  const request = (method, params) => new Promise(ok => { const id = nextId++; waiting.set(id, ok); send({jsonrpc: '2.0', id, method, ...(params ? {params} : {})}) })
  const raw = line => new Promise(ok => { waiting.set(null, ok); child.stdin.write(line + '\n') })
  const call = async (name, args) => (await request('tools/call', {name, arguments: args})).result
  const stop = () => new Promise(ok => { child.on('close', ok); child.stdin.end() })
  return {child, request, send, raw, call, stop, stray, stderr: () => stderr}
}

async function handshake(s, version = '2025-06-18') {
  const r = await s.request('initialize', {protocolVersion: version, capabilities: {}, clientInfo: {name: 'piet-test', version: '1'}})
  s.send({jsonrpc: '2.0', method: 'notifications/initialized'})
  return r
}

let rpc, rpcUrl, mcp
before(async () => {
  await new Promise(ok => { rpc = createServer(rpcHandler).listen(0, '127.0.0.1', ok) })
  rpcUrl = `http://127.0.0.1:${rpc.address().port}`
  mcp = startServer()
  await handshake(mcp)
})
after(async () => {
  await mcp.stop()
  await new Promise(ok => rpc.close(ok))
  // The read-only guarantee: no tool call reached a write method.
  assert.deepEqual(rpcCalls.filter(m => WRITE_METHODS.test(m)), [], 'a tool called a write RPC method')
})

test('Handshake: version negotiation, capabilities, ping', async () => {
  const s = startServer()
  const r = await handshake(s, '2025-03-26')
  assert.equal(r.result.protocolVersion, '2025-03-26')
  assert.equal(r.result.serverInfo.name, 'piet')
  assert.ok(r.result.capabilities.tools)
  const other = await s.request('initialize', {protocolVersion: '1999-01-01', capabilities: {}, clientInfo: {name: 'x', version: '1'}})
  assert.equal(other.result.protocolVersion, '2025-06-18')
  assert.deepEqual((await s.request('ping')).result, {})
  assert.equal((await s.request('no/such/method')).error.code, -32601)
  assert.equal((await s.raw('{not json')).error.code, -32700)
  await s.stop()
  assert.deepEqual(s.stray, [], 'notifications must not get a response')
})

test('tools/list has exactly the eight read-only tools with schemas', async () => {
  const {tools} = (await mcp.request('tools/list')).result
  assert.deepEqual(tools.map(t => t.name).sort(), ['compile_png', 'explain_error', 'explain_failure', 'inspect_png', 'is_new', 'paint_program', 'run_png', 'verify_program'])
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object')
    assert.equal(t.annotations.readOnlyHint, true)
    assert.equal(t.annotations.destructiveHint, false)
  }
  const {prompts} = (await mcp.request('prompts/list')).result
  assert.ok(prompts.length >= 1)
  const p = (await mcp.request('prompts/get', {name: 'explain_picture', arguments: {png: 'dist/art/piet.png'}})).result
  assert.match(p.messages[0].content.text, /run_png/)
})

test('run_png: the logo with 100 prints 20 then 80 (path and base64 give the same result)', async () => {
  const r = await mcp.call('run_png', {png: LOGO, input: 100})
  assert.equal(r.isError, false)
  assert.equal(r.structuredContent.output, '20\n80')
  assert.deepEqual(r.structuredContent.numbers, ['20', '80'])
  assert.equal(r.structuredContent.steps, 10)
  assert.equal(r.structuredContent.finished, true)
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent)
  const b = await mcp.call('run_png', {png: read('dist/art/piet.png').toString('base64'), input: '101'})
  assert.deepEqual(b.structuredContent.numbers, ['20', '81'])
  const e = await mcp.call('run_png', {png: EDITED, input: 100})
  assert.deepEqual(e.structuredContent.numbers, ['25', '75'])
  const short = await mcp.call('run_png', {png: LOGO, input: 100, maxSteps: 3})
  assert.equal(short.structuredContent.steps, 3)
  assert.match(short.structuredContent.error, /maxSteps/)
  const noInput = await mcp.call('run_png', {png: LOGO})
  assert.match(noInput.structuredContent.error, /whole number/)
})

test('inspect_png reports size, codels, blocks and a clean palette for the logo', async () => {
  const r = (await mcp.call('inspect_png', {png: LOGO})).structuredContent
  assert.deepEqual(r.size, {width: 16, height: 16, codels: 256})
  assert.equal(r.codelSize, 1)
  assert.equal(r.palette.ok, true)
  assert.ok(r.blocks.count > 1)
  assert.equal(r.compiler.compiles, true)
  assert.equal(r.sha256, sha(read('dist/art/piet.png')))
})

test('compile_png gives manifest, listing and Rust, and does not build by default', async () => {
  const r = await mcp.call('compile_png', {png: LOGO, amount: 100})
  assert.equal(r.isError, false)
  const c = r.structuredContent
  assert.equal(c.manifest.source.width, 16)
  assert.equal(c.manifest.source.pngSha256, sha(read('dist/art/piet.png')))
  assert.match(c.listing, /Calculation/)
  assert.match(c.generatedRust, /@generated|fn |pub /)
  assert.deepEqual(c.evaluation.numbers, ['20', '80'])
  assert.equal(c.build.status, 'skipped')
})

// Pictures written to a temp folder for error cases.
const tmp = mkdtempSync(join(tmpdir(), 'piet-mcp-'))
const pngFile = (name, w, h, rgba) => {
  const p = new PNG({width: w, height: h})
  rgba.forEach((c, i) => p.data.writeUInt32BE(c, i * 4))
  const path = join(tmp, name)
  writeFileSync(path, PNG.sync.write(p))
  return path
}
after(() => rmSync(tmp, {recursive: true, force: true}))

test('Errors: compile error with location, bad palette, non-PNG and non-.png paths, bad arguments', async () => {
  const black = pngFile('black.png', 2, 1, [0x000000ff, 0xff0000ff])
  const ce = await mcp.call('compile_png', {png: black})
  assert.equal(ce.isError, true)
  assert.equal(ce.structuredContent.error.code, 'start-black')
  assert.match(ce.content[0].text, /Compile error/)

  const off = pngFile('off.png', 2, 1, [0xff0000ff, 0x123456ff])
  const ip = (await mcp.call('inspect_png', {png: off})).structuredContent
  assert.equal(ip.palette.ok, false)
  assert.deepEqual(ip.palette.examples[0], {x: 1, y: 0, rgba: '#123456ff'})
  assert.equal(ip.compiler.error.code, 'png-colour')
  assert.deepEqual(ip.compiler.error.at, {x: 1, y: 0})

  const fake = join(tmp, 'fake.png'); writeFileSync(fake, '[1,2,3]')
  assert.match((await mcp.call('run_png', {png: fake})).content[0].text, /not a PNG/)
  const keyLike = join(tmp, 'id.json'); writeFileSync(keyLike, '[1,2,3]')
  const k = await mcp.call('inspect_png', {png: keyLike})
  assert.equal(k.isError, true)
  assert.match(k.content[0].text, /Only \.png files/)
  assert.equal((await mcp.call('run_png', {png: join(tmp, 'missing.png')})).isError, true)
  assert.match((await mcp.call('run_png', {})).content[0].text, /Missing required argument: png/)
  assert.match((await mcp.call('run_png', {png: LOGO, sign: true})).content[0].text, /Unknown argument/)
  assert.equal((await mcp.request('tools/call', {name: 'send_sol', arguments: {}})).error.code, -32602)
})

test('is_new: unknown without data, false for a submitted program, true for a new one', async () => {
  const dir = join(tmp, 'rewards'); mkdirSync(dir)
  const config = join(tmp, 'rewards.json')
  writeFileSync(config, JSON.stringify({dataDir: join(tmp, 'no-such-dir')}))
  const s1 = startServer({PIET_REWARDS_CONFIG: config}); await handshake(s1)
  const u = (await s1.call('is_new', {png: LOGO})).structuredContent
  assert.equal(u.isNew, 'unknown')
  assert.match(u.programKey, /^[0-9a-f]{64}$/)
  await s1.stop()

  writeFileSync(join(dir, 'submissions.jsonl'), JSON.stringify({day: '2026-12-01', wallet: 'w', programKey: u.programKey}) + '\n')
  writeFileSync(config, JSON.stringify({dataDir: dir}))
  const s2 = startServer({PIET_REWARDS_CONFIG: config}); await handshake(s2)
  const old = (await s2.call('is_new', {png: LOGO})).structuredContent
  assert.equal(old.isNew, false)
  assert.equal(old.firstSubmitted, '2026-12-01')
  // A re-encoding of the same pixels is the same program; the 75/25 edit is a new one.
  assert.equal((await s2.call('is_new', {png: join(ROOT, 'backend/tests/fixtures/piet-paletted.png')})).structuredContent.isNew, false)
  const edited = (await s2.call('is_new', {png: EDITED})).structuredContent
  assert.equal(edited.isNew, true)
  assert.notEqual(edited.programKey, u.programKey)
  await s2.stop()
})

test('verify_program reads authority, size and hash with read-only RPC methods', async () => {
  const r = (await mcp.call('verify_program', {address: PROGRAM, rpc: rpcUrl})).structuredContent
  assert.equal(r.status, 'found')
  assert.equal(r.network, 'devnet')
  assert.equal(r.upgradeAuthority, b58encode(AUTHORITY))
  assert.equal(r.permanent, false)
  assert.equal(r.size, ELF.length)
  assert.equal(r.sha256, sha(ELF))
  assert.equal(r.comparison.status, 'not-requested')

  const p = (await mcp.call('verify_program', {address: PERMANENT, rpc: rpcUrl})).structuredContent
  assert.equal(p.permanent, true)
  assert.equal(p.upgradeAuthority, null)

  const missing = (await mcp.call('verify_program', {address: b58encode(key('nothing')), rpc: rpcUrl, png: LOGO})).structuredContent
  assert.equal(missing.status, 'not-found')
  assert.equal((await mcp.call('verify_program', {address: 'not an address', rpc: rpcUrl})).isError, true)
  assert.equal((await mcp.call('verify_program', {address: PROGRAM, rpc: 'file:///etc/passwd'})).isError, true)
  assert.ok(rpcCalls.every(m => ['getGenesisHash', 'getAccountInfo'].includes(m)), rpcCalls.join(','))
})

test('The RPC client refuses write methods before any request is made', async () => {
  const {ReadOnlyRpc, READ_METHODS} = await import('../mcp/rpc.mjs')
  const client = new ReadOnlyRpc(rpcUrl)
  const before = rpcCalls.length
  for (const m of ['sendTransaction', 'requestAirdrop', 'simulateTransaction'])
    await assert.rejects(client.call(m, []), /not allowed: this server is read-only/)
  assert.equal(rpcCalls.length, before)
  assert.ok(![...READ_METHODS].some(m => WRITE_METHODS.test(m)))
})

test('explain_error maps fault codes for all three programs and common Solana errors', async () => {
  const six = (await mcp.call('explain_error', {log: 'Program X failed: custom program error: 0x6'})).structuredContent
  assert.equal(six.customErrors[0].settlement.name, 'NotConserved')
  assert.equal(six.customErrors[0].paypool.name, 'Unauthorised')
  assert.equal(six.customErrors[0].calculator, null)
  const two = (await mcp.call('explain_error', {log: {InstructionError: [0, {Custom: 2}]}})).structuredContent
  assert.equal(two.customErrors[0].calculator.name, 'InvalidInstructionLength')
  assert.equal(two.instructionIndex, 0)
  const seven = (await mcp.call('explain_error', {log: 'Error: custom program error: 0x7'})).structuredContent
  assert.equal(seven.customErrors[0].paypool.name, 'OverDailyCap')
  const common = (await mcp.call('explain_error', {log: 'Transaction simulation failed: Blockhash not found'})).structuredContent
  assert.deepEqual(common.common.map(c => c.name), ['BlockhashNotFound', 'SimulationFailed'])

  const tx = (await mcp.call('explain_error', {signature: SIG, rpc: rpcUrl})).structuredContent
  assert.equal(tx.found, true)
  assert.equal(tx.customErrors[0].settlement.name, 'NothingToDistribute')
  assert.deepEqual(tx.failingPrograms, [PROGRAM])
  assert.equal((await mcp.call('explain_error', {})).isError, true)
})
