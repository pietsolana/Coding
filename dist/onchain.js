// "Ship the painting, not the program." One Solana program (the Piet easel,
// backend/easel) runs any picture: the picture's codels go into a canvas
// account, Seal freezes them with a sha256, and Run walks the colours on chain.
//
// On this site there is no backend: the upload and the run are simulated in
// the page with the site's own interpreter (piet.js), mapped onto the easel's
// on-chain rules (64-value stack, 128-bit numbers, u64 inputs and outputs).
// The transactions listed are the exact bytes it would send. The easel itself
// is built and verified on a private local validator only; it is not on mainnet.
import {Machine, PALETTE, BLACK, WHITE, decode} from './piet.js'
import {makeProgram, checkText} from './namecode.js'
import {compileMessage, serialize, b58encode, SYSTEM, COMPUTE_BUDGET} from './solana.js'

export const status = 'built'
export const LABEL = 'Built (local validator) — not on mainnet yet'

/** Measured on the private local validator (backend/easel/artifacts/local-validator-results.json). */
export const PROOF = Object.freeze({checks: 152, cuPerStep: 162, baseCu: 2400, maxCodels: 65536, maxSide: 256})

// ------------------------------------------------------------ easel rules
export const HEADER = 88, BLOCK_BYTES = 36, CHUNK = 1000, FIRST_CHUNK = 800, MAX_CU = 1_400_000
export const SEAL_WORK = 6000, BLOCK_WORK = 2, MAX_STACK = 64, MAX_OUTPUTS = 128, MAX_INPUTS = 16
const I128 = 1n << 127n, U64 = (1n << 64n) - 1n
export const FAULTS = {2: 'too many input words', 3: 'a number left the 128-bit range', 4: 'wrote a negative or too-large number',
  13: 'hit the 10,000-step limit', 14: 'the stack passed 64 values', 15: 'needs more input', 16: 'wrote more than 128 numbers',
  17: 'wrote more than 8,192 characters', 18: 'wrote a non-character', 19: 'white path too long', 20: 'starts on black'}
const BROWSER = [[/10,000 step limit/, 13], [/White path limit/, 19], [/^Enter a (whole number|character)/, 15],
  [/outside the Unicode range/, 18], [/8,192 characters/, 17], [/^Start with a colour/, 20]]

/** Seal work per codel in raster order (as canvas::label_step): block size where a block starts, 0 inside one, -1 for white/black. */
export function blockSizes({width: w, height: h, pixels}) {
  const seen = new Uint8Array(w * h), sizes = new Int32Array(w * h)
  for (let i = 0; i < w * h; i++) {
    if (pixels[i] >= WHITE) { sizes[i] = -1; continue }
    if (seen[i]) continue
    let size = 0
    const stack = [i]; seen[i] = 1
    while (stack.length) {
      const c = stack.pop(), x = c % w, y = (c - x) / w
      size++
      for (const [nx, ny] of [[x + 1, y], [x, y + 1], [x - 1, y], [x, y - 1]]) {
        const n = ny * w + nx
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && !seen[n] && pixels[n] === pixels[i]) { seen[n] = 1; stack.push(n) }
      }
    }
    sizes[i] = size
  }
  return sizes
}

/** Seal calls: [null] for one plain Seal, else each call's work budget (mirrors backend/easel/client.mjs). */
export function sealBudgets(image) {
  const sizes = blockSizes(image), budgets = []
  let work = 0, room = SEAL_WORK - Math.ceil(sizes.length / 32)
  for (const s of sizes) {
    const cost = s > 0 ? s + BLOCK_WORK : 1
    if (work > 0 && work + cost > room) { budgets.push(work); work = 0; room = SEAL_WORK }
    work += cost
  }
  budgets.push(work)
  return budgets.length === 1 ? [null] : budgets
}

const le = (v, n) => { const b = new Uint8Array(n); let x = BigInt(v); for (let i = 0; i < n; i++) { b[i] = Number(x & 255n); x >>= 8n } return b }
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length } return out }
const fakeKey = seed => { const b = new Uint8Array(32); for (let i = 0; i < 32; i++) b[i] = (seed * 131 + i * 29 + 7) & 255; b[0] = seed + 1; return b58encode(b) }
// Stand-in addresses: the real ones are the visitor's wallet, a fresh canvas key and the deployed easel.
export const KEYS = Object.freeze({payer: fakeKey(1), canvas: fakeKey(2), program: fakeKey(3), blockhash: fakeKey(4)})

/** The transactions that put `image` on chain and run it, with exact wire sizes. */
export function planUpload(image, words = []) {
  const {width, height} = image, pixels = Uint8Array.from(image.pixels), n = width * height
  const blocks = blockSizes(image).filter(s => s > 0).length
  const dataLen = HEADER + 3 * n + BLOCK_BYTES * blocks
  const rent = Math.floor((128 + dataLen) * 3480 * 2)
  const {payer, canvas, program, blockhash} = KEYS
  const ixWrite = (offset, codels) => ({programId: program, accounts: [{address: canvas, writable: true}, {address: payer, signer: true}], data: cat([1], le(offset, 4), codels)})
  const budget = units => ({programId: COMPUTE_BUDGET, accounts: [], data: cat([2], le(units, 4))})
  const heap = Math.max(32768, Math.ceil(2 * n / 1024) * 1024)
  const txs = []
  const first = pixels.subarray(0, Math.min(FIRST_CHUNK, n))
  txs.push({kind: 'create', label: 'Create canvas account · InitCanvas · codels 0–' + (first.length - 1), codels: [0, first.length], instructions: [
    {programId: SYSTEM, accounts: [{address: payer, signer: true, writable: true}, {address: canvas, signer: true, writable: true}], data: cat(le(0, 4), le(rent, 8), le(dataLen, 8), new Uint8Array(32))},
    {programId: program, accounts: [{address: canvas, writable: true, signer: true}, {address: payer, signer: true}], data: cat([0], le(width, 2), le(height, 2), le(blocks, 2))},
    ixWrite(0, first)]})
  for (let at = first.length; at < n; at += CHUNK) {
    const end = Math.min(n, at + CHUNK)
    txs.push({kind: 'write', label: `WriteChunk · codels ${at}–${end - 1}`, codels: [at, end], instructions: [ixWrite(at, pixels.subarray(at, end))]})
  }
  const seals = sealBudgets(image)
  seals.forEach((b, i) => {
    const last = i === seals.length - 1
    const data = b === null ? Uint8Array.of(2) : cat([2], le(last ? 0xffffffff : b, 4))
    txs.push({kind: 'seal', label: last ? 'Seal · blocks + sha256, then frozen for good' : `Seal part ${i + 1} of ${seals.length} · blocks`, instructions: [
      budget(MAX_CU), ...(heap > 32768 ? [{programId: COMPUTE_BUDGET, accounts: [], data: cat([1], le(heap, 4))}] : []),
      {programId: program, accounts: [{address: canvas, writable: true}, {address: payer, signer: true}], data}]})
  })
  txs.push({kind: 'run', label: `Run · input [${words.join(', ')}]`, instructions: [budget(MAX_CU),
    {programId: program, accounts: [{address: canvas}], data: cat([3], ...words.map(w => le(w, 8)))}]})
  for (const tx of txs) {
    const {message, signers} = compileMessage(payer, blockhash, tx.instructions)
    tx.signers = signers.length
    tx.bytes = serialize(signers.map(() => new Uint8Array(64)), message).length
    tx.data = tx.instructions.at(-1).data
  }
  return {width, height, codels: n, blocks, dataLen, rent, transactions: txs}
}

/**
 * The easel's answer, worked out with the site's interpreter under the
 * on-chain rules. Returns {ok, numbers, text, steps, frames, cu} or
 * {ok: false, fault, message, steps, frames}. Frames: the codel and stack
 * after each step (the first 1,500), for the light-up animation.
 */
export function simulate(image, words = []) {
  if (words.length > MAX_INPUTS) return {ok: false, fault: 2, message: FAULTS[2], steps: 0, frames: []}
  const queue = words.map(BigInt), numbers = [], frames = []
  let fault = 0, unsupported = false
  const m = new Machine(image, '')
  const base = m.instruction.bind(m)
  m.instruction = (op, size) => {
    const s = m.stack
    if (op === 14 || op === 15) {
      const w = queue.shift()
      if (op === 15 && w !== undefined && (w > 0x10ffffn || (w >= 0xd800n && w <= 0xdfffn))) { unsupported = true; return m.stop('unsupported') }
      m.input = w === undefined ? '' : op === 14 ? String(w) : String.fromCodePoint(Number(w))
    }
    if (op === 16 && s.length && (s.at(-1) < 0n || s.at(-1) > U64)) { fault = 4; return m.stop('fault') }
    const top = s.at(-1), before = s.length, err = m.error
    base(op, size)
    if (op === 16 && s.length === before - 1 && !err) numbers.push(top)
    if (s.length > MAX_STACK) { fault = 14; return m.stop('fault') }
    if (s.some(v => v >= I128 || v < -I128)) { fault = 3; return m.stop('fault') }
  }
  if (image.pixels[0] !== BLACK) {
    while (m.step()) if (frames.length < 1500) frames.push({pos: m.pos, block: m.blocks[m.pos]?.cells ?? [m.pos], stack: m.stack.slice(-6).map(String), action: m.action, out: numbers.length})
  }
  const steps = m.steps
  if (unsupported) return {ok: false, fault: null, message: 'a Read character input that is not a character code: try it on the local validator', steps, frames}
  if (image.pixels[0] === BLACK) fault = 20
  else if (!fault && m.error) fault = BROWSER.find(([re]) => re.test(m.error))?.[1] ?? 13
  if (!fault && numbers.length > MAX_OUTPUTS) fault = 16
  if (fault) return {ok: false, fault, message: FAULTS[fault] ?? 'stopped', steps, frames}
  return {ok: true, numbers, text: m.output, steps, frames, cu: PROOF.baseCu + PROOF.cuPerStep * steps}
}

// ------------------------------------------------------------ pictures
const art = file => new URL('./art/' + file + '.png', import.meta.url).href
async function loadPng(src) {
  const img = new Image()
  img.src = src
  await img.decode()
  const w = img.naturalWidth, h = img.naturalHeight
  if (!w || !h || w > 256 || h > 256) throw Error('Use a PNG up to 256 × 256 codels.')
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const ctx = c.getContext('2d', {willReadFrequently: true}); ctx.drawImage(img, 0, 0)
  return decode(ctx.getImageData(0, 0, w, h))
}
const PICTURES = [
  {id: 'logo', title: 'Fee splitter 80/20', input: '100', load: () => loadPng(art('piet'))},
  {id: 'edit', title: '75/25 edit', input: '100', load: async () => { const m = await loadPng(art('piet')); m.pixels[40] = m.pixels[41]; return m }},
  {id: 'loop', title: 'Countdown loop', input: '5', load: () => loadPng(art('loop'))},
  {id: 'name', title: 'Your name', input: '', load: name => makeProgram(name || 'Piet')},
]

// ------------------------------------------------------------ view
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const hex = (bytes, max = 24) => Array.from(bytes.slice(0, max), b => b.toString(16).padStart(2, '0')).join(' ') + (bytes.length > max ? ` … (${bytes.length} bytes)` : '')
const sleep = ms => new Promise(ok => setTimeout(ok, ms))
const fmt = n => Number(n).toLocaleString('en')
async function sha256hex(image) {
  const dims = cat(le(image.width, 2), le(image.height, 2))
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', cat(dims, Uint8Array.from(image.pixels))))
  return Array.from(d, b => b.toString(16).padStart(2, '0')).join('')
}

function css() {
  if (document.querySelector('link[data-onchain-css]')) return
  const l = document.createElement('link')
  l.rel = 'stylesheet'; l.href = new URL('./onchain.css', import.meta.url).href; l.dataset.onchainCss = ''
  document.head.append(l)
}

export function mount(el) {
  css()
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const root = document.createElement('div')
  root.className = 'oc'
  root.innerHTML = `
    <div class="oc-top">
      <span class="oc-badge">${esc(LABEL.split(' — ')[0])} <em>— ${esc(LABEL.split(' — ')[1])}</em></span>
      <div class="oc-picks" role="group" aria-label="Choose a painting">
        ${PICTURES.map((p, i) => `<button type="button" class="oc-chip" data-pick="${p.id}" aria-pressed="${i === 0}">${esc(p.title)}</button>`).join('')}
        <label class="oc-chip oc-upload">Upload PNG<input type="file" accept="image/png,.png" hidden></label>
      </div>
    </div>
    <div class="oc-stage">
      <figure class="oc-paint"><canvas class="oc-src" aria-label="The painting"></canvas><figcaption>Your PNG · <b data-f="dims">16 × 16</b></figcaption></figure>
      <div class="oc-belt" aria-hidden="true"><i></i><i></i><i></i><span class="oc-packet"></span></div>
      <section class="oc-acct" aria-label="Canvas account on Solana">
        <header><b>Canvas account</b><code data-f="addr">${esc(KEYS.canvas.slice(0, 4))}…${esc(KEYS.canvas.slice(-4))}</code></header>
        <div class="oc-grid"><canvas class="oc-dst" aria-label="The codels in the canvas account"></canvas><canvas class="oc-glow" aria-hidden="true"></canvas><span class="oc-stamp">Sealed</span></div>
        <dl>
          <div><dt>codels</dt><dd data-f="bytes">0 / 256</dd></div>
          <div><dt>blocks</dt><dd data-f="blocks">—</dd></div>
          <div><dt>sha256</dt><dd data-f="hash">—</dd></div>
          <div><dt>rent</dt><dd data-f="rent">—</dd></div>
        </dl>
      </section>
    </div>
    <div class="oc-run">
      <label class="oc-input">Input <input data-f="input" inputmode="numeric" autocomplete="off" spellcheck="false" value="100" aria-label="Input numbers, separated by spaces"></label>
      <label class="oc-input oc-name" hidden>Name <input data-f="name" maxlength="16" autocomplete="off" spellcheck="false" value="Piet" aria-label="Text for the name picture"></label>
      <button type="button" class="btn primary compact" data-act="send">Send to Solana</button>
      <button type="button" class="btn outline compact" data-act="replay" disabled>Replay</button>
      <div class="oc-meter" aria-hidden="true"><span></span></div>
    </div>
    <div class="oc-out">
      <div class="oc-stack" aria-label="Stack"></div>
      <div class="oc-return" aria-live="polite"><span>Return data</span><b data-f="ret">—</b><small data-f="steps"></small></div>
    </div>
    <ol class="oc-log" aria-live="polite" aria-label="Program log"></ol>
    <details class="oc-txs"><summary>The exact transactions it would send <small data-f="txcount"></small></summary><ol></ol>
      <p class="oc-fine">Simulated in your browser with this site’s interpreter under the easel’s on-chain rules. Addresses are stand-ins: yours would be your wallet, a fresh canvas key and the easel program. The easel ran these same pictures on a private local validator (${PROOF.checks} checks, every answer matched); it is not deployed on mainnet. Compute is an estimate from those runs: about ${PROOF.baseCu.toLocaleString('en')} + ${PROOF.cuPerStep} per step.</p>
    </details>`
  el.replaceChildren(root)

  const $ = s => root.querySelector(s), f = k => root.querySelector(`[data-f="${k}"]`)
  const src = $('.oc-src'), dst = $('.oc-dst'), glow = $('.oc-glow')
  let pick = PICTURES[0], image = null, token = 0

  function paint(canvas, img, upto = img.width * img.height) {
    canvas.width = img.width; canvas.height = img.height
    const ctx = canvas.getContext('2d')
    ctx.clearRect(0, 0, img.width, img.height)
    for (let i = 0; i < upto; i++) { ctx.fillStyle = PALETTE[img.pixels[i]]; ctx.fillRect(i % img.width, (i / img.width) | 0, 1, 1) }
  }
  function lightBlock(cells, trail) {
    const ctx = glow.getContext('2d'), w = image.width
    glow.width = w * 8; glow.height = image.height * 8
    ctx.fillStyle = '#10111599'; ctx.fillRect(0, 0, glow.width, glow.height)
    for (const [k, t] of trail.entries()) { ctx.globalCompositeOperation = 'destination-out'; ctx.globalAlpha = 0.25 + 0.5 * k / Math.max(1, trail.length); for (const c of t) ctx.fillRect((c % w) * 8, ((c / w) | 0) * 8, 8, 8) }
    ctx.globalAlpha = 1
    for (const c of cells) ctx.fillRect((c % w) * 8, ((c / w) | 0) * 8, 8, 8)
    ctx.globalCompositeOperation = 'source-over'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2
    for (const c of cells) ctx.strokeRect((c % w) * 8 + 1, ((c / w) | 0) * 8 + 1, 6, 6)
  }
  const words = () => (f('input').value.match(/\d+/g) ?? []).slice(0, MAX_INPUTS).map(BigInt)
  const log = (text, cls = '') => { const li = document.createElement('li'); li.className = cls; li.textContent = text; $('.oc-log').append(li); li.scrollIntoView?.({block: 'nearest'}) }

  async function choose(p, loaded) {
    pick = p; token++
    for (const b of root.querySelectorAll('[data-pick]')) b.setAttribute('aria-pressed', String(b.dataset.pick === p?.id))
    $('.oc-name').hidden = p?.id !== 'name'
    if (p) f('input').value = p.input
    try { image = loaded ?? await p.load(f('name').value.trim()) } catch (e) { log(e.message, 'bad'); return }
    paint(src, image); dst.width = image.width; dst.height = image.height; dst.getContext('2d').clearRect(0, 0, image.width, image.height)
    glow.width = 1; glow.height = 1
    root.classList.remove('sealed', 'running', 'done')
    f('dims').textContent = `${image.width} × ${image.height}`
    f('bytes').textContent = `0 / ${fmt(image.width * image.height)}`
    for (const k of ['blocks', 'hash', 'rent', 'ret', 'steps']) f(k).textContent = k === 'steps' ? '' : '—'
    $('.oc-stack').replaceChildren(); $('.oc-log').replaceChildren(); $('.oc-meter span').style.width = '0'
    renderTxs(planUpload(image, words()))
    $('[data-act="replay"]').disabled = true
  }

  function renderTxs(plan) {
    f('txcount').textContent = `${plan.transactions.length} transactions`
    $('.oc-txs ol').innerHTML = plan.transactions.map((t, i) => `<li data-kind="${t.kind}"><b>${i + 1}. ${esc(t.label)}</b>
      <span class="oc-size"><i style="width:${(100 * t.bytes / 1232).toFixed(1)}%"></i>${fmt(t.bytes)} / 1,232 bytes · ${t.signers} signature${t.signers > 1 ? 's' : ''}</span>
      <code>${esc(hex(t.data))}</code></li>`).join('')
  }

  async function send() {
    if (!image) return
    const my = ++token, fast = reduced.matches, wait = ms => fast ? Promise.resolve() : sleep(ms)
    const live = () => my === token
    const w = words(), plan = planUpload(image, w)
    renderTxs(plan)
    $('[data-act="send"]').disabled = true
    root.classList.remove('sealed', 'done'); root.classList.add('running')
    $('.oc-log').replaceChildren(); $('.oc-stack').replaceChildren()
    f('ret').textContent = '—'; f('steps').textContent = ''
    const n = image.width * image.height, ctx = dst.getContext('2d')
    dst.width = image.width; dst.height = image.height; glow.width = 1; glow.height = 1
    f('rent').textContent = `${(plan.rent / 1e9).toFixed(4)} SOL`
    for (const tx of plan.transactions) {
      if (!live()) return
      log(`→ ${tx.label} (${fmt(tx.bytes)} bytes)`, 'tx')
      if (tx.codels) {
        const packet = $('.oc-packet')
        packet.style.setProperty('--c', PALETTE[image.pixels[tx.codels[0]]])
        if (!fast) packet.animate([{transform: 'translateX(0) scale(.6)', opacity: 0}, {opacity: 1, offset: .2}, {transform: 'translateX(var(--belt)) scale(1)', opacity: 0}], {duration: 650, easing: 'cubic-bezier(.3,.7,.2,1)'})
        const [a, b] = tx.codels, rows = Math.max(1, Math.ceil((b - a) / image.width))
        for (let r = 0; r <= rows; r++) {
          const upto = Math.min(b, a + Math.ceil((b - a) * r / rows))
          for (let i = a; i < upto; i++) { ctx.fillStyle = PALETTE[image.pixels[i]]; ctx.fillRect(i % image.width, (i / image.width) | 0, 1, 1) }
          f('bytes').textContent = `${fmt(upto)} / ${fmt(n)}`
          await wait(Math.min(40, 500 / rows))
        }
      } else if (tx.kind === 'seal' && tx.label.startsWith('Seal ·')) {
        f('blocks').textContent = fmt(plan.blocks)
        await wait(250)
        const hash = await sha256hex(image)
        for (let k = 8; k <= 64; k += 8) { f('hash').textContent = hash.slice(0, k) + (k < 64 ? '…' : ''); await wait(45) }
        f('hash').title = hash; f('hash').textContent = hash.slice(0, 10) + '…' + hash.slice(-6)
        root.classList.add('sealed')
        log('Program log: piet: canvas sealed', 'ok')
        await wait(500)
      } else if (tx.kind === 'run') {
        await run(w, live, wait)
      } else await wait(150)
    }
    if (!live()) return
    root.classList.remove('running'); root.classList.add('done')
    $('[data-act="send"]').disabled = false; $('[data-act="replay"]').disabled = false
  }

  async function run(w, live, wait) {
    const r = simulate(image, w), trail = []
    const show = r.frames.length > 400 ? r.frames.filter((_, i) => i % Math.ceil(r.frames.length / 400) === 0) : r.frames
    const pace = Math.max(18, Math.min(140, 2600 / Math.max(1, show.length)))
    let shown = 0
    for (const fr of show) {
      if (!live()) return
      lightBlock(fr.block, trail)
      trail.push(fr.block); if (trail.length > 6) trail.shift()
      $('.oc-stack').innerHTML = fr.stack.map(v => `<i>${esc(v)}</i>`).join('') || '<i class="empty">empty stack</i>'
      $('.oc-meter span').style.width = `${Math.min(100, 100 * (PROOF.baseCu + PROOF.cuPerStep * (r.frames.indexOf(fr) + 1)) / MAX_CU)}%`
      if (r.ok && fr.out > shown) { shown = fr.out; f('ret').textContent = r.numbers.slice(0, shown).join(' · '); f('ret').classList.remove('pop'); void f('ret').offsetWidth; f('ret').classList.add('pop') }
      await wait(pace)
    }
    glow.width = 1; glow.height = 1
    if (r.ok) {
      f('ret').textContent = r.numbers.length ? r.numbers.join(' · ') : '(no numbers)'
      f('steps').textContent = `${fmt(r.steps)} steps · ≈${fmt(r.cu)} CU of ${fmt(MAX_CU)}`
      log(`Program log: piet: ${r.steps} steps, out${r.numbers.slice(0, 8).map(n => ' ' + n).join('')}${r.numbers.length > 8 ? ' ...' : ''}`, 'ok')
      log(`Program log: piet text: ${r.text}`, 'ok')
      log(`Program return: ${r.numbers.length * 8} bytes, one u64 per Write number`, 'ok')
    } else {
      f('ret').textContent = r.fault == null ? 'not simulated' : `fault ${r.fault}`
      f('steps').textContent = r.message
      log(r.fault == null ? r.message : `custom program error: 0x${r.fault.toString(16)} — ${r.message}. Nothing is returned.`, 'bad')
    }
  }

  root.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => choose(PICTURES.find(p => p.id === b.dataset.pick)))
  $('.oc-upload input').onchange = async e => {
    const file = e.target.files?.[0]; if (!file) return
    const url = URL.createObjectURL(file)
    try { const img = await loadPng(url); f('input').value = ''; await choose(null, img); log(`${file.name}: ${img.width} × ${img.height} codels, read from its exact pixels`, 'ok') }
    catch (err) { log(err.message, 'bad') } finally { URL.revokeObjectURL(url) }
  }
  f('name').oninput = () => { const t = f('name').value.trim(); const bad = t && checkText(t); if (!bad && t) choose(pick) }
  f('input').oninput = () => image && renderTxs(planUpload(image, words()))
  $('[data-act="send"]').onclick = send
  $('[data-act="replay"]').onclick = send
  choose(PICTURES[0])
}
