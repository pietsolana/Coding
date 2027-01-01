// MCP additions: paint_program, explain_failure, agent prompts and resources.
// Read-only like every other tool: nothing signs, sends or reads keys.
// tools.mjs passes in its own helpers so there is no import cycle.
import {readFileSync} from 'node:fs'
import {decode, NAMES} from '../../dist/piet.js'
import {paintProgram, AGENT_PROMPTS} from '../paint/index.mjs'
import {LIMITS as PAINT_LIMITS} from '../../dist/paintcore.js'
import {locateFailure, amountFromTransaction} from './failure.mjs'
import {explainText, summarise} from './explain.mjs'
import {ReadOnlyRpc} from './rpc.mjs'

export function paintTools({loadPng, decodeRgba, ToolError}) {
  async function paintProgramTool({spec, recipients, start}) {
    if (spec === undefined || spec === null || spec === '') throw new ToolError('spec is required: a sentence ("a 70/30 split between two wallets") or {kind, ...}.')
    if (typeof spec !== 'string' && (typeof spec !== 'object' || Array.isArray(spec))) throw new ToolError('spec must be a sentence or an object.')
    if (recipients !== undefined && (!Array.isArray(recipients) || !recipients.every(r => typeof r === 'string'))) throw new ToolError('recipients must be an array of addresses, one per share, in order.')
    const r = paintProgram(spec, {recipients, start})
    if (!r.png) throw new ToolError(r.error, {ok: false, spec: r.spec ?? null})
    return {
      ok: r.ok, spec: r.spec, width: r.width, height: r.height, sha256: r.sha256,
      png: r.png.toString('base64'), mimeType: 'image/png',
      proof: {
        interpreter: {ok: r.proof.interpreter.ok, by: r.proof.interpreter.interpreter, runs: r.proof.interpreter.runs.map(({input, expected, output, steps, match}) => ({input, expected, output, steps, match}))},
        compiler: r.proof.compiler, blocksVisited: r.proof.blocksVisited, candidatesTried: r.proof.candidatesTried,
      },
      next: r.spec.kind === 'split' && !recipients
        ? 'Pass recipients (one address per share, in order) to compile it as a settlement program, or call compile_png with the png and recipients.'
        : 'Open the PNG in Piet Studio (Import) to step through it, or call run_png / compile_png on it.',
      note: 'Painted and proved locally. Nothing was built, deployed, signed or sent.',
    }
  }

  async function explainFailureTool({png, input, amount, log, signature, rpc, recipients}) {
    const {bytes} = loadPng(png)
    let image
    try { image = decode(decodeRgba(bytes)) } catch (e) { throw new ToolError(e.message) }
    let decoded = null, tx = null, words = input ?? amount, source = words !== undefined ? 'given' : null, settlement = false
    if (log !== undefined && log !== null) decoded = explainText(log)
    else if (signature !== undefined) {
      if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new ToolError('signature must be a base58 transaction signature.')
      let client
      try { client = new ReadOnlyRpc(rpc) } catch (e) { throw new ToolError(e.message) }
      try { tx = await client.call('getTransaction', [signature, {encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0}]) } catch (e) { throw new ToolError(e.message) }
      if (!tx) throw new ToolError('The RPC has no record of this transaction (wrong cluster, too old for this node, or not confirmed).')
      decoded = explainText(JSON.stringify(tx.meta?.err ?? null) + '\n' + (tx.meta?.logMessages ?? []).join('\n'))
      if (words === undefined) {
        const a = amountFromTransaction(tx, decoded.failingPrograms[0])
        if (a) { words = a.words.map(String).join(' '); source = a.source; settlement = !!a.settlement }
      }
    }
    if (words !== undefined && words !== null && !/^\s*\d{1,20}(\s+\d{1,20})*\s*$/.test(String(words))) throw new ToolError('input must be whole numbers (u64), separated by spaces.')
    const r = locateFailure(bytes, {input: words ?? '', recipients: recipients ?? null, decoded, settlement, pngImage: image})
    return {
      ...(signature ? {signature, found: true, slot: tx.slot, succeeded: tx.meta?.err === null} : {}),
      ...(decoded ? {error: {...decoded, text: summarise(decoded)}} : {}),
      inputSource: source ?? 'none (pass input to replay with a specific amount)', ...r,
    }
  }

  const pngProp = {type: 'string', description: 'The picture: base64 PNG bytes (a data:image/png;base64, prefix is fine) or a path to a .png file.'}
  return [
    {name: 'paint_program', title: 'Paint a Piet program',
      description: 'Paints a working Piet picture from a plain request and proves it before returning it: the picture is run in the reference interpreter (dist/piet.js) on several inputs and must print exactly what was asked, and the Solana compiler must compile the PNG and agree. ' +
        `Understands: fee splits (2-${PAINT_LIMITS.maxShares} shares in percent, e.g. "70/30 between two wallets", "split 50/30/20", "split evenly between 3"), text ("print gm", up to ${PAINT_LIMITS.maxText} characters), countdowns ("count down from 10", a real loop) and sums ("x * 3 + 7", x is the input). ` +
        'Returns the PNG as base64 and the proof. With recipients, a split is also compiled as a settlement program. Never builds, deploys, signs or sends.',
      inputSchema: {type: 'object', properties: {
        spec: {type: ['string', 'object'], description: 'A sentence, or {kind: "split", shares: [70, 30]} | {kind: "split", ways: 3} | {kind: "text", text} | {kind: "countdown", from} | {kind: "math", expr}.'},
        recipients: {type: 'array', items: {type: 'string'}, description: 'Optional, splits only: one Solana address per share, in output order.'},
        start: {type: 'integer', minimum: 0, maximum: 17, description: 'Optional starting colour (0-17). Repaints the same program in other colours.'}},
      required: ['spec'], additionalProperties: false},
      annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false}, run: paintProgramTool},
    {name: 'explain_failure', title: 'Find the pixel behind a failed transaction',
      description: 'Maps a failure to the colour block that caused it. Decodes the error (log text, or signature + rpc fetched read-only), reads the amount from the transaction when it can, then replays the picture with the on-chain rules (128-bit checked values, 64-value stack, u64 outputs, shares that must add up) and names the first block that breaks one: its colour, size, position, the step and what to repaint. ' +
        'Faults that come from the transaction (wrong accounts, wrong data length, empty vault) are reported as such. Works without any error too: pass png and input to ask "would this fail?".',
      inputSchema: {type: 'object', properties: {png: pngProp,
        input: {type: ['string', 'integer'], description: 'The amount (or input words separated by spaces) the transaction used.'},
        amount: {type: ['string', 'integer'], description: 'Same as input.'},
        log: {type: ['string', 'object'], description: 'Error message, err JSON or program logs.'},
        signature: {type: 'string', description: 'Failed transaction signature to fetch read-only (with rpc).'},
        rpc: {type: 'string', description: 'RPC URL or cluster name, with signature.'},
        recipients: {type: 'array', items: {type: 'string'}, description: 'For a settlement program: its recipients, in output order.'}},
      required: ['png'], additionalProperties: false},
      annotations: {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true}, run: explainFailureTool},
  ]
}

export const PAINT_PROMPTS = [
  {name: 'write_program', title: 'Write a Piet program',
    description: 'Paint a program from a description, prove it, and hand back the PNG with a plain explanation.',
    arguments: [{name: 'request', description: 'What the program should do, e.g. "a 70/30 split between two wallets"', required: true},
      {name: 'recipients', description: 'Optional comma-separated addresses for a split, in output order', required: false}],
    render: a => `Call paint_program with spec ${JSON.stringify(a.request)}${a.recipients ? ` and recipients ${JSON.stringify(String(a.recipients).split(',').map(s => s.trim()).filter(Boolean))}` : ''}. ` +
      'Check proof.interpreter.ok and proof.compiler.ok are both true; if not, say so and stop. Show the picture (the png field is base64 PNG), list each proof run as input -> output, and explain in two sentences how the colours make the calculation. ' +
      'For a split, say which share goes first and that the last share takes the rounding dust. Do not deploy, sign or send anything; tell the user that deploying is done with their own wallet.'},
  {name: 'verify_deployment', title: 'Verify a deployed Piet program',
    description: 'Check a program address against its picture before trusting it with money.',
    arguments: [{name: 'address', description: 'Program address', required: true}, {name: 'rpc', description: 'RPC URL or cluster name', required: true},
      {name: 'png', description: 'Path to the source .png', required: true}, {name: 'recipients', description: 'Comma-separated recipients for a settlement program', required: false}],
    render: a => `Call verify_program with address ${a.address}, rpc ${a.rpc}, png ${a.png}${a.recipients ? ` and recipients ${JSON.stringify(String(a.recipients).split(',').map(s => s.trim()))}` : ''}. ` +
      'Then report, in this order: 1) match or mismatch with a fresh pinned build (say "unavailable" honestly if the toolchain is missing, never guess); 2) permanent, or who can upgrade it; 3) the rule it runs (the actions list) and, for a settlement, where each output goes. ' +
      'End with one line: "Safe to use as described", "Matches but can be changed by <authority>", or "Do not use: <reason>". Do not sign or send anything.'},
  {name: 'review_program', title: 'Review a Piet program',
    description: 'A careful review of what a picture does with money: outputs, rounding, edge amounts and failure points.',
    arguments: [{name: 'png', description: 'Path to the .png', required: true}],
    render: a => `Review the Piet picture at ${a.png}. Call inspect_png, then compile_png. Run run_png with inputs 0, 1, 7, 100 and 18446744073709551615, and call explain_failure with each input that fails. ` +
      'Report: what each output is; whether the outputs always add up to the input (required for a settlement); rounding (who gets the dust); the largest safe input; and every guilty block explain_failure finds, by colour and position. Finish with a verdict and the smallest pixel change that fixes any problem.'},
]

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
export const RESOURCES = [
  {uri: 'piet://guide/language', name: 'language', title: 'Piet in one page', mimeType: 'text/markdown',
    description: 'How colours become instructions: hue and lightness steps, block sizes as numbers, the 18 commands.',
    text: () => ['# Piet in one page', '', 'A Piet program is a PNG. One pixel is one codel. Same-coloured touching codels form a block; the size of a block is a number.',
      'Moving from one block to the next runs a command chosen by how far the hue and lightness changed:', '',
      '| hue steps \\ lightness steps | 0 | 1 | 2 |', '|---|---|---|---|',
      '| 0 | — | Push | Pop |', '| 1 | Add | Subtract | Multiply |', '| 2 | Divide | Modulo | Not |', '| 3 | Greater | Pointer | Switch |', '| 4 | Duplicate | Roll | Read number |', '| 5 | Read character | Write number | Write character |', '',
      'Black is a wall. White is a free slide. The Piet logo with input 100 prints 20 then 80: its 5-codel block is the divisor.',
      'Colours: ' + NAMES.join(', ') + '.'].join('\n')},
  {uri: 'piet://guide/solana', name: 'solana', title: 'From picture to Solana program', mimeType: 'text/markdown',
    description: 'What the compiler accepts, the two program kinds and the read-only rules of this server.',
    text: () => read('./README.md')},
  {uri: 'piet://prompts/agents', name: 'agent-prompts', title: 'Ready-to-paste agent prompts', mimeType: 'text/markdown',
    description: 'Prompts for Claude, ChatGPT and other MCP clients that use these tools.',
    text: () => AGENT_PROMPTS.map(p => `## ${p.title}\n\nSetup: \`${p.setup}\`\n\n> ${p.prompt}\n`).join('\n')},
  {uri: 'piet://examples/logo', name: 'logo', title: 'The Piet logo (fee splitter)', mimeType: 'image/png',
    description: 'dist/art/piet.png: input 100 prints 20 then 80.', blob: () => readFileSync(new URL('../../dist/art/piet.png', import.meta.url)).toString('base64')},
]
