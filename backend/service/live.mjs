// GET /api/live: Piet's heartbeat. Proof numbers come from committed evidence
// (backend/verify/proof.mjs, read once per process); the wall and Daily Paint
// Pay figures are read from this server's own data on every request. The
// payout time is when the current UTC day closes; whether a payout then runs
// on a public network is up to the operator, and nothing here claims it does.
import {proofFile} from '../verify/bench.mjs'
import {dayOf, dayEnds} from '../rewards/rules.mjs'

let proof = null

/** wall: () => wall handler; config: () => rewards config; store: () => rewards store. */
export async function liveBody({wall, config, store, now = () => new Date()}) {
  proof ??= proofFile()
  const at = now(), day = dayOf(at), closes = dayEnds(day)
  let paintings = null, poolLamports = null, paintersToday = null
  try { paintings = (await wall()({method: 'GET', url: '/api/wall?limit=1', headers: {}}, async () => Buffer.alloc(0))).body?.total ?? null } catch {}
  try { poolLamports = String(config().dailyPoolLamports) } catch {}
  try { paintersToday = new Set(store().submissions().filter(s => s.day === day).map(s => s.wallet)).size } catch {}
  return {
    ok: true, source: 'backend', now: at.toISOString(), proof,
    wall: {paintings},
    dailyPay: {day, nextPayoutAt: closes.toISOString(), secondsToPayout: Math.max(0, Math.round((closes - at) / 1000)), poolLamports, paintersToday},
  }
}
