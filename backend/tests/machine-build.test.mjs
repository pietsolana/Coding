// sBPF builds for the state machine (needs Linux or WSL; set PIET_TEST_BUILD=1).
// Execution on a local validator is in backend/verify/local.mjs.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {compile, compileSettlement} from '../compiler/index.mjs'
import {buildCrate} from '../scripts/build.mjs'
import {read} from './helpers.mjs'

const skip = process.env.PIET_TEST_BUILD !== '1' && 'set PIET_TEST_BUILD=1'
const recorded = name => JSON.parse(readFileSync(new URL(`../artifacts/${name}/build-info.json`, import.meta.url), 'utf8')).executableSha256

test('Straight-line pictures still build the recorded executables byte for byte', {skip, timeout: 600000}, async () => {
  for (const [name, file] of [['original', 'dist/art/piet.png'], ['edited', 'tests/fixtures/piet-edited.png'], ['push3', 'backend/tests/fixtures/piet-push3.png']]) {
    const {buildInfo} = await buildCrate(compile(read(file)).crate)
    assert.equal(buildInfo.executableSha256, recorded(name), name)
  }
})

test('Loop fixtures build to sBPF, reproducibly, as calculators and as a settlement', {skip, timeout: 900000}, async () => {
  for (const f of ['loop-sum.png', 'loop-countdown.png', 'loop-split3.png']) {
    const {crate} = compile(read('backend/tests/fixtures/' + f))
    const [a, b] = [await buildCrate(crate), await buildCrate(crate)]
    assert.ok(a.so.length > 1000, f)
    assert.equal(a.buildInfo.executableSha256, b.buildInfo.executableSha256, `${f} rebuild differs`)
  }
  const recipients = ['SysvarC1ock11111111111111111111111111111111', 'SysvarRent111111111111111111111111111111111', 'SysvarEpochSchedu1e111111111111111111111111']
  const {so} = await buildCrate(compileSettlement(read('backend/tests/fixtures/loop-split3.png'), recipients).crate)
  assert.ok(so.length > 1000)
})
