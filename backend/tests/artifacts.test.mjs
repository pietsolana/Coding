// Checks that the committed build artifacts were produced from the current
// compiler and sources, and that the recorded local-validator run is complete.
// It does not execute sBPF; `npm run backend:verify` does that (Linux/WSL).
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {compile} from '../compiler/index.mjs'
import {read, root} from './helpers.mjs'

const art = new URL('backend/artifacts/', root)
const sha = b => createHash('sha256').update(b).digest('hex')
const SOURCES = {original: 'dist/art/piet.png', edited: 'tests/fixtures/piet-edited.png', push3: 'backend/tests/fixtures/piet-push3.png',
  'reencoded-rgba': 'backend/tests/fixtures/piet-rgba.png', 'reencoded-paletted': 'backend/tests/fixtures/piet-paletted.png',
  'renamed-edited-as-piet': 'tests/fixtures/piet-edited.png'}

test('Committed artifacts match a fresh compile of each source', {skip: !existsSync(art) && 'no artifacts yet'}, () => {
  for (const [name, file] of Object.entries(SOURCES)) {
    const {crate, manifest} = compile(read(file))
    for (const [f, text] of Object.entries(crate)) assert.equal(readFileSync(new URL(`${name}/program/${f}`, art), 'utf8'), text, `${name}/${f}`)
    const info = JSON.parse(readFileSync(new URL(`${name}/build-info.json`, art)))
    const so = readFileSync(new URL(`${name}/piet_program.so`, art))
    assert.equal(info.generatedRsSha256, manifest.generatedRsSha256)
    assert.equal(info.executableSha256, sha(so))
    assert.equal(info.rebuildExecutableSha256, info.executableSha256, `${name} rebuild differs`)
    assert.equal(info.reproducible, true)
  }
})

test('Recorded local-validator run covers every case with no failures', {skip: !existsSync(new URL('local-validator-results.json', art)) && 'no run yet'}, () => {
  const r = JSON.parse(readFileSync(new URL('local-validator-results.json', art)))
  assert.deepEqual(r.failures, [])
  assert.equal(r.summary.failed, 0)
  assert.ok(r.programs.every(p => p.loadedBytesMatchBuild && p.executable))
  const {fixtures} = JSON.parse(read('tests/fixtures/split.json'))
  for (const [i, name] of ['original', 'edited'].entries()) {
    for (const c of fixtures[i].cases) {
      const t = r.transactions.find(t => t.source === name && t.kind === 'calculate' && t.input === c.input)
      assert.ok(t, `${name} ${c.input} missing`)
      assert.equal(t.err, null)
      assert.equal(t.stdout, c.stdout)
      assert.equal(t.community, c.community)
      assert.equal(t.creator, c.creator)
    }
  }
  const exe = name => JSON.parse(readFileSync(new URL(`${name}/build-info.json`, art))).executableSha256
  for (const p of r.programs) assert.ok(p.sources.every(s => exe(s) === p.executableSha256))
})
