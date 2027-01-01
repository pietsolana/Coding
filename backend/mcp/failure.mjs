// explain_failure: from a failed transaction (or just a picture and an input)
// to the colour block that caused it. The picture is replayed in the reference
// interpreter (dist/piet.js) one step at a time while the on-chain value model
// is checked (signed 128-bit values, at most 64 on the stack, written numbers
// in u64), so the first step that breaks a rule is the guilty block.
import {Machine, NAMES, decode} from '../../dist/piet.js'
import {compile, compileSettlement, evaluate, CompileError} from '../compiler/index.mjs'
import {b58decode} from '../compiler/base58.mjs'
import {explainText, summarise} from './explain.mjs'

const I128_MAX = (1n << 127n) - 1n, I128_MIN = -(1n << 127n), U64_MAX = (1n << 64n) - 1n
const RENT_EXEMPT_EMPTY = 890880n // lamports for a 0-byte account (the settlement vault)

// Compiler/vm fault names (machine.mjs) <-> program Fault enum names.
export const FAULT_NAMES = Object.freeze({
  overflow: 'Overflow', 'output-range': 'OutputOutOfRange', 'stack-limit': 'StackLimit', 'input-missing': 'InputMissing',
  'output-count': 'OutputCount', 'invalid-char': 'InvalidCharacter', 'step-limit': 'StepLimit', 'white-limit': 'WhitePathLimit',
  'not-conserved': 'NotConserved', 'input-range': 'InvalidInstructionLength',
})
// Faults that come from the transaction, not the painting.
const TRANSACTION_FAULTS = {
  AccountsNotAccepted: 'The calculate instruction was sent with accounts. Send it with none.',
  InvalidInstructionLength: 'The instruction data has the wrong length. The picture is fine; fix how the transaction encodes the amount.',
  InvalidAccounts: 'The accounts are missing or in the wrong order. The picture is fine.',
  InvalidVault: 'The vault account is not this program\'s vault. The picture is fine.',
  WrongRecipient: 'A recipient account differs from the address compiled into the program. Pass the recipients in output order.',
  NothingToDistribute: 'The vault holds nothing above its rent-exempt minimum. Fund it first.',
  UnknownInstruction: 'The first byte of the instruction data is not 0 (calculate) or 1 (distribute).',
}

function blockInfo(image, block, cell) {
  const w = image.width, xs = block.cells.map(c => c % w), ys = block.cells.map(c => Math.floor(c / w))
  return {colour: NAMES[image.pixels[block.cells[0]]].toLowerCase(), size: block.cells.length,
    box: {x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys)},
    codel: cell == null ? null : {x: cell % w, y: Math.floor(cell / w)}}
}

/**
 * Replays the picture with the on-chain rules. Returns every write and the
 * first broken rule: {event, writes, output, steps}.
 */
export function replay(image, input = '', {amount = null} = {}) {
  const m = new Machine(image, String(input))
  const writes = []
  let event = null
  const at = (pos, last) => ({...blockInfo(image, m.blocks[pos], last), step: m.steps})
  while (!m.done && !event) {
    const pos = m.pos, before = m.output.length, top = m.stack.slice(-3).map(String)
    const ok = m.step()
    const action = m.action
    if (m.error) {
      const fault = /whole number in Input|character in Input/.test(m.error) ? 'input-missing' : /Unicode/.test(m.error) ? 'invalid-char'
        : /10,000 step/.test(m.error) ? 'step-limit' : /White path/.test(m.error) ? 'white-limit' : /stack limit/.test(m.error) ? 'overflow' : null
      if (fault) event = {fault, action, stackBefore: top, ...at(pos, m.last), reason: m.error}
      break
    }
    if (action.startsWith('Write number')) {
      const v = BigInt(m.output.slice(before))
      writes.push({value: v.toString(), ...at(pos, m.last)})
      if (v < 0n || v > U64_MAX) { event = {fault: 'output-range', action, value: v.toString(), stackBefore: top, ...at(pos, m.last)}; break }
    }
    if (/^(Divide|Modulo) \(ignored\)/.test(action) && top.at(-1) === '0') event = {fault: 'division-by-zero-skipped', action, stackBefore: top, ...at(pos, m.last), note: 'Piet skips a division by zero, on chain too. This is a warning, not a failure.'}
    const big = m.stack.find(v => v > I128_MAX || v < I128_MIN)
    if (big !== undefined) { event = {fault: 'overflow', action, value: big.toString(), stackBefore: top, ...at(pos, m.last)}; break }
    if (m.stack.length > 64) { event = {fault: 'stack-limit', action, depth: m.stack.length, stackBefore: top, ...at(pos, m.last)}; break }
    if (event?.fault === 'division-by-zero-skipped') { const warn = event; event = null; writes.warnings = [...(writes.warnings ?? []), warn] }
    if (!ok) break
  }
  if (!event && amount !== null && writes.length) {
    const sum = writes.reduce((a, w) => a + BigInt(w.value), 0n)
    if (sum !== BigInt(amount)) {
      const last = writes.at(-1)
      event = {fault: 'not-conserved', action: 'Write number', amount: String(amount), sum: sum.toString(), ...last,
        reason: `The shares add up to ${sum}, not ${amount}. Settlement refuses any split that creates or loses lamports.`}
    }
  }
  return {event, writes, warnings: writes.warnings ?? [], output: m.output, steps: m.steps}
}

const advice = e => ({
  overflow: `The ${e.action} leaving this ${e.colour} block makes ${e.value ?? 'a value'}, beyond the signed 128-bit range the program checks. Use a smaller input, or repaint this block so the step is not a Multiply (or the Push before it is smaller).`,
  'output-range': `This block writes ${e.value}, but a program can only return whole numbers from 0 to 18446744073709551615. A Subtract earlier probably went below zero; check the order of the two values before it.`,
  'stack-limit': 'The program keeps more than 64 values on the stack here. Pop values you no longer need.',
  'input-missing': 'This Read asks for another input number that the transaction did not send.',
  'invalid-char': 'This block writes a character code outside Unicode.',
  'step-limit': 'The program ran 10,000 steps without ending. Check the loop exit near this block.',
  'white-limit': 'A white area sends the pointer round and round. Add a black wall or a colour.',
  'not-conserved': `The written numbers add up to ${e.sum}, not ${e.amount}. Make the last share "amount minus the others" (Subtract), as the logo does.`,
})[e.fault] ?? null

/** Reads the amount from a getTransaction result for a Piet calculator or settlement. */
export function amountFromTransaction(tx, program) {
  const msg = tx?.transaction?.message, keys = msg?.accountKeys ?? []
  const ix = (msg?.instructions ?? []).find(i => !program || keys[i.programIdIndex] === program) ?? msg?.instructions?.[0]
  if (!ix) return null
  let data
  try { data = Buffer.from(b58decode(ix.data ?? '')) } catch { return null }
  if (data.length && data.length % 8 === 0) return {words: Array.from({length: data.length / 8}, (_, i) => data.readBigUInt64LE(i * 8)), source: 'instruction data (calculator)'}
  if (data.length === 9 && data[0] === 0) return {words: [data.readBigUInt64LE(1)], source: 'instruction data (settlement calculate)'}
  if (data.length === 1 && data[0] === 1 && ix.accounts?.length) {
    const vault = ix.accounts[0], pre = BigInt(tx.meta?.preBalances?.[vault] ?? 0)
    return {words: [pre > RENT_EXEMPT_EMPTY ? pre - RENT_EXEMPT_EMPTY : 0n], source: 'vault balance above rent (settlement distribute)', settlement: true}
  }
  return null
}

/**
 * explain_failure core. png: Buffer. input: words as a string ("100" or "3 4").
 * err: explainText result (or null). Returns the decoded error and the guilty block.
 */
export function locateFailure(png, {input = '', recipients = null, decoded = null, settlement = false, pngImage} = {}) {
  const image = pngImage
  let compiled = null, compileError = null
  try { compiled = recipients ? compileSettlement(png, recipients) : compile(png) } catch (e) {
    if (!(e instanceof CompileError)) throw e
    compileError = {code: e.code, message: e.message, at: e.at ?? null}
  }
  const words = String(input).trim() ? String(input).trim().split(/\s+/).map(BigInt) : []
  const isSettlement = settlement || !!recipients || decoded?.customErrors?.some(c => c.settlement && !c.calculator)
  let evaluation = null
  if (compiled) {
    const r = evaluate(compiled.ir, compiled.ir.kind === 'machine' ? words : (words[0] ?? 0n))
    evaluation = r.ok ? {ok: true, numbers: r.numbers.map(String)} : {ok: false, fault: r.fault, faultName: FAULT_NAMES[r.fault] ?? r.fault}
  }
  const rep = replay(image, words.join(' '), {amount: isSettlement && words.length === 1 ? words[0] : null})
  // Which program fault names the transaction reported (any of the three programs).
  const reported = (decoded?.customErrors ?? []).flatMap(c => [c.calculator?.name, c.settlement?.name].filter(Boolean))
  const txOnly = reported.filter(n => TRANSACTION_FAULTS[n])
  const e = rep.event
  const guilty = e && e.fault !== 'division-by-zero-skipped' ? {
    fault: e.fault, faultName: FAULT_NAMES[e.fault] ?? e.fault, step: e.step, action: e.action,
    block: {colour: e.colour, size: e.size, box: e.box}, exitCodel: e.codel, stackBefore: e.stackBefore,
    ...(e.value ? {value: e.value} : {}), ...(e.sum ? {sum: e.sum, amount: e.amount} : {}), advice: advice(e),
  } : null
  const matchesReport = guilty ? reported.includes(guilty.faultName) || !reported.length : null
  const lines = []
  if (guilty) lines.push(`Guilty block: the ${guilty.block.colour} block of ${guilty.block.size} codel${guilty.block.size === 1 ? '' : 's'} at (${guilty.block.box.x0}, ${guilty.block.box.y0}), step ${guilty.step}: ${guilty.action}. ${guilty.advice ?? ''}`.trim())
  else if (txOnly.length) lines.push(...txOnly.map(n => `${n}: ${TRANSACTION_FAULTS[n]}`))
  else lines.push(`Replaying the picture with input ${words.join(' ') || '(none)'} breaks no rule${reported.length ? `, so ${reported.join(' / ')} came from the transaction, a different input or a different program` : ''}.`)
  if (guilty && reported.length && !matchesReport) lines.push(`Note: the transaction reported ${reported.join(' / ')}, but this replay found ${guilty.faultName}. Check the input and that this is the right picture.`)
  return {
    input: words.map(String), compiled: compiled ? {ok: true, kind: compiled.ir.kind === 'machine' ? 'state machine' : 'straight line', evaluation} : {ok: false, error: compileError},
    replay: {steps: rep.steps, output: rep.output, writes: rep.writes.map(w => ({value: w.value, block: {colour: w.colour, box: w.box}, step: w.step})), warnings: rep.warnings.map(w => ({action: w.action, block: {colour: w.colour, box: w.box}, note: w.note}))},
    reportedFaults: reported, transactionFaults: txOnly, guilty, matchesReport, summary: lines.join('\n'),
  }
}

export {explainText, summarise, decode}
