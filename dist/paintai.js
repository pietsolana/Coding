// "Say it. It paints it." Type what a program should do; the painter lays the
// colours down block by block, then every proof input is run through the real
// interpreter (piet.js) and the browser copy of the Solana compiler. Only a
// picture that does exactly what was asked is offered to open or save.
// No backend and no model call: the request is read by a fixed parser
// (paintcore.js), so the same words always give the same picture.
import {Machine, PALETTE} from './piet.js'
import {paint, AGENT_PROMPTS} from './paintcore.js'
import {draw, pngLink, saveFallback, reduced, chime} from './common.js'

export const status = 'built'

const CHIPS = [
  ['70/30 split', 'Paint me a 70/30 split between two wallets'],
  ['Three wallets', 'Split 50/30/20 between three wallets'],
  ['Say gm', 'Print "gm"'],
  ['Countdown', 'Count down from 10'],
  ['x × 3 + 7', 'x * 3 + 7'],
  ['Even four ways', 'Split evenly between 4 wallets'],
]
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const sleep = ms => new Promise(ok => setTimeout(ok, ms))
const svg = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`

function css() {
  if (document.querySelector('link[data-paintai]')) return
  const l = document.createElement('link')
  l.rel = 'stylesheet'; l.href = new URL('./paintai.css', import.meta.url).href; l.dataset.paintai = ''
  document.head.append(l)
}

/** Each block in the order the program first reaches it, with the step it takes leaving it. */
function strokes(image, input) {
  const m = new Machine(image, input), seen = new Map(), list = []
  const note = (block, action) => { if (!block) return; if (!seen.has(block)) { seen.set(block, list.length); list.push({cells: block.cells.slice(), action}) } }
  while (!m.done) {
    const block = m.blocks[m.pos]
    if (!m.step()) { note(block, 'Stop'); break }
    note(block, m.action)
  }
  const covered = new Set(list.flatMap(s => s.cells))
  const rest = []
  for (let i = 0; i < image.pixels.length; i++) if (!covered.has(i)) rest.push(i)
  return {list, rest}
}

const pretty = out => out.split('\n').map(esc).join('<i>·</i>')

export function mount(el) {
  css()
  el.classList.add('pa')
  el.innerHTML = `
    <form class="pa-ask" autocomplete="off">
      <label class="pa-label" for="pa-in">${svg('brush')}Tell the painter</label>
      <div class="pa-row">
        <input id="pa-in" class="pa-in" maxlength="200" spellcheck="false" placeholder="Paint me a 70/30 split between two wallets" value="Paint me a 70/30 split between two wallets">
        <button class="btn dark compact pa-go" type="submit">Paint it</button>
      </div>
      <div class="pa-chips" role="list">${CHIPS.map(([t, q]) => `<button type="button" role="listitem" class="pa-chip" data-q="${esc(q)}">${esc(t)}</button>`).join('')}</div>
    </form>
    <div class="pa-board">
      <figure class="pa-easel">
        <div class="pa-stage"><canvas class="pa-canvas" role="img" aria-label="The painting"></canvas></div>
        <figcaption class="pa-caption" aria-live="polite"><span class="pa-stroke">Waiting for a request</span><span class="pa-size"></span></figcaption>
      </figure>
      <div class="pa-side">
        <p class="pa-heard" aria-live="polite"></p>
        <ol class="pa-proof" aria-label="Proof"></ol>
        <p class="pa-compiler"></p>
        <div class="pa-out" aria-live="polite"></div>
        <div class="pa-actions">
          <button type="button" class="btn outline compact pa-studio" disabled>${svg('grid')}Open in Studio</button>
          <a class="btn outline compact pa-save" href="#" download="piet.png" aria-disabled="true">${svg('save')}Save PNG</a>
          <button type="button" class="btn compact pa-repaint" disabled title="Same program, new colours">Repaint</button>
        </div>
      </div>
    </div>
    <details class="pa-agents">
      <summary>Ask an AI agent instead <span>MCP · read-only</span></summary>
      <p>The same painter is a tool in the Piet MCP server: <code>paint_program</code> paints and proves, <code>explain_failure</code> points at the pixel behind a failed transaction. Paste one of these into Claude, ChatGPT or any MCP client.</p>
      <div class="pa-prompts">${AGENT_PROMPTS.map((p, i) => `<div class="pa-prompt"><b>${esc(p.title)}</b><code>${esc(p.setup)}</code><p>${esc(p.prompt)}</p><button type="button" class="pa-copy" data-i="${i}">Copy prompt</button></div>`).join('')}</div>
    </details>`

  const $ = s => el.querySelector(s)
  const form = $('.pa-ask'), input = $('.pa-in'), canvas = $('.pa-canvas'), stage = $('.pa-stage')
  const strokeEl = $('.pa-stroke'), sizeEl = $('.pa-size'), heard = $('.pa-heard'), proofEl = $('.pa-proof'), compilerEl = $('.pa-compiler'), out = $('.pa-out')
  const studioBtn = $('.pa-studio'), save = $('.pa-save'), repaint = $('.pa-repaint')
  saveFallback(save)

  let token = 0, current = null, start = null, born = null, pointer = null, frame = 0, url = ''

  // ---------------------------------------------------------------- drawing
  function render() {
    frame = 0
    if (!current) return
    const {image} = current, W = image.width, H = image.height
    const r = stage.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2)
    const w = Math.max(1, Math.round(r.width * d)), h = Math.max(1, Math.round(r.height * d))
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
    // Square codels, centred, whatever shape the stage ends up.
    const cell = Math.min(w / W, h / H), ox = (w - cell * W) / 2, oy = (h - cell * H) / 2
    const g = canvas.getContext('2d'), cw = cell, ch = cell, now = performance.now()
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h); g.translate(ox, oy)
    let again = false
    for (let i = 0; i < image.pixels.length; i++) {
      const x = i % W * cw, y = Math.floor(i / W) * ch, t = born[i]
      if (t < 0 || t > now) { g.fillStyle = '#e6e8ef'; g.fillRect(x + cw * .44, y + ch * .44, cw * .12, ch * .12); if (t > now) again = true; continue }
      const k = Math.min(1, (now - t) / 260), e = 1 - Math.pow(1 - k, 3), s = .2 + .8 * e + Math.sin(k * Math.PI) * .12
      if (k < 1) again = true
      g.fillStyle = PALETTE[image.pixels[i]]
      g.fillRect(x + cw * (1 - s) / 2, y + ch * (1 - s) / 2, cw * s + .6, ch * s + .6)
      if (k < 1) { g.fillStyle = `rgba(255,255,255,${(1 - e) * .7})`; g.fillRect(x, y, cw + .6, ch + .6) }
    }
    if (pointer) {
      const cells = pointer.cells
      g.save(); g.lineWidth = Math.max(2, cw * .16); g.strokeStyle = '#fff'; g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 6
      for (const c of cells) {
        const x = c % W, y = Math.floor(c / W), has = (dx, dy) => cells.includes((y + dy) * W + x + dx) && x + dx >= 0 && x + dx < W
        g.beginPath()
        if (!has(0, -1)) { g.moveTo(x * cw, y * ch); g.lineTo((x + 1) * cw, y * ch) }
        if (!has(0, 1)) { g.moveTo(x * cw, (y + 1) * ch); g.lineTo((x + 1) * cw, (y + 1) * ch) }
        if (!has(-1, 0)) { g.moveTo(x * cw, y * ch); g.lineTo(x * cw, (y + 1) * ch) }
        if (!has(1, 0)) { g.moveTo((x + 1) * cw, y * ch); g.lineTo((x + 1) * cw, (y + 1) * ch) }
        g.stroke()
      }
      g.restore()
    }
    if (again) frame = requestAnimationFrame(render)
  }
  const kick = () => { if (!frame) frame = requestAnimationFrame(render) }
  new ResizeObserver(kick).observe(stage)

  // ---------------------------------------------------------------- flow
  function reset(message) {
    heard.innerHTML = message ?? ''
    proofEl.replaceChildren(); compilerEl.textContent = ''; out.replaceChildren()
    studioBtn.disabled = true; repaint.disabled = true
    save.setAttribute('aria-disabled', 'true'); save.removeAttribute('href')
  }

  async function go(request, colour = null) {
    const me = ++token
    const r = paint(request, colour == null ? {} : {start: colour})
    if (!r.ok) {
      reset(`<span class="pa-no">${esc(r.error)}</span>`)
      if (!current) strokeEl.textContent = 'Nothing painted'
      return
    }
    current = r; start = colour
    reset(`<b>I heard:</b> ${esc(r.spec.summary)}. <span>${esc(r.spec.detail)}</span>`)
    const {image} = r, W = image.width, H = image.height
    stage.style.aspectRatio = W + ' / ' + H
    sizeEl.textContent = `${W} × ${H} codels`
    born = new Float64Array(W * H).fill(-1); pointer = null
    const {list, rest} = strokes(image, r.proof.runs[0].input)
    const fast = reduced.matches
    // Lay the strokes down: one block at a time, each with the step it encodes.
    const per = fast ? 0 : Math.max(28, Math.min(110, 2600 / list.length))
    let t = performance.now() + 60
    for (const s of list) { s.cells.forEach((c, j) => { born[c] = t + j * Math.min(14, per / s.cells.length) }); s.at = t; t += per }
    rest.forEach((c, j) => { born[c] = t + (fast ? 0 : (j % 40) * 6) })
    kick()
    if (!fast) {
      for (const [i, s] of list.entries()) {
        if (me !== token) return
        strokeEl.innerHTML = `<b>${String(i + 1).padStart(2, '0')}</b> ${esc(s.action)}${s.cells.length > 1 ? ` <em>${s.cells.length} codels</em>` : ''}`
        if (i % 3 === 0) chime(i)
        await sleep(per)
      }
      await sleep(320)
    }
    if (me !== token) return
    strokeEl.innerHTML = `<b>${list.length}</b> strokes painted. Checking…`
    // Proof 1: the reference interpreter on every input.
    for (const run of r.proof.runs) {
      if (me !== token) return
      const li = document.createElement('li')
      li.className = run.match ? 'ok' : 'bad'
      li.innerHTML = `<span>${run.input === '' ? 'run' : 'input ' + esc(run.input)}</span><b>${pretty(run.output)}</b><em>${run.match ? '✓' : '✗'}</em>`
      proofEl.append(li)
      if (!fast) await sleep(140)
    }
    // Proof 2: the browser copy of the Solana compiler.
    try {
      const {check} = await import('./compiler/core.mjs')
      if (me !== token) return
      if (r.spec.kind === 'text') compilerEl.innerHTML = '<span>Solana compiler</span> Text pictures run in the browser. A Solana program returns numbers.'
      else {
        const c = check(image)
        compilerEl.innerHTML = c.ok
          ? `<span>Solana compiler</span> compiles as a ${c.kind === 'machine' ? 'state machine' : 'straight line'} with ${esc(c.outputs)} output${c.outputs === 1 ? '' : 's'}${r.spec.kind === 'split' ? '. Add a wallet per share to make it a settlement program.' : '.'}`
          : `<span>Solana compiler</span> ${esc(c.error.message)}`
        compilerEl.classList.toggle('bad', !c.ok)
      }
    } catch { compilerEl.innerHTML = '<span>Solana compiler</span> not available in this copy of the site.' }
    // Hand it over.
    const pixel = document.createElement('canvas')
    draw(pixel, image)
    const name = 'piet-' + (r.spec.kind === 'text' ? r.spec.text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'text' : r.spec.kind) + '.png'
    pngLink(save, pixel, name); url = save.href
    save.removeAttribute('aria-disabled')
    studioBtn.disabled = false; repaint.disabled = false
    strokeEl.innerHTML = `<b>Proved</b> on ${r.proof.runs.length} input${r.proof.runs.length === 1 ? '' : 's'}. Running it…`
    await play(me, image, r.proof.runs[0].input)
  }

  async function play(me, image, value) {
    const m = new Machine(image, value)
    out.innerHTML = `<span class="pa-out-label">${value === '' ? 'Output' : 'Input ' + esc(value) + ' →'}</span>`
    const line = document.createElement('b'); out.append(line)
    const fast = reduced.matches, budget = 220
    while (!m.done && me === token) {
      const len = m.output.length
      m.step()
      if (m.output.length > len) {
        const chunk = m.output.slice(len)
        const span = document.createElement('span')
        span.textContent = chunk === '\n' ? ' · ' : chunk
        span.style.setProperty('--c', PALETTE[image.pixels[m.last >= 0 ? m.last : m.pos]])
        line.append(span)
      }
      if (!fast && m.steps < budget) { pointer = m.blocks[m.pos] ?? null; kick(); await sleep(m.steps < 40 ? 90 : 35) }
    }
    if (me !== token) return
    pointer = null; kick()
    strokeEl.innerHTML = `<b>Done</b> ${m.steps} steps. ${m.error ? esc(m.error) : 'Same picture, same answer, every time.'}`
  }

  async function openInStudio() {
    if (!current || !url) return
    const blob = await (await fetch(url)).blob()
    const file = new File([blob], save.download || 'piet.png', {type: 'image/png'})
    location.hash = '#studio'
    for (let i = 0; i < 50; i++) {
      const up = document.getElementById('upload'), studio = document.getElementById('studio')
      if (up && studio && !studio.hidden && document.getElementById('drawing')) {
        try { const dt = new DataTransfer(); dt.items.add(file); up.files = dt.files; up.dispatchEvent(new Event('change')) } catch { save.click() }
        return
      }
      await sleep(100)
    }
  }

  form.addEventListener('submit', e => { e.preventDefault(); go(input.value) })
  el.querySelectorAll('.pa-chip').forEach(b => b.addEventListener('click', () => { input.value = b.dataset.q; go(b.dataset.q) }))
  repaint.addEventListener('click', () => go(input.value, ((start ?? -1) + 5) % 18))
  studioBtn.addEventListener('click', openInStudio)
  save.addEventListener('click', e => { if (save.getAttribute('aria-disabled') === 'true') e.preventDefault() })
  el.querySelectorAll('.pa-copy').forEach(b => b.addEventListener('click', async () => {
    const p = AGENT_PROMPTS[+b.dataset.i]
    try { await navigator.clipboard.writeText(p.prompt); b.textContent = 'Copied' } catch { b.textContent = 'Select and copy the text above' }
    setTimeout(() => { b.textContent = 'Copy prompt' }, 1800)
  }))
  // Paint the example once the section is on screen.
  const seen = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { seen.disconnect(); go(input.value) } }, {threshold: .2})
  seen.observe(el)
}
