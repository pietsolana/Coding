// Daily Paint Pay HTTP routes, mounted by backend/service/server.mjs.
// This side never holds a key or signs: payouts run separately (payout.mjs).
//
//   GET  /api/rewards/today                 today's pool, painter count, token rule
//   POST /api/rewards/submit   JSON {wallet, png (base64), signature}
//                                           the wallet signs submitMessage() for today
//   GET  /api/rewards/paid                  confirmed payouts, newest first, and totals
//   GET  /api/rewards/wallet/<address>      that wallet's day status and earnings
//   GET  /api/rewards/picture/<sha256>.png  a submitted painting
//   POST /api/rewards/check    JSON {png (base64)}
//                                           does it compile, and is its program new? No wallet, stores nothing
//   GET  /api/rewards/card/<sha256>         a submitted painting's share card: day, sample output, payout
//   GET  /api/rewards/card/<sha256>.svg     the same as a 1200 × 630 share image
import {compile, evaluate, renderText, CompileError} from '../compiler/index.mjs'
import {readPietPng} from '../compiler/png.mjs'
import {cardSvg} from './card.mjs'
import {dayOf, dayEnds, isAddress, programKey, submitMessage, verifyWalletSignature, split, sha256} from './rules.mjs'
import {payoutState} from './store.mjs'
import {tokenGate} from './token.mjs'

const fail = (status, error, extra = {}) => ({status, body: {error, ...extra}})
export const SAMPLE_AMOUNT = 100n

/** Small insertion-ordered cache: the oldest entry goes first once it is full. */
function memo(limit) {
  const m = new Map()
  return {get: k => m.get(k), set(k, v) { m.set(k, v); if (m.size > limit) m.delete(m.keys().next().value); return v }}
}

export function rewardsApi({config, store, rpc, now = () => new Date()}) {
  const tokenInfo = () => ({configured: !!config.tokenMint, mint: config.tokenMint, minHoldBps: config.minHoldBps, minHoldPercent: config.minHoldBps / 100})

  function today() {
    const at = now(), day = dayOf(at), yday = dayOf(new Date(Date.parse(day + 'T00:00:00Z') - 86400000))
    const subs = store.submissions()
    const painters = new Set(subs.filter(s => s.day === day).map(s => s.wallet)).size
    const pictures = new Map(subs.filter(s => s.day === yday).map(s => [s.wallet, s.pngSha256]))
    const ypaid = [...payoutState(store).values()].filter(p => p.day === yday && p.state === 'confirmed')
    return {
      day, now: at.toISOString(), closesAt: dayEnds(day).toISOString(), poolLamports: config.dailyPoolLamports, painters,
      eachIfPaidNowLamports: split(config.dailyPoolLamports, painters).each, token: tokenInfo(),
      yesterday: {
        day: yday, painters: pictures.size,
        paid: ypaid.map(p => ({wallet: p.wallet, lamports: p.lamports, signature: p.signature, cluster: p.cluster, pngSha256: pictures.get(p.wallet) ?? null})),
      },
    }
  }

  // Compile results by PNG hash, so repeated checks of the same painting cost nothing.
  const checked = memo(500), cards = memo(200)
  function compiledInfo(png) {
    const key = sha256(png), hit = checked.get(key)
    if (hit) return hit
    try {
      const r = compile(png)
      const printsNumber = r.manifest.ir.outputs.some(o => o.kind === 'number')
      return checked.set(key, {compiles: true, printsNumber, programKey: programKey(r.manifest)})
    } catch (e) {
      if (!(e instanceof CompileError)) throw e
      return checked.set(key, {compiles: false, error: e.message, code: e.code, at: e.at})
    }
  }

  function check(input) {
    const png = Buffer.from(String(input?.png ?? ''), 'base64')
    if (!png.length || png.length > 1 << 20) return fail(400, 'Attach the painting as a PNG.')
    const day = dayOf(now()), info = compiledInfo(png)
    if (!info.compiles) return {status: 200, body: {compiles: false, error: info.error, code: info.code, at: info.at ?? null, programKey: null, isNew: false, day}}
    const taken = store.submissions().find(s => s.programKey === info.programKey)
    const body = {compiles: true, printsNumber: info.printsNumber, programKey: info.programKey, isNew: !taken, day}
    if (taken) body.firstDay = taken.day
    if (!info.printsNumber) Object.assign(body, {error: 'The painting must print at least one number.', code: 'no-output'})
    return {status: 200, body}
  }

  /** Share card for a submitted painting, or null. The pixels come from the stored PNG. */
  function card(sha) {
    const sub = store.submissions().find(s => s.pngSha256 === sha)
    const png = sub && store.picture(sha)
    if (!png) return null
    let fixed = cards.get(sha)
    if (!fixed) {
      let image = null, sample = null
      try { image = readPietPng(png) } catch {}
      try {
        const r = compile(png), e = evaluate(r.ir, SAMPLE_AMOUNT)
        if (e.ok) sample = {input: String(SAMPLE_AMOUNT), output: renderText(r.manifest, e.numbers)}
      } catch {}
      fixed = cards.set(sha, {image, sample})
    }
    const p = payoutState(store).get(sub.day + ' ' + sub.wallet)
    return {
      pngSha256: sha, day: sub.day, wallet: sub.wallet, programKey: sub.programKey, actions: sub.actions ?? null,
      width: fixed.image?.width ?? null, height: fixed.image?.height ?? null, sample: fixed.sample, image: fixed.image,
      payout: p?.state === 'confirmed' ? {day: p.day, lamports: p.lamports, signature: p.signature, cluster: p.cluster} : null,
    }
  }

  function paid() {
    const confirmed = [...payoutState(store).values()].filter(p => p.state === 'confirmed')
    const pictures = new Map(store.submissions().map(s => [s.day + ' ' + s.wallet, s.pngSha256]))
    confirmed.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
    return {
      totalLamports: confirmed.reduce((s, p) => s + BigInt(p.lamports), 0n),
      payouts: confirmed.length,
      painters: new Set(confirmed.map(p => p.wallet)).size,
      recent: confirmed.slice(0, 60).map(p => ({day: p.day, wallet: p.wallet, lamports: p.lamports, signature: p.signature, cluster: p.cluster, pngSha256: pictures.get(p.day + ' ' + p.wallet) ?? null, at: p.at})),
    }
  }

  async function wallet(address) {
    if (!isAddress(address)) return fail(400, 'Enter a Solana wallet address.')
    const day = dayOf(now())
    const mine = store.submissions().filter(s => s.wallet === address)
    const pays = [...payoutState(store).values()].filter(p => p.wallet === address && p.state === 'confirmed')
    let token = {...tokenInfo(), held: null, ok: null}
    if (config.tokenMint) {
      try { const g = await tokenGate(rpc, config); const c = await g.check(address); token = {...token, held: c.held, threshold: g.threshold, ok: c.ok} }
      catch (e) { token.error = 'Could not read the token balance: ' + e.message }
    }
    return {status: 200, body: {
      wallet: address, day, submittedToday: mine.some(s => s.day === day), daysPainted: new Set(mine.map(s => s.day)).size,
      earnedLamports: pays.reduce((s, p) => s + BigInt(p.lamports), 0n), payouts: pays.map(p => ({day: p.day, lamports: p.lamports, signature: p.signature})), token,
    }}
  }

  async function submit(input) {
    const {wallet, signature} = input ?? {}
    if (!isAddress(wallet)) return fail(400, 'Connect a Solana wallet.')
    const png = Buffer.from(String(input.png ?? ''), 'base64')
    if (!png.length || png.length > 1 << 20) return fail(400, 'Attach the painting as a PNG.')
    const day = dayOf(now()), pngSha256 = sha256(png)
    if (typeof signature !== 'string' || !verifyWalletSignature(wallet, submitMessage({wallet, day, pngSha256}), signature))
      return fail(401, 'The wallet signature does not match this painting and today’s date. Sign again.', {message: submitMessage({wallet, day, pngSha256})})
    let result
    try { result = compile(png) } catch (e) {
      if (e instanceof CompileError) return fail(422, e.message, {code: e.code, at: e.at})
      throw e
    }
    if (!result.manifest.ir.outputs.some(o => o.kind === 'number')) return fail(422, 'The painting must print at least one number.', {code: 'no-output'})
    const key = programKey(result.manifest)
    // Re-read after the async work above so two requests cannot both pass.
    const subs = store.submissions()
    if (subs.some(s => s.day === day && s.wallet === wallet)) return fail(409, 'This wallet already submitted a painting today. Come back tomorrow.', {code: 'already-today'})
    const taken = subs.find(s => s.programKey === key)
    if (taken) return fail(409, 'This program has been submitted before. Paint a different calculation, not just different colours.', {code: 'not-new', firstDay: taken.day})
    store.savePicture(pngSha256, png)
    store.addSubmission({day, wallet, programKey: key, pngSha256, pixelsSha256: result.manifest.source.canonicalPixelsSha256, actions: result.manifest.trace.actions, at: now().toISOString()})
    return {status: 200, body: {ok: true, day, programKey: key, actions: result.manifest.trace.actions, ...today()}}
  }

  return async function handle(req, readBody) {
    const path = req.url.split('?')[0]
    if (req.method === 'GET' && path === '/api/rewards/today') return {status: 200, body: today()}
    if (req.method === 'GET' && path === '/api/rewards/paid') return {status: 200, body: paid()}
    if (req.method === 'GET' && path.startsWith('/api/rewards/wallet/')) return wallet(decodeURIComponent(path.slice(20)))
    const pic = path.match(/^\/api\/rewards\/picture\/([0-9a-f]{64})\.png$/)
    if (req.method === 'GET' && pic) {
      const png = store.picture(pic[1])
      return png ? {status: 200, raw: png, type: 'image/png'} : fail(404, 'Not found')
    }
    const cardPath = path.match(/^\/api\/rewards\/card\/([0-9a-f]{64})(\.svg)?$/)
    if (req.method === 'GET' && cardPath) {
      const c = card(cardPath[1])
      if (!c) return fail(404, 'No submitted painting has this fingerprint.')
      if (cardPath[2]) {
        if (!c.image) return fail(404, 'Not found')
        return {status: 200, raw: Buffer.from(cardSvg(c)), type: 'image/svg+xml; charset=utf-8', cache: 'public, max-age=300',
          headers: {'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'"}}
      }
      const {image, ...body} = c
      return {status: 200, body}
    }
    if (req.method === 'POST' && path === '/api/rewards/check') return check(JSON.parse((await readBody()).toString('utf8')))
    if (req.method === 'POST' && path === '/api/rewards/submit') return submit(JSON.parse((await readBody()).toString('utf8')))
    return fail(404, 'Not found')
  }
}
