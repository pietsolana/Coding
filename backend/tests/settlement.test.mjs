import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compileSettlement, CompileError} from '../compiler/index.mjs'
import {read} from './helpers.mjs'

const A = 'SysvarC1ock11111111111111111111111111111111', B = 'SysvarRent111111111111111111111111111111111'
const png = read('dist/art/piet.png')
const rejects = (fn, re) => assert.throws(fn, e => e instanceof CompileError && e.code === 'recipients' && re.test(e.message))

test('Settlement compiles the same calculation with recipients fixed in the program', () => {
  const s = compileSettlement(png, [A, B])
  assert.match(s.crate['src/generated.rs'], /floor_div\(v0, v1\)/)
  assert.deepEqual(s.manifest.recipients.map(r => r.address), [A, B])
  assert.match(s.crate['src/recipients.rs'], /\[6, 167, 213, 23, 24, 199, 116, 201, 40, 86, 99, 152, 105, 29, 94, 182, 139, 94, 184, 163, 155, 75, 109, 92, 115, 85, 91, 33, 0, 0, 0, 0\]/)
  const swapped = compileSettlement(png, [B, A])
  assert.notEqual(swapped.manifest.crateSha256, s.manifest.crateSha256)
  assert.equal(swapped.crate['src/generated.rs'], s.crate['src/generated.rs'])
})

test('Recipient lists are validated', () => {
  rejects(() => compileSettlement(png, [A]), /exactly 2/)
  rejects(() => compileSettlement(png, [A, B, A]), /exactly 2/)
  rejects(() => compileSettlement(png, [A, A]), /different/)
  rejects(() => compileSettlement(png, [A, 'not-an-address']), /valid Solana address/)
  rejects(() => compileSettlement(png, [A, '1111111111111111111111111111111O']), /valid Solana address/)
})
