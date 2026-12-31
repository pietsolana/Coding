// The wall: a public, append-only list of paintings people chose to hang.
// Mounted by backend/service/server.mjs. No wallet, no key, no money.
//
//   GET  /api/wall?limit=48              newest first: {items, total}
//   GET  /api/wall?since=<iso time>      only items hung after that time
//   POST /api/wall   JSON {png (base64), from: "name" | "studio"}
//                                        runs the picture with the reference
//                                        interpreter and hangs it. The same
//                                        pixels are only hung once.
//
// Pictures go into the Daily pay picture store, so both are served from
// /api/rewards/picture/<sha256>.png. Daily pay submissions appear on the wall
// too, marked as such.
//
// Moderation: the owner hides a painting by adding its sha256 to
// <dataDir>/wall-hidden.txt (one per line). Optional words to refuse in a
// painting's output go in <dataDir>/wall-blocked.txt (one per line). Both
// are re-read on every request, so no restart is needed.
import {appendFileSync, existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {readPietPng, canonicalPixels, sha256} from '../compiler/png.mjs'
import {Machine} from '../../dist/piet.js'

export const WALL_LIMITS = Object.freeze({
  pngBytes: 64 << 10, side: 64, outputChars: 80, perAddressPerHour: 12, perDay: 500, page: 96,
})
const FROM = new Set(['name', 'studio'])
const fail = (status, error) => ({status, body: {error}})

const readJsonl = path => {
  if (!existsSync(path)) return []
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  return lines.flatMap((l, i) => { try { return [JSON.parse(l)] } catch (e) { if (i === lines.length - 1) return []; throw e } })
}
const readList = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').map(s => s.trim().toLowerCase()).filter(s => s && !s.startsWith('#')) : []

/** Runs a picture with the site's interpreter and describes what it did. */
export function runPicture(image) {
  const m = new Machine({width: image.width, height: image.height, pixels: [...image.pixels]}).run()
  const finished = !m.error
  return {
    output: m.output.slice(0, WALL_LIMITS.outputChars), steps: m.steps,
    ending: finished ? 'stopped' : /step limit/.test(m.error) ? 'never stops' : /Input/.test(m.error) ? 'needs input' : 'error',
  }
}

export function wallApi({store, now = () => new Date()}) {
  const path = join(store.dir, 'wall.jsonl')
  const hiddenPath = join(store.dir, 'wall-hidden.txt'), blockedPath = join(store.dir, 'wall-blocked.txt')
  const recent = new Map()                                   // address → [times], for the hourly limit

  function items() {
    const hidden = new Set(readList(hiddenPath))
    const wall = readJsonl(path).map(r => ({...r, kind: r.from}))
    const daily = store.submissions().map(s => ({sha: s.pngSha256, at: s.at, kind: 'daily', wallet: s.wallet.slice(0, 4) + '…' + s.wallet.slice(-4)}))
    const seen = new Set()
    return [...wall, ...daily]
      .filter(r => r.sha && !hidden.has(r.sha) && !seen.has(r.sha) && seen.add(r.sha))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
  }

  function list(query) {
    const all = items()
    const since = query.get('since')
    const limit = Math.max(1, Math.min(WALL_LIMITS.page, Number(query.get('limit')) || 48))
    const chosen = since ? all.filter(r => String(r.at) > since) : all
    return {status: 200, body: {total: all.length, items: chosen.slice(0, limit).map(({sha, at, kind, width, height, output, steps, ending, wallet}) =>
      ({sha, at, kind, width, height, output, steps, ending, wallet, png: `/api/rewards/picture/${sha}.png`}))}}
  }

  function hang(input, address) {
    const from = String(input.from ?? '')
    if (!FROM.has(from)) return fail(400, 'Say where the painting comes from.')
    const png = Buffer.from(String(input.png ?? ''), 'base64')
    if (!png.length || png.length > WALL_LIMITS.pngBytes) return fail(400, 'Attach a PNG of up to 64 KB.')
    const image = readPietPng(png)
    if (image.width > WALL_LIMITS.side || image.height > WALL_LIMITS.side) return fail(400, 'The wall takes paintings up to 64 × 64.')
    const sha = sha256(png), pixels = sha256(canonicalPixels(image))
    const all = readJsonl(path)
    const same = all.find(r => r.pixels === pixels)
    if (same) return {status: 200, body: {sha: same.sha, already: true}}

    const at = now(), hour = at.getTime() - 3600000, day = at.toISOString().slice(0, 10)
    const mine = (recent.get(address) ?? []).filter(t => t > hour)
    if (mine.length >= WALL_LIMITS.perAddressPerHour) return fail(429, 'That is a lot of paintings for one hour. Try again later.')
    if (all.filter(r => String(r.at).startsWith(day)).length >= WALL_LIMITS.perDay) return fail(429, 'The wall is full for today. Try again tomorrow.')

    const run = runPicture(image)
    const said = run.output.toLowerCase()
    if (readList(blockedPath).some(w => said.includes(w))) return fail(422, 'The wall cannot take this painting.')

    store.savePicture(sha, png)
    const rec = {sha, pixels, from, width: image.width, height: image.height, ...run, at: at.toISOString()}
    appendFileSync(path, JSON.stringify(rec) + '\n')
    recent.set(address, [...mine, at.getTime()])
    return {status: 201, body: {sha, already: false}}
  }

  return async (req, readBody) => {
    const url = new URL(req.url, 'http://wall')
    if (url.pathname !== '/api/wall') return fail(404, 'Not found')
    if (req.method === 'GET') return list(url.searchParams)
    if (req.method === 'POST') {
      const address = (process.env.PIET_TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket?.remoteAddress || 'unknown'
      return hang(JSON.parse((await readBody()).toString('utf8')), address)
    }
    return fail(405, 'Use GET or POST.')
  }
}
