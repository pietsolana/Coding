// The Piet Index (#index). Every row is the painting itself: the program read
// from the network, rebuilt from that picture, and given a badge. Run plays the
// painting here in the browser with the reference interpreter.
//
// With the Piet service running it reads GET /api/index (read-only scans).
// Without it, it shows dist/index/local.json, a snapshot built from this
// repository's local-validator records, clearly labelled as such.
import {Machine, PALETTE, decode} from './piet.js'
import {reduced, chime} from './common.js'

export const status = 'built'

const BADGES = {
  match: ['Match', 'Byte-for-byte the build of this painting. Permanent.'],
  'match-but-upgradeable': ['Match · upgradeable', 'Same bytes, but a key can replace the program.'],
  differs: ['Differs', 'The deployed bytes are not this painting.'],
  gone: ['Gone', 'No program at this address any more.'],
  unreachable: ['Unreachable', 'The network could not be read. Nothing is claimed.'],
}
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c])
const short = id => id.slice(0, 4) + '…' + id.slice(-4)
const sleep = ms => new Promise(ok => setTimeout(ok, ms))
const dateText = iso => { try { return new Date(iso).toLocaleString('en-GB', {day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC'}) + ' UTC' } catch { return iso } }

function css() {
  if (document.querySelector('link[data-indexer]')) return
  const l = document.createElement('link')
  l.rel = 'stylesheet'; l.href = new URL('./indexer.css', import.meta.url).href; l.dataset.indexer = ''
  document.head.append(l)
}

async function getJson(url, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms)
  try {
    const r = await fetch(url, {cache: 'no-store', signal: ctl.signal})
    if (!r.ok || !/json/.test(r.headers.get('content-type') ?? '')) return null
    return await r.json()
  } catch { return null } finally { clearTimeout(t) }
}

async function imageOf(url) {
  const img = new Image()
  img.src = url
  await img.decode()
  const c = document.createElement('canvas')
  c.width = img.naturalWidth; c.height = img.naturalHeight
  const g = c.getContext('2d', {willReadFrequently: true})
  g.drawImage(img, 0, 0)
  return decode(g.getImageData(0, 0, c.width, c.height))
}

/** Normalises the service reply and the static snapshot into sections of rows. */
function sections(data, live) {
  const out = []
  for (const [name, n] of Object.entries(data.networks ?? {})) {
    if (live) {
      out.push({name, label: n.label, note: n.reachable ? `Read now from ${n.cluster === 'mainnet-beta' ? 'mainnet' : 'the network'} at slot ${n.slot ?? '…'}.` : `Could not read ${n.rpc ?? 'this network'}.`,
        groups: [{title: null, rows: (n.entries ?? []).map(e => ({...e, png: e.image, title: e.kind === 'settlement' ? 'Fee split (settlement)' : 'Calculator', label: n.label}))}]})
    } else {
      const groups = []
      if (n.recorded?.length) groups.push({title: 'As recorded at deploy', rows: n.recorded.map(e => ({...e, label: n.label}))})
      if (n.scan?.entries?.length) groups.push({title: `Badge check, ${dateText(n.scan.checkedAt)}`, sub: n.scan.what, rows: n.scan.entries.map(e => ({...e, label: n.label}))})
      out.push({name, label: n.label, note: n.note, groups})
    }
  }
  // Mainnet first: it is the one that matters, even when it is empty.
  return out.sort((a, b) => (b.name === 'mainnet-beta') - (a.name === 'mainnet-beta'))
}

function rowHtml(r, i) {
  const [badge, meaning] = BADGES[r.badge] ?? ['Unknown', '']
  const outs = r.preview?.numbers ?? []
  const split = outs.length ? `<span class="ix-k">100 →</span> ${outs.map(esc).join('<i>·</i>')}` : ''
  const who = r.recipients?.length ? `<ol class="ix-pay">${r.recipients.map((a, k) => `<li><span>${esc(outs[k] ?? '')}</span><code title="${esc(a)}">${esc(short(a))}</code></li>`).join('')}</ol>` : (r.kind === 'calculator' ? '<p class="ix-calc">Calculation only: returns the numbers, moves no funds.</p>' : '')
  return `<article class="ix-row" data-i="${i}" data-badge="${esc(r.badge)}" id="ix-${esc(r.programId)}">
    <div class="ix-art"><canvas width="1" height="1" role="img" aria-label="The painting for ${esc(r.title)}"></canvas></div>
    <div class="ix-main">
      <h3>${esc(r.title)}</h3>
      <p class="ix-id"><code title="${esc(r.programId)}">${esc(r.programId)}</code> <button type="button" class="ix-copy" aria-label="Copy program address">Copy</button></p>
      <p class="ix-meta"><span class="ix-net">${esc(r.label)}</span><span>${r.kind === 'settlement' ? 'Fee split' : 'Calculator'}</span>${r.source === 'recorded' ? '<span>as recorded</span>' : ''}</p>
    </div>
    <div class="ix-split">${split ? `<p class="ix-outs">${split}</p>` : ''}${who}</div>
    <div class="ix-verdict">
      <span class="ix-badge" data-badge="${esc(r.badge)}" title="${esc(meaning)}">${esc(badge)}</span>
      <p>${esc(r.reason)}</p>
    </div>
    <div class="ix-run">
      <label><span>Input</span><input inputmode="numeric" value="${esc(r.preview?.amount ?? '100')}" maxlength="12" aria-label="Input for ${esc(r.title)}"></label>
      <button type="button" class="btn dark compact ix-go" ${r.png ? '' : 'disabled'}><svg class="icon" aria-hidden="true"><use href="#i-play"/></svg>Run</button>
      <output class="ix-out"></output>
    </div>
  </article>`
}

export function mount(el) {
  css()
  el.innerHTML = `<div class="wrap ix">
    <header class="ix-head">
      <div class="kicker"><svg class="icon"><use href="#i-grid"/></svg>Piet Index</div>
      <h1>Every Piet program,<br> checked against its painting.</h1>
      <p class="ix-lede">Each row is the painting itself. The index reads the program from the network, rebuilds it from the picture with the pinned compiler, and says whether the bytes match. Press Run to play the painting right here.</p>
      <ul class="ix-legend">${Object.entries(BADGES).map(([k, [t, m]]) => `<li><span class="ix-badge" data-badge="${k}">${t}</span>${esc(m)}</li>`).join('')}</ul>
      <p class="ix-mode" aria-live="polite">Loading…</p>
    </header>
    <div class="ix-body"></div>
  </div>`
  const mode = el.querySelector('.ix-mode'), body = el.querySelector('.ix-body')
  let rows = []

  async function load() {
    const live = await getJson('/api/index', 30000)
    const data = live?.networks ? live : await getJson(new URL('./index/local.json', import.meta.url).href, 8000)
    if (!data?.networks) { mode.textContent = 'The index data could not be loaded in this copy of the site.'; return }
    mode.innerHTML = live?.networks
      ? `<b>Live</b> from the Piet service, checked ${esc(dateText(live.checkedAt))}. Read-only: nothing is signed or sent.`
      : '<b>Snapshot</b> The Piet service is not running here, so this is the record kept in the repository: local-validator deployments and the last badge check. Mainnet is shown as it is today.'
    const secs = sections(data, !!live?.networks)
    rows = []
    body.innerHTML = secs.map(s => {
      const groups = s.groups.filter(g => g.rows.length)
      const inner = groups.length ? groups.map(g => `${g.title ? `<h3 class="ix-group">${esc(g.title)}</h3>` : ''}${g.sub ? `<p class="ix-sub">${esc(g.sub)}</p>` : ''}<div class="ix-rows">${g.rows.map(r => { rows.push(r); return rowHtml(r, rows.length - 1) }).join('')}</div>`).join('')
        : s.name === 'mainnet-beta'
          ? `<div class="ix-empty"><div class="ix-empty-art" aria-hidden="true">${Array.from({length: 24}, (_, i) => `<i style="--d:${i}"></i>`).join('')}</div><p><b>No Piet programs on mainnet yet.</b> The index checks mainnet with read-only calls. The first painting deployed there will appear here with its badge, and nothing appears before it is real.</p></div>`
          : '<p class="ix-sub">No programs recorded on this network.</p>'
      return `<section class="ix-net-sec" data-net="${esc(s.name)}"><div class="ix-net-head"><h2>${esc(s.label)}</h2><p>${esc(s.note ?? '')}</p></div>${inner}</section>`
    }).join('')
    body.querySelectorAll('.ix-row').forEach(art => wire(art, rows[+art.dataset.i]))
    if (target) open(target)
  }

  function wire(art, r) {
    const canvas = art.querySelector('canvas'), out = art.querySelector('.ix-out'), input = art.querySelector('input'), go = art.querySelector('.ix-go')
    let image = null, token = 0
    const paint = (pos = -1) => {
      if (!image) return
      const s = 8, W = image.width, H = image.height
      canvas.width = W * s; canvas.height = H * s
      const g = canvas.getContext('2d')
      for (let i = 0; i < image.pixels.length; i++) { g.fillStyle = PALETTE[image.pixels[i]]; g.fillRect(i % W * s, Math.floor(i / W) * s, s, s) }
      if (pos >= 0 && art.machine) {
        const cells = art.machine.blocks[pos]?.cells ?? [pos]
        g.lineWidth = 2; g.strokeStyle = '#fff'; g.shadowColor = '#000a'; g.shadowBlur = 4
        for (const c of cells) g.strokeRect(c % W * s + 1, Math.floor(c / W) * s + 1, s - 2, s - 2)
      }
    }
    if (r.png) imageOf(r.png).then(m => { image = m; paint() }).catch(() => { art.querySelector('.ix-art').classList.add('none') })
    else art.querySelector('.ix-art').classList.add('none')
    art.querySelector('.ix-copy').onclick = async e => { try { await navigator.clipboard.writeText(r.programId); e.target.textContent = 'Copied' } catch { e.target.textContent = 'Select it' } setTimeout(() => { e.target.textContent = 'Copy' }, 1500) }
    go.onclick = async () => {
      if (!image) return
      const me = ++token, value = input.value.trim()
      if (!/^\d{1,12}$/.test(value)) { out.textContent = 'Enter a whole number.'; return }
      const m = new Machine(image, value)
      art.machine = m; out.replaceChildren(); art.classList.add('running')
      while (!m.done && me === token) {
        const len = m.output.length
        m.step()
        if (m.output.length > len) {
          const b = document.createElement('b'), t = m.output.slice(len)
          b.textContent = t === '\n' ? '·' : t
          b.style.setProperty('--c', PALETTE[image.pixels[m.last >= 0 ? m.last : m.pos]])
          out.append(b); chime(out.childElementCount)
        }
        if (!reduced.matches) { paint(m.pos); await sleep(70) }
      }
      if (me !== token) return
      art.classList.remove('running'); paint()
      if (m.error) out.append(Object.assign(document.createElement('em'), {textContent: m.error}))
    }
  }

  let target = null
  function open(id) {
    target = id
    const row = id && document.getElementById('ix-' + id)
    if (!row) return
    row.classList.add('focus')
    row.scrollIntoView({block: 'center', behavior: reduced.matches ? 'instant' : 'smooth'})
  }
  mount.open = open
  load()
}

/** #index/<programId> highlights one row. */
export function open(sub) { if (sub && mount.open) mount.open(sub) }
