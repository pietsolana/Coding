#!/usr/bin/env node
// Piet studio with the compiler service. Serves dist/ exactly like
// tools/serve.mjs and adds a small API. It holds no keys and never signs.
//   node backend/service/server.mjs [port]      (default 4174, 127.0.0.1 only)
//
//   GET  /api/health                 capabilities
//   POST /api/compile   body: PNG    manifest, readable instructions, generated Rust
//   POST /api/build     body: PNG    + sBPF executable digest (pinned toolchain)
//                       or JSON {png (base64), recipients?}: calculator, or a
//                       settlement program paying those addresses; the reply
//                       includes the executable (base64) for the user's wallet to deploy
//   POST /api/verify    JSON {png (base64), program, cluster, recipients?}
//                                    rebuild and compare with the deployed program
//   /api/rewards/...                 Daily Paint Pay (backend/rewards/api.mjs): submissions
//                                    and the public paid list. Payouts run separately.
//   /api/wall                        the public wall of paintings (backend/wall/wall.mjs)
//   GET  /api/index[/:id]            Piet Index: deployed programs, rebuilt from their PNG, with badges (backend/index)
//   GET  /api/live                   heartbeat: proof numbers, wall count, next Daily pay (backend/service/live.mjs)
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {serve} from '../../tools/serve.mjs'
import {compile, compileSettlement, COMPILER, CompileError} from '../compiler/index.mjs'
import {buildCrate} from '../scripts/build.mjs'
import {verify} from '../deploy/piet-deploy.mjs'
import {Rpc} from '../verify/solana.mjs'
import {loadConfig} from '../rewards/config.mjs'
import {openStore} from '../rewards/store.mjs'
import {rewardsApi} from '../rewards/api.mjs'
import {wallApi} from '../wall/wall.mjs'
import {liveBody} from './live.mjs'
import {indexRoute} from '../index/api.mjs'

let rewards = null
/** Daily Paint Pay routes; settings from PIET_REWARDS_CONFIG. Tests may install their own. */
export function useRewards(handle) { rewards = handle }
let sharedStore = null
const dataStore = () => sharedStore ??= openStore(loadConfig().dataDir)
function rewardsHandler() {
  if (!rewards) { const config = loadConfig(); rewards = rewardsApi({config, store: dataStore(), rpc: new Rpc(config.rpc)}) }
  return rewards
}
let wall = null
/** The public wall; it shares Daily pay's data folder and picture store. Tests may install their own. */
export function useWall(handle) { wall = handle }
const wallHandler = () => wall ??= wallApi({store: dataStore()})

export const LIMITS = Object.freeze({pngBytes: 1 << 20, jsonBytes: 2 << 20, busyQueue: 2, buildMs: 180000, verifyMs: 240000})
// Fixed list: the service never contacts an address supplied by a caller.
export const CLUSTERS = Object.freeze({
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
  local: 'http://127.0.0.1:18899',
})
const toolchain = Object.fromEntries(readFileSync(new URL('../toolchain.env', import.meta.url), 'utf8').split('\n').filter(l => /^[A-Z_]+=/.test(l)).map(l => l.trim().split('=')))
const sha = b => createHash('sha256').update(b).digest('hex')
const json = v => JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x)

let running = 0
async function exclusive(fn) {
  if (running >= LIMITS.busyQueue) { const e = new Error('The build service is busy. Try again shortly.'); e.status = 503; throw e }
  running++
  try { return await fn() } finally { running-- }
}

function readBody(req, max) {
  return new Promise((ok, fail) => {
    const chunks = []
    let size = 0, tooBig = false
    req.on('data', c => {
      size += c.length
      if (tooBig) return // drain the rest so the 413 reply reaches the client
      if (size > max) { tooBig = true; chunks.length = 0; const e = new Error(`Request is larger than ${max} bytes.`); e.status = 413; fail(e) }
      else chunks.push(c)
    })
    req.on('end', () => { if (!tooBig) ok(Buffer.concat(chunks)) })
    req.on('error', fail)
  })
}

function withTimeout(p, ms, what) {
  let timer
  const limit = new Promise((_, fail) => { timer = setTimeout(() => { const e = new Error(`${what} took longer than ${ms / 1000} s.`); e.status = 504; fail(e) }, ms) })
  return Promise.race([p, limit]).finally(() => clearTimeout(timer))
}

export async function api(req) {
  const path = req.url.split('?')[0]
  if (path === '/api/health' && req.method === 'GET')
    return {status: 200, body: {ok: true, compiler: COMPILER, toolchain, clusters: Object.keys(CLUSTERS), signing: false, rewards: true, wall: true, note: 'This service compiles, builds and verifies. It never holds keys or signs.'}}
  if (path.startsWith('/api/rewards/')) return rewardsHandler()(req, () => readBody(req, LIMITS.jsonBytes))
  if (path === '/api/wall') return wallHandler()(req, () => readBody(req, LIMITS.jsonBytes))
  if (path === '/api/index' || path.startsWith('/api/index/')) return indexRoute(path, req.method)
  if (path === '/api/live' && req.method === 'GET') return {status: 200, body: await liveBody({wall: wallHandler, config: loadConfig, store: dataStore})}
  if (req.method !== 'POST') return {status: 405, body: {error: 'Use POST.'}}
  if (path === '/api/compile' || path === '/api/build') {
    const asJson = /json/.test(req.headers['content-type'] ?? '')
    let png = await readBody(req, asJson ? LIMITS.jsonBytes : LIMITS.pngBytes), recipients = null
    if (asJson) {
      const input = JSON.parse(png.toString('utf8'))
      png = Buffer.from(String(input.png ?? ''), 'base64')
      if (!png.length || png.length > LIMITS.pngBytes) return {status: 400, body: {error: 'Attach the PNG.'}}
      if (input.recipients != null) {
        if (!Array.isArray(input.recipients) || !input.recipients.length) return {status: 400, body: {error: 'Give one recipient address per printed number.'}}
        recipients = input.recipients.map(String)
      }
    }
    const result = recipients ? compileSettlement(png, recipients) : compile(png)
    const body = {kind: recipients ? 'settlement' : 'calculator', manifest: result.manifest, instructions: result.listing, generatedRs: result.crate['src/generated.rs']}
    if (path === '/api/build') {
      const {so, buildInfo} = await exclusive(() => buildCrate(result.crate, {timeoutMs: LIMITS.buildMs}))
      Object.assign(body, {executableSha256: sha(so), executableBytes: so.length, buildInfo})
      if (asJson) body.executable = so.toString('base64')
    }
    return {status: 200, body}
  }
  if (path === '/api/verify') {
    const input = JSON.parse((await readBody(req, LIMITS.jsonBytes)).toString('utf8'))
    if (!Object.hasOwn(CLUSTERS, input.cluster)) return {status: 400, body: {error: 'Choose mainnet-beta, devnet or local.'}}
    if (typeof input.program !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input.program)) return {status: 400, body: {error: 'Enter a Solana program address.'}}
    const png = Buffer.from(String(input.png ?? ''), 'base64')
    if (!png.length || png.length > LIMITS.pngBytes) return {status: 400, body: {error: 'Attach the original PNG.'}}
    const recipients = Array.isArray(input.recipients) && input.recipients.length ? input.recipients.map(String) : null
    if (recipients) compileSettlement(png, recipients) // validate before any network call
    else compile(png)
    let result
    try {
      result = await exclusive(() => withTimeout(verify(new Rpc(CLUSTERS[input.cluster]), input.program, png, recipients), LIMITS.verifyMs, 'Verification'))
    } catch (e) {
      // No evidence could be read: report it as unavailable, never as a match or mismatch.
      if (e.status === 503) throw e
      return {status: 200, body: {network: input.cluster, program: input.program, status: 'unavailable', reason: `Could not read ${input.cluster}: ${e.cause?.code ?? e.message}.`}}
    }
    if (result.network !== input.cluster && !(input.cluster === 'local' && result.network === 'local'))
      return {status: 200, body: {...result, status: 'unavailable', reason: `The RPC answered as ${result.network}, not ${input.cluster}.`}}
    return {status: 200, body: result}
  }
  return {status: 404, body: {error: 'Not found'}}
}

const ORIGINS = (process.env.PIET_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)
export function handler(req, res) {
  if (!req.url.startsWith('/api/')) return serve(req, res)
  const origin = req.headers.origin
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin); res.setHeader('vary', 'origin')
    res.setHeader('access-control-allow-headers', 'content-type'); res.setHeader('access-control-allow-methods', 'GET, POST')
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  }
  api(req).then(r => {
    if (r.raw) { res.writeHead(r.status, {'content-type': r.type, 'cache-control': r.cache ?? 'public, max-age=86400, immutable', 'x-content-type-options': 'nosniff', ...r.headers}); return res.end(r.raw) }
    res.writeHead(r.status, {'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff'})
    res.end(json(r.body))
  }).catch(e => {
    const status = e instanceof CompileError ? 422 : e instanceof SyntaxError ? 400 : e.status ?? 500
    const body = e instanceof CompileError ? {error: e.message, code: e.code, at: e.at} : {error: status === 500 ? 'Internal error: ' + e.message : e.message}
    if (!res.headersSent) res.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'})
    res.end(json(body))
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] ?? 4174)
  const host = process.env.PIET_HOST ?? '127.0.0.1'
  createServer(handler).listen(port, host, () => console.log(`Piet studio with compiler service: http://${host}:${port}/`))
}
