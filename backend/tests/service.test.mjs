// Drives the compiler service over real HTTP on a random local port.
// sBPF build/verify run only with PIET_TEST_BUILD=1 (they need Linux or WSL).
import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {handler} from '../service/server.mjs'
import {read, COUNT} from './helpers.mjs'

let server, base
before(() => new Promise(ok => { server = createServer(handler).listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; ok() }) }))
after(() => new Promise(ok => server.close(ok)))
const post = (path, body, type = 'image/png') => fetch(base + path, {method: 'POST', headers: {'content-type': type}, body})

test('The service still serves the website and the browser compiler', async () => {
  const home = await fetch(base + '/')
  assert.equal(home.status, 200)
  assert.equal(await home.text(), read('dist/index.html').toString())
  const core = await fetch(base + '/compiler/core.mjs')
  assert.equal(core.status, 200)
  assert.match(core.headers.get('content-type'), /javascript/)
  assert.equal((await fetch(base + '/CLAUDE.md')).status, 404)
})

test('Health reports capabilities and that it never signs', async () => {
  const h = await (await fetch(base + '/api/health')).json()
  assert.equal(h.ok, true)
  assert.equal(h.signing, false)
  assert.equal(h.toolchain.SBF_ARCH, 'v3')
  assert.deepEqual(h.clusters, ['mainnet-beta', 'devnet', 'local'])
})

test('Compile returns the rule for the exact PNG sent', async () => {
  for (const [file, push] of [['dist/art/piet.png', 'Push 5'], ['tests/fixtures/piet-edited.png', 'Push 4'], ...COUNT.map(f => [f, 'Push 3'])]) {
    const r = await post('/api/compile', read(file))
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.ok(body.manifest.trace.actions.includes(push), file)
    assert.match(body.generatedRs, /pub fn run/)
  }
})

test('Bad requests get precise errors', async () => {
  const notPng = await post('/api/compile', Buffer.from('hello'))
  assert.equal(notPng.status, 422)
  assert.equal((await notPng.json()).code, 'not-png')
  const big = await post('/api/compile', Buffer.alloc((1 << 20) + 10))
  assert.equal(big.status, 413)
  const pointer = await post('/api/compile', read('backend/tests/fixtures/piet-translucent.png'))
  const p = await pointer.json()
  assert.equal(pointer.status, 422)
  assert.deepEqual(p.at, {x: 3, y: 2})
  const cluster = await post('/api/verify', JSON.stringify({cluster: 'https://evil.example', program: '11111111111111111111111111111111', png: 'AA=='}), 'application/json')
  assert.equal(cluster.status, 400)
  const address = await post('/api/verify', JSON.stringify({cluster: 'devnet', program: 'not an address', png: 'AA=='}), 'application/json')
  assert.equal(address.status, 400)
  assert.equal((await fetch(base + '/api/compile')).status, 405)
  assert.equal((await post('/', 'x')).status, 405)
})

test('Build produces the recorded executable (needs WSL or Linux)', {skip: process.env.PIET_TEST_BUILD !== '1' && 'set PIET_TEST_BUILD=1'}, async () => {
  const r = await (await post('/api/build', read('dist/art/piet.png'))).json()
  const recorded = JSON.parse(read('backend/artifacts/original/build-info.json'))
  assert.equal(r.executableSha256, recorded.executableSha256)
})

test('Verify with an unreachable network is reported as unavailable, never a match', async () => {
  const r = await post('/api/verify', JSON.stringify({cluster: 'local', program: '11111111111111111111111111111111', png: read('dist/art/piet.png').toString('base64')}), 'application/json')
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.status, 'unavailable')
})
