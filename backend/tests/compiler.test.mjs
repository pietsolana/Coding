// Native compiler tests. These run the JS reference evaluation of the IR,
// not the sBPF executable; see backend/verify/ for tests of built artifacts.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, copyFileSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {deflateSync, crc32} from 'node:zlib'
import {compile, evaluate, renderText, CompileError} from '../compiler/index.mjs'
import {trace, actionText} from '../compiler/trace.mjs'
import {lower} from '../compiler/lower.mjs'
import {root, read, browser, browserImage, rng, linePicture, toPng, BLACK} from './helpers.mjs'
import {compareWithBrowser} from './machine-helpers.mjs'

const {fixtures} = JSON.parse(read('tests/fixtures/split.json'))
const U64_MAX = (1n << 64n) - 1n
const rejects = (fn, code) => assert.throws(fn, e => e instanceof CompileError && e.code === code, `expected ${code}`)
const compileImage = image => lower(trace(image))

test('Both supplied PNGs compile to the recorded operations and all 28 reference outputs', () => {
  for (const [i, f] of fixtures.entries()) {
    const bytes = read(f.file)
    const {manifest, ir} = compile(bytes)
    assert.deepEqual(manifest.trace.actions, f.ops)
    assert.equal(manifest.source.pngSha256, f.fileSha256)
    const divisor = [5n, 4n][i]
    const image = browserImage(bytes)
    for (const c of f.cases) {
      const r = evaluate(ir, BigInt(c.input))
      assert.ok(r.ok)
      assert.deepEqual(r.numbers, [BigInt(c.community), BigInt(c.creator)])
      assert.equal(renderText(manifest, r.numbers), c.stdout)
      assert.equal(r.numbers[0], BigInt(c.input) / divisor)
      assert.equal(browser(image, c.input).output, c.stdout)
    }
  }
})

test('One pixel changes the compiled calculation; the divisor is the block size', () => {
  const [a, b] = fixtures.map(f => compile(read(f.file)))
  const constants = m => m.ir.values.filter(v => v.kind === 'const').map(v => v.value)
  assert.deepEqual(constants(a), [5n])
  assert.deepEqual(constants(b), [4n])
  assert.notEqual(a.manifest.generatedRsSha256, b.manifest.generatedRsSha256)
  const diff = a.crate['src/generated.rs'].split('\n').filter((l, i) => l !== b.crate['src/generated.rs'].split('\n')[i])
  assert.equal(diff.filter(l => !l.startsWith('//')).join(), '    let v1: i128 = 5i128;')
  assert.deepEqual(a.manifest.trace.steps[2].exit, {x: 9, y: 0})
  assert.equal(a.manifest.trace.steps[2].block.colourName, 'light magenta')
})

test('A third edit (Push 3) produces its own rule, checked against the browser on unseen inputs', () => {
  const bytes = read('backend/tests/fixtures/piet-push3.png')
  const {manifest, ir} = compile(bytes)
  assert.equal(manifest.trace.actions[2], 'Push 3')
  const image = browserImage(bytes), r = rng(3)
  const inputs = [0n, 1n, 2n, 3n, 100n, 101n, U64_MAX, U64_MAX - 1n]
  for (let i = 0; i < 200; i++) inputs.push(r.u64() >> BigInt(r.int(64)))
  for (const n of inputs) {
    const out = evaluate(ir, n)
    assert.deepEqual(out.numbers, [n / 3n, n - n / 3n])
    assert.equal(renderText(manifest, out.numbers), browser(image, n).output)
  }
})

test('Lossless re-encodings with identical pixels give an identical rule and crate', () => {
  const base = compile(read('dist/art/piet.png'))
  for (const f of ['piet-rgba.png', 'piet-paletted.png']) {
    const other = compile(read('backend/tests/fixtures/' + f))
    assert.notEqual(other.manifest.source.pngSha256, base.manifest.source.pngSha256)
    assert.equal(other.manifest.source.canonicalPixelsSha256, base.manifest.source.canonicalPixelsSha256)
    assert.equal(other.manifest.crateSha256, base.manifest.crateSha256)
    assert.equal(other.crate['src/generated.rs'], base.crate['src/generated.rs'])
  }
})

test('Renamed files still produce their own logic; output never depends on the path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'piet-rename-'))
  try {
    copyFileSync(new URL('tests/fixtures/piet-edited.png', root), join(dir, 'piet.png'))
    copyFileSync(new URL('dist/art/piet.png', root), join(dir, 'piet-edited.png'))
    const asOriginal = compile(readFileSync(join(dir, 'piet.png')))
    const asEdited = compile(readFileSync(join(dir, 'piet-edited.png')))
    assert.equal(asOriginal.manifest.trace.actions[2], 'Push 4')
    assert.equal(asEdited.manifest.trace.actions[2], 'Push 5')
    const text = JSON.stringify(asOriginal.manifest) + asOriginal.listing + Object.values(asOriginal.crate).join('')
    assert.ok(!text.includes(dir) && !/piet(-edited)?\.png/.test(text))
  } finally { rmSync(dir, {recursive: true}) }
})

test('Compilation is deterministic and the generated Rust contains only expected tokens', () => {
  const a = compile(read('dist/art/piet.png')), b = compile(read('dist/art/piet.png'))
  assert.deepEqual(a.crate, b.crate)
  assert.equal(JSON.stringify(a.manifest, (k, v) => typeof v === 'bigint' ? String(v) : v), JSON.stringify(b.manifest, (k, v) => typeof v === 'bigint' ? String(v) : v))
  const body = a.crate['src/generated.rs'].split('\n').filter(l => !l.startsWith('//'))
  const allowed = /^(#!\[forbid\(unsafe_code\)\]|#!\[allow\(unused_imports, clippy::all\)\]|use super::\*;|pub const OUTPUT_COUNT: usize = \d+;|#\[inline\(always\)\]|pub fn run\(_?amount: u64, out: &mut \[u64; OUTPUT_COUNT\]\) -> Result<\(\), Fault> \{|pub fn run_data\(data: &\[u8\], out: &mut \[u64; OUTPUT_COUNT\]\) -> Result<usize, Fault> \{| {4}let bytes: \[u8; 8\] = data\.try_into\(\)\.map_err\(\|_\| Fault::InvalidInstructionLength\)\?;| {4}run\(u64::from_le_bytes\(bytes\), out\)\?;| {4}Ok\(OUTPUT_COUNT\)| {4}let v\d+: i128 = (amount as i128|-?\d+i128|i128::MIN|(add|sub|mul|floor_div|floor_mod)\(v\d+, v\d+\)\?|gt\(v\d+, v\d+\)|not\(v\d+\));| {4}out\[\d+\] = output\(v\d+\)\?;| {4}Ok\(\(\)\)|\}|)$/
  for (const line of body) assert.match(line, allowed)
})

test('Zero, remainders, the highest u64 and out-of-range inputs', () => {
  const {ir} = compile(read('dist/art/piet.png'))
  assert.deepEqual(evaluate(ir, 0n).numbers, [0n, 0n])
  for (let n = 0n; n < 50n; n++) assert.deepEqual(evaluate(ir, n).numbers, [n / 5n, n - n / 5n])
  assert.deepEqual(evaluate(ir, U64_MAX).numbers, [3689348814741910323n, 14757395258967641292n])
  assert.equal(evaluate(ir, U64_MAX + 1n).fault, 'input-range')
  assert.equal(evaluate(ir, -1n).fault, 'input-range')
})

test('Overflow and negative outputs fault instead of wrapping', () => {
  // Read, Duplicate, Multiply, Write number: amount² overflows i128 near u64::MAX.
  const square = compileImage(linePicture([14, 12, 5, 16]))
  assert.deepEqual(evaluate(square, 3n).numbers, [9n])
  assert.deepEqual(evaluate(square, (1n << 32n) - 1n).numbers, [((1n << 32n) - 1n) ** 2n])
  assert.equal(evaluate(square, 1n << 32n).fault, 'output-range') // 2^64 does not fit u64
  assert.equal(evaluate(square, U64_MAX).fault, 'overflow') // ~2^128 does not fit i128
  // Push 1, Read, Subtract, Write number: 1 - amount is negative for amount > 1.
  const negative = compileImage(linePicture([1, 14, 4, 16]))
  assert.deepEqual(evaluate(negative, 1n).numbers, [0n])
  assert.equal(evaluate(negative, 2n).fault, 'output-range')
})

test('Invalid sources are rejected with a code and, where relevant, coordinates', () => {
  const good = read('dist/art/piet.png')
  rejects(() => compile(read('backend/tests/fixtures/piet-translucent.png')), 'png-colour')
  assert.throws(() => compile(read('backend/tests/fixtures/piet-translucent.png')), /\(3, 2\)/)
  rejects(() => compile(Buffer.from('GIF89a')), 'not-png')
  rejects(() => compile(good.subarray(0, 60)), 'png-truncated')
  rejects(() => compile(Buffer.concat([good, Buffer.from([0])])), 'png-trailing')
  rejects(() => compile(Buffer.alloc((1 << 20) + 1)), 'png-too-large')
  const withChunk = (type, body) => {
    const c = Buffer.alloc(12 + body.length)
    c.writeUInt32BE(body.length); c.write(type, 4, 'latin1'); body.copy(c, 8)
    c.writeUInt32BE(crc32(c.subarray(4, 8 + body.length)), 8 + body.length)
    return Buffer.concat([good.subarray(0, 33), c, good.subarray(33)])
  }
  rejects(() => compile(withChunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f]))), 'png-colour-managed')
  rejects(() => compile(withChunk('acTL', Buffer.alloc(8))), 'png-animated')
  const header = (w, h, depth = 8) => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = 2
    const chunk = (type, body) => { const c = Buffer.alloc(12 + body.length); c.writeUInt32BE(body.length); c.write(type, 4, 'latin1'); body.copy(c, 8); c.writeUInt32BE(crc32(c.subarray(4, 8 + body.length)), 8 + body.length); return c }
    return Buffer.concat([good.subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(4))), chunk('IEND', Buffer.alloc(0))])
  }
  // Rejected from the header alone, before any pixel buffer is allocated.
  rejects(() => compile(header(100000, 100000)), 'png-dimensions')
  rejects(() => compile(header(257, 1)), 'png-dimensions')
  rejects(() => compile(header(0, 1)), 'png-dimensions')
  rejects(() => compile(header(4, 4, 16)), 'png-depth')
  const corrupt = Buffer.from(good); corrupt[40] ^= 0xff
  rejects(() => compile(corrupt), 'png-corrupt')
})

test('The straight-line fast path still rejects control flow, cycles, underflow, unsafe division and extra reads', () => {
  // These go to the state machine in compile(); see backend/tests/machine.test.mjs.
  const at = (fn, code, x, y) => assert.throws(fn, e => e.code === code && e.at?.x === x && e.at?.y === y, code)
  rejects(() => compileImage({width: 1, height: 1, pixels: Uint8Array.of(BLACK)}), 'start-black')
  rejects(() => compileImage({width: 2, height: 1, pixels: Uint8Array.of(0, 1)}), 'cycle')
  at(() => compileImage(linePicture([1, 10, 16])), 'unsupported-op', 1, 0) // Pointer
  at(() => compileImage(linePicture([1, 11, 16])), 'unsupported-op', 1, 0) // Switch
  at(() => compileImage(linePicture([1, 1, 13, 16])), 'unsupported-op', 2, 0) // Roll
  at(() => compileImage(linePicture([15, 16])), 'unsupported-op', 0, 0) // Read character
  at(() => compileImage(linePicture([2, 16])), 'stack-underflow', 0, 0)
  at(() => compileImage(linePicture([14, 3, 16])), 'stack-underflow', 1, 0)
  at(() => compileImage(linePicture([14, 14, 6, 16])), 'multiple-reads', 1, 0)
  at(() => compileImage(linePicture([1, 14, 6, 16])), 'dynamic-divisor', 2, 0)
  at(() => compileImage(linePicture([14, 1, 1, 4, 6, 16])), 'division-by-zero', 4, 0)
  at(() => compileImage(linePicture([14, 1, 17])), 'unsupported-char', 2, 0)
  rejects(() => compileImage(linePicture([14, 12])), 'no-output')
  rejects(() => compileImage(linePicture(Array(70).fill(1).concat(16))), 'stack-limit')
})

test('Differential fuzz: random straight-line programs match the browser exactly', () => {
  const r = rng(20261219)
  const supported = [1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 14, 16]
  let compiled = 0, compared = 0
  for (let n = 0; n < 4000; n++) {
    // Mostly well-formed sequences, with occasional arbitrary ops to probe rejection.
    const ops = []
    let depth = 0, reads = 0
    for (let len = 1 + r.int(12); ops.length < len;) {
      const ok = supported.filter(op => r.int(10) === 0 || (op === 1) || (op === 14 && !reads) ||
        ([2, 8, 12, 16].includes(op) && depth >= 1) || ([3, 4, 5, 6, 7, 9].includes(op) && depth >= 2))
      const op = ok[r.int(ok.length)]
      ops.push(op)
      if (op === 14) reads++
      depth = Math.max(0, depth + ({1: 1, 12: 1, 14: 1, 2: -1, 16: -1, 8: 0}[op] ?? -1))
    }
    if (depth) ops.push(16)
    const image = linePicture(ops, r.int(18))
    let ir
    try { ir = compileImage(image) } catch (e) { assert.ok(e instanceof CompileError, e.stack); continue }
    compiled++
    const t = trace(image)
    for (let k = 0; k < 4; k++) {
      const amount = [0n, 1n, 7n, U64_MAX, r.u64(), r.u64() >> 40n][r.int(6)]
      const b = browser(image, amount)
      assert.deepEqual(t.steps.map(actionText), b.actions, `ops ${ops}`)
      const out = evaluate(ir, amount)
      if (!out.ok) continue // documented limit: i128 overflow or a non-u64 output faults
      compared++
      assert.equal(b.error, '', `ops ${ops}`)
      assert.equal(out.text, b.output, `ops ${ops} amount ${amount}`)
    }
  }
  assert.ok(compiled > 500 && compared > 1000, `compiled ${compiled}, compared ${compared}`)
})

test('Differential fuzz: random pixel edits of the logo match the browser or are rejected', () => {
  const base = browserImage(read('dist/art/piet.png')), r = rng(7)
  let compiled = 0, changed = 0, machines = 0
  for (let n = 0; n < 3000; n++) {
    const image = {...base, pixels: Uint8Array.from(base.pixels)}
    for (let k = 1 + r.int(3); k > 0; k--) image.pixels[r.int(256)] = r.int(20)
    let ir
    try { ir = compile(toPng(image)).ir } catch (e) { assert.ok(e instanceof CompileError, e.stack); continue }
    compiled++
    if (ir.kind === 'machine') machines++
    else if (ir.values.find(v => v.kind === 'const')?.value !== 5n) changed++
    for (const amount of [0n, 101n, r.u64()]) {
      if (ir.kind === 'machine') { compareWithBrowser(assert, ir, image, [amount, 65n, 7n], `edit ${n}`); continue }
      const b = browser(image, amount)
      assert.deepEqual(trace(image).steps.map(actionText), b.actions)
      const out = evaluate(ir, amount)
      if (!out.ok) continue
      assert.equal(b.error, '')
      assert.equal(out.text, b.output)
    }
  }
  assert.ok(compiled > 1000 && changed > 50 && machines > 50, `compiled ${compiled}, changed ${changed}, machines ${machines}`)
})

test('Tracer agrees with the browser on white sliding and turning', () => {
  // White codels between coloured blocks: a slide is not an instruction.
  // Row 0: B0 B1 W B2 T   (B0->B1 Read number, slide through W, B2->T Write number)
  // Row 1: K  K  K T  T
  const W = 18, B0 = 9, B1 = 5, B2 = 12, T = 10 // light cyan->dark yellow: Read; light blue->cyan: Write
  const image = {width: 5, height: 2, pixels: Uint8Array.of(B0, B1, W, B2, T, BLACK, BLACK, BLACK, T, T)}
  const t = trace(image), b = browser(image, '5')
  assert.deepEqual(t.steps.map(actionText), ['Read number', 'Cross white', 'Write number'])
  assert.deepEqual(t.steps.map(actionText), b.actions)
  assert.equal(evaluate(lower(t), 5n).text, b.output)
  assert.equal(b.output, '5')
})
