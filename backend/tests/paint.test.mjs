// AI paints programs: the painter (dist/paintcore.js), its Node wrapper
// (backend/paint) and the MCP tools paint_program and explain_failure.
// Every painting must pass two independent proofs: the reference interpreter
// prints what was asked, and the Solana compiler compiles the PNG and agrees.
import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
import {parseSpec, normalise, paint, prove, expected, splitOutputs, evalExpr, parseExpr, pushTokens, snake, strokeOrder, MAX_SIDE} from '../../dist/paintcore.js'
import {paintProgram, toPng} from '../paint/index.mjs'
import {compile, compileSettlement, evaluate} from '../compiler/index.mjs'
import {b58encode} from '../compiler/base58.mjs'
import {locateFailure, amountFromTransaction} from '../mcp/failure.mjs'
import {browser, browserImage, rng} from './helpers.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const addr = () => b58encode(randomBytes(32))

// ------------------------------------------------------------------ parser

test('Plain-English requests parse deterministically', () => {
  const kind = s => { const r = parseSpec(s); return r.ok ? r.spec.kind : 'error' }
  const cases = {
    'Paint me a 70/30 split between two wallets': 'split', 'split 50/30/20': 'split', '80% / 20%': 'split', 'fee split 75:25': 'split',
    'split evenly between 3 wallets': 'split', 'share it equally among four people': 'split', 'split it between two wallets': 'split',
    'print "gm"': 'text', 'say hello': 'text', 'Paint a program that says “wagmi”': 'text',
    'count down from 10': 'countdown', 'countdown from twelve': 'countdown', 'blast off!': 'countdown',
    'what is 6 * 7': 'math', 'x * 3 + 7': 'math', 'double it': 'math', 'square the input': 'math', '(n + 4) * 2': 'math', '9 divided by 2': 'math',
    'banana': 'error', '': 'error', '70/20 split': 'error', 'count down from 50': 'error',
  }
  for (const [s, k] of Object.entries(cases)) assert.equal(kind(s), k, s)
  assert.deepEqual(parseSpec('Paint me a 70/30 split between two wallets').spec.parts, [{num: 7, den: 10}, {num: 3, den: 10}])
  assert.equal(parseSpec('countdown from twelve').spec.from, 12)
  assert.equal(parseSpec('print "gm"').spec.text, 'gm')
  assert.equal(parseSpec('split evenly between 3 wallets').spec.parts.length, 3)
  // The same request always gives the same picture.
  assert.deepEqual(paint('a 60/40 split').image, paint('a 60/40 split').image)
})

test('Spec objects are validated', () => {
  assert.equal(normalise({kind: 'split', shares: [70, 30]}).ok, true)
  assert.match(normalise({kind: 'split', shares: [70, 20]}).error, /100%/)
  assert.match(normalise({kind: 'split', shares: [100]}).error, /2 to 8/)
  assert.match(normalise({kind: 'split', shares: [50, 50.5]}).error, /whole/)
  assert.equal(normalise({kind: 'split', ways: 5}).spec.parts.length, 5)
  assert.match(normalise({kind: 'text', text: ''}).error, /Type/)
  assert.match(normalise({kind: 'countdown', from: 0}).error, /1 to 31/)
  assert.match(normalise({kind: 'math', expr: 'x +'}).error, /early/)
  assert.match(normalise({kind: 'nope'}).error, /Unknown kind/)
  assert.throws(() => parseExpr('x * (2'), /bracket/)
})

// ------------------------------------------------------------------ splits

test('The 80/20 and 75/25 examples paint, prove and keep their output order', () => {
  for (const [a, b] of [[80, 20], [75, 25], [20, 80], [25, 75]]) {
    const r = paintProgram(`${a}/${b} split`)
    assert.equal(r.ok, true, `${a}/${b}`)
    const run = browser(browserImage(r.png), 100)
    assert.equal(run.output, `${a}\n${b}`)
    assert.equal(r.proof.compiler.settlement.ready, true)
    assert.equal(r.proof.compiler.numberOutputs, 2)
  }
})

test('Unseen splits (2 to 8 shares) prove in the interpreter and the compiler, and always add up', () => {
  const R = rng(20261231)
  for (let trial = 0; trial < 14; trial++) {
    const n = 2 + R.int(7)
    // Random whole percentages adding to 100.
    const cuts = new Set(); while (cuts.size < n - 1) cuts.add(1 + R.int(99))
    const edges = [0, ...[...cuts].sort((x, y) => x - y), 100]
    const shares = edges.slice(1).map((e, i) => e - edges[i])
    const r = paintProgram({kind: 'split', shares})
    assert.equal(r.ok, true, shares.join('/'))
    assert.ok(r.width <= MAX_SIDE && r.height <= MAX_SIDE)
    const image = browserImage(r.png), ir = compile(r.png).ir
    for (let k = 0; k < 4; k++) {
      const amount = R.u64() >> BigInt(R.int(60))
      const want = splitOutputs(r.spec.shares.map(s => ({num: s, den: 100})), amount)
      assert.equal(want.reduce((x, y) => x + y, 0n), amount)
      assert.equal(browser(image, amount).output, want.join('\n'), `${shares.join('/')} @ ${amount}`)
      const e = evaluate(ir, ir.kind === 'machine' ? [amount] : amount)
      assert.equal(e.ok, true, `${shares.join('/')} compiled @ ${amount}: ${e.fault}`)
      assert.deepEqual(e.numbers, want)
    }
  }
})

test('A split compiles into a settlement program paying the given wallets in order', () => {
  const recipients = [addr(), addr(), addr()]
  const r = paintProgram('split 50/30/20', {recipients})
  assert.equal(r.ok, true)
  assert.equal(r.proof.compiler.settlement.compiled, true)
  assert.equal(r.proof.compiler.settlement.conserves, true)
  assert.deepEqual(r.proof.compiler.settlement.recipients.map(x => x.address), recipients)
  const s = compileSettlement(r.png, recipients)
  assert.equal(s.manifest.kind, 'settlement')
  assert.match(s.crate['src/recipients.rs'], new RegExp(recipients[2]))
  assert.match(paintProgram('split 50/30/20', {recipients: [addr()]}).error, /3 recipient/)
  assert.match(paintProgram('count down from 3', {recipients: [addr()]}).error, /only apply to a split/)
})

test('Logic comes from the pixels: recolouring keeps it, editing one push block changes it', () => {
  const a = paint('70/30 split'), b = paint('70/30 split', {start: 7})
  assert.notDeepEqual(a.image.pixels, b.image.pixels)
  assert.equal(browser(b.image, 1000).output, '700\n300')
  // Grow the 10-codel divisor block by one codel: the proof must fail.
  const image = {...a.image, pixels: a.image.pixels.slice()}
  const {order} = strokeOrder(image, '100')
  const ten = order.find(cells => cells.length === 10)
  assert.ok(ten, 'the picture has a 10-codel block')
  const w = image.width, last = Math.max(...ten), right = last + 1
  assert.equal(Math.floor(right / w), Math.floor(last / w))
  // Find an equivalent edit that keeps the picture valid: recolour the next cell to join the block.
  image.pixels[right] = image.pixels[last]
  const p = prove(a.spec.kind === 'split' ? normalise('70/30 split').spec : null, image)
  assert.equal(p.ok, false)
})

// ------------------------------------------------------------------ other kinds

test('Countdowns are real loops that end at zero', () => {
  for (const from of [1, 2, 5, 10, 17, 31]) {
    const r = paintProgram({kind: 'countdown', from})
    assert.equal(r.ok, true, String(from))
    assert.equal(browser(browserImage(r.png), '').output, Array.from({length: from + 1}, (_, i) => from - i).join('\n'))
    assert.match(r.proof.compiler.path, /state machine/)
    assert.equal(r.proof.compiler.exactOutputs, true)
    assert.equal(r.proof.compiler.numberOutputs, from + 1)
  }
})

test('Text pictures print exactly the text (browser programs; the compiler only takes numbers)', () => {
  for (const text of ['gm', 'wagmi', 'Hello, Piet!', 'ÀÉÎ ñ', '1234567890123456']) {
    const r = paintProgram({kind: 'text', text})
    assert.equal(r.ok, true, text)
    assert.equal(browser(browserImage(r.png), '').output, text)
    assert.equal(r.proof.compiler.applies, false)
  }
  assert.equal(paint({kind: 'text', text: 'x'.repeat(17)}).ok, false)
})

test('Unseen sums agree with BigInt arithmetic in the interpreter and the compiler', () => {
  const R = rng(77)
  const ops = ['+', '-', '*', '/', '%']
  const gen = d => d === 0 || R.int(3) === 0 ? (R.int(2) ? 'x' : String(R.int(200))) : `(${gen(d - 1)} ${ops[R.int(5)]} ${gen(d - 1)})`
  let checked = 0
  for (let trial = 0; trial < 25; trial++) {
    const expr = gen(3)
    const r = paint({kind: 'math', expr})
    if (!r.ok) { assert.match(r.error, /proof|64/); continue }
    const ast = parseExpr(expr), image = r.image
    for (const x of [0n, 3n, 41n, 1000n]) {
      const v = evalExpr(ast, x)
      if (v === null) continue
      assert.equal(browser(image, x).output, String(v), `${expr} @ ${x}`)
      checked++
    }
  }
  assert.ok(checked > 40, `checked ${checked}`)
  assert.equal(expected(normalise('what is 6 * 7').spec, ''), '42')
})

test('pushTokens and snake build valid pictures for any constant', () => {
  for (const k of [0, 1, 12, 13, 97, 144, 157, 1000, 65535, 999999937]) {
    const tokens = [...pushTokens(k), [1, 16]]
    const image = snake(tokens, 24)
    assert.equal(browser(image, '').output, String(k), String(k))
  }
  assert.equal(snake([[30, 1]], 20), null)
})

// ------------------------------------------------------------------ explain_failure

test('explain_failure names the guilty block for overflow, negative output and a split that does not add up', () => {
  const cube = paintProgram('x * x * x')
  const big = locateFailure(cube.png, {input: String(1n << 60n), pngImage: browserImage(cube.png), decoded: {customErrors: [{code: 3, calculator: {name: 'Overflow'}}]}})
  assert.equal(big.guilty.faultName, 'Overflow')
  assert.equal(big.guilty.action, 'Multiply')
  assert.equal(big.matchesReport, true)
  assert.equal(big.compiled.evaluation.fault, 'overflow')
  assert.ok(big.guilty.block.box && big.guilty.block.colour)
  const minus = paintProgram('x - 10')
  const neg = locateFailure(minus.png, {input: '3', pngImage: browserImage(minus.png)})
  assert.equal(neg.guilty.faultName, 'OutputOutOfRange')
  assert.equal(neg.guilty.value, '-7')
  const half = paintProgram('x / 2')
  const nc = locateFailure(half.png, {input: '100', settlement: true, pngImage: browserImage(half.png)})
  assert.equal(nc.guilty.faultName, 'NotConserved')
  assert.equal(nc.guilty.sum, '50')
  // A healthy picture: nothing guilty, and transaction-only faults are blamed on the transaction.
  const ok = paintProgram('70/30 split')
  const tx = locateFailure(ok.png, {input: '100', pngImage: browserImage(ok.png), decoded: {customErrors: [{code: 9, settlement: {name: 'WrongRecipient'}}]}})
  assert.equal(tx.guilty, null)
  assert.match(tx.summary, /WrongRecipient/)
})

test('amountFromTransaction reads calculator, settlement and distribute amounts', () => {
  const data = (...bytes) => b58encode(Buffer.from(bytes))
  const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return [...b] }
  const tx = (d, extra = {}) => ({transaction: {message: {accountKeys: ['P', 'V'], instructions: [{programIdIndex: 0, accounts: [1], data: d}]}}, meta: {preBalances: [0, 890880 + 5000], ...extra}})
  assert.deepEqual(amountFromTransaction(tx(data(...u64(100n))), 'P').words, [100n])
  assert.deepEqual(amountFromTransaction(tx(data(0, ...u64(7n))), 'P').words, [7n])
  const d = amountFromTransaction(tx(data(1)), 'P')
  assert.deepEqual(d.words, [5000n]); assert.equal(d.settlement, true)
})

// ------------------------------------------------------------------ MCP over stdio

const SIG = b58encode(Buffer.alloc(64, 9))
let rpc, rpcUrl, mcp
const rpcCalls = []
function rpcHandler(req, res) {
  let body = ''
  req.on('data', d => body += d).on('end', () => {
    const {id, method, params} = JSON.parse(body)
    rpcCalls.push(method)
    let result = null
    if (method === 'getTransaction' && params[0] === SIG) {
      const amount = Buffer.alloc(8); amount.writeBigUInt64LE(3n)
      result = {slot: 5, transaction: {message: {accountKeys: ['Prog1111111111111111111111111111111111111111'], instructions: [{programIdIndex: 0, accounts: [], data: b58encode(amount)}]}},
        meta: {err: {InstructionError: [0, {Custom: 4}]}, preBalances: [0], logMessages: ['Program Prog1111111111111111111111111111111111111111 failed: custom program error: 0x4']}}
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({jsonrpc: '2.0', id, result}))
  })
}
function startMcp() {
  const child = spawn(process.execPath, [join(ROOT, 'backend/mcp/server.mjs')], {cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe']})
  const waiting = new Map()
  createInterface({input: child.stdout}).on('line', line => { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); waiting.delete(msg.id) })
  let next = 1
  const request = (method, params) => new Promise(ok => { const id = next++; waiting.set(id, ok); child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n') })
  return {request, call: async (name, args) => (await request('tools/call', {name, arguments: args})).result, stop: () => new Promise(ok => { child.on('close', ok); child.stdin.end() })}
}
before(async () => {
  await new Promise(ok => { rpc = createServer(rpcHandler).listen(0, '127.0.0.1', ok) })
  rpcUrl = `http://127.0.0.1:${rpc.address().port}`
  mcp = startMcp()
  await mcp.request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'paint-test', version: '1'}})
})
after(async () => {
  await mcp.stop()
  await new Promise(ok => rpc.close(ok))
  assert.deepEqual(rpcCalls.filter(m => m !== 'getTransaction'), [], 'only read methods')
})

test('MCP paint_program returns a proven PNG that run_png agrees with', async () => {
  const r = await mcp.call('paint_program', {spec: 'Paint me a 70/30 split between two wallets'})
  assert.equal(r.isError, false)
  const s = r.structuredContent
  assert.equal(s.ok, true)
  assert.equal(s.proof.interpreter.ok, true)
  assert.equal(s.proof.compiler.ok, true)
  assert.equal(s.mimeType, 'image/png')
  const run = (await mcp.call('run_png', {png: s.png, input: 100})).structuredContent
  assert.deepEqual(run.numbers, ['70', '30'])
  const withWallets = (await mcp.call('paint_program', {spec: {kind: 'split', shares: [60, 40]}, recipients: [addr(), addr()]})).structuredContent
  assert.equal(withWallets.proof.compiler.settlement.compiled, true)
  const bad = await mcp.call('paint_program', {spec: 'split 70/20'})
  assert.equal(bad.isError, true)
  assert.match(bad.structuredContent.error, /100%/)
})

test('MCP explain_failure fetches a failed transaction read-only and names the block', async () => {
  const minus = (await mcp.call('paint_program', {spec: 'x - 10'})).structuredContent
  const r = (await mcp.call('explain_failure', {png: minus.png, signature: SIG, rpc: rpcUrl})).structuredContent
  assert.equal(r.found, true)
  assert.deepEqual(r.input, ['3'])
  assert.match(r.inputSource, /instruction data/)
  assert.equal(r.guilty.faultName, 'OutputOutOfRange')
  assert.equal(r.matchesReport, true)
  assert.match(r.summary, /Guilty block/)
})

test('MCP prompts and resources for agents', async () => {
  const {prompts} = (await mcp.request('prompts/list')).result
  for (const n of ['write_program', 'verify_deployment', 'review_program']) assert.ok(prompts.some(p => p.name === n), n)
  const w = (await mcp.request('prompts/get', {name: 'write_program', arguments: {request: 'a 70/30 split'}})).result
  assert.match(w.messages[0].content.text, /paint_program/)
  const v = (await mcp.request('prompts/get', {name: 'review_program', arguments: {png: 'dist/art/piet.png'}})).result
  assert.match(v.messages[0].content.text, /explain_failure/)
  const {resources} = (await mcp.request('resources/list')).result
  assert.ok(resources.length >= 4)
  const logo = (await mcp.request('resources/read', {uri: 'piet://examples/logo'})).result.contents[0]
  assert.equal(logo.mimeType, 'image/png')
  assert.equal(Buffer.from(logo.blob, 'base64').subarray(1, 4).toString(), 'PNG')
  const agents = (await mcp.request('resources/read', {uri: 'piet://prompts/agents'})).result.contents[0]
  assert.match(agents.text, /paint_program/)
  assert.equal((await mcp.request('resources/read', {uri: 'piet://nope'})).error.code, -32002)
})
