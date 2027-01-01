// Tests for dist/explain.js: guided split options and plain-English feedback.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Machine, BLACK} from '../../dist/piet.js'
import {guidedOptions, readSplit, describe, explainRun, VERIFIED_DIVISORS} from '../../dist/explain.js'
import {read, has, browserImage} from './helpers.mjs'

const logo = () => browserImage(read('dist/art/piet.png'))

test('The logo is read as a ÷5 split from its pixels; the five light magenta pixels are the block', () => {
  const r = readSplit(logo())
  assert.equal(r.divisor, 5)
  assert.deepEqual(r.block.map(i => [i % 16, Math.floor(i / 16)]).sort(), [[8, 0], [8, 1], [8, 2], [9, 0], [9, 1]])
})

test('Guided options are real edits: applying each one gives exactly the promised split', () => {
  let model = logo()
  const seen = new Set()
  for (let round = 0; round < 6; round++) {
    const {rule, options} = guidedOptions(model)
    assert.ok(options.length > 0)
    for (const o of options) {
      assert.ok(VERIFIED_DIVISORS.includes(o.divisor))
      const edited = {...model, pixels: model.pixels.slice()}
      edited.pixels[o.cell] = o.colour
      for (const [n, c, k] of [[100, o.community, o.creator], [101, Math.floor(101 / o.divisor), 101 - Math.floor(101 / o.divisor)]])
        assert.equal(new Machine(edited, String(n)).run().output, c + '\n' + k)
      seen.add(o.divisor)
    }
    // Walk: apply the first option and continue from the new picture.
    const o = options[round % options.length]
    model = {...model, pixels: model.pixels.slice()}
    model.pixels[o.cell] = o.colour
    assert.equal(readSplit(model).divisor, o.divisor)
    assert.notEqual(rule.divisor, o.divisor)
  }
  assert.deepEqual([...seen].sort(), [3, 4, 5])
})

test('The edited logo offers the supplied 75/25 split and odd amounts keep the remainder with the creator', () => {
  const edit = guidedOptions(logo()).options.find(o => o.x === 8 && o.y === 2)
  assert.equal(edit.divisor, 4)
  const model = logo(); model.pixels[edit.cell] = edit.colour
  assert.deepEqual(model.pixels, browserImage(read('tests/fixtures/piet-edited.png')).pixels)
  assert.equal(new Machine(model, '101').run().output, '25\n76')
  assert.equal(new Machine(logo(), '101').run().output, '20\n81')
})

test('Non-split drawings get no guided options', () => {
  if (has('Count.png')) assert.equal(guidedOptions(browserImage(read('Count.png'))).rule, null)
  assert.equal(guidedOptions(browserImage(read('dist/art/heart.png'))).rule, null)
})

test('Plain-English descriptions and run explanations cover the PIET-NEXT cases', () => {
  assert.match(describe('Push 3'), /Put 3 on the stack/)
  assert.match(describe('Write number'), /Print the top number/)
  assert.match(describe('Add (ignored)'), /Skipped/)
  const blank = {width: 16, height: 16, pixels: new Uint8Array(256).fill(BLACK)}
  assert.match(explainRun(new Machine(blank, '').run()), /\(0, 0\), which is black/)
  blank.pixels[0] = 1
  assert.match(explainRun(new Machine(blank, '').run()), /Nothing happened/)
  assert.match(explainRun(new Machine(logo(), '').run()), /asks for a number/)
  assert.match(explainRun(new Machine({width: 2, height: 1, pixels: Uint8Array.of(0, 1)}, '').run()), /loop/)
  if (has('Count.png')) assert.match(explainRun(new Machine(browserImage(read('Count.png')), '').run()), /Printed "3"/)
})
