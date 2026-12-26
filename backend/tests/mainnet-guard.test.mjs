// The deploy tool must refuse every signing command on mainnet-beta unless
// --confirm-mainnet is given. A fake RPC answers with mainnet's genesis hash and
// records every method called, so the test can prove nothing was sent.
// No real network is contacted; the throwaway key exists only in a temp folder.
import {test, before, after} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {generateKeyPairSync} from 'node:crypto'
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const TOOL = fileURLToPath(new URL('../deploy/piet-deploy.mjs', import.meta.url))
const MAINNET = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
const PROGRAM = '11111111111111111111111111111111'
let server, url, dir, key, calls = []

before(() => new Promise(ok => {
  dir = mkdtempSync(join(tmpdir(), 'piet-guard-'))
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const seed = Buffer.from(privateKey.export({format: 'jwk'}).d, 'base64url')
  const pub = Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url')
  key = join(dir, 'throwaway.json')
  writeFileSync(key, JSON.stringify([...seed, ...pub]))
  server = createServer((req, res) => {
    let body = ''
    req.on('data', c => body += c).on('end', () => {
      const {id, method} = JSON.parse(body)
      calls.push(method)
      const result = {getGenesisHash: MAINNET, getBalance: {value: 0}, getMinimumBalanceForRentExemption: 890880}[method]
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(result === undefined ? {jsonrpc: '2.0', id, error: {code: -32601, message: 'not in fake'}} : {jsonrpc: '2.0', id, result}))
    })
  }).listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${server.address().port}`; ok() })
}))
after(() => new Promise(ok => { rmSync(dir, {recursive: true, force: true}); server.close(ok) }))

const run = args => new Promise(ok => {
  const p = spawn(process.execPath, [TOOL, ...args], {encoding: 'utf8'})
  let out = ''
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d)
  p.on('close', code => ok({code, out}))
})

for (const [cmd, extra] of [
  ['calculate', ['--program', PROGRAM, '--amount', '101']],
  ['create-vault', ['--program', PROGRAM]],
  ['distribute', ['--program', PROGRAM, '--vault', PROGRAM, '--recipients', `${PROGRAM},${PROGRAM}`]],
]) {
  test(`${cmd} on mainnet refuses without --confirm-mainnet and sends nothing`, async () => {
    calls = []
    const r = await run([cmd, '--url', url, '--keypair', key, ...extra])
    assert.equal(r.code, 4, r.out)
    assert.match(r.out, /mainnet-beta/)
    assert.match(r.out, /Nothing was sent/)
    assert.ok(!calls.includes('sendTransaction'), 'sendTransaction was called: ' + calls.join(','))
    assert.ok(!calls.includes('requestAirdrop'))
  })
}
