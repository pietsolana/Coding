// Append-only file store for Daily Paint Pay. One process writes it (the
// service for submissions, the payout command for payouts). Each line of a
// .jsonl file is one record; nothing is rewritten in place.
//   submissions.jsonl  {day, wallet, programKey, pngSha256, pixelsSha256, at}
//   payouts.jsonl      {day, wallet, lamports, signature, state: sent|confirmed|failed, at}
//   pictures/<sha>.png the submitted PNG, served on the public wall
import {mkdirSync, appendFileSync, readFileSync, writeFileSync, existsSync} from 'node:fs'
import {join} from 'node:path'

// A crash mid-append can leave a half-written last line: skip it (it was never acted on) rather than stop.
const readLines = path => {
  if (!existsSync(path)) return []
  const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
  return lines.flatMap((l, i) => { try { return [JSON.parse(l)] } catch (e) { if (i === lines.length - 1) { console.error(`Skipping a half-written last line in ${path}`); return [] } throw e } })
}

export function openStore(dir) {
  mkdirSync(join(dir, 'pictures'), {recursive: true})
  const subsPath = join(dir, 'submissions.jsonl'), payPath = join(dir, 'payouts.jsonl')
  return {
    dir,
    submissions: () => readLines(subsPath),
    payouts: () => readLines(payPath),
    addSubmission(rec) { appendFileSync(subsPath, JSON.stringify(rec) + '\n') },
    addPayout(rec) { appendFileSync(payPath, JSON.stringify(rec) + '\n') },
    savePicture(sha, png) { const p = join(dir, 'pictures', sha + '.png'); if (!existsSync(p)) writeFileSync(p, png) },
    picture(sha) { const p = join(dir, 'pictures', sha + '.png'); return /^[0-9a-f]{64}$/.test(sha) && existsSync(p) ? readFileSync(p) : null },
  }
}

/** Latest state per (day, wallet) payout, from the append-only log. */
export function payoutState(store) {
  const m = new Map()
  for (const p of store.payouts()) m.set(p.day + ' ' + p.wallet, p)
  return m
}
