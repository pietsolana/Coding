// Pictures that earn: a share-vault explainer that runs entirely in the page.
//
// The painting's own pixels decide the split: the interpreter (piet.js) runs
// the logo for every payment, exactly as the compiled program does on chain.
// The painting is cut into share cards, one per number it writes. Each card
// stands for a 1-of-1 SPL token; whoever holds it is paid. When a card is
// sold, the payout stream follows it to the new holder.
//
// This is a demo: wallets, fees and sales here are illustrations. The program
// it mirrors (backend/shares) is built and tested on a private local
// validator; it is not on mainnet. No backend is needed.
import {Machine, decode, PALETTE, WHITE, BLACK} from './piet.js'

export const status = 'built'
export const LABEL = 'Built (local validator) — Planned for mainnet after audit'

// ------------------------------------------------------------ model
// Mirrors plan() in backend/shares/src/lib.rs: new lamports = balance minus
// lamports already earmarked for skipped shares; the rule's outputs must add
// up to exactly that, or nothing moves.

/** Payout rule from a picture: runs the interpreter with the amount as input. */
export function ruleFromPicture(model) {
  return amount => {
    const m = new Machine(model, String(amount))
    while (!m.done) m.step()
    if (m.error) throw Error(m.error)
    return (m.output.match(/-?\d+/g) ?? []).map(BigInt)
  }
}

export function createVault(rule, holders) {
  return {rule, balance: 0n, accrued: holders.map(() => 0n), holders: holders.slice(), earned: new Map(), totalSplit: 0n, distributions: 0, sales: []}
}

export function payIn(v, lamports) { v.balance += BigInt(lamports) }

export function distribute(v, skip = []) {
  const held = v.accrued.reduce((a, b) => a + b, 0n)
  const amount = v.balance - held
  if (amount < 0n) throw Error('InvalidVault')
  const outputs = amount === 0n ? v.holders.map(() => 0n) : v.rule(amount)
  if (outputs.length !== v.holders.length) throw Error('OutputCount')
  if (outputs.some(o => o < 0n) || outputs.reduce((a, b) => a + b, 0n) !== amount) throw Error('NotConserved')
  const accrued = v.accrued.slice(), paid = []
  let total = 0n
  outputs.forEach((o, i) => {
    const owed = accrued[i] + o
    if (skip.includes(i)) { accrued[i] = owed; paid.push(0n) } else { accrued[i] = 0n; paid.push(owed); total += owed }
  })
  if (total === 0n && amount === 0n) throw Error('NothingToDistribute')
  v.accrued = accrued
  v.balance -= total
  v.totalSplit += amount
  v.distributions++
  paid.forEach((p, i) => { if (p) { const id = v.holders[i].id; v.earned.set(id, (v.earned.get(id) ?? 0n) + p) } })
  return {amount, outputs, paid, holders: v.holders.slice()}
}

/** Selling a share only changes who holds its token. The vault is untouched. */
export function sell(v, share, buyer) {
  const from = v.holders[share]
  v.holders[share] = buyer
  v.sales.push({share, from, to: buyer})
  return from
}

/** Splits `n` coins between shares in proportion to their outputs (largest remainder). */
export function coins(outputs, n = 10) {
  const total = outputs.reduce((a, b) => a + b, 0n)
  if (total <= 0n) return outputs.map(() => 0)
  const exact = outputs.map(o => Number(o * BigInt(n) * 1000n / total) / 1000)
  const out = exact.map(Math.floor)
  let left = n - out.reduce((a, b) => a + b, 0)
  exact.map((e, i) => [e - Math.floor(e), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { out[i]++; left-- } })
  return out
}

export const sol = lamports => (Number(lamports) / 1e9).toLocaleString('en-GB', {minimumFractionDigits: 3, maximumFractionDigits: 3})

// ------------------------------------------------------------ view
const SOL = 1_000_000_000n
const FEES = [1.2, 0.5, 2, 0.8, 1.5, 0.7, 1.1].map(x => BigInt(Math.round(x * 1e9)))
const PEOPLE = [
  {id: 'community', name: 'Community fund', addr: '7Gk4…Qe2m'},
  {id: 'creator', name: 'The painter', addr: '9xRf…aP7c'},
]
const BUYERS = [
  {id: 'collector', name: 'A collector', addr: '4hNs…Wt8d'},
  {id: 'gallery', name: 'Gallery DAO', addr: 'Ds2k…L9vb'},
  {id: 'you', name: 'You', addr: 'your wallet'},
]
const sleep = ms => new Promise(r => setTimeout(r, ms))
const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e }

function hash(s) { let x = 2166136261; for (const c of s) x = Math.imul(x ^ c.charCodeAt(0), 16777619); return x >>> 0 }
function identicon(seed) {
  const box = h('span', 'earn-id'), x = hash(seed)
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    const k = r * 2 + Math.min(c, 2 - c), bit = (x >>> k) & 1
    const i = h('i'); i.style.background = bit ? PALETTE[(x >>> (8 + k * 2)) % 18] : '#fff'; box.append(i)
  }
  return box
}

async function loadPicture(url) {
  const img = new Image()
  img.src = url
  await img.decode()
  const c = document.createElement('canvas')
  c.width = img.naturalWidth; c.height = img.naturalHeight
  const g = c.getContext('2d', {willReadFrequently: true})
  g.drawImage(img, 0, 0)
  return decode(g.getImageData(0, 0, c.width, c.height))
}

function paint(canvas, model, from = 0, to = model.width) {
  canvas.width = model.width; canvas.height = model.height
  const g = canvas.getContext('2d')
  model.pixels.forEach((p, i) => {
    const x = i % model.width, y = Math.floor(i / model.width)
    g.fillStyle = PALETTE[p]; g.fillRect(x, y, 1, 1)
    if (x < from || x >= to) { g.fillStyle = 'rgba(255,255,255,.78)'; g.fillRect(x, y, 1, 1) }
  })
}

function dominant(model, from, to) {
  const n = new Map()
  model.pixels.forEach((p, i) => { const x = i % model.width; if (x >= from && x < to && p !== WHITE && p !== BLACK) n.set(p, (n.get(p) ?? 0) + 1) })
  const best = [...n].sort((a, b) => b[1] - a[1])[0]
  return best ? PALETTE[best[0]] : '#2852ff'
}

export function mount(el) {
  if (!document.querySelector('link[data-earn-css]')) {
    const link = document.createElement('link')
    link.rel = 'stylesheet'; link.href = new URL('./earn.css', import.meta.url).href; link.dataset.earnCss = ''
    document.head.append(link)
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const root = h('div', 'earn')
  root.innerHTML = `
    <div class="earn-top">
      <span class="earn-badge">Built (local validator) <em>— Planned for mainnet after audit</em></span>
      <div class="earn-controls">
        <button class="btn outline compact" data-act="pay" type="button">Pay in 1 SOL</button>
        <button class="btn dark compact" data-act="sell" type="button">Sell a share</button>
        <button class="btn outline compact" data-act="replay" type="button" aria-label="Replay the demo">Replay</button>
      </div>
    </div>
    <div class="earn-stage">
      <div class="earn-art">
        <div class="earn-paint"><canvas aria-label="The Piet logo, 16 by 16 pixels"></canvas></div>
        <div class="earn-vault" aria-live="polite">Vault<b>0.000 SOL</b><span>waiting for fees</span></div>
      </div>
      <div class="earn-rows"></div>
    </div>
    <ol class="earn-log" aria-live="polite" aria-label="What happened"></ol>
    <div class="earn-facts">
      <div class="earn-fact"><b>The pixels set the split</b><span>The percentages come from running the painting. They are compiled into the program and can never change.</span></div>
      <div class="earn-fact"><b>Each share is a 1-of-1 token</b><span>An SPL token with supply 1 and no mint authority. Whoever holds it is paid, so selling it sells the income.</span></div>
      <div class="earn-fact"><b>Anyone can press pay</b><span>Distribute is permissionless and every lamport is accounted for. 48 of 48 checks on a local validator; 24 attacks refused.</span></div>
    </div>`
  el.replaceChildren(root)
  const $ = s => root.querySelector(s)
  const paintBox = $('.earn-paint'), paintCanvas = $('.earn-paint canvas'), rowsBox = $('.earn-rows'), log = $('.earn-log')
  const vaultAmount = $('.earn-vault b'), vaultNote = $('.earn-vault span')
  const buttons = Object.fromEntries([...root.querySelectorAll('[data-act]')].map(b => [b.dataset.act, b]))
  Object.values(buttons).forEach(b => { b.disabled = true })

  let visible = false, wake = null
  new IntersectionObserver(es => { visible = es.some(e => e.isIntersecting); if (visible && wake) { wake(); wake = null } }, {threshold: .25}).observe(root)
  const awake = () => visible && !document.hidden ? Promise.resolve() : new Promise(r => { wake = r; setTimeout(r, 4000) })

  let model, rule, vault, rows = [], generation = 0, queue = Promise.resolve(), buyer = 0, userTook = false
  const enqueue = fn => (queue = queue.then(fn).catch(() => {}))
  const say = html => { const li = h('li', null, html); log.prepend(li); while (log.children.length > 8) log.lastChild.remove() }
  const centre = node => { const a = node.getBoundingClientRect(), b = root.getBoundingClientRect(); return [a.left - b.left + a.width / 2, a.top - b.top + a.height / 2] }

  function holderEl(person, i) {
    const e = h('div', 'earn-holder')
    e.append(identicon(person.addr))
    e.append(h('div', 'earn-who', `<b>${person.name}</b><small>holds share #${i + 1} · ${person.addr}</small>`))
    e.append(h('div', 'earn-earned', `${sol(vault.earned.get(person.id) ?? 0n)}<small>SOL earned</small>`))
    return e
  }

  function build() {
    const gen = ++generation
    vault = createVault(rule, Array.from({length: rule(100n).length}, (_, i) => PEOPLE[i] ?? {id: 'holder' + i, name: 'Holder ' + (i + 1), addr: '—'}))
    const per = rule(1_000_000n), n = per.length
    rowsBox.replaceChildren()
    log.replaceChildren()
    rows = []
    let col = 0
    per.forEach((o, i) => {
      const pct = Number(o) / 10000
      const from = col, to = i === n - 1 ? model.width : Math.round(col + model.width * pct / 100)
      col = to
      const row = h('div', 'earn-row')
      const card = h('article', 'earn-card')
      const art = h('canvas'); paint(art, model, from, to)
      card.append(art, h('div', null, `<span class="earn-pct">${pct.toLocaleString('en-GB', {maximumFractionDigits: 2})}%</span><span class="earn-tok">Share #${i + 1} · token 1 of 1</span>`), h('span', 'earn-stamp', 'SOLD'))
      const slot = h('div', 'earn-slot')
      const holder = holderEl(vault.holders[i], i)
      slot.append(holder)
      const prev = h('div', 'earn-prev')
      row.append(card, h('div', 'earn-wire'), slot, prev)
      rowsBox.append(row)
      rows.push({card, slot, holder, prev, colour: dominant(model, from, to), sellable: false})
    })
    const big = per.reduce((b, o, i) => o > per[b] ? i : b, 0)
    rows[big].sellable = true
    rows[big].card.dataset.sellable = ''
    rows[big].card.title = 'Sell this share'
    rows[big].card.onclick = () => { userTook = true; enqueue(() => sellShare(big)) }
    paintBox.querySelectorAll('.earn-cut').forEach(c => c.remove())
    paintBox.classList.remove('cut')
    updateVault()
    return gen
  }

  function updateVault(note) {
    vaultAmount.textContent = sol(vault.balance) + ' SOL'
    vaultNote.textContent = note ?? (vault.distributions ? `${vault.distributions} payout${vault.distributions > 1 ? 's' : ''} · ${sol(vault.totalSplit)} SOL split` : 'waiting for fees')
  }

  async function intro(gen) {
    const cuts = []
    let col = 0
    const per = rule(1_000_000n)
    per.slice(0, -1).forEach(o => { col += model.width * Number(o) / 1e6; const c = h('i', 'earn-cut'); c.style.left = `calc(10px + (100% - 20px) * ${col / model.width})`; paintBox.append(c); cuts.push(c) })
    say(`Picture read: it writes <b>${per.length}</b> numbers, so it has <b>${per.length}</b> shares — ${per.map(o => Number(o) / 10000 + '%').join(' · ')}, fixed by the pixels.`)
    if (reduced.matches) return
    paintBox.classList.add('cut')
    rows.forEach(r => { r.card.style.opacity = '0'; r.slot.style.opacity = '0' })
    await sleep(700)
    if (gen !== generation) return
    const [px, py] = centre(paintBox)
    rows.forEach((r, i) => {
      const [cx, cy] = centre(r.card)
      r.card.style.opacity = ''
      r.card.animate([{transform: `translate(${px - cx}px,${py - cy}px) scale(.4)`, opacity: 0}, {transform: 'none', opacity: 1}], {duration: 760, delay: i * 160, easing: 'cubic-bezier(.2,.8,.2,1.15)', fill: 'backwards'})
      r.slot.style.opacity = ''
      r.slot.animate([{transform: 'translateX(24px)', opacity: 0}, {transform: 'none', opacity: 1}], {duration: 520, delay: 520 + i * 160, easing: 'ease-out', fill: 'backwards'})
    })
    await sleep(1200)
  }

  function refreshEarned(i) {
    const e = rows[i].holder.querySelector('.earn-earned')
    e.firstChild.textContent = sol(vault.earned.get(vault.holders[i].id) ?? 0n)
    e.classList.remove('bump'); void e.offsetWidth; e.classList.add('bump')
  }

  async function payAndSplit(lamports, gen) {
    payIn(vault, lamports)
    paintBox.classList.remove('drip'); void paintBox.offsetWidth; paintBox.classList.add('drip')
    if (!reduced.matches) {
      const fee = h('span', 'earn-fee', '+' + sol(lamports) + ' SOL fee')
      paintBox.append(fee)
      fee.animate([{transform: 'translate(-50%,-26px)', opacity: 0}, {transform: 'translate(-50%,-6px)', opacity: 1, offset: .3}, {transform: 'translate(-50%,40px)', opacity: 0}], {duration: 900, easing: 'ease-in'}).onfinish = () => fee.remove()
    }
    updateVault('fee arrived — anyone can press distribute')
    await sleep(reduced.matches ? 0 : 750)
    if (gen !== generation) return
    const r = distribute(vault)
    updateVault()
    say(`<b>#${vault.distributions}</b> distribute ${sol(r.amount)} SOL → ${r.paid.map((p, i) => `${sol(p)} ${r.holders[i].name}`).join(' · ')} <span class="ok">✓ adds up</span>`)
    if (reduced.matches) { r.paid.forEach((_, i) => refreshEarned(i)); return }
    const per = coins(r.outputs, 10), [vx, vy] = centre(paintBox), flights = []
    per.forEach((k, i) => {
      const [cx, cy] = centre(rows[i].card), [hx, hy] = centre(rows[i].slot)
      const landed = []
      for (let j = 0; j < k; j++) {
        const c = h('i', 'earn-coin'); c.style.background = rows[i].colour
        root.append(c)
        const jy = (Math.random() - .5) * 18
        const a = c.animate([
          {transform: `translate(${vx}px,${vy}px) scale(.3)`, opacity: 0},
          {transform: `translate(${(vx + cx) / 2}px,${Math.min(vy, cy) - 30 + jy}px) scale(1)`, opacity: 1, offset: .25},
          {transform: `translate(${cx}px,${cy + jy / 3}px) scale(1.15)`, offset: .5},
          {transform: `translate(${hx - 40}px,${hy + jy / 2}px) scale(1)`, opacity: 1, offset: .85},
          {transform: `translate(${hx}px,${hy}px) scale(.2)`, opacity: 0},
        ], {duration: 1350, delay: j * 90 + i * 60, easing: 'cubic-bezier(.4,.1,.3,1)'})
        landed.push(a.finished.then(() => c.remove(), () => c.remove()))
      }
      flights.push(Promise.all(landed).then(() => refreshEarned(i)))
    })
    await Promise.all(flights)
  }

  async function sellShare(i) {
    const gen = generation
    const to = {...BUYERS[buyer++ % BUYERS.length]}
    if (vault.holders.some(p => p.id === to.id)) to.id += buyer
    const row = rows[i], earned = vault.earned.get(vault.holders[i].id) ?? 0n
    const from = sell(vault, i, to)
    say(`${from.name} sells share #${i + 1} to <b>${to.name}</b> (a token transfer, or any marketplace). The vault and the split do not change.`)
    row.card.classList.remove('sold', 'flying'); void row.card.offsetWidth
    if (!reduced.matches) row.card.classList.add('sold', 'flying')
    await sleep(reduced.matches ? 0 : 500)
    if (gen !== generation) return
    const old = row.holder, next = holderEl(to, i)
    old.classList.add('leave')
    next.classList.add('enter')
    row.slot.append(next)
    row.holder = next
    setTimeout(() => old.remove(), reduced.matches ? 0 : 650)
    row.prev.textContent = `${from.name} keeps the ${sol(earned)} SOL earned before the sale`
    await sleep(reduced.matches ? 0 : 900)
    say(`From now on share #${i + 1}'s ${Number(rule(1_000_000n)[i]) / 10000}% follows the token to <b>${to.name}</b>.`)
  }

  async function autoplay(gen) {
    await awake()
    if (gen !== generation) return
    await intro(gen)
    for (let k = 0; k < FEES.length; k++) {
      if (gen !== generation || userTook) return
      await awake()
      if (gen !== generation || userTook) return
      await new Promise(r => enqueue(async () => { if (gen === generation && !userTook) await payAndSplit(FEES[k], gen); r() }))
      await sleep(reduced.matches ? 2600 : 1300)
      if (k === 2 && gen === generation && !userTook) {
        const big = rows.findIndex(r => r.sellable)
        await new Promise(r => enqueue(async () => { await sellShare(big); r() }))
        await sleep(900)
      }
    }
  }

  buttons.pay.onclick = () => { userTook = true; enqueue(() => payAndSplit(SOL, generation)) }
  buttons.sell.onclick = () => { userTook = true; const big = rows.findIndex(r => r.sellable); enqueue(() => sellShare(big)) }
  buttons.replay.onclick = () => { userTook = false; buyer = 0; root.querySelectorAll('.earn-coin').forEach(c => c.remove()); queue = Promise.resolve(); autoplay(build()) }

  loadPicture(new URL('./art/piet.png', import.meta.url).href).then(m => {
    model = m
    rule = ruleFromPicture(model)
    paint(paintCanvas, model)
    Object.values(buttons).forEach(b => { b.disabled = false })
    autoplay(build())
  }).catch(() => {
    vaultNote.textContent = 'The painting could not be opened, so nothing is shown.'
  })
}
