// Service routes for the Piet Index (read-only).
//   GET /api/index        every watched program with its badge (cached briefly)
//   GET /api/index/:id    one program, scanned fresh
import {scanAll, loadConfig, loadEntries} from './scan.mjs'

const CACHE_MS = 60000
let cache = null, pending = null
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

/** Drops the cached scan (tests, or after a new deployment record). */
export function resetIndexCache() { cache = null; pending = null }

export async function indexRoute(path, method) {
  if (method !== 'GET') return {status: 405, body: {error: 'Use GET.'}}
  if (path === '/api/index') {
    if (cache && Date.now() - cache.at < CACHE_MS) return {status: 200, body: cache.body}
    pending ??= scanAll().then(body => { cache = {at: Date.now(), body}; return body }).finally(() => { pending = null })
    return {status: 200, body: await pending}
  }
  const id = decodeURIComponent(path.slice('/api/index/'.length))
  if (!ADDRESS.test(id)) return {status: 400, body: {error: 'Give a Solana program address.'}}
  const config = loadConfig()
  const entries = loadEntries(config).filter(e => e.programId === id)
  if (!entries.length) return {status: 404, body: {error: 'This program is not in the Piet Index.', programId: id}}
  const r = await scanAll({config, entries})
  const found = Object.values(r.networks).flatMap(n => n.entries.map(e => ({...e, networkLabel: n.label})))
  return {status: 200, body: {checkedAt: r.checkedAt, readOnly: true, programId: id, entries: found}}
}
