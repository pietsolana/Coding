// Home page motion. The page is the program: everything that moves here is
// the real interpreter running a real PNG (the hero strip, the loop, the
// gallery) or follows its real rules (the footer halt, the trail). With
// reduced motion each piece shows its final state.
import {Machine,PALETTE,WHITE,BLACK,OPS,command} from './piet.js'
import {$,$$,draw,readPng,reduced,works,urlFor, saveFallback } from './common.js'

// Steps the interpreter has really run on this page, shown in the footer.
let ran = 0
const listeners = new Set()
const count = n => { ran += n; for(const f of listeners)f() }
const sleep = ms => new Promise(r=>setTimeout(r,ms))
const visible = (el, fn, threshold=.2) => new IntersectionObserver(es=>fn(es[0].isIntersecting),{threshold}).observe(el)

const VIVID = ['#2852ff','#ff0000','#00c000','#ff00ff','#00c0c0','#d9a400','#c000c0','#0000c0']
let mounted = false

export function mountHome(){
  if(mounted)return
  mounted = true
  reveals()
  countUps()
  loops().catch(()=>{})
  wordmark()
  trail()
  strip().catch(()=>{})
  gallery()
  halt()
  names()
  wallUi()
  import('./live.js').then(m=>m.mountLive(count,{outline,arrow,grid})).catch(()=>{})
}

// ---------------------------------------------------------------- reveals
function reveals(){
  const extra = $$('#how .feature-intro, #gallery .gallery-heading, #paid .gallery-heading, #solana .feature-intro')
  for(const el of extra)el.classList.add('reveal')
  const els = $$('.reveal')
  if(reduced.matches||!('IntersectionObserver' in window)){for(const el of els)el.classList.add('in');return}
  const io = new IntersectionObserver(es=>{for(const e of es)if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}},{threshold:.12,rootMargin:'0px 0px -6% 0px'})
  for(const el of els){
    // Anything already on screen (or above it) shows at once.
    if(el.getBoundingClientRect().top<innerHeight)el.classList.add('in')
    else io.observe(el)
  }
}

// ---------------------------------------------------------------- count-ups
function countUps(){
  const box = $('#loop-stats'); if(!box)return
  const nums = $$('[data-count]',box)
  if(reduced.matches||!('IntersectionObserver' in window))return
  for(const b of nums)b.textContent='0'
  const io = new IntersectionObserver(es=>{
    if(!es.some(e=>e.isIntersecting))return
    io.disconnect()
    const t0 = performance.now()
    const tick = t=>{
      const k = Math.min(1,(t-t0)/1300), ease = 1-Math.pow(1-k,3)
      for(const b of nums)b.textContent=String(Math.round(Number(b.dataset.count)*ease))
      if(k<1)requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  },{threshold:.3})
  io.observe(box)
}

// ---------------------------------------------------------------- live loop
async function loops(){
  const cnv = $('#loop-canvas'), fx = $('#loop-fx'); if(!cnv)return
  const model = await readPng('art/loop.png')
  draw(cnv,model)
  const W = model.width, H = model.height
  const out = $('#loop-out'), stack = $('#loop-stack'), action = $('#loop-action'), meta = $('#loop-meta'), nOut = $('#loop-n')
  let n = 5, m = null, timer = 0, visible = false, trailCells = [], printed = 0, laps = 0
  const ctx = fx.getContext('2d')

  const size = ()=>{
    const r = fx.getBoundingClientRect(), d = devicePixelRatio||1
    fx.width = Math.round(r.width*d); fx.height = Math.round(r.height*d)
    paint()
  }
  const paint = ()=>{
    ctx.clearRect(0,0,fx.width,fx.height)
    if(!m)return
    const cw = fx.width/W, ch = fx.height/H, pad = Math.max(1.5,cw*.06)
    trailCells.forEach((c,i)=>{
      const a = (i+1)/trailCells.length*.35
      ctx.fillStyle = `rgba(255,255,255,${a})`
      ctx.fillRect(c%W*cw+pad*2,Math.floor(c/W)*ch+pad*2,cw-pad*4,ch-pad*4)
    })
    const block = m.blocks[m.pos]?.cells ?? [m.pos]
    ctx.lineWidth = pad*1.6; ctx.strokeStyle = '#fff'; ctx.shadowColor = '#fff'; ctx.shadowBlur = cw*.35
    for(const c of block)ctx.strokeRect(c%W*cw+pad,Math.floor(c/W)*ch+pad,cw-pad*2,ch-pad*2)
    ctx.shadowBlur = 0
    // Direction pointer: a small arrow inside the current codel.
    const x = m.pos%W*cw+cw/2, y = Math.floor(m.pos/W)*ch+ch/2, r = Math.min(cw,ch)*.2
    const ang = [0,Math.PI/2,Math.PI,-Math.PI/2][m.dp]
    ctx.save(); ctx.translate(x,y); ctx.rotate(ang); ctx.fillStyle = '#101115'
    ctx.beginPath(); ctx.moveTo(r,0); ctx.lineTo(-r*.8,r*.8); ctx.lineTo(-r*.8,-r*.8); ctx.closePath(); ctx.fill(); ctx.restore()
  }
  const render = ()=>{
    stack.innerHTML = m.stack.slice(-6).map(v=>`<i>${v}</i>`).join('') || '<span class="loop-label" style="margin:0">empty</span>'
    action.textContent = m.done ? (m.error ? m.error : 'Done') : m.action
    meta.textContent = `Lap ${laps} · ${m.steps} ${m.steps===1?'step':'steps'}`
    paint()
  }
  const start = ()=>{
    m = new Machine(model,String(n)); trailCells = []; printed = 0; laps = 0
    out.innerHTML = ''; nOut.textContent = n
    render()
  }
  const stepOnce = ()=>{
    trailCells.push(m.pos); if(trailCells.length>10)trailCells.shift()
    const before = m.output.length, steps = m.steps
    m.step()
    count(m.steps-steps)
    if(m.output.length>before){
      const value = m.output.slice(before)
      const colour = PALETTE[model.pixels[m.last>=0?m.last:m.pos]]
      const b = document.createElement('b')
      b.textContent = value.trim()||value
      b.style.background = colour===PALETTE[WHITE]||colour===PALETTE[BLACK] ? '#2852ff' : VIVID[printed%VIVID.length]
      out.append(b); printed++; laps++
    }
    render()
  }
  const loop = ()=>{
    clearTimeout(timer)
    if(!visible)return
    if(m.done){ timer = setTimeout(()=>{ n = n>=9?3:n+1; start(); loop() },2200); return }
    stepOnce()
    timer = setTimeout(loop, 150)
  }
  const finish = ()=>{ while(!m.done)stepOnce() }

  // Click a pixel to repaint it: the picture changes, so the program changes.
  const original = model.pixels.slice()
  const card = $('.loop-card'), hint = document.createElement('div')
  hint.className = 'loop-hint'
  hint.innerHTML = '<span>Click a pixel to repaint it.</span><button type="button" hidden>Restore picture</button>'
  $('.loop-grid').after(hint)
  const reset = $('button',hint), verdict = $('span',hint)
  const judge = ()=>{
    const t = new Machine(model,String(n)).run()
    const out = t.output.trim()
    if(/step limit/.test(t.error))return 'Now it never finishes: the pointer goes round for ever.'
    if(t.error)return 'Now it stops early: '+t.error
    if(!out)return 'Now it prints nothing and stops after '+t.steps+' steps.'
    return 'Now it prints '+[...out].join(' ')+' in '+t.steps+' steps.'
  }
  $('.loop-stage').addEventListener('click',e=>{
    const r = fx.getBoundingClientRect()
    const x = Math.floor((e.clientX-r.left)/r.width*W), y = Math.floor((e.clientY-r.top)/r.height*H)
    if(x<0||y<0||x>=W||y>=H)return
    const i = y*W+x
    model.pixels[i] = (model.pixels[i]+1)%20
    draw(cnv,model)
    const same = model.pixels.every((p,k)=>p===original[k])
    reset.hidden = same
    verdict.textContent = same ? 'Back to the original picture.' : judge()
    start(); if(reduced.matches)finish(); loop()
  })
  reset.onclick = ()=>{
    original.forEach((p,k)=>{ model.pixels[k] = p }); draw(cnv,model)
    reset.hidden = true; verdict.textContent = 'Click a pixel to repaint it.'
    start(); if(reduced.matches)finish(); loop()
  }
  $('.loop-stage').title = 'Click a pixel to repaint it'

  $('#loop-less').onclick = ()=>{ n = Math.max(1,n-1); start(); if(reduced.matches)finish(); loop() }
  $('#loop-more').onclick = ()=>{ n = Math.min(12,n+1); start(); if(reduced.matches)finish(); loop() }
  new ResizeObserver(size).observe(fx)
  start()
  if(reduced.matches){ finish(); return }
  new IntersectionObserver(es=>{ visible = es[0].isIntersecting; loop() },{threshold:.25}).observe($('.loop-card'))
}

// ---------------------------------------------------------------- wordmark
function wordmark(){
  const img = $('#headline img'); if(!img||reduced.matches)return
  const cols = 24, rows = 7, cells = cols*rows, c = document.createElement('canvas')
  c.width = cols*10; c.height = rows*10
  const g = c.getContext('2d'), order = [...Array(cells).keys()]
  // Fill roughly left to right, with some scatter, like codels being painted.
  order.sort((a,b)=>(a%cols+Math.random()*6)-(b%cols+Math.random()*6))
  let shown = 0
  img.classList.add('assemble')
  const frame = ()=>{
    shown = Math.min(cells,shown+Math.ceil(cells/22))
    g.fillStyle = '#000'
    for(let i=0;i<shown;i++){ const k = order[i]; g.fillRect(k%cols*10,Math.floor(k/cols)*10,10,10) }
    img.style.setProperty('--mask',`url(${c.toDataURL()})`)
    if(shown<cells)requestAnimationFrame(frame)
    else img.classList.remove('assemble')
  }
  g.clearRect(0,0,c.width,c.height)
  img.style.setProperty('--mask',`url(${c.toDataURL()})`)
  setTimeout(()=>requestAnimationFrame(frame),250)
}

// ---------------------------------------------------------------- codel trail
function trail(){
  const hero = $('.hero'); if(!hero||reduced.matches||!matchMedia('(pointer:fine)').matches)return
  const cnv = document.createElement('canvas'); cnv.className = 'codel-trail'; cnv.setAttribute('aria-hidden','true')
  document.body.append(cnv)
  const g = cnv.getContext('2d'), GRID = innerWidth<=820 ? 19 : 22, life = 650
  let dots = [], raf = 0, last = '', prev = -1, wrote = [], quiet = 0
  const hud = document.createElement('div'); hud.className = 'trail-hud'; hud.setAttribute('aria-hidden','true')
  document.body.append(hud)
  const fit = ()=>{ const d = devicePixelRatio||1; cnv.width = innerWidth*d; cnv.height = innerHeight*d; g.setTransform(d,0,0,d,0,0) }
  fit(); addEventListener('resize',fit)
  const tick = t=>{
    g.clearRect(0,0,innerWidth,innerHeight)
    dots = dots.filter(p=>t-p.t<life)
    for(const p of dots){
      const k = 1-(t-p.t)/life
      g.globalAlpha = k*.9; g.fillStyle = p.c
      const s = (GRID-6)*(.55+.45*k)
      g.fillRect(p.x+(GRID-s)/2,p.y+(GRID-s)/2,s,s)
    }
    g.globalAlpha = 1
    raf = dots.length ? requestAnimationFrame(tick) : 0
  }
  hero.addEventListener('pointermove',e=>{
    if(e.target.closest('a,button'))return
    const r = hero.getBoundingClientRect()
    // Centre each codel on a dot of the hero's grid (22 px tiles centred on the hero).
    const cx = r.left+r.width/2, cy = r.top+r.height/2
    const gx = Math.round((e.clientX-cx)/GRID), gy = Math.round((e.clientY-cy)/GRID)
    const x = cx+gx*GRID-GRID/2, y = cy+gy*GRID-GRID/2, key = gx+','+gy
    if(key===last)return
    last = key
    // Each square is a real Piet colour; stepping from one to the next is a command.
    const idx = ((gx*5+gy*7)%18+18)%18
    if(prev>=0){
      wrote.push(OPS[command(prev,idx)]); if(wrote.length>3)wrote.shift()
      hud.textContent = 'You wrote: '+wrote.join(' · ')
      hud.style.transform = `translate(${e.clientX+18}px,${e.clientY+20}px)`
      hud.classList.add('on'); clearTimeout(quiet); quiet = setTimeout(()=>{ hud.classList.remove('on'); wrote = []; prev = -1 },1100)
    }
    prev = idx
    dots.push({x,y,t:performance.now(),c:PALETTE[idx]})
    if(dots.length>60)dots.shift()
    if(!raf)raf = requestAnimationFrame(tick)
  })
  hero.addEventListener('pointerleave',()=>{ hud.classList.remove('on'); prev = -1; wrote = [] })
  addEventListener('scroll',()=>{ dots = []; hud.classList.remove('on') },{passive:true})
}

// Outline a set of cells on a grid, drawing only the outside edges.
function outline(g, cells, rect, width){
  const set = new Set(cells.map(c=>c.i))
  g.beginPath()
  for(const c of cells){
    const [x0,y0,x1,y1] = rect(c)
    const has = d => set.has(d)
    if(!has(c.up))  {g.moveTo(x0,y0);g.lineTo(x1,y0)}
    if(!has(c.down)){g.moveTo(x0,y1);g.lineTo(x1,y1)}
    if(!has(c.left)){g.moveTo(x0,y0);g.lineTo(x0,y1)}
    if(!has(c.right)){g.moveTo(x1,y0);g.lineTo(x1,y1)}
  }
  g.lineWidth = width; g.stroke()
}
function arrow(g, cx, cy, r, dp, fill='#101115'){
  g.save(); g.translate(cx,cy); g.rotate([0,Math.PI/2,Math.PI,-Math.PI/2][dp]); g.fillStyle = fill
  g.beginPath(); g.moveTo(r,0); g.lineTo(-r*.8,r*.8); g.lineTo(-r*.8,-r*.8); g.closePath(); g.fill(); g.restore()
}
// Neighbour indexes for a W×H grid, used by outline().
const grid = (W,H) => i => ({i, up:i>=W?i-W:-1, down:i<W*(H-1)?i+W:-1, left:i%W?i-1:-1, right:i%W<W-1?i+1:-1})

// ---------------------------------------------------------------- hero strip
// The bottom two rows of the rainbow under the hero are art/strip.png, a
// real program. The pointer walks it, the cubes hop to its colours, and it
// prints PIET before it boxes itself in and stops.
async function strip(){
  const band = $('.spectrum'); if(!band)return
  const model = await readPng('art/strip.png')
  const W = model.width, H = model.height
  const fx = document.createElement('canvas'); fx.className = 'strip-fx'; fx.setAttribute('aria-hidden','true')
  const tag = document.createElement('div'); tag.className = 'strip-tag'
  tag.innerHTML = '<b>▸</b> <span class="t-what">This strip is a program</span><span class="t-act"></span><span class="t-out"></span>'
  band.append(fx, tag)
  const g = fx.getContext('2d'), act = $('.t-act',tag), out = $('.t-out',tag)
  // Cubes around the sculpture, by Piet hue: red, yellow, green, cyan, blue, magenta.
  const cubes = ['.space.f','.space.a','.space.e','.space.b','.space.d','.space.c'].map(s=>$(s+' img'))
  let geo = null, m = null, timer = 0, shown = false
  const layout = ()=>{
    const width = fx.clientWidth, height = fx.clientHeight
    const dpr = Math.min(devicePixelRatio,2), w = fx.width = Math.round(width*dpr), h = fx.height = Math.round(height*dpr)
    const total = Math.round(Math.min(w/(dpr*11),76)), size = w/total
    if(total < W+6){ geo = null; tag.hidden = true; g.clearRect(0,0,w,h); return }
    const start = Math.round((total-W)/2)
    geo = {w,h,size,start,dpr}
    tag.hidden = false
    tag.style.left = (start*size/dpr)+'px'
    tag.style.bottom = (2*size/dpr+10)+'px'
    paint()
  }
  const rect = c => {
    const i = c.i ?? c, x = i%W, y = Math.floor(i/W), j = H-1-y, {size,start,h} = geo
    return [Math.round((start+x)*size), Math.round(h-(j+1)*size), Math.round((start+x+1)*size), Math.round(h-j*size)]
  }
  const near = grid(W,H)
  const paint = ()=>{
    if(!geo)return
    g.clearRect(0,0,geo.w,geo.h)
    for(let i=0;i<W*H;i++){ const [a,b,c,d] = rect(i); g.fillStyle = PALETTE[model.pixels[i]]; g.fillRect(a,b,c-a,d-b) }
    // A frame marks the inset: these cells are the program, the rest is art.
    const [l,t] = rect(0), [,,r,bt] = rect(W*H-1), lw = Math.max(2,Math.round(geo.dpr*2))
    g.strokeStyle = '#101115'; g.lineWidth = lw; g.strokeRect(l-lw/2,t-lw/2,r-l+lw,bt-t+lw)
    if(!m)return
    g.strokeStyle = '#fff'; g.shadowColor = '#0006'; g.shadowBlur = 6
    outline(g, m.blocks[m.pos].cells.map(near), rect, Math.max(2,geo.size*.14))
    g.shadowBlur = 0
    const [a,b,c,d] = rect(m.pos)
    arrow(g,(a+c)/2,(b+d)/2,geo.size*.24,m.dp)
  }
  const hop = colour => {
    if(colour>=18)return
    const img = cubes[Math.floor(colour/3)]; if(!img)return
    img.classList.remove('hop'); void img.offsetWidth; img.classList.add('hop')
  }
  const run = async ()=>{
    clearTimeout(timer)
    if(!shown||!geo)return
    m = new Machine(model); out.textContent = ''; act.textContent = ''
    paint()
    while(shown && !m.done){
      await sleep(420)
      if(!shown)return
      const before = m.steps
      m.step(); count(m.steps-before)
      act.textContent = m.done ? '' : ' · '+m.action
      out.textContent = m.output ? ' · prints '+m.output : ''
      hop(model.pixels[m.pos])
      paint()
    }
    if(!shown)return
    act.textContent = ' · boxed in, stopped'
    timer = setTimeout(run, 3800)
  }
  new ResizeObserver(layout).observe(band)
  layout()
  if(reduced.matches){ m = new Machine(model).run(); paint(); out.textContent = ' · prints '+m.output; return }
  visible($('.hero'), on => { const was = shown; shown = on; if(on && !was)run() }, .15)
}

// ---------------------------------------------------------------- gallery
// Hover a work (or scroll to it on a phone) and its real PNG runs on top of
// the sculpture, leaving a barcode with one bar per step.
function gallery(){
  const cards = $$('#works .work'); if(!cards.length)return
  const touch = !matchMedia('(hover:hover) and (pointer:fine)').matches
  cards.forEach((card,k)=>{
    const art = works[k], box = $('.work-art',card); if(!art||!box)return
    const cnv = document.createElement('canvas'), fx = document.createElement('canvas')
    const code = document.createElement('div'), bar = document.createElement('div'), bubble = document.createElement('div')
    code.className = 'run-art'; cnv.className = 'run-png'; fx.className = 'run-fx'
    bar.className = 'run-trace'; bubble.className = 'run-out'
    code.append(cnv,fx); box.append(code,bar,bubble)
    let model = null, token = 0
    const stop = ()=>{ token++; card.classList.remove('running') }
    const go = async ()=>{
      const me = ++token
      model ??= await readPng(urlFor(art)).catch(()=>null)
      if(!model||me!==token)return
      draw(cnv,model)
      const W = model.width, H = model.height, near = grid(W,H)
      card.classList.add('running')
      bar.innerHTML = ''; bubble.textContent = 'Input '+art.input
      const m = new Machine(model,art.input)
      const paint = ()=>{
        const r = fx.getBoundingClientRect(), d = devicePixelRatio||1
        fx.width = Math.round(r.width*d); fx.height = Math.round(r.height*d)
        const g = fx.getContext('2d'), cw = fx.width/W, ch = fx.height/H
        const rect = c => { const i = c.i ?? c; return [i%W*cw, Math.floor(i/W)*ch, (i%W+1)*cw, (Math.floor(i/W)+1)*ch] }
        g.strokeStyle = '#fff'; g.shadowColor = '#000a'; g.shadowBlur = 5
        outline(g, (m.blocks[m.pos]?.cells ?? [m.pos]).map(near), rect, Math.max(2,cw*.22))
        g.shadowBlur = 0
        const [a,b,c,e] = rect(m.pos); arrow(g,(a+c)/2,(b+e)/2,cw*.32,m.dp)
      }
      await sleep(350)
      while(!m.done && me===token){
        const before = m.steps, colour = model.pixels[m.pos]
        m.step(); count(m.steps-before)
        if(bar.childElementCount<72){
          const i = document.createElement('i')
          i.style.background = PALETTE[colour]; i.style.height = (28+Math.min(m.stack.length,8)*9)+'%'
          bar.append(i)
        }
        paint()
        await sleep(m.steps>60 ? 25 : 90)
      }
      if(me!==token)return
      const text = m.output.trim().split(/\s+/).join(' ')
      bubble.innerHTML = 'Input '+art.input+' <b>→</b> '+(text ? 'prints <strong></strong>' : 'nothing printed')
      if(text)$('strong',bubble).textContent = text
      bubble.classList.add('done')
      if(touch){ await sleep(4000); if(me===token)stop() }
    }
    if(reduced.matches)return
    if(touch) visible(card, on => { if(on && !card.classList.contains('running'))go(); else if(!on)stop() }, .6)
    else{
      card.addEventListener('pointerenter',()=>{ bubble.classList.remove('done'); go() })
      card.addEventListener('pointerleave',stop)
      card.addEventListener('focus',()=>{ bubble.classList.remove('done'); go() })
      card.addEventListener('blur',stop)
    }
  })
}

// ---------------------------------------------------------------- footer halt
// How every Piet program ends: boxed in by black, the pointer tries each of
// its eight ways out, then stops. The step count is real.
function halt(){
  const foot = $('.site-foot'); if(!foot||$('.halt',foot))return
  const box = document.createElement('div')
  box.className = 'wrap halt'
  box.innerHTML = '<canvas width="5" height="5" aria-hidden="true"></canvas><div><p class="halt-title">Program exited.</p><p class="halt-sub"><span class="halt-n">0</span> steps of Piet have run on this page. Boxed in by black, the pointer tried all eight ways out and stopped.</p></div>'
  foot.prepend(box)
  const n = $('.halt-n',box), cnv = $('canvas',box), g = cnv.getContext('2d')
  const show = ()=>{ n.textContent = ran.toLocaleString('en-GB') }
  listeners.add(show); show()
  // 3×3: one colour codel in the middle, walled in by black.
  const S = 40
  cnv.width = 3*S; cnv.height = 3*S
  const draw5 = (dp,cc,lit)=>{
    g.fillStyle = '#101115'; g.fillRect(0,0,3*S,3*S)
    g.strokeStyle = '#ffffff14'; g.lineWidth = 1
    for(let k=1;k<3;k++){ g.beginPath(); g.moveTo(k*S,0); g.lineTo(k*S,3*S); g.moveTo(0,k*S); g.lineTo(3*S,k*S); g.stroke() }
    g.fillStyle = '#2852ff'; g.fillRect(S,S,S,S)
    if(lit>=0){
      // Light the black codel it bumped into.
      const [dx,dy] = [[1,0],[0,1],[-1,0],[0,-1]][dp]
      g.fillStyle = '#ff3c4f'; g.globalAlpha = .7; g.fillRect((1+dx)*S+3,(1+dy)*S+3,S-6,S-6); g.globalAlpha = 1
    }
    arrow(g,1.5*S,1.5*S,S*.26,dp,'#fff')
  }
  draw5(0,0,-1)
  if(reduced.matches)return
  let busy = false
  visible(box, async on => {
    if(!on||busy)return
    busy = true
    let dp = 0, cc = 0
    for(let i=0;i<8;i++){
      draw5(dp,cc,dp); await sleep(380)
      // The interpreter's rule: toggle the chooser, then turn clockwise.
      if(i%2)dp=(dp+1)%4; else cc^=1
    }
    draw5(dp,cc,-1)
    box.classList.add('stopped')
    busy = false
  }, .5)
}

// ---------------------------------------------------------------- your name
// Paints a program that prints what the visitor typed, runs it with the real
// interpreter and only offers the PNG when the output matches exactly.
function names(){
  const form = $('#name-form'); if(!form)return
  const input = $('#name-in'), msg = $('#name-msg'), png = $('#name-png'), fx = $('#name-fx')
  const out = $('#name-out'), meta = $('#name-meta'), save = $('#name-save'), file = $('#name-file'), size = $('#name-size')
  let token = 0, url = ''
  const paint = (model,m)=>{
    const r = fx.getBoundingClientRect(), d = devicePixelRatio||1
    fx.width = Math.round(r.width*d); fx.height = Math.round(r.height*d)
    const g = fx.getContext('2d'), W = model.width, H = model.height, cw = fx.width/W, ch = fx.height/H, near = grid(W,H)
    if(!m)return
    const rect = c => { const i = c.i ?? c; return [i%W*cw, Math.floor(i/W)*ch, (i%W+1)*cw, (Math.floor(i/W)+1)*ch] }
    g.strokeStyle = '#fff'; g.shadowColor = '#000a'; g.shadowBlur = 4
    outline(g,(m.blocks[m.pos]?.cells ?? [m.pos]).map(near),rect,Math.max(2,cw*.2))
    g.shadowBlur = 0
    const [a,b,c,e] = rect(m.pos); arrow(g,(a+c)/2,(b+e)/2,cw*.36,m.dp)
  }
  const go = async ()=>{
    const me = ++token, text = input.value
    checked = null
    const { makeProgram, checkText } = await import('./namecode.js')
    const problem = checkText(text)
    msg.textContent = problem
    if(problem)return
    // Pick the width that makes the squarest picture.
    let model = null
    for(const W of [24,28,32,36,40,44]){
      const p = makeProgram(text,W)
      if(!model || Math.max(p.width,p.height) < Math.max(model.width,model.height))model = p
    }
    const check = new Machine(model).run()
    if(check.output!==text || check.error){ msg.textContent = 'This one did not check out, so it is not shown. Try different text.'; return }
    draw(png,model)
    checked = png.toDataURL('image/png').split(',')[1]
    const stage = $('.name-stage')
    stage.style.aspectRatio = model.width+'/'+model.height
    stage.style.width = `min(calc(100% - 48px), ${Math.round(420*model.width/model.height)}px)`
    const name = (text.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'') || 'name')+'.png'
    file.textContent = name; size.textContent = model.width+' × '+model.height
    png.toBlob(b=>{ if(me!==token||!b)return; if(url)URL.revokeObjectURL(url); url = URL.createObjectURL(b); save.href = url; save.download = name })
    out.innerHTML = ''
    const m = new Machine(model)
    if(reduced.matches){ m.run(); count(m.steps); out.textContent = m.output; meta.textContent = `Checked: prints “${text}” in ${m.steps} steps`; paint(model,null); return }
    meta.textContent = 'Running…'
    while(!m.done && me===token){
      const before = m.steps, len = m.output.length
      m.step(); count(m.steps-before)
      if(m.output.length>len){ const b = document.createElement('b'); b.textContent = m.output.slice(len); b.style.setProperty('--c',PALETTE[model.pixels[m.last>=0?m.last:m.pos]]); out.append(b) }
      paint(model,m)
      await sleep(70)
    }
    if(me!==token)return
    paint(model,null)
    meta.textContent = `Checked: prints “${text}” in ${m.steps} steps`
  }
  const hang = $('#name-hang')
  let checked = null
  fetch('/api/health',{cache:'no-store'}).then(r=>r.ok?r.json():null).then(h=>{ hang.hidden = !h?.wall }).catch(()=>{})
  hang.addEventListener('click',async()=>{
    if(!checked)return
    hang.disabled = true
    try{
      const r = await fetch('/api/wall',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({png:checked,from:'name'})})
      const body = await r.json()
      if(!r.ok)throw Error(body.error)
      meta.textContent = body.already ? 'Already on the wall.' : 'Hung on the wall below.'
      document.dispatchEvent(new Event('piet:wall'))
    }catch(e){ meta.textContent = 'Could not hang it: '+e.message }
    finally{ hang.disabled = false }
  })
  form.addEventListener('submit',e=>{ e.preventDefault(); go() })
  save.addEventListener('click',e=>{ if(!url)e.preventDefault() })
  saveFallback(save)
  let started = false
  visible($('#yours'), on => { if(on && !started){ started = true; go() } }, .25)
}

// ---------------------------------------------------------------- the wall
// Paintings people chose to hang (needs the Piet service). Each one is run
// here with the real interpreter; one at a time, the pointer walks through it.
function wallUi(){
  const box = $('#wall'); if(!box)return
  const gridEl = $('#wall-grid'), note = $('#wall-note')
  const tiles = []          // {el, model, sha}
  let newest = '', spot = -1, on = false, timer = 0, loaded = false
  const ago = iso => {
    const s = Math.max(0,(Date.now()-Date.parse(iso))/1000)
    return s<60 ? 'just now' : s<3600 ? Math.floor(s/60)+' min ago' : s<86400 ? Math.floor(s/3600)+' h ago' : Math.floor(s/86400)+' d ago'
  }
  const label = it => it.kind==='daily' ? 'Daily pay · '+it.wallet : it.kind==='name' ? 'Name maker' : 'Studio'
  const said = m => {
    const out = m.output.replace(/\s+/g,' ').trim()
    const text = out ? '“'+(out.length>22 ? out.slice(0,21)+'…' : out)+'”' : 'prints nothing'
    if(/Input/.test(m.error))return out ? text+' · then asks for input' : 'Asks for an input'
    return /step limit/.test(m.error) ? text+' · never stops' : text
  }
  const add = async (it, fresh) => {
    if(tiles.some(t=>t.sha===it.sha))return
    let model
    try{ model = await readPng(it.png) }catch{ return }
    const el = document.createElement('figure'); el.className = 'wall-tile'+(fresh?' fresh':'')
    el.innerHTML = '<div class="wall-art"><div class="wall-pic"><canvas class="wall-png"></canvas><canvas class="wall-fx" aria-hidden="true"></canvas></div></div><figcaption><b></b><span></span></figcaption>'
    const cnv = $('.wall-png',el); draw(cnv,model)
    // Fit the painting inside a square frame, keeping its shape.
    const pic = $('.wall-pic',el), wide = model.width>=model.height
    pic.style.width = wide ? '84%' : (84*model.width/model.height)+'%'
    pic.style.height = wide ? (84*model.height/model.width)+'%' : '84%'
    const m = new Machine(model).run(); count(m.steps)
    $('b',el).textContent = said(m)
    $('span',el).textContent = label(it)+' · '+ago(it.at)
    cnv.setAttribute('role','img'); cnv.setAttribute('aria-label',`A ${model.width} by ${model.height} Piet painting that ${said(m)}`)
    const t = {el, model, sha:it.sha}
    if(fresh){ gridEl.prepend(el); tiles.unshift(t) } else { gridEl.append(el); tiles.push(t) }
  }
  const load = async () => {
    try{
      const r = await fetch('/api/wall'+(newest ? '?since='+encodeURIComponent(newest) : '?limit=24'),{cache:'no-store'})
      if(!r.ok || !/json/.test(r.headers.get('content-type')??''))throw Error('no service')
      const body = await r.json()
      const items = body.items
      if(items[0])newest = items[0].at > newest ? items[0].at : newest
      for(const it of (loaded ? [...items].reverse() : items))await add(it, loaded)
      loaded = true
      note.textContent = tiles.length ? `${body.total.toLocaleString('en-GB')} ${body.total===1?'painting':'paintings'} on the wall. Paint your name above, or use Hang on the wall in the studio.` : 'Nothing on the wall yet. Paint your name above and hang it, or hang a painting from the studio.'
      note.classList.toggle('empty',!tiles.length)
    }catch{
      if(!loaded)note.textContent = 'The wall needs the Piet service, which is not running on this copy of the site. Nothing here is made up, so it stays empty.'
      note.classList.add('empty')
    }
  }
  // One tile at a time: the pointer walks through it.
  const spotlight = async () => {
    clearTimeout(timer)
    if(!on || !tiles.length || reduced.matches)return
    spot = (spot+1) % tiles.length
    const t = tiles[spot], fx = $('.wall-fx',t.el), W = t.model.width, H = t.model.height, near = grid(W,H)
    t.el.classList.add('spot')
    const m = new Machine(t.model)
    const r = fx.getBoundingClientRect(), d = devicePixelRatio||1
    fx.width = Math.round(r.width*d); fx.height = Math.round(r.height*d)
    const g = fx.getContext('2d'), cw = fx.width/W, ch = fx.height/H
    const rect = c => { const i = c.i ?? c; return [i%W*cw, Math.floor(i/W)*ch, (i%W+1)*cw, (Math.floor(i/W)+1)*ch] }
    while(on && !m.done && m.steps<60){
      g.clearRect(0,0,fx.width,fx.height)
      g.strokeStyle = '#fff'; g.shadowColor = '#000a'; g.shadowBlur = 4
      outline(g,(m.blocks[m.pos]?.cells ?? [m.pos]).map(near),rect,Math.max(2,cw*.2))
      g.shadowBlur = 0
      const [a,b,c,e] = rect(m.pos); arrow(g,(a+c)/2,(b+e)/2,Math.min(cw,ch)*.34,m.dp)
      await sleep(110)
      m.step()
    }
    g.clearRect(0,0,fx.width,fx.height)
    t.el.classList.remove('spot')
    if(on)timer = setTimeout(spotlight, 500)
  }
  visible(box, v => {
    const was = on; on = v
    if(v && !was){ load().then(()=>{ if(on)spotlight() }) }
  }, .05)
  setInterval(()=>{ if(on && !document.hidden && loaded)load() }, 15000)
  document.addEventListener('piet:wall',()=>load())
}
