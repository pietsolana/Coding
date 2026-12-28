// Checks the committed state-machine artifacts (written by backend/verify/local.mjs)
// against a fresh compile, and that the recorded validator run covered them.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {compile} from '../compiler/index.mjs'
import {read} from './helpers.mjs'

const art = new URL('../artifacts/', import.meta.url)
const sha = b => createHash('sha256').update(b).digest('hex')
const results = new URL('local-validator-results.json', art)
const recorded = existsSync(results) ? JSON.parse(readFileSync(results)) : null
const ran = recorded?.transactions?.some(t => t.kind === 'machine')
const sources = () => [
  ['loop-sum', 'backend/tests/fixtures/loop-sum.png'], ['loop-countdown', 'backend/tests/fixtures/loop-countdown.png'], ['loop-split3', 'backend/tests/fixtures/loop-split3.png'],
  ...(existsSync(new URL('machine-fuzz/', art)) ? readdirSync(new URL('machine-fuzz/', art)).map(d => [`machine-fuzz/${d}`, `backend/artifacts/machine-fuzz/${d}/source.png`]) : []),
]

test('State-machine artifacts match a fresh compile of each source', {skip: !ran && 'no state-machine run recorded yet'}, () => {
  for (const [name, file] of sources()) {
    const {crate, manifest} = compile(read(file))
    for (const [f, text] of Object.entries(crate)) assert.equal(readFileSync(new URL(`${name}/program/${f}`, art), 'utf8'), text, `${name}/${f}`)
    const info = JSON.parse(readFileSync(new URL(`${name}/build-info.json`, art)))
    assert.equal(info.generatedRsSha256, manifest.generatedRsSha256, name)
    assert.equal(info.executableSha256, sha(readFileSync(new URL(`${name}/piet_program.so`, art))), name)
    assert.equal(info.reproducible, true, name)
  }
})

test('Recorded validator run: every state-machine transaction matched the interpreter', {skip: !ran && 'no state-machine run recorded yet'}, () => {
  const mt = recorded.transactions.filter(t => t.kind === 'machine')
  assert.deepEqual(recorded.failures, [])
  for (const [name] of sources()) assert.ok(mt.some(t => t.source === name), `${name} never ran`)
  for (const t of mt) {
    if (t.fault) assert.equal(t.err.InstructionError[1].Custom > 0, true, `${t.source} ${t.input}`)
    else {
      assert.equal(t.err, null)
      assert.deepEqual(t.numbers, t.expectedNumbers, `${t.source} ${t.input}`)
      if (t.browserStdout !== null) assert.equal(t.text, t.browserStdout)
    }
  }
  const sum = mt.filter(t => t.source === 'loop-sum')
  assert.equal(sum.find(t => t.input[0] === '434').numbers[0], String(434 * 435 / 2))
  assert.equal(sum.find(t => t.input[0] === '435').fault, 'step-limit')
  assert.ok(recorded.summary.machine.computeUnits.max <= 1_400_000)
})
