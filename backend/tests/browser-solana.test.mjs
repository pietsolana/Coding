// The browser Solana client (dist/solana.js) against the Node client that was
// proven on a local validator (backend/verify/solana.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import * as S from '../../dist/solana.js'
import {buildTx, keypair, transferIx, createAccountIx, b58encode, b58decode} from '../verify/solana.mjs'

test('base58 round-trips and agrees with the backend', () => {
  for (const bytes of [new Uint8Array(32), Uint8Array.from({length: 32}, (_, i) => i * 7), Uint8Array.of(0, 0, 1, 2)]) {
    assert.equal(S.b58encode(bytes), b58encode(Buffer.from(bytes)))
    assert.deepEqual([...S.b58decode(S.b58encode(bytes))], [...bytes])
  }
  assert.equal(S.isAddress('11111111111111111111111111111111'), true)
  assert.equal(S.isAddress('not-an-address'), false)
  assert.equal(S.isAddress('1111'), false)
})

test('Messages are byte-identical to the validator-proven builder', () => {
  const a = keypair(), b = keypair(), owner = keypair().address, hash = keypair().address
  const node = buildTx([a, b], hash, [createAccountIx(a.address, b.address, 890880, 0, owner), transferIx(a.address, owner, 5)])
  const {message, signers} = S.compileMessage(a.address, hash, [S.ix.createAccount(a.address, b.address, 890880, 0, owner), S.ix.transfer(a.address, owner, 5)])
  const wire = Buffer.from(node.wire, 'base64')
  const parsed = S.parseTransaction(new Uint8Array(wire))
  assert.deepEqual([...parsed.message], [...message])
  assert.deepEqual(parsed.signers, signers)
  assert.deepEqual(signers, [a.address, b.address])
})

test('Ed25519 public keys are on the curve; program addresses are not', async () => {
  for (let i = 0; i < 20; i++) assert.equal(S.onCurve(b58decode(keypair().address)), true)
  const [pda, bump] = await S.findProgramAddress([b58decode(keypair().address)], S.LOADER)
  assert.equal(S.onCurve(S.b58decode(pda)), false)
  assert.ok(bump <= 255)
})

test('Write instructions fit in one transaction', () => {
  const k = keypair().address
  const {message} = S.compileMessage(k, k, [S.ix.write(keypair().address, k, 0, new Uint8Array(S.WRITE_CHUNK))])
  assert.ok(1 + 64 + message.length <= 1232, `write transaction is ${1 + 64 + message.length} bytes`)
})
