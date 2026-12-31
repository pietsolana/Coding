// Daily pay: check and submit today's painting from the studio, today's board
// and the public wall of payouts on the home page, and a share card for each
// submitted painting (#paid/<pngSha256>). Talks to /api/rewards/* on the Piet
// service. With no service (a static copy of the site) each part says so and
// shows no payouts. Everything shown as paid comes from confirmed Solana transactions.
import * as S from './solana.js'
import {Machine} from './piet.js'
import {readPng} from './common.js'

const $ = s => document.querySelector(s)
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]))
const short = a => a.slice(0, 4) + '…' + a.slice(-4)
const getJson = async path => { const r = await fetch(path, {cache: 'no-store'}); if (!r.ok) throw Object.assign(new Error(r.status), {status: r.status}); return r.json() }
const hours = iso => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 3600000))
const enc = new TextEncoder()
const hexOf = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
const isSha = s => /^[0-9a-f]{64}$/.test(s ?? '')

/** Must match backend/rewards/rules.mjs submitMessage() exactly. */
export const submitMessage = ({wallet, day, pngSha256}) => `Piet daily pay\nSubmit painting ${pngSha256}\nWallet ${wallet}\nDay ${day}`

const txLink = (sig, cluster) => {
  if (cluster === 'mainnet-beta') return `https://explorer.solana.com/tx/${sig}`
  if (cluster === 'devnet') return `https://explorer.solana.com/tx/${sig}?cluster=devnet`
  return null
}
const txHtml = (sig, cluster) => {
  const link = txLink(sig, cluster)
  return link ? `<a href="${esc(link)}" target="_blank" rel="noopener">View transaction</a>` : '<span>Local test chain</span>'
}

export const markup = `
      <section class="side-card daily-panel" aria-labelledby="dp-title">
        <div class="studio-row"><h2 id="dp-title">Daily pay</h2><span id="dp-pool" class="micro"></span></div>
        <p id="dp-line" class="sol-note"></p>
        <dl id="dp-checks" class="dp-checks" aria-live="polite" hidden>
          <div><dt>Works on Solana</dt><dd id="dp-works">…</dd></div>
          <div><dt>New today</dt><dd id="dp-new">…</dd></div>
        </dl>
        <p id="dp-why" class="sol-note dp-why"></p>
        <button type="button" id="dp-check" class="btn compact outline dp-check" hidden>Check this painting</button>
        <p id="dp-token" class="sol-note dp-token"></p>
        <div id="dp-wallets" class="dp-wallets"></div>
        <button type="button" id="dp-submit" class="btn compact primary" disabled>Submit this painting</button>
        <p id="dp-result" class="sol-note" aria-live="polite"></p>
      </section>`

let ctx, wallet = null, today = null, verdict = null, checkedPng = '', pendingPng = '', watcher = 0

// ------------------------------------------------------------ studio card

/** The painting as base64 PNG, or '' while the studio has not drawn one yet. */
function currentPng() {
  try {
    const png = ctx.pngBytes()
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
    if (png.length < 24 || view.getUint32(16) > 256 || view.getUint32(20) > 256) return ''
    return S.toBase64(png)
  } catch { return '' }
}

/** Asks the service whether this painting compiles and whether its program is new. No wallet, nothing stored. */
async function runCheck(force = false) {
  if (!today) return
  const png = currentPng()
  if (!png || (!force && png === checkedPng)) return
  checkedPng = png
  try {
    const r = await fetch('/api/rewards/check', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({png})})
    const body = await r.json()
    if (png !== checkedPng) return // the painting changed while this was asked
    verdict = r.ok ? body : {error: body.error || 'Could not check this painting.'}
  } catch { verdict = {error: 'Could not reach the Piet service to check this painting.'} }
  renderChecks()
}

function renderChecks() {
  const box = $('#dp-checks'), works = $('#dp-works'), fresh = $('#dp-new'), why = $('#dp-why')
  box.hidden = !today; $('#dp-check').hidden = !today
  why.className = 'sol-note dp-why'; why.textContent = ''
  if (!today) return renderWallets()
  if (!verdict) { works.textContent = fresh.textContent = 'Checking…'; works.className = fresh.className = ''; return renderWallets() }
  if (verdict.compiles === undefined) {
    works.textContent = fresh.textContent = 'Unknown'; works.className = fresh.className = ''
    why.textContent = verdict.error
  } else if (!verdict.compiles) {
    works.textContent = 'No'; works.className = 'dp-no'
    fresh.textContent = '–'; fresh.className = ''
    why.className = 'sol-note dp-why d-fail'
    why.textContent = verdict.error
  } else {
    works.textContent = verdict.printsNumber === false ? 'Yes, but it prints no number' : 'Yes'
    works.className = verdict.printsNumber === false ? 'dp-no' : 'dp-yes'
    fresh.textContent = verdict.isNew ? 'Yes' : 'Already painted' + (verdict.firstDay ? ` (first on ${verdict.firstDay})` : '')
    fresh.className = verdict.isNew ? 'dp-yes' : 'dp-no'
    if (verdict.printsNumber === false) why.textContent = verdict.error
    else if (!verdict.isNew) why.textContent = 'Paint a different calculation, not just different colours.'
  }
  renderWallets()
}

async function loadToday() {
  try { today = await getJson('/api/rewards/today') } catch { today = null }
  const line = $('#dp-line'), pool = $('#dp-pool'), token = $('#dp-token')
  if (today) await runCheck(true) // the checks come before any wallet prompt
  if (!today) {
    pool.textContent = 'Offline'
    line.textContent = 'Daily pay needs the Piet service, which is not connected here.'
    token.textContent = ''
  } else {
    pool.textContent = S.sol(today.poolLamports) + ' SOL today'
    const who = today.painters === 1 ? '1 painter so far' : today.painters + ' painters so far'
    line.textContent = `Paint a new program and submit it to share today’s pool. ${who}, closes in ${hours(today.closesAt)} h.`
    token.textContent = today.token.configured
      ? `Paid after midnight UTC, split equally between everyone who painted something new today and holds at least ${today.token.minHoldPercent}% of the Piet token.`
      : 'The Piet token is not live yet, so payouts have not started. Paintings submitted before then are not paid.'
  }
  renderChecks()
}

function renderWallets() {
  const box = $('#dp-wallets'), go = $('#dp-submit')
  box.innerHTML = ''
  go.disabled = !today || !wallet
  if (!today) return
  if (wallet) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn compact outline'
    b.textContent = 'Disconnect ' + short(wallet.address)
    b.onclick = async () => { try { await wallet.disconnect?.() } catch {} wallet = null; renderWallets() }
    box.append(b); return
  }
  if (verdict?.compiles === false) { box.innerHTML = '<p class="sol-note">Make the painting work on Solana first, then connect a wallet to submit it.</p>'; return }
  const list = S.solanaWallets()
  if (!list.length) { box.innerHTML = '<p class="sol-note">Connect a Solana wallet to submit. None was found in this browser.</p>'; return }
  for (const w of list) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn compact outline d-wallet-btn'
    if (w.icon) { const img = document.createElement('img'); img.src = w.icon; img.alt = ''; b.append(img) }
    b.append('Connect ' + w.name)
    b.onclick = async () => {
      try { wallet = await S.connectWallet(w) } catch (e) { $('#dp-result').textContent = 'Wallet not connected: ' + (e.message || e); return }
      renderWallets()
    }
    box.append(b)
  }
}

async function submit() {
  const out = $('#dp-result'), go = $('#dp-submit')
  out.className = 'sol-note'; go.disabled = true
  try {
    const png = ctx.pngBytes()
    const fresh = await getJson('/api/rewards/today') // the service's day, not this device's clock
    const message = submitMessage({wallet: wallet.address, day: fresh.day, pngSha256: hexOf(await S.sha256(png))})
    out.textContent = 'Approve the message in your wallet. It is a signature only: no transaction and no fee.'
    const signature = S.b58encode(await wallet.signMessage(enc.encode(message)))
    const r = await fetch('/api/rewards/submit', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({wallet: wallet.address, png: S.toBase64(png), signature})})
    const body = await r.json()
    if (!r.ok) {
      out.className = 'sol-note d-fail'
      out.textContent = body.error + (body.at ? ` (pixel ${body.at.x}, ${body.at.y})` : '')
      return
    }
    out.className = 'sol-note d-ok'
    out.innerHTML = esc(`Submitted for ${body.day}. You are one of ${body.painters} painter${body.painters === 1 ? '' : 's'} today; split now, each share would be ${S.sol(body.eachIfPaidNowLamports)} SOL. `)
      + `<a href="#paid/${hexOf(await S.sha256(png))}">Share card</a>`
    await loadToday()
  } catch (e) {
    out.className = 'sol-note d-fail'; out.textContent = 'Not submitted: ' + (e.message || e)
  } finally { go.disabled = !today || !wallet }
}

/** Re-checks after the painting changes, once it has stayed the same for one tick. */
function watch() {
  clearInterval(watcher)
  watcher = setInterval(() => {
    const studio = document.getElementById('studio')
    if (!today || document.hidden || !studio || studio.hidden) return
    const png = currentPng()
    if (!png || png === checkedPng) { pendingPng = ''; return }
    if (!verdict) { runCheck(); return }
    if (png === pendingPng) { pendingPng = ''; runCheck() } else pendingPng = png
  }, 1200)
}

/** Studio card. context: {pngBytes} */
export function mountStudio(context) {
  ctx = context
  $('#dp-submit').onclick = submit
  $('#dp-check').onclick = () => { verdict = null; renderChecks(); runCheck(true) }
  S.onWallets(renderWallets)
  loadToday()
  watch()
}

// ------------------------------------------------------------ home: board and wall

let ticker = 0
function countdown(el, closesAt, offset) {
  clearInterval(ticker)
  const tick = () => {
    const left = Math.max(0, Date.parse(closesAt) - (Date.now() + offset))
    const s = Math.floor(left / 1000), pad = n => String(n).padStart(2, '0')
    el.textContent = `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`
    if (!left) { clearInterval(ticker); setTimeout(loadBoard, 5000) }
  }
  tick(); ticker = setInterval(tick, 1000)
}

async function loadBoard() {
  const board = $('#paid-board')
  if (!board) return
  let t
  try { t = await getJson('/api/rewards/today') } catch {
    clearInterval(ticker)
    board.innerHTML = '<p class="paid-board-off">Today’s board is offline: the Piet service is not connected here, so there is no live pool or painter count to show.</p>'
    return
  }
  const each = t.painters && t.token.configured ? S.sol(t.eachIfPaidNowLamports) + ' SOL' : '–'
  const eachNote = !t.token.configured ? 'payouts start when the Piet token is live' : t.painters ? 'estimate, final at payout' : 'nobody yet: be the first'
  const y = t.yesterday ?? {day: '', paid: []}
  const thumbs = y.paid.filter(p => isSha(p.pngSha256)).slice(0, 12).map(p =>
    `<a href="#paid/${esc(p.pngSha256)}" title="${esc(S.sol(p.lamports))} SOL to ${esc(short(p.wallet))}"><img src="/api/rewards/picture/${esc(p.pngSha256)}.png" alt="Painting paid ${esc(S.sol(p.lamports))} SOL" loading="lazy" width="48" height="48"></a>`).join('')
  board.innerHTML = `
    <div class="paid-board-head"><h3>Today’s board</h3><span>${esc(t.day)} UTC</span></div>
    <div class="paid-board-grid">
      <div><strong>${esc(S.sol(t.poolLamports))} SOL</strong><span>today’s pool</span></div>
      <div><strong>${esc(String(t.painters))}</strong><span>${t.painters === 1 ? 'painter so far' : 'painters so far'}</span></div>
      <div><strong>${esc(each)}</strong><span>each, ${esc(eachNote)}</span></div>
      <div><strong id="paid-countdown">--:--:--</strong><span>until payout at midnight UTC</span></div>
    </div>
    <div class="paid-board-yday"><span>Paid for ${esc(y.day)}</span>${thumbs ? `<div>${thumbs}</div>` : '<em>No payouts for that day yet.</em>'}</div>`
  countdown($('#paid-countdown'), t.closesAt, t.now ? Date.parse(t.now) - Date.now() : 0)
}

/** Home page wall. Fills #paid. */
export async function mountHome() {
  loadBoard()
  const sub = $('#paid-sub'), stats = $('#paid-stats'), list = $('#paid-list')
  let paid
  try { paid = await getJson('/api/rewards/paid') } catch {
    sub.textContent = 'Paint something new each day and share the daily pool. Payouts appear here with their Solana transactions once daily pay is live.'
    stats.innerHTML = ''; list.innerHTML = '<p class="paid-empty">No payouts to show here yet.</p>'
    return
  }
  if (!paid.payouts) {
    sub.textContent = 'Every day the pool is split equally between everyone who painted something new. Payouts appear here with their Solana transactions.'
    stats.innerHTML = ''; list.innerHTML = '<p class="paid-empty">No payouts yet. The first ones appear here as soon as they confirm.</p>'
    return
  }
  sub.textContent = 'Every day the pool is split equally between everyone who painted something new. Each payout below is a real Solana transaction.'
  stats.innerHTML = [
    [S.sol(paid.totalLamports) + ' SOL', 'paid to painters'],
    [String(paid.painters), paid.painters === 1 ? 'painter paid' : 'painters paid'],
    [String(paid.payouts), paid.payouts === 1 ? 'payout' : 'payouts'],
  ].map(([n, l]) => `<div><strong>${esc(n)}</strong><span>${esc(l)}</span></div>`).join('')
  list.innerHTML = paid.recent.map(p => {
    const pic = isSha(p.pngSha256)
      ? `<a class="paid-pic" href="#paid/${esc(p.pngSha256)}" aria-label="Open the card for this painting"><img src="/api/rewards/picture/${esc(p.pngSha256)}.png" alt="" loading="lazy" width="56" height="56"></a>`
      : '<span class="paid-nopic"></span>'
    return `<div class="paid-row">${pic}<div><strong>${esc(S.sol(p.lamports))} SOL</strong><span>${esc(short(p.wallet))} · ${esc(p.day)}</span></div>${txHtml(p.signature, p.cluster)}</div>`
  }).join('')
}

// ------------------------------------------------------------ share card (#paid/<sha>)

let cardTicket = 0
/** Shows the card for a submitted painting, or hides it when sha is empty. Called on every home route. */
export async function showCard(sha) {
  const box = $('#paid-card')
  if (!box) return
  const ticket = ++cardTicket
  if (!sha) { box.hidden = true; box.innerHTML = ''; return }
  box.hidden = false
  if (!isSha(sha)) { box.innerHTML = cardShell('<p class="paid-card-msg">This link does not name a painting.</p>'); return }
  box.innerHTML = cardShell('<p class="paid-card-msg">Opening the painting…</p>')
  let c
  try { c = await getJson('/api/rewards/card/' + sha) } catch (e) {
    if (ticket !== cardTicket) return
    box.innerHTML = cardShell(`<p class="paid-card-msg">${e.status === 404 ? 'No submitted painting has this fingerprint.' : 'Painting cards need the Piet service, which is not connected here.'}</p>`)
    return
  }
  if (ticket !== cardTicket) return
  document.title = 'Painting for ' + c.day + ' — Piet'
  const picture = `/api/rewards/picture/${sha}.png`, w = c.width || 16, h = c.height || 16
  const scale = Math.max(1, Math.floor(288 / Math.max(w, h)))
  const paid = c.payout
    ? `<p class="paid-card-pay"><strong>Paid ${esc(S.sol(c.payout.lamports))} SOL</strong> for ${esc(c.payout.day)} · ${txHtml(c.payout.signature, c.payout.cluster)}</p>`
    : `<p class="paid-card-pay">Submitted for ${esc(c.day)}. Not paid yet: payouts appear here once their Solana transaction confirms.</p>`
  box.innerHTML = cardShell(`
    <div class="paid-card-art"><img src="${picture}" alt="The submitted painting, ${w} × ${h} pixels" width="${w * scale}" height="${h * scale}"></div>
    <div class="paid-card-text">
      <h3>Painted by ${esc(short(c.wallet))}</h3>
      <p class="paid-card-meta">${esc(c.day)} · ${w} × ${h} pixels · program <code>${esc(c.programKey.slice(0, 12))}</code></p>
      <label class="paid-card-run">Input <input id="pc-amount" inputmode="numeric" value="100" maxlength="6" aria-describedby="pc-out"></label>
      <pre id="pc-out" class="paid-card-out">${c.sample ? esc(c.sample.output) : ''}</pre>
      ${paid}
      <div class="paid-card-actions">
        <button type="button" id="pc-remix" class="btn dark compact">Remix in studio</button>
        <a class="btn compact outline" href="/api/rewards/card/${sha}.svg" target="_blank" rel="noopener">Share image</a>
        <button type="button" id="pc-copy" class="btn compact outline">Copy link</button>
      </div>
      <p id="pc-note" class="paid-card-note" aria-live="polite"></p>
    </div>`)
  // The output is computed here, by the same browser interpreter as the studio.
  let model = null
  try { model = await readPng(picture) } catch {}
  if (ticket !== cardTicket) return
  const amount = $('#pc-amount'), out = $('#pc-out')
  const rerun = () => {
    if (!model) return
    const v = amount.value.trim()
    if (!/^\d{1,6}$/.test(v)) { out.textContent = 'Enter a whole number up to 999,999.'; return }
    const m = new Machine(model, v).run()
    out.textContent = m.output || m.error || '(no output)'
  }
  if (model) { amount.oninput = rerun; rerun() } else amount.disabled = true
  $('#pc-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); $('#pc-note').textContent = 'Link copied.' }
    catch { $('#pc-note').textContent = location.href }
  }
  $('#pc-remix').onclick = () => remix(picture, sha)
}

const cardShell = inner => `<div class="paid-card-inner"><a class="paid-card-close" href="#paid">Back to the wall</a>${inner}</div>`

/** Opens the painting in the studio as an imported PNG, through the studio's own import path. */
async function remix(url, sha) {
  const note = $('#pc-note')
  let file
  try { const r = await fetch(url); if (!r.ok) throw 0; file = new File([await r.blob()], 'piet-' + sha.slice(0, 8) + '.png', {type: 'image/png'}) }
  catch { note.textContent = 'Could not fetch the painting.'; return }
  location.hash = '#studio'
  for (let i = 0; i < 50; i++) {
    const up = document.getElementById('upload'), studio = document.getElementById('studio')
    if (up && studio && !studio.hidden && document.getElementById('drawing')) {
      try { const dt = new DataTransfer(); dt.items.add(file); up.files = dt.files; up.dispatchEvent(new Event('change')) }
      catch { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click() }
      return
    }
    await new Promise(ok => setTimeout(ok, 100))
  }
}
