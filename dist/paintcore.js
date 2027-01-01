// The painter: turns a plain request ("a 70/30 split", "count down from 10",
// "print gm", "x * 3 + 7") into a Piet picture, then proves it by running the
// picture in the reference interpreter (piet.js) on several inputs. Only a
// picture whose output matches what was asked is returned.
//
// Deterministic and browser-safe: no network, no model call. The same request
// always gives the same picture; `start` only changes the colours, never the
// program. Shared with backend/paint (Node) and dist/paintai.js (browser).
import {Machine, BLACK, WHITE} from './piet.js'
import {makeProgram, checkText} from './namecode.js'

export const OP = {push: 1, pop: 2, add: 3, sub: 4, mul: 5, div: 6, mod: 7, not: 8, gt: 9, pointer: 10, switch: 11, dup: 12, roll: 13, readNumber: 14, readChar: 15, writeNumber: 16, writeChar: 17}
const {push: PUSH, pop: POP, add: ADD, sub: SUB, mul: MUL, div: DIV, mod: MOD, not: NOT, pointer: POINTER, dup: DUP, roll: ROLL, readNumber: READN, writeNumber: OUTN, writeChar: OUTC} = OP
export const MAX_SIDE = 64          // the studio opens pictures up to 64 x 64
export const LIMITS = Object.freeze({maxShares: 8, maxCountdown: 31, maxText: 16, maxConstant: 1e9, maxExprLength: 80})
const after = (c, op) => ((Math.floor(c / 3) + Math.floor(op / 3)) % 6) * 3 + (c % 3 + op % 3) % 3
const unafter = (c, op) => ((Math.floor(c / 3) - Math.floor(op / 3) + 6) % 6) * 3 + (c % 3 - op % 3 + 3) % 3

// ------------------------------------------------------------------ numbers

const gcd = (a, b) => b ? gcd(b, a % b) : a
const CAP = 12

/** Tokens that push k (a whole number >= 0): [block size, command on leaving]. */
export function pushTokens(k) {
  if (!Number.isSafeInteger(k) || k < 0) throw Error('Numbers must be whole and not negative.')
  if (k === 0) return [[1, PUSH], [1, NOT]]
  if (k <= CAP) return [[k, PUSH]]
  let best = null
  for (let a = 2; a <= CAP; a++) for (let b = a; b <= CAP; b++) {
    const r = k - a * b
    if (r < 0 || r > CAP) continue
    const cost = a + b + 1 + (r ? r + 1 : 0)
    if (!best || cost < best.cost) best = {a, b, r, cost}
  }
  if (best) return [[best.a, PUSH], [best.b, PUSH], [1, MUL], ...(best.r ? [[best.r, PUSH], [1, ADD]] : [])]
  const q = Math.floor(k / CAP), r = k % CAP
  return [...pushTokens(q), [CAP, PUSH], [1, MUL], ...(r ? [[r, PUSH], [1, ADD]] : [])]
}
const op = o => [[1, o]]
const roll = (depth, turns) => [...pushTokens(depth), ...pushTokens(turns), [1, ROLL]]
const NEWLINE = [...pushTokens(10), [1, OUTC]]

// Piet's floor division and modulo, in BigInt.
const fdiv = (a, b) => a / b - ((a < 0n) !== (b < 0n) && a % b !== 0n ? 1n : 0n)
const fmod = (a, b) => a - b * fdiv(a, b)

// ------------------------------------------------------------------ specs

const WORDS = {one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, fifty: 50, hundred: 100}
const wordNumber = w => w == null ? null : /^\d+$/.test(w) ? Number(w) : WORDS[w.toLowerCase()] ?? null

/** A share as a reduced fraction of the amount. */
const fraction = (num, den) => { const g = gcd(num, den); return {num: num / g, den: den / g} }
const pct = f => +(f.num / f.den * 100).toFixed(2)

/**
 * Checks and normalises a spec object:
 *   {kind: 'split', shares: [70, 30]}            percentages adding to 100
 *   {kind: 'split', ways: 3}                     equal parts
 *   {kind: 'text', text: 'gm'}
 *   {kind: 'countdown', from: 10}
 *   {kind: 'math', expr: 'x * 3 + 7'}            x is the input number
 * Returns {ok: true, spec} or {ok: false, error}.
 */
export function normalise(spec) {
  if (typeof spec === 'string') return parseSpec(spec)
  if (!spec || typeof spec !== 'object') return {ok: false, error: 'Describe the program in words, or pass {kind, ...}.'}
  const kind = String(spec.kind ?? '').toLowerCase()
  if (kind === 'split') {
    let parts
    if (spec.ways != null) {
      const n = Number(spec.ways)
      if (!Number.isInteger(n) || n < 2 || n > LIMITS.maxShares) return {ok: false, error: `Split between 2 and ${LIMITS.maxShares} ways.`}
      parts = Array.from({length: n}, () => fraction(1, n))
    } else {
      const shares = Array.isArray(spec.shares) ? spec.shares.map(Number) : []
      if (shares.length < 2 || shares.length > LIMITS.maxShares) return {ok: false, error: `Give 2 to ${LIMITS.maxShares} percentages, like 70/30.`}
      if (shares.some(s => !Number.isInteger(s) || s < 1 || s > 99)) return {ok: false, error: 'Each share must be a whole percentage from 1 to 99.'}
      const total = shares.reduce((a, b) => a + b, 0)
      if (total !== 100) return {ok: false, error: `The shares add up to ${total}%. They must add up to 100%.`}
      parts = shares.map(s => fraction(s, 100))
    }
    const label = parts.map(pct).map(p => Number.isInteger(p) ? p : p.toFixed(1)).join('/')
    return {ok: true, spec: {kind: 'split', parts, summary: `A ${label} split of the amount`,
      detail: `Reads an amount and writes ${parts.length} numbers in order. Every share is rounded down and the last one gets the rest, so they always add up to the amount.`,
      outputs: parts.length, input: '100'}}
  }
  if (kind === 'text') {
    const text = String(spec.text ?? '')
    const problem = checkText(text)
    if (problem) return {ok: false, error: problem}
    return {ok: true, spec: {kind: 'text', text, summary: `Prints “${text}”`, detail: 'Builds each character from pushes and a multiply, then writes it.', outputs: 0, input: ''}}
  }
  if (kind === 'countdown') {
    const from = Number(spec.from ?? 10)
    if (!Number.isInteger(from) || from < 1 || from > LIMITS.maxCountdown) return {ok: false, error: `Count down from 1 to ${LIMITS.maxCountdown} (a Solana program returns at most 32 numbers).`}
    return {ok: true, spec: {kind: 'countdown', from, summary: `Counts down from ${from} to 0`,
      detail: 'A real loop: the painting goes round a ring of colours once per number and leaves through the exit when it reaches zero.', outputs: from + 1, input: ''}}
  }
  if (kind === 'math') {
    const expr = String(spec.expr ?? '').trim()
    let ast
    try { ast = parseExpr(expr) } catch (e) { return {ok: false, error: e.message} }
    const usesX = countX(ast) > 0
    return {ok: true, spec: {kind: 'math', expr: show(ast), ast, summary: usesX ? `Works out ${show(ast)} for the number you give it` : `Works out ${show(ast)}`,
      detail: usesX ? 'Reads one number as x, then calculates on the stack and writes the result.' : 'Calculates on the stack and writes the result.', outputs: 1, input: usesX ? '7' : ''}}
  }
  return {ok: false, error: 'Unknown kind. Use split, text, countdown or math.'}
}

/** Reads a plain-English request. Deterministic, no model involved. */
export function parseSpec(input) {
  const raw = String(input ?? '').trim()
  if (!raw) return {ok: false, error: 'Tell the painter what the program should do.'}
  if (raw.length > 200) return {ok: false, error: 'Keep it under 200 characters.'}
  const s = raw.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
  // Quoted text, or print/say/write ...
  const quoted = s.match(/(?:print|say|says|write|show|display|spell|greet|hello)\b[^"']*["']([^"']+)["']/i) ?? s.match(/^["']([^"']+)["']$/)
  if (quoted) return normalise({kind: 'text', text: quoted[1]})
  const said = s.match(/^(?:paint\s+(?:me\s+)?(?:a\s+)?(?:program|picture|painting)?\s*(?:that|which|to)?\s*)?(?:print|prints|say|says|write|writes|show|shows|display|displays)\s+(.+?)\.?$/i)
  if (said && !/\d\s*[-+*/x×÷]\s*\d|\bx\b/.test(said[1])) return normalise({kind: 'text', text: said[1]})
  // Countdown.
  const count = s.match(/count\s*-?\s*down(?:\s+(?:from|starting at))?\s+(\d+|[a-z]+)/i)
  if (count && wordNumber(count[1]) != null) return normalise({kind: 'countdown', from: wordNumber(count[1])})
  if (/count\s*-?\s*down|lift\s*off|blast\s*off/i.test(s)) return normalise({kind: 'countdown', from: 10})
  // Split.
  const ratio = s.match(/\b\d{1,2}(?:\.\d+)?\s*%?(?:\s*(?:\/|:|,|\||-|\band\b|\s)\s*\d{1,2}(?:\.\d+)?\s*%?)+/)
  if (/split|share|between|wallets?|fee|royalt|pay|revenue|cut/i.test(s) || /\d\s*%?\s*\/\s*\d/.test(s)) {
    if (ratio) {
      const nums = ratio[0].match(/\d+(?:\.\d+)?/g).map(Number)
      if (nums.length >= 2 && nums.reduce((a, b) => a + b, 0) === 100) return normalise({kind: 'split', shares: nums})
      if (nums.length >= 2) return {ok: false, error: `Those shares add up to ${nums.reduce((a, b) => a + b, 0)}%. Make them add up to 100%.`}
    }
    const ways = s.match(/(\d+|two|three|four|five|six|seven|eight)\s*(?:ways|wallets|people|recipients|creators|artists|friends|parts)/i) ?? s.match(/(?:between|among)\s+(\d+|two|three|four|five|six|seven|eight)\b/i)
    if (ways && /even|equal|split|between|among/i.test(s)) return normalise({kind: 'split', ways: wordNumber(ways[1])})
    if (/half|50\s*\/\s*50|even|equal/i.test(s) || /two|2/.test(s)) return normalise({kind: 'split', shares: [50, 50]})
  }
  // Arithmetic.
  let e = s.replace(/^(?:paint\s+(?:me\s+)?(?:a\s+)?(?:program\s+)?(?:that\s+)?)?(?:what\s+is|what's|calculate|compute|work\s+out|solve)\s*/i, '').replace(/[?.!]+$/, '')
  const shortcuts = [[/^double(?:s)?(?:\s+(?:it|the\s+input|a\s+number|the\s+number|x))?$/i, 'x * 2'], [/^triple(?:s)?(?:\s+(?:it|the\s+input|a\s+number|the\s+number|x))?$/i, 'x * 3'],
    [/^square(?:s)?(?:\s+(?:it|the\s+input|a\s+number|the\s+number|x))?$/i, 'x * x'], [/^halve(?:s)?(?:\s+(?:it|the\s+input|a\s+number|the\s+number|x))?$|^half(?:\s+of)?\s+(?:it|the\s+input|a\s+number|x)$/i, 'x / 2'],
    [/^(?:add|plus)\s+(\d+)(?:\s+to\s+(?:it|the\s+input|a\s+number|x))?$/i, m => 'x + ' + m[1]]]
  for (const [re, out] of shortcuts) { const m = e.match(re); if (m) return normalise({kind: 'math', expr: typeof out === 'function' ? out(m) : out}) }
  e = e.replace(/\bthe\s+input\b|\binput\b|\ba\s+number\b|\bthe\s+number\b|\bn\b/gi, 'x')
    .replace(/\bplus\b|\band\b/gi, '+').replace(/\bminus\b/gi, '-').replace(/\btimes\b|\bmultiplied\s+by\b|×/gi, '*')
    .replace(/\bdivided\s+by\b|\bover\b|÷/gi, '/').replace(/\bmod(?:ulo)?\b|\bremainder\s+of\b/gi, '%')
  if (/^[\dx+\-*/%() \t]+$/i.test(e) && /\d|x/i.test(e) && /[+\-*/%]|^\s*x\s*$/i.test(e)) return normalise({kind: 'math', expr: e})
  return {ok: false, error: 'I can paint splits (“70/30 between two wallets”), text (“print gm”), countdowns (“count down from 10”) and sums (“x * 3 + 7”).'}
}

// ------------------------------------------------------------------ arithmetic

/** Parses + - * / % ( ) with whole numbers and x. Returns a tree. */
export function parseExpr(text) {
  const src = String(text).replace(/\s+/g, '')
  if (!src) throw Error('Write a sum, like x * 3 + 7.')
  if (src.length > LIMITS.maxExprLength) throw Error(`Keep the sum under ${LIMITS.maxExprLength} characters.`)
  let i = 0
  const peek = () => src[i]
  const expr = () => { let l = term(); while (peek() === '+' || peek() === '-') { const o = src[i++]; l = {op: o, l, r: term()} } return l }
  const term = () => { let l = factor(); while (peek() === '*' || peek() === '/' || peek() === '%') { const o = src[i++]; l = {op: o, l, r: factor()} } return l }
  const factor = () => {
    if (peek() === '(') { i++; const v = expr(); if (src[i++] !== ')') throw Error('A bracket is not closed.'); return v }
    if (/[xX]/.test(peek() ?? '')) { i++; return {x: true} }
    const m = src.slice(i).match(/^\d+/)
    if (!m) throw Error(peek() ? `I did not understand “${src.slice(i)}”.` : 'The sum ends too early.')
    i += m[0].length
    const n = Number(m[0])
    if (n > LIMITS.maxConstant) throw Error('Use numbers up to a billion.')
    return {n}
  }
  const tree = expr()
  if (i < src.length) throw Error(`I did not understand “${src.slice(i)}”.`)
  if (depth(tree) > 12) throw Error('That sum is nested too deeply.')
  return tree
}
const depth = t => t.op ? 1 + Math.max(depth(t.l), depth(t.r)) : 1
const countX = t => t.x ? 1 : t.op ? countX(t.l) + countX(t.r) : 0
const PREC = {'+': 1, '-': 1, '*': 2, '/': 2, '%': 2}
function show(t, parent = 0, right = false) {
  if (t.x) return 'x'
  if (!t.op) return String(t.n)
  const p = PREC[t.op], s = `${show(t.l, p)} ${t.op === '*' ? '×' : t.op === '/' ? '÷' : t.op} ${show(t.r, p, true)}`
  return p < parent || (right && p === parent) ? `(${s})` : s
}
/** Value with Piet semantics, or null where Piet would skip the step (divide by zero). */
export function evalExpr(t, x) {
  if (t.x) return x
  if (!t.op) return BigInt(t.n)
  const a = evalExpr(t.l, x), b = evalExpr(t.r, x)
  if (a === null || b === null) return null
  switch (t.op) {
    case '+': return a + b
    case '-': return a - b
    case '*': return a * b
    case '/': return b === 0n ? null : fdiv(a, b)
    case '%': return b === 0n ? null : fmod(a, b)
  }
}
const OPCODE = {'+': ADD, '-': SUB, '*': MUL, '/': DIV, '%': MOD}
function exprTokens(ast) {
  const usesX = countX(ast) > 0
  const out = usesX ? op(READN) : []
  // x stays at the bottom of the stack. Each use copies it up:
  // roll it to the top, duplicate, roll the copy back down.
  const walk = (t, d) => {
    if (t.x) {
      if (d === 0) out.push(...op(DUP))
      else out.push(...roll(d + 1, d), ...op(DUP), ...roll(d + 2, 1))
      return
    }
    if (!t.op) { out.push(...pushTokens(t.n)); return }
    walk(t.l, d); walk(t.r, d + 1); out.push(...op(OPCODE[t.op]))
  }
  walk(ast, 0)
  out.push(...op(OUTN))
  return out
}

// ------------------------------------------------------------------ split

function splitTokens(parts) {
  const share = f => [...op(DUP), ...(f.num === 1 ? [] : [...pushTokens(f.num), [1, MUL]]), ...pushTokens(f.den), [1, DIV]]
  const t = [...op(READN), ...op(DUP)]
  if (parts.length === 2) {
    // The logo's own shape: share, newline, amount - share.
    t.push(...share(parts[0]).slice(1), ...op(DUP), ...op(OUTN), ...NEWLINE, ...op(SUB), ...op(OUTN))
    return t
  }
  // Stack [rest, amount]: each share is cut from the full amount and taken off the rest.
  for (const f of parts.slice(0, -1)) {
    t.push(...share(f), ...op(DUP), ...op(OUTN), ...NEWLINE, ...roll(3, 2), ...roll(2, 1), ...op(SUB), ...roll(2, 1))
  }
  t.push(...op(POP), ...op(OUTN))
  return t
}
export function splitOutputs(parts, amount) {
  const n = BigInt(amount)
  const out = parts.slice(0, -1).map(f => n * BigInt(f.num) / BigInt(f.den))
  out.push(n - out.reduce((a, b) => a + b, 0n))
  return out
}

// ------------------------------------------------------------------ layouts

/**
 * Lays tokens out as a snake, like namecode.js: left to right, down, right to
 * left, separated by black rows. Returns {width, height, pixels} or null when
 * a block cannot fit at this width.
 */
export function snake(tokens, W, start = 13) {
  if (tokens.some(([size]) => size > W - 7)) return null
  const rows = []
  const at = y => rows[y] ??= Array(W).fill(BLACK)
  const set = (x, y, c) => { at(y)[x] = c }
  let colour = start, y = 0, dir = 1, x = 0
  for (const [size, cmd] of tokens) {
    for (;;) {
      if (dir > 0) {
        if (size <= W - x - 1) {
          for (let k = 0; k < size; k++) set(x + k, y, colour)
          x += size; colour = after(colour, cmd); break
        }
        for (let k = x; k < W; k++) set(k, y, colour)
        set(W - 1, y + 1, colour); colour = after(colour, PUSH)
        set(W - 1, y + 2, colour); colour = after(colour, POP)
        y += 2; dir = -1; x = W - 2
      } else {
        if (size <= x + 1 - 6) {
          for (let k = 0; k < size; k++) set(x - k, y, colour)
          x -= size; colour = after(colour, cmd); break
        }
        for (let k = 0; k < 3; k++) set(x - k, y, colour)
        colour = after(colour, PUSH); set(x - 3, y, colour)
        colour = after(colour, DUP); set(x - 4, y, colour)
        colour = after(colour, POINTER)
        for (let k = 0; k <= x - 5; k++) set(k, y, colour)
        set(0, y + 1, colour); colour = after(colour, POINTER)
        y += 2; dir = 1; x = 0
      }
    }
    if (rows.length > MAX_SIDE) return null
  }
  if (dir > 0) { set(x, y, colour); set(x, y + 1, colour); set(x - 1, y + 1, colour) }
  else { set(x, y, colour); set(x, y + 1, colour); set(x + 1, y + 1, colour) }
  at(y + 1)
  return {width: W, height: rows.length, pixels: Uint8Array.from(rows.flat())}
}

/**
 * A loop drawn as a ring of one-codel blocks (same design as
 * backend/scripts/make-loop-fixtures.mjs). body must start dup, not, pointer:
 * the ring is left through the exit when the top of the stack is 0.
 */
export function ring({init, body, exit, start = 0}) {
  const e = exit.length, a = init.length
  const rh = Math.max(6, e + 3)
  let rw = 7
  while (2 * rw + 2 * rh - 6 < body.length || 2 * rw + 2 * rh - 6 - body.length === 1) rw++
  const ops = [...body]
  let pad = 2 * rw + 2 * rh - 6 - ops.length
  if (pad % 2) { ops.push(PUSH, NOT, POP); pad -= 3 }
  for (; pad > 0; pad -= 2) ops.push(PUSH, POP)
  const width = a + rw, height = rh, pixels = new Uint8Array(width * height).fill(BLACK)
  const set = (x, y, c) => { pixels[y * width + x] = c }
  let c = start
  for (let i = 0; i < a; i++) { set(i, 0, c); c = after(c, init[i]) }
  const corner = c
  const path = []
  for (let x = a; x < a + rw; x++) path.push([x, 0])
  for (let y = 1; y < rh; y++) path.push([a + rw - 1, y])
  for (let x = a + rw - 2; x > a; x--) path.push([x, rh - 1])
  path.forEach(([x, y], i) => { set(x, y, c); if (i < path.length - 1) c = after(c, ops[i]) })
  set(a, rh - 1, WHITE)
  c = corner
  for (let y = 1, k = ops.length - 1; y <= rh - 2; y++, k--) { c = unafter(c, ops[k]); set(a, y, c) }
  const x = a + 3
  c = pixels[x]
  for (let y = 1; y < e; y++) { c = after(c, exit[y - 1]); set(x, y, c) }
  c = after(c, exit[e - 1])
  set(x, e, c); set(x + 1, e - 1, c); set(x + 1, e, c)
  return {width, height, pixels}
}
/** One-codel ops that leave n on the stack (n >= 1): binary, high bit first. */
export function buildNumber(n) {
  const bits = n.toString(2), ops = [PUSH]
  for (const b of bits.slice(1)) { ops.push(DUP, ADD); if (b === '1') ops.push(PUSH, ADD) }
  return ops
}

// ------------------------------------------------------------------ plans

/** What a spec should print for a given input: {output} or null when undefined. */
export function expected(spec, input) {
  if (spec.kind === 'split') return splitOutputs(spec.parts, input).join('\n')
  if (spec.kind === 'text') return spec.text
  if (spec.kind === 'countdown') return Array.from({length: spec.from + 1}, (_, i) => spec.from - i).join('\n')
  if (spec.kind === 'math') { const v = evalExpr(spec.ast, countX(spec.ast) ? BigInt(input) : 0n); return v === null ? null : String(v) }
}
/** Inputs every painting is proved on. */
export function proofInputs(spec) {
  if (spec.kind === 'split') return ['100', '1000', '12345', '7', '0', '1000000000']
  if (spec.kind === 'math' && countX(spec.ast)) return ['7', '0', '1', '12', '100', '12345']
  return ['']
}

// Squarest first (a long strip is hard to see), then smallest.
const ratio = p => Math.max(p.width, p.height) / Math.min(p.width, p.height)
const SQUARE = (a, b) => Math.round(ratio(a) * 2) - Math.round(ratio(b) * 2) || a.width * a.height - b.width * b.height
/** Candidate pictures for a spec, best first. */
function candidates(spec, start) {
  if (spec.kind === 'text') {
    const out = []
    for (const W of [24, 28, 32, 36, 40, 44]) { try { out.push(makeProgram(spec.text, W, start ?? 13)) } catch {} }
    return out.filter(p => p.width <= MAX_SIDE && p.height <= MAX_SIDE).map(p => ({...p, pixels: Uint8Array.from(p.pixels)})).sort(SQUARE)
  }
  if (spec.kind === 'countdown') {
    const nl = buildNumber(10)
    return [ring({init: buildNumber(spec.from), body: [DUP, NOT, POINTER, DUP, OUTN, ...nl, OUTC, PUSH, SUB], exit: [OUTN, PUSH, POP], start: start ?? 6})]
  }
  const tokens = spec.kind === 'split' ? splitTokens(spec.parts) : exprTokens(spec.ast)
  const out = []
  for (let W = 8; W <= MAX_SIDE; W++) { const p = snake(tokens, W, start ?? (spec.kind === 'split' ? 1 : 10)); if (p && p.height <= MAX_SIDE) out.push(p) }
  return out.sort(SQUARE)
}

/** Runs the picture in the reference interpreter. */
export function runPicture(image, input = '') {
  const m = new Machine(image, input).run()
  return {output: m.output, steps: m.steps, error: m.error || null}
}

/** Checks a picture against a spec on every proof input. */
export function prove(spec, image) {
  const runs = proofInputs(spec).map(input => {
    const want = expected(spec, input), r = runPicture(image, input)
    return {input, expected: want, output: r.output, steps: r.steps, error: r.error, match: want !== null && !r.error && r.output === want}
  }).filter(r => r.expected !== null)
  return {ok: runs.length > 0 && runs.every(r => r.match), interpreter: 'piet.js (reference)', runs}
}

/**
 * Paints a program. spec: a sentence or a spec object. start: optional colour
 * (0-17) to repaint the same program in other colours.
 * Returns {ok, spec, image, proof, tried} or {ok: false, error}.
 */
export function paint(request, {start} = {}) {
  const n = normalise(request)
  if (!n.ok) return n
  const spec = n.spec
  if (start != null && !(Number.isInteger(start) && start >= 0 && start < 18)) return {ok: false, error: 'start must be a colour index from 0 to 17.'}
  let tried = 0
  for (const image of candidates(spec, start)) {
    tried++
    const proof = prove(spec, image)
    if (proof.ok) return {ok: true, spec: publicSpec(spec), image, proof, tried}
  }
  return {ok: false, spec: publicSpec(spec), error: tried ? 'No painting passed the proof, so none is shown.' : 'This program is too big to paint at 64 × 64.', tried}
}
export const publicSpec = ({ast, ...s}) => ({...s, ...(s.parts ? {shares: s.parts.map(pct)} : {})})

/** Block-visit order while running: for drawing the painting stroke by stroke. */
export function strokeOrder(image, input = '') {
  const m = new Machine(image, input), seen = new Set(), order = []
  const visit = () => { const b = m.blocks[m.pos]; if (b && !seen.has(b)) { seen.add(b); order.push(b.cells.slice()) } }
  visit()
  while (m.step()) visit()
  visit()
  const covered = new Set(order.flat())
  const rest = []
  for (let i = 0; i < image.pixels.length; i++) if (!covered.has(i)) rest.push(i)
  return {order, rest}
}

// ------------------------------------------------------------------ agent prompts

export const AGENT_PROMPTS = Object.freeze([
  {title: 'Claude (Claude Code or Desktop with the Piet MCP server)',
    setup: 'claude mcp add piet -- node backend/mcp/server.mjs',
    prompt: 'Use the piet MCP server. Call paint_program with spec "a 70/30 split between two wallets". Show me the picture, then check the proof: every run must match. Then call compile_png on the returned png with my two recipient addresses to make the settlement program, and summarise what it pays. Do not sign or send anything.'},
  {title: 'ChatGPT (any client that speaks MCP, connected to the Piet server)',
    setup: 'Add an MCP server that runs: node backend/mcp/server.mjs',
    prompt: 'You have Piet tools. Paint a program that counts down from 10 with paint_program, then run_png it and tell me the output. If anything fails, call explain_failure with the png and the error and tell me which pixel to change.'},
  {title: 'Review before trusting it with money',
    setup: 'Same server; read-only.',
    prompt: 'Use the review_program prompt from the piet server on my picture. Then verify_program the address I give you against it. Tell me plainly: does the program match the picture, who can upgrade it, and where does each share go?'},
])
