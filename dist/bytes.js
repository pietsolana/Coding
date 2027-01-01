// Live machine code: the picture on the easel, compiled straight to a Solana
// sBPF executable inside this page (no Rust, no LLVM, no server). Every pixel
// you paint changes the bytes; undo brings back exactly the same bytes and
// the same SHA-256.
//
// Hook (for the studio):
//   import {mount} from './bytes.js'
//   const bytes = mount(document.querySelector('#bytes'))
//   bytes.update(model)            // after every paint, undo, redo, import or preset
// where model is the studio's {width, height, pixels} (palette indices 0-19).
// Or, without a reference:
//   window.dispatchEvent(new CustomEvent('piet:image', {detail: model}))
// Optional: bytes.setInput([100n]) changes the input of the in-page run.
//
// Status: Built (local). The executable is the same one backend/cli.mjs
// --backend sbpf writes and backend/verify/sbpf-local.mjs deploys to a local
// validator. Nothing here signs or sends anything.
import {analyse} from './compiler/core.mjs'
import {emitSbpf, disassemble, SYSCALL_NAMES, SBPF_BACKEND, FAULT} from './compiler/sbpf/index.mjs'
import {execute, words, numbers} from './compiler/sbpf/vm.mjs'
import {PALETTE} from './piet.js'

const FAULT_NAME = Object.fromEntries(Object.entries({
  accounts: 'accounts given', length: 'wrong input length', overflow: 'overflow', outputRange: 'output out of range', stepLimit: 'step limit',
  stackLimit: 'stack limit', inputMissing: 'needs another input', outputCount: 'output count', textLimit: 'text limit', invalidChar: 'invalid character',
  whiteLimit: 'white path limit'}).map(([k, v]) => [FAULT[k], v]))
const ROUTINE_INK = '#8c90a3', ENTRY_INK = '#101115'
const hex2 = b => b.toString(16).padStart(2, '0')

/**
 * Pure compile step (no DOM): model -> {ok, elf, lines, kind, size, instructions}
 * or {ok: false, error: {code, message}}. Each line is
 * {pc, hex, asm, kind, note, at: {x, y} | null, colour}.
 */
export function compileModel(model) {
  let a
  try { a = analyse(model) } catch (e) { return {ok: false, error: {code: 'internal', message: String(e.message || e)}} }
  if (!a.ok) return {ok: false, error: {code: a.exception.code, message: a.exception.message}}
  const out = emitSbpf(a.ir)
  let note = null, at = null, colour = ENTRY_INK
  const lines = disassemble(out.text, SYSCALL_NAMES).map(ins => {
    const n = out.notes.get(ins.pc)
    if (n) {
      note = n
      const m = /\((\d+), (\d+)\)/.exec(n)
      at = m ? {x: +m[1], y: +m[2]} : null
      colour = n.startsWith('routine') ? ROUTINE_INK : at ? PALETTE[model.pixels[at.y * model.width + at.x]] ?? ENTRY_INK : ENTRY_INK
    }
    return {pc: ins.pc, hex: [...ins.bytes].map(hex2).join(' '), asm: ins.text, kind: ins.kind, note: n ?? null, at, colour}
  })
  return {ok: true, elf: out.elf, lines, kind: out.kind, size: out.elf.length, instructions: out.instructions, ir: a.ir}
}

export async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(d)].map(hex2).join('')
}

function ensureStyles() {
  if (typeof document === 'undefined' || document.querySelector('link[data-bytes-css]')) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = new URL('./bytes.css', import.meta.url).href
  link.dataset.bytesCss = ''
  document.head.append(link)
}

const esc = s => s.replace(/[&<>]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'})[c])

/** Mounts the live panel into `el`. Returns {update(model), setInput(words), destroy()}. */
export function mount(el, {input = [100n]} = {}) {
  if (!el) return {update() {}, setInput() {}, destroy() {}}
  ensureStyles()
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  el.classList.add('bytes-host')
  el.innerHTML = `
<section class="bytes-panel" aria-label="Live machine code">
  <header class="bytes-head">
    <div>
      <h2>Machine code</h2>
      <p class="bytes-sub">Your pixels, compiled to a Solana program right here. No Rust, no LLVM, no server.</p>
    </div>
    <span class="bytes-badge" title="Compiled in this page. Deploying is a separate step."><i></i>Built in your browser</span>
  </header>
  <dl class="bytes-stats">
    <div><dt>Size</dt><dd data-k="size">-</dd></div>
    <div><dt>Instructions</dt><dd data-k="ins">-</dd></div>
    <div class="bytes-sha"><dt>SHA-256</dt><dd><button type="button" data-k="sha" title="Copy the full hash">-</button></dd></div>
  </dl>
  <div class="bytes-stage">
    <div class="bytes-pic-wrap"><canvas class="bytes-pic" aria-hidden="true"></canvas><span class="bytes-kind"></span></div>
    <ol class="bytes-code" tabindex="0" aria-label="sBPF disassembly"></ol>
    <canvas class="bytes-flow" aria-hidden="true"></canvas>
  </div>
  <footer class="bytes-foot">
    <p class="bytes-note" aria-live="polite"></p>
    <p class="bytes-run"></p>
    <button type="button" class="bytes-dl" disabled>Download .so</button>
  </footer>
</section>`
  const $ = s => el.querySelector(s)
  const pic = $('.bytes-pic'), code = $('.bytes-code'), flow = $('.bytes-flow'), stage = $('.bytes-stage')
  const note = $('.bytes-note'), run = $('.bytes-run'), dl = $('.bytes-dl'), shaBtn = $('[data-k=sha]')
  const versions = new Map() // sha -> version number
  let queued = false, current = null, prevLines = [], token = 0, pending = null, raf = 0, hover = false, pauseUntil = 0, words_ = input, lastModel = null, fed = false
  const particles = []
  let fullSha = ''

  shaBtn.addEventListener('click', () => { if (fullSha) navigator.clipboard?.writeText(fullSha).then(() => { shaBtn.dataset.copied = ''; setTimeout(() => delete shaBtn.dataset.copied, 1200) }, () => {}) })
  code.addEventListener('pointerenter', () => { hover = true })
  code.addEventListener('pointerleave', () => { hover = false })
  code.addEventListener('focus', () => { hover = true })
  code.addEventListener('blur', () => { hover = false })
  dl.addEventListener('click', () => {
    if (!current?.ok) return
    const url = URL.createObjectURL(new Blob([current.elf], {type: 'application/octet-stream'}))
    const a = document.createElement('a')
    a.href = url; a.download = `piet-${fullSha.slice(0, 12)}.so`
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
  })

  function drawPicture(model) {
    const scale = Math.max(1, Math.floor(168 / Math.max(model.width, model.height)))
    pic.width = model.width * scale; pic.height = model.height * scale
    const ctx = pic.getContext('2d')
    for (let i = 0; i < model.pixels.length; i++) {
      ctx.fillStyle = PALETTE[model.pixels[i]]
      ctx.fillRect((i % model.width) * scale, Math.floor(i / model.width) * scale, scale, scale)
    }
    pic.dataset.scale = scale
  }

  function render(result, model) {
    const lines = result.lines
    // Common prefix and suffix with the previous listing: everything between changed.
    let p = 0
    while (p < lines.length && p < prevLines.length && lines[p].hex === prevLines[p].hex && lines[p].colour === prevLines[p].colour) p++
    let s = 0
    while (s < lines.length - p && s < prevLines.length - p && lines[lines.length - 1 - s].hex === prevLines[prevLines.length - 1 - s].hex) s++
    const first = prevLines.length ? p : -1, last = lines.length - s
    code.innerHTML = lines.map((l, i) => {
      const head = l.note ? `<li class="bytes-label" style="--c:${l.colour}">${esc(l.note)}</li>` : ''
      const fresh = first >= 0 && i >= first && i < last ? ' fresh' : ''
      return `${head}<li class="bytes-ins${fresh}" style="--c:${l.colour}" data-i="${i}"><span class="pc">${String(l.pc).padStart(4, '0')}</span><span class="hex">${l.hex}</span><span class="asm k-${l.kind}">${esc(l.asm)}</span></li>`
    }).join('')
    if (first >= 0 && first < last) {
      const target = code.querySelector(`[data-i="${first}"]`)
      if (target) {
        pauseUntil = performance.now() + 2600
        code.scrollTo({top: Math.max(0, target.offsetTop - code.clientHeight / 3), behavior: reduced ? 'auto' : 'smooth'})
        if (!reduced) { const from = first, to = Math.min(last, first + 36); setTimeout(() => emit(from, to, lines, model), 60) }
      }
    }
    prevLines = lines
  }

  // Bytes leave the colour block that made them and fly into the listing.
  function emit(from, to, lines, model) {
    const sr = stage.getBoundingClientRect(), pr = pic.getBoundingClientRect()
    const scale = pr.width / model.width
    for (let i = from; i < to; i++) {
      const l = lines[i], li = code.querySelector(`[data-i="${i}"]`)
      const at = l.at ?? {x: model.width / 2, y: model.height / 2}
      const sx = pr.left - sr.left + (at.x + .5) * scale, sy = pr.top - sr.top + (at.y + .5) * scale
      for (let k = 0; k < 2; k++) particles.push({sx, sy, li, dx: k * 22, t: -Math.random() * .35 - particles.length * .012, colour: l.colour, text: l.hex.slice(k * 3, k * 3 + 2)})
    }
    if (particles.length > 160) particles.splice(0, particles.length - 160)
  }

  function frame(now) {
    raf = requestAnimationFrame(frame)
    // Idle: the disassembly scrolls slowly on its own.
    if (!reduced && !hover && now > pauseUntil && code.scrollHeight > code.clientHeight) {
      code.scrollTop += .45
      if (code.scrollTop + code.clientHeight >= code.scrollHeight - 1) { code.scrollTop = 0; pauseUntil = now + 1400 }
    }
    const dpr = devicePixelRatio || 1, w = stage.clientWidth, h = stage.clientHeight
    if (flow.width !== Math.round(w * dpr) || flow.height !== Math.round(h * dpr)) { flow.width = Math.round(w * dpr); flow.height = Math.round(h * dpr) }
    const ctx = flow.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    if (!particles.length) return
    const sr = stage.getBoundingClientRect(), cr = code.getBoundingClientRect()
    ctx.font = '600 10px DM, monospace'
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
    for (let i = particles.length - 1; i >= 0; i--) {
      const q = particles[i]
      q.t += 1 / 46
      if (q.t >= 1) { particles.splice(i, 1); continue }
      if (q.t < 0) continue
      // The destination line may still be scrolling into view: follow it.
      const tr = q.li?.isConnected ? q.li.getBoundingClientRect() : cr
      q.tx = Math.min(Math.max(tr.left + 60, cr.left + 20), cr.right - 20) - sr.left + q.dx
      q.ty = Math.min(Math.max(tr.top + tr.height / 2, cr.top + 8), cr.bottom - 8) - sr.top
      const e = 1 - Math.pow(1 - q.t, 3), mx = (q.sx + q.tx) / 2, my = Math.min(q.sy, q.ty) - 70
      const x = (1 - e) * (1 - e) * q.sx + 2 * (1 - e) * e * mx + e * e * q.tx, y = (1 - e) * (1 - e) * q.sy + 2 * (1 - e) * e * my + e * e * q.ty
      ctx.globalAlpha = q.t < .1 ? q.t * 10 : q.t > .85 ? (1 - q.t) / .15 : 1
      ctx.fillStyle = q.colour
      roundRect(ctx, x - 10, y - 8, 20, 16, 4)
      ctx.fill()
      ctx.strokeStyle = '#14172e33'; ctx.lineWidth = 1; ctx.stroke()
      ctx.fillStyle = ink(q.colour)
      ctx.fillText(q.text, x, y + .5)
    }
    ctx.globalAlpha = 1
  }
  raf = requestAnimationFrame(frame)

  async function compileNow(model) {
    const my = ++token
    fed = true
    lastModel = model
    drawPicture(model)
    const result = compileModel(model)
    if (!result.ok) {
      el.dataset.state = 'error'
      note.textContent = `Not compiled yet: ${result.error.message}`
      dl.disabled = true
      code.classList.add('stale')
      return
    }
    const hash = await sha256Hex(result.elf)
    if (my !== token) return
    code.classList.remove('stale')
    el.dataset.state = 'ok'
    current = result
    fullSha = hash
    const seen = versions.get(hash)
    if (!seen) versions.set(hash, versions.size + 1)
    const v = versions.get(hash)
    const delta = prevSize === null ? '' : result.size === prevSize ? '' : ` (${result.size > prevSize ? '+' : ''}${result.size - prevSize})`
    prevSize = result.size
    $('[data-k=size]').textContent = `${result.size.toLocaleString('en-GB')} bytes${delta}`
    $('[data-k=ins]').textContent = result.instructions.toLocaleString('en-GB')
    shaBtn.textContent = `${hash.slice(0, 10)}…${hash.slice(-6)}`
    shaBtn.title = `${hash} (click to copy)`
    $('.bytes-kind').textContent = result.kind === 'machine' ? 'loops' : 'straight line'
    note.textContent = seen && versions.size > 1 ? `Same bytes as version ${v}. The pixels decide the program, nothing else.` : `Version ${v}: ${result.kind === 'machine' ? 'a state machine (it loops or branches)' : 'one straight calculation'}, sBPF v3, ${SBPF_BACKEND.name} ${SBPF_BACKEND.version}.`
    el.dataset.version = v
    dl.disabled = false
    render(result, model)
    runLocal(result, my)
  }
  let prevSize = null

  function runLocal(result, my) {
    const go = () => {
      if (my !== token) return
      const w = result.kind === 'machine' ? words_ : words_.slice(0, 1)
      const r = execute(result.elf, words(w), {maxUnits: 300_000})
      const inText = w.map(String).join(', ')
      if (r.ok) run.innerHTML = `Runs here on <b>${esc(inText)}</b>: <b>${numbers(r.returnData).map(String).join(', ') || 'nothing'}</b> <span>${r.units.toLocaleString('en-GB')} compute units</span>`
      else if (r.error) run.innerHTML = `Runs here on <b>${esc(inText)}</b>: <span>needs more than 300,000 units to finish in the page</span>`
      else run.innerHTML = `Runs here on <b>${esc(inText)}</b>: stops with error ${r.code} <span>(${FAULT_NAME[Number(r.code)] ?? 'fault'})</span>`
    }
    if (window.requestIdleCallback) requestIdleCallback(go, {timeout: 400}); else setTimeout(go, 30)
  }

  function update(model) {
    if (!model?.pixels || !model.width) return
    pending = {width: model.width, height: model.height, pixels: Uint8Array.from(model.pixels)}
    fed = true
    if (queued) return
    // At most one compile per frame while a stroke is being painted.
    queued = true
    requestAnimationFrame(() => { queued = false; const m = pending; pending = null; if (m) compileNow(m) })
  }
  const onEvent = e => update(e.detail)
  window.addEventListener('piet:image', onEvent)

  // Static fallback: show the logo until the studio feeds a picture.
  setTimeout(async () => {
    if (fed) return
    try { const {readPng} = await import('./common.js'); const m = await readPng(new URL('./art/piet.png', import.meta.url).href); if (!fed) update(m) } catch {}
  }, 400)

  return {
    update,
    setInput(list) { words_ = list.map(BigInt); if (current?.ok) runLocal(current, token) },
    destroy() { cancelAnimationFrame(raf); window.removeEventListener('piet:image', onEvent); el.innerHTML = ''; el.classList.remove('bytes-host') },
    get last() { return current?.ok ? {sha256: fullSha, size: current.size, instructions: current.instructions, kind: current.kind, model: lastModel} : null },
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath()
}
// Dark text on light Piet colours, white on dark ones.
function ink(c) {
  const n = parseInt(c.slice(1), 16), l = .299 * (n >> 16) + .587 * (n >> 8 & 255) + .114 * (n & 255)
  return l > 150 ? '#101115' : '#ffffff'
}
