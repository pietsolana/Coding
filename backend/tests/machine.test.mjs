// State-machine compiler tests: loops, Pointer, Switch, Roll, several reads and
// characters, checked against the browser interpreter (dist/piet.js). These
// run the JS reference evaluation; backend/verify/local.mjs runs the sBPF.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {compile, compileSettlement, evaluate, renderText, CompileError} from '../compiler/index.mjs'
import {check} from '../compiler/core.mjs'
import {check as browserCheck} from '../../dist/compiler/core.mjs'
import {lowerMachine, outputCounts, buildMachine, MACHINE_LIMITS} from '../compiler/machine.mjs'
import {read, browser, browserImage, rng, linePicture, toPng, BLACK} from './helpers.mjs'
import {compareWithBrowser, inputText, randomMachines, ALL_OPS} from './machine-helpers.mjs'
import {LOOP_FIXTURES, toPngBytes, ringPicture} from '../scripts/make-loop-fixtures.mjs'

const U64_MAX = (1n << 64n) - 1n
const WHITE = 18
const fixture = name => read('backend/tests/fixtures/' + name)
const rejects = (fn, code) => assert.throws(fn, e => e instanceof CompileError && e.code === code, `expected ${code}`)
const sum = n => n * (n + 1n) / 2n

test('Loop fixtures on disk are the ones the generator draws', () => {
  for (const [name, image] of Object.entries(LOOP_FIXTURES)) assert.deepEqual(fixture(name), toPngBytes(image), name)
})

test('loop-sum.png: a real loop, exact up to the browser 10,000-step limit', () => {
  const png = fixture('loop-sum.png'), {ir, manifest, crate} = compile(png), image = browserImage(png)
  assert.equal(ir.kind, 'machine')
  assert.equal(ir.exact, true)
  assert.equal(ir.numberOutputs, 1)
  assert.match(crate['src/generated.rs'], /vm\.pointer\(0\)/)
  for (const n of [0n, 1n, 2n, 3n, 10n, 100n, 101n, 433n, 434n]) {
    const r = evaluate(ir, n)
    assert.ok(r.ok, `${n}: ${r.fault}`)
    assert.deepEqual(r.numbers, [sum(n)])
    assert.equal(renderText(manifest, r.numbers), browser(image, n).output)
  }
  // 435 needs 10,000+ steps: the browser pauses with an error, the program faults.
  assert.equal(evaluate(ir, 434n).steps, 9991)
  assert.equal(evaluate(ir, 435n).fault, 'step-limit')
  assert.match(browser(image, 435n).error, /10,000 step limit/)
  for (let n = 425n; n < 445n; n++) compareWithBrowser(assert, ir, image, [n], `sum ${n}`)
  // Without input both stop at the first Read number.
  assert.equal(evaluate(ir, []).fault, 'input-missing')
  assert.match(browser(image, '').error, /whole number/)
})

test('loop-countdown.png: the number of outputs depends on the input', () => {
  const png = fixture('loop-countdown.png'), {ir, manifest} = compile(png), image = browserImage(png)
  assert.equal(ir.exact, false)
  assert.equal(ir.numberOutputs, MACHINE_LIMITS.maxOutputs)
  assert.match(manifest.interface.returnData, /^0 to 32/)
  for (let n = 0n; n <= 32n; n++) {
    const r = evaluate(ir, n)
    assert.deepEqual(r.numbers, Array.from({length: Number(n)}, (_, i) => n - BigInt(i)))
    assert.equal(r.text, browser(image, n).output)
  }
  // 33 numbers do not fit in the return data: a fault, never a cut-off answer.
  assert.equal(evaluate(ir, 33n).fault, 'output-count')
  rejects(() => compileSettlement(png, Array(32).fill(0).map((_, i) => 'Sysvar' + i)), 'variable-outputs')
  assert.equal(check(image).outputs, 'up to 32')
})

test('loop-split3.png: a fixed loop proves three outputs that add up, so it can settle', () => {
  const png = fixture('loop-split3.png'), {ir} = compile(png), image = browserImage(png), r = rng(33)
  assert.deepEqual([ir.exact, ir.numberOutputs], [true, 3])
  const inputs = [0n, 1n, 2n, 3n, 100n, 101n, U64_MAX, U64_MAX - 1n]
  for (let i = 0; i < 300; i++) inputs.push(r.u64() >> BigInt(r.int(64)))
  for (const n of inputs) {
    const out = evaluate(ir, n), q = n / 3n
    assert.deepEqual(out.numbers, [q, q, n - 2n * q])
    assert.equal(out.numbers.reduce((a, b) => a + b), n)
    if (n < 1n << 53n) assert.equal(out.text, browser(image, n).output)
  }
  const A = 'SysvarC1ock11111111111111111111111111111111', B = 'SysvarRent111111111111111111111111111111111', C = 'SysvarEpochSchedu1e111111111111111111111111'
  const s = compileSettlement(png, [A, B, C])
  assert.equal(s.crate['src/generated.rs'], compile(png).crate['src/generated.rs'])
  assert.match(s.crate['src/generated.rs'], /const EXACT: bool = true;/)
  rejects(() => compileSettlement(png, [A, B]), 'recipients')
  // The studio's copy of the compiler agrees.
  const c = browserCheck(image)
  assert.deepEqual([c.ok, c.kind, c.outputs], [true, 'machine', 3])
})

test('Pictures the fast path rejects now compile as state machines and match the browser', () => {
  const cases = {
    pointer: [1, 12, 3, 12, 3, 10, 14, 16], // Pointer 4: a full turn, the path goes on
    switch: [1, 11, 14, 16],
    roll: [14, 1, 1, 1, 3, 1, 13, 16, 16],
    readCharacter: [15, 16],
    twoReads: [14, 14, 3, 16],
    underflow: [2, 14, 16], // browser skips Pop on an empty stack
    divideByZero: [14, 1, 1, 4, 6, 16], // browser skips divide by zero
    dynamicDivisor: [14, 14, 6, 16],
    character: [14, 1, 17, 16],
  }
  for (const [name, ops] of Object.entries(cases)) {
    const image = linePicture(ops), {ir} = compile(toPng(image))
    assert.equal(ir.kind, 'machine', name)
    for (const words of [[5n, 7n], [0n, 0n], [65n, 3n], [U64_MAX, 2n], [10n]]) compareWithBrowser(assert, ir, image, words, name)
  }
  // Straight-line programs still take the fast path, unchanged.
  assert.equal(compile(toPng(linePicture([14, 1, 1, 3, 6, 16]))).ir.kind, undefined)
})

test('Generated machine Rust contains only expected tokens', () => {
  const allowed = new RegExp('^(' + [
    '#!\\[forbid\\(unsafe_code\\)\\]', '#!\\[allow\\(unused_imports, unreachable_code, clippy::all\\)\\]', 'use super::vm::\\{self, Vm\\};', 'use super::\\*;',
    'pub const OUTPUT_COUNT: usize = \\d+;', '/// (Every run that finishes writes exactly OUTPUT_COUNT numbers\\.|Runs may write fewer numbers than OUTPUT_COUNT\\.)',
    'const EXACT: bool = (true|false);', '#\\[inline\\(always\\)\\]',
    'pub fn run\\(amount: u64, out: &mut \\[u64; OUTPUT_COUNT\\]\\) -> Result<\\(\\), Fault> \\{', ' {4}let n = machine\\(&\\[amount\\], out\\)\\?;',
    ' {4}if n != OUTPUT_COUNT \\{', ' {8}return Err\\(Fault::OutputCount\\);', ' {4}\\}', ' {4}Ok\\(\\(\\)\\)',
    'pub fn run_data\\(data: &\\[u8\\], out: &mut \\[u64; OUTPUT_COUNT\\]\\) -> Result<usize, Fault> \\{', ' {4}let mut words = \\[0u64; vm::MAX_INPUTS\\];',
    ' {4}let n = vm::read_words\\(data, &mut words\\)\\?;', ' {4}machine\\(&words\\[\\.\\.n\\], out\\)',
    'fn machine\\(input: &\\[u64\\], out: &mut \\[u64; OUTPUT_COUNT\\]\\) -> Result<usize, Fault> \\{', ' {4}let mut vm = Vm::new\\(input\\);', ' {4}let mut state: u16 = 0;',
    ' {4}loop \\{', ' {8}state = match state \\{', ' {12}(\\d+|_) => \\{ // [A-Za-z -]+ (at|from) \\(\\d+, \\d+\\)', ' {12}(\\d+|_) => \\{ // halt',
    ' {16}vm\\.(step|check)\\(\\)\\?;', ' {16}vm\\.(travel|push)\\(\\d+\\)\\?;', ' {16}vm\\.(pop|not|roll)\\(\\);', ' {16}vm\\.(add|sub|mul|div|rem|gt|dup|read|write_char)\\(\\)\\?;',
    ' {16}vm\\.write_number\\(out\\)\\?;', ' {16}return vm\\.finish\\(OUTPUT_COUNT, EXACT\\);', ' {16}\\d+', ' {16}match vm\\.pointer\\([0-3]\\) \\{', ' {20}([0-2]|_) => \\d+,',
    ' {16}if vm\\.switch\\(\\) \\{', ' {16}\\} else \\{', ' {20}\\d+', ' {16}\\}', ' {12}\\}', ' {8}\\};', ' {4}\\}', '\\}', '',
  ].join('|') + ')$')
  const r = rng(5)
  for (const png of [fixture('loop-sum.png'), fixture('loop-countdown.png'), fixture('loop-split3.png'), ...randomMachines(r, 60).map(m => toPng(m.image))]) {
    const rs = compile(png).crate['src/generated.rs']
    for (const line of rs.split('\n').filter(l => !l.startsWith('// '))) assert.match(line, allowed)
  }
})

test('The output-count proof: fixed, variable, never finishing, never writing', () => {
  const machine = ops => buildMachine(linePicture(ops))
  assert.deepEqual(outputCounts(machine([14, 16, 1, 16])), {complete: true, counts: new Set([2])})
  // Switch on the input picks one of two paths.
  const both = outputCounts(machine([14, 11, 1, 16]))
  assert.equal(both.complete, true)
  // Two blocks bouncing forever (Push, Pop, Push, ...) never finish.
  rejects(() => lowerMachine({width: 2, height: 1, pixels: Uint8Array.of(0, 1)}), 'cycle')
  rejects(() => compile(toPng({width: 2, height: 1, pixels: Uint8Array.of(0, 1)})), 'cycle')
  rejects(() => lowerMachine(linePicture([1, 10, 14])), 'no-output')
  rejects(() => compile(toPng({width: 1, height: 1, pixels: Uint8Array.of(BLACK)})), 'start-black')
})

test('Run-time limits fault cleanly and match the browser where it has the same limit', () => {
  // Read, then Duplicate 70 times: stack limit 64 (the browser allows 2,048).
  // The fast path rejects this outright; the machine faults at run time.
  rejects(() => compile(toPng(linePicture([1, ...Array(70).fill(12), 16]))), 'stack-limit')
  // A loop that keeps n, n-1, ..., 0 on the stack: fine up to 62, then the
  // 64-value limit faults (the browser, with 2,048, prints the answer).
  const keep = ringPicture({init: [14], body: [12, 8, 10, 12, 1, 4], exit: [2, 16, 1]})
  const deep = lowerMachine(keep)
  assert.equal(deep.exact, false) // input 0 writes nothing (Write number on an empty stack is skipped)
  assert.deepEqual(evaluate(deep, 62n).numbers, [1n])
  assert.equal(evaluate(deep, 62n).text, browser(keep, 62n).output)
  assert.equal(evaluate(deep, 63n).fault, 'stack-limit')
  assert.equal(browser(keep, 63n).output, '1')
  // Write character with a non-character value.
  const ch = compile(toPng(linePicture([14, 17, 1, 16]))).ir
  assert.equal(evaluate(ch, 0xd800n).fault, 'invalid-char')
  assert.match(browser(linePicture([14, 17, 1, 16]), String(0xd800)).error, /Unicode/)
  assert.equal(evaluate(ch, 65n).text, 'A1')
  // More input words than the program accepts, or a value outside u64.
  assert.equal(evaluate(ch, Array(17).fill(1n)).fault, 'input-count')
  assert.equal(evaluate(ch, [U64_MAX + 1n]).fault, 'input-range')
  // A picture (found by a seeded random search) whose loop slides through long
  // white paths: the 100,000-codel white limit comes before the step limit.
  const image = {width: 34, height: 3, pixels: Uint8Array.from(WHITE_LOOP)}
  const {ir} = compile(toPng(image))
  assert.equal(evaluate(ir, [0n]).fault, 'white-limit')
  assert.match(browser(image, '0').error, /White path limit/)
})

const WHITE_LOOP = [7, 5, 18, 2, 18, 18, 18, 18, 18, 18, 11, 9, 5, 12, 18, 18, 18, 18, 18, 18, 18, 19, 18, 19, 18, 18, 18, 18, 18, 18, 18, 18, 19, 18,
  18, 18, 18, 18, 18, 18, 18, 18, 18, 1, 18, 12, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 19, 18, 18, 19, 8, 18, 18, 18, 18, 19, 18,
  19, 18, 18, 18, 18, 16, 1, 18, 11, 18, 1, 18, 3, 18, 19, 8, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 2, 18, 18, 18]

test('Differential fuzz: random looping pictures match the browser on many inputs', () => {
  const r = rng(20261228)
  const machines = randomMachines(r, 1500)
  const kinds = {}, ops = new Set(), sources = {}
  let compared = 0, loops = 0
  for (const [i, {image, ir, source}] of machines.entries()) {
    sources[source] = (sources[source] ?? 0) + 1
    const inputs = [[], [0n], [1n, 2n, 3n], [5n, 65n, 7n, 9n], [U64_MAX, 97n, 1n], [r.u64() >> BigInt(r.int(64)), r.u64() >> 40n, 33n, 120n], [3n, 3n, 3n, 3n, 3n, 3n, 3n, 3n]]
    for (const words of inputs) {
      const c = compareWithBrowser(assert, ir, image, words, `${source} ${i} ${image.width}x${image.height} ${JSON.stringify(Array.from(image.pixels))}`)
      kinds[c.kind] = (kinds[c.kind] ?? 0) + 1
      if (!c.compared) continue
      compared++
      const run = evaluate(ir, words)
      if (run.steps > ir.states.length) loops++
      for (const s of ir.states) if (s.kind === 'op') ops.add(s.op)
    }
  }
  const summary = JSON.stringify({machines: machines.length, sources, kinds, compared, loops})
  assert.equal(machines.length, 1500, summary)
  assert.ok(compared > 6000 && kinds.ok > 3000 && kinds['step-limit'] > 100 && kinds['input-missing'] > 100 && loops > 1000, summary)
  for (const op of ALL_OPS) assert.ok(ops.has(op), `op ${op} never compared`)
})

test('Differential fuzz: random edits of the loop fixtures match the browser', () => {
  const r = rng(99)
  let compiled = 0, compared = 0
  for (const name of Object.keys(LOOP_FIXTURES)) {
    const base = LOOP_FIXTURES[name]
    for (let n = 0; n < 400; n++) {
      const image = {...base, pixels: Uint8Array.from(base.pixels)}
      for (let k = 1 + r.int(2); k > 0; k--) image.pixels[r.int(image.pixels.length)] = r.int(20)
      let ir
      try { ir = compile(toPng(image)).ir } catch (e) { assert.ok(e instanceof CompileError, e.stack); continue }
      compiled++
      for (const words of [[0n], [3n], [10n, 4n], [101n, 65n, 66n]]) if (compareWithBrowser(assert, ir, image, words, `${name} edit ${n}`).compared) compared++
    }
  }
  assert.ok(compiled > 600 && compared > 2000, `compiled ${compiled}, compared ${compared}`)
})

test('Browser input text for compiled reads', () => {
  assert.equal(inputText([{kind: 'number', value: 5n}, {kind: 'number', value: 7n}, {kind: 'char', value: 65n}, {kind: 'number', value: 1n}]), '5 7A1')
  assert.equal(inputText([{kind: 'number', value: 5n}, {kind: 'char', value: 55n}]), null)
})
