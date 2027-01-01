// Direct sBPF backend (backend/compiler/sbpf/): pixels straight to machine
// code with no Rust and no LLVM. Each executable runs in the JS sBPF
// interpreter here and must match the JS reference (lower.mjs, machine.mjs)
// and the browser exactly. backend/verify/sbpf-local.mjs runs the same
// executables on a real local validator.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync, mkdtempSync, rmSync, existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {compile, renderText} from '../compiler/index.mjs'
import {analyse} from '../compiler/core.mjs'
import {emitSbpf, sbpfListing, readElf, disassemble, murmur3, SBPF_BACKEND} from '../compiler/sbpf/index.mjs'
import {compileSbpf} from '../compiler/sbpf-build.mjs'
import {execute, words, numbers} from '../compiler/sbpf/vm.mjs'
import {read, COUNT, browser, browserImage, rng, linePicture, toPng} from './helpers.mjs'
import {randomMachines, inputText} from './machine-helpers.mjs'
import {expected, chainMachine, edgyU64, U64_MAX} from './sbpf-helpers.mjs'
import {runMachine} from '../compiler/machine.mjs'

const runReads = (ir, w) => runMachine(ir, w).reads

const sha = b => createHash('sha256').update(b).digest('hex')
const I128_MAX = (1n << 127n) - 1n, I128_MIN = -(1n << 127n)

/** Runs the executable and asserts it does exactly what the reference says. */
function same(elf, ir, w, what) {
  const want = expected(ir, w)
  const got = execute(elf, words(w))
  assert.ok(got.error === undefined, `${what} ${w}: VM error ${got.error}`)
  if (want.code !== undefined) {
    assert.equal(got.ok, false, `${what} [${w}]: expected fault ${want.fault ?? want.code}, got [${got.ok && numbers(got.returnData)}]`)
    assert.equal(Number(got.code), want.code, `${what} [${w}]: fault code`)
  } else {
    assert.equal(got.ok, true, `${what} [${w}]: unexpected fault ${got.code} (want [${want.numbers}])`)
    assert.deepEqual(numbers(got.returnData), want.numbers, `${what} [${w}]: return data`)
  }
  return {want, got}
}

test('Syscall ids are the murmur3 hashes the Rust-built programs call', () => {
  assert.equal(murmur3('sol_set_return_data'), 0xa226d3eb)
  // The cargo-build-sbf logo calls the same id (bytes eb d3 26 a2).
  const rust = read('backend/artifacts/original/piet_program.so')
  assert.ok(rust.includes(Buffer.from([0x85, 0x00, 0x00, 0x00, 0xeb, 0xd3, 0x26, 0xa2])))
})

test('Logo, edited logo and Push 3: same outputs and order as the browser and split.json', () => {
  const {fixtures} = JSON.parse(read('tests/fixtures/split.json'))
  for (const [file, divisor] of [['dist/art/piet.png', 5n], ['tests/fixtures/piet-edited.png', 4n], ['backend/tests/fixtures/piet-push3.png', 3n]]) {
    const png = read(file), {ir, manifest} = compile(png), {elf} = emitSbpf(ir), image = browserImage(png)
    readElf(elf) // the runtime's strict-parser rules
    const fixture = fixtures.find(f => f.fileSha256 === sha(png))
    const inputs = [0n, 1n, 2n, 99n, 100n, 101n, 12345n, U64_MAX, ...(fixture?.cases.map(c => BigInt(c.input)) ?? [])]
    for (const amount of inputs) {
      const {got} = same(elf, ir, [amount], file)
      const n = numbers(got.returnData)
      assert.deepEqual(n, [amount / divisor, amount - amount / divisor])
      const text = renderText(manifest, n)
      assert.equal(text, browser(image, amount).output)
      const c = fixture?.cases.find(x => x.input === String(amount))
      if (c) assert.equal(text, c.stdout)
    }
  }
  // The real facts: 100 -> 20 then 80; the edited pixel -> 25 then 75.
  assert.deepEqual(numbers(execute(emitSbpf(compile(read('dist/art/piet.png')).ir).elf, words([100n])).returnData), [20n, 80n])
  assert.deepEqual(numbers(execute(emitSbpf(compile(read('tests/fixtures/piet-edited.png')).ir).elf, words([100n])).returnData), [25n, 75n])
})

test('Interface errors: accounts (1) and instruction data length (2)', () => {
  const line = emitSbpf(compile(read('dist/art/piet.png')).ir).elf
  for (const len of [0, 7, 9, 16]) assert.equal(execute(line, new Uint8Array(len).fill(1)).code, 2n)
  assert.equal(execute(line, words([100n]), {accounts: 1}).code, 1n)
  const loop = emitSbpf(compile(read('backend/tests/fixtures/loop-sum.png')).ir).elf
  for (const len of [7, 9, 136]) assert.equal(execute(loop, new Uint8Array(len).fill(1)).code, 2n)
  assert.equal(execute(loop, words([3n]), {accounts: 2}).code, 1n)
})

test('Deterministic: same pixels give the same bytes; re-encoded and renamed PNGs too; different rules differ', () => {
  const so = f => compileSbpf(read(f)).so
  const a = so('dist/art/piet.png')
  assert.deepEqual(so('dist/art/piet.png'), a)
  assert.deepEqual(so('backend/tests/fixtures/piet-rgba.png'), a)
  assert.deepEqual(so('backend/tests/fixtures/piet-paletted.png'), a)
  const shas = new Set(['dist/art/piet.png', 'tests/fixtures/piet-edited.png', 'backend/tests/fixtures/piet-push3.png'].map(f => sha(so(f))))
  assert.equal(shas.size, 3)
  const m = compileSbpf(read('dist/art/piet.png')).manifest
  assert.deepEqual(m.backend, SBPF_BACKEND)
  assert.equal(m.executableSha256, sha(a))
  assert.equal(m.executableBytes, a.length)
  assert.ok(a.length < read('backend/artifacts/original/piet_program.so').length, 'smaller than the Rust build')
})

test('ELF layout: one PF_X segment at 0x100000000, SBPF v3, no sections', () => {
  const {elf, text} = emitSbpf(compile(read('dist/art/piet.png')).ir)
  const v = new DataView(elf.buffer, elf.byteOffset)
  assert.equal(v.getUint32(48, true), 3)
  assert.equal(v.getUint16(56, true), 1)
  assert.equal(v.getUint16(60, true), 0)
  assert.equal(elf.length, 120 + text.length)
  const r = readElf(elf)
  assert.equal(r.entry, 0)
  assert.deepEqual(r.text, text)
  const ops = disassemble(text).map(i => i.text)
  assert.ok(ops.includes('div64 r2, 0x5'))
  assert.match(sbpfListing(text), /syscall sol_set_return_data/)
})

test('Straight-line pictures: 600 random programs x edge inputs match the reference', () => {
  const r = rng(2026), LINE_OPS = [1, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 14, 16]
  let built = 0, runs = 0, faults = 0
  for (let t = 0; t < 30000 && built < 600; t++) {
    const ops = Array.from({length: 2 + r.int(18)}, () => LINE_OPS[r.int(LINE_OPS.length)])
    if (!ops.includes(16)) ops.push(16)
    const image = linePicture(ops, r.int(18))
    const a = analyse(image)
    if (!a.ok || a.ir.kind === 'machine') continue
    built++
    const {elf} = emitSbpf(a.ir)
    for (let k = 0; k < 6; k++) {
      const {want} = same(elf, a.ir, [edgyU64(r)], `line ${ops}`)
      runs++
      if (want.code) faults++
    }
  }
  assert.ok(built >= 400, `only ${built} programs built`)
  assert.ok(faults > 0, 'some runs should overflow or go out of range')
})

test('Hand-built 128-bit calculations at the i128 edges (mul, floor div/mod, add, sub, gt, not)', () => {
  const r = rng(128)
  const big = () => {
    const pick = r.int(8)
    if (pick === 0) return I128_MAX - BigInt(r.int(3))
    if (pick === 1) return I128_MIN + BigInt(r.int(3))
    if (pick === 2) return BigInt(r.int(7)) - 3n
    if (pick === 3) return -(1n << BigInt(r.int(127)))
    if (pick === 4) return BigInt.asIntN(128, ((r.u64() << 64n) | r.u64()) >> BigInt(1 + r.int(127))) * (r.int(2) ? 1n : -1n)
    return BigInt.asIntN(128, r.u64() << BigInt(r.int(64)))
  }
  const ops = ['mul', 'div', 'mod', 'add', 'sub', 'gt', 'not']
  let n = 0
  for (let t = 0; t < 700; t++) {
    const op = ops[t % ops.length]
    let c = big()
    if ((op === 'div' || op === 'mod') && c === 0n) c = -1n
    const k = big()
    // v2 = amount op c, v4 = k op2 v2 (a full i128 value), v5 = v4 op c
    const second = op === 'not' ? {id: 5, kind: 'op', op: 'not', args: [4]} : {id: 5, kind: 'op', op, args: [4, 1]}
    const values = [
      {id: 0, kind: 'input'}, {id: 1, kind: 'const', value: c},
      {id: 2, kind: 'op', op, args: op === 'not' ? [0] : [0, 1]},
      {id: 3, kind: 'const', value: k},
      {id: 4, kind: 'op', op: ['mul', 'sub', 'add'][t % 3], args: [3, 2]},
      second,
    ]
    const ir = {values, outputs: [2, 4, 5].map(value => ({kind: 'number', value})), numberOutputs: 3}
    const {elf} = emitSbpf(ir)
    for (const amount of [0n, 1n, edgyU64(r), U64_MAX]) { same(elf, ir, [amount], `${op} c=${c} k=${k}`); n++ }
  }
  // i128::MIN modulo -1 is 0 (as the browser and the JS reference say), MIN / -1 overflows.
  const mk = op => ({values: [{id: 0, kind: 'input'}, {id: 1, kind: 'const', value: I128_MIN}, {id: 2, kind: 'op', op: 'add', args: [1, 0]},
    {id: 3, kind: 'const', value: -1n}, {id: 4, kind: 'op', op, args: [2, 3]}], outputs: [{kind: 'number', value: 4}], numberOutputs: 1})
  assert.deepEqual(numbers(execute(emitSbpf(mk('mod')).elf, words([0n])).returnData), [0n])
  assert.equal(execute(emitSbpf(mk('div')).elf, words([0n])).code, 3n)
  assert.ok(n > 2000)
})

test('Synthetic state machines: 400 random op chains with Roll, Dup, reads and characters match the reference', () => {
  const r = rng(77)
  let runs = 0
  for (let t = 0; t < 400; t++) {
    const ir = chainMachine(r, 4 + r.int(40)), {elf} = emitSbpf(ir)
    for (let k = 0; k < 3; k++) {
      same(elf, ir, Array.from({length: r.int(17)}, () => edgyU64(r)), `chain ${t}`)
      runs++
    }
  }
  assert.equal(runs, 1200)
})

test('Loop fixtures: loop-sum to the step limit, countdown output counts, split3', () => {
  const sum = emitSbpf(compile(read('backend/tests/fixtures/loop-sum.png')).ir)
  const ir = compile(read('backend/tests/fixtures/loop-sum.png')).ir
  for (const n of [0n, 1n, 2n, 3n, 10n, 100n, 101n, 433n, 434n, 435n]) same(sum.elf, ir, [n], 'loop-sum')
  same(sum.elf, ir, [], 'loop-sum'); same(sum.elf, ir, [5n, 6n], 'loop-sum')
  assert.equal(execute(sum.elf, words([435n])).code, 13n)
  const cd = compile(read('backend/tests/fixtures/loop-countdown.png')).ir, cde = emitSbpf(cd).elf
  for (let n = 0n; n <= 33n; n++) same(cde, cd, [n], 'countdown')
  assert.equal(execute(cde, words([33n])).code, 16n)
  const s3 = compile(read('backend/tests/fixtures/loop-split3.png')).ir, s3e = emitSbpf(s3).elf
  for (const n of [0n, 1n, 2n, 3n, 100n, 101n, U64_MAX, U64_MAX - 1n, 123456789n]) same(s3e, s3, [n], 'split3')
})

test('Random drawn looping pictures (Pointer, Switch, Roll, characters) match the reference and the browser', () => {
  const r = rng(4242)
  const ms = randomMachines(r, 120)
  const ops = new Set()
  let browserChecked = 0
  for (const m of ms) {
    m.ir.states.forEach(s => s.kind === 'op' && ops.add(s.op))
    const {elf} = emitSbpf(m.ir)
    for (const w of [[], [0n], [1n, 2n, 3n], [5n, 65n, 7n, 9n], [U64_MAX, 97n, 1n], [3n, 3n, 3n, 3n, 3n, 3n, 3n, 3n], [edgyU64(r), edgyU64(r)]]) {
      same(elf, m.ir, w, m.source)
    }
    // Browser oracle for one ordinary input.
    const w = [3n, 1n, 4n]
    const ref = expected(m.ir, w)
    if (ref.code === undefined) {
      const text = inputText(m.ir && runReads(m.ir, w))
      if (text !== null) { assert.equal(browser(m.image, text).output, ref.text, m.source); browserChecked++ }
    }
  }
  for (const op of [10, 11, 13, 14, 16, 17]) assert.ok(ops.has(op), 'covers op ' + op)
  assert.ok(browserChecked > 10)
})

test('Unseen edits: random pixel edits of the logo compile and still match the reference; undo restores the exact bytes', () => {
  const png = read('dist/art/piet.png'), image = browserImage(png)
  const base = emitSbpf(analyse(image).ir).elf
  const r = rng(99)
  let tried = 0, compiled = 0
  for (let t = 0; t < 300; t++) {
    const pixels = new Uint8Array(image.pixels), i = r.int(pixels.length), old = pixels[i]
    pixels[i] = r.int(20)
    const edited = {width: image.width, height: image.height, pixels}
    tried++
    const a = analyse(edited)
    if (!a.ok) continue
    compiled++
    const {elf} = emitSbpf(a.ir)
    for (const amount of [0n, 7n, 100n, 101n, U64_MAX]) same(elf, a.ir, a.ir.kind === 'machine' ? [amount, amount] : [amount], `edit ${i}`)
    pixels[i] = old
    assert.equal(sha(emitSbpf(analyse(edited).ir).elf), sha(base), 'undo gives the identical executable')
  }
  assert.ok(compiled > 50, `${compiled} of ${tried} edits compiled`)
  // The one real edit: pixel 40 (8, 2) light magenta -> magenta prints 25 then 75.
  const pixels = new Uint8Array(image.pixels)
  assert.equal(pixels[2 * image.width + 8], 15)
  pixels[2 * image.width + 8] = 16
  const ed = emitSbpf(analyse({...image, pixels}).ir).elf
  assert.deepEqual(numbers(execute(ed, words([100n])).returnData), [25n, 75n])
  assert.equal(sha(ed), sha(emitSbpf(compile(read('tests/fixtures/piet-edited.png')).ir).elf))
})

test('CLI: compile --backend sbpf writes the executable, manifest (pinned backend) and listing; Rust stays the default', () => {
  const out = mkdtempSync(join(tmpdir(), 'piet-sbpf-cli-'))
  try {
    const cli = new URL('../cli.mjs', import.meta.url)
    const r = spawnSync(process.execPath, [cli.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'compile', 'dist/art/piet.png', '--out', out, '--backend', 'sbpf'], {cwd: new URL('../../', import.meta.url), encoding: 'utf8'})
    assert.equal(r.status, 0, r.stderr)
    const so = readFileSync(join(out, 'piet_program.so')), m = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    assert.equal(m.backend.name, 'piet-sbpf-direct')
    assert.equal(m.executableSha256, sha(so))
    assert.ok(!existsSync(join(out, 'program')), 'no Rust crate for the direct backend')
    assert.match(readFileSync(join(out, 'instructions.txt'), 'utf8'), /sol_set_return_data/)
    const d = spawnSync(process.execPath, [cli.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'compile', 'dist/art/piet.png', '--out', out], {cwd: new URL('../../', import.meta.url), encoding: 'utf8'})
    assert.equal(d.status, 0, d.stderr)
    assert.ok(existsSync(join(out, 'program', 'src', 'generated.rs')), 'default is still the Rust crate')
  } finally { rmSync(out, {recursive: true, force: true}) }
})

test('Every picture the existing suites use compiles directly (straight-line and looping)', () => {
  const files = ['dist/art/piet.png', 'tests/fixtures/piet-edited.png', 'backend/tests/fixtures/piet-push3.png', 'backend/tests/fixtures/piet-rgba.png',
    'backend/tests/fixtures/piet-paletted.png', 'backend/tests/fixtures/loop-sum.png', 'backend/tests/fixtures/loop-countdown.png', 'backend/tests/fixtures/loop-split3.png', ...COUNT]
  for (const f of files) {
    const {so, manifest} = compileSbpf(read(f))
    assert.equal(readElf(so).version, 3, f)
    assert.ok(so.length > 120 && manifest.executableSha256.length === 64, f)
  }
  void toPng
})

test('dist/bytes.js: the studio panel compiles in the page to the same bytes, colours each instruction by its block, and documents its hook', async () => {
  const {compileModel, sha256Hex} = await import('../../dist/bytes.js')
  const png = read('dist/art/piet.png'), image = browserImage(png)
  const r = compileModel(image)
  assert.equal(r.ok, true)
  assert.deepEqual(Buffer.from(r.elf), compileSbpf(png).so)
  assert.equal(await sha256Hex(r.elf), compileSbpf(png).manifest.executableSha256)
  // The divide instruction is tinted with the colour of the block at (13, 2).
  const div = r.lines.find(l => l.asm === 'div64 r2, 0x5')
  assert.deepEqual(div.at, {x: 13, y: 2})
  assert.equal(div.colour, ['#ffc0c0', '#ff0000', '#c00000', '#ffffc0', '#ffff00', '#c0c000', '#c0ffc0', '#00ff00', '#00c000', '#c0ffff', '#00ffff', '#00c0c0', '#c0c0ff', '#0000ff', '#0000c0', '#ffc0ff', '#ff00ff', '#c000c0', '#ffffff', '#000000'][image.pixels[2 * image.width + 13]])
  const bad = compileModel({width: 4, height: 1, pixels: new Uint8Array(4).fill(19)})
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'start-black')
  const src = read('dist/bytes.js').toString()
  assert.match(src, /export function mount\(el/)
  assert.match(src, /piet:image/)
})
