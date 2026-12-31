// "Solana is painting": one square per Solana mainnet slot.
//
// Picture n covers slots n·128 to n·128+127, 16 squares wide and 8 high.
// A square's colour comes from the validator that led the slot (so each
// four-slot turn paints a block); a skipped slot is black, which is a wall in
// Piet. When a picture is complete our interpreter runs it, with its own
// first slot number as the input.
// Everything shown comes from read-only calls to a public mainnet node:
// getSlot, getBlocks and getSlotLeaders. Nothing is filled in or guessed.
import {Machine,PALETTE,BLACK} from './piet.js'
import {$,reduced} from './common.js'

const RPC = 'https://solana-rpc.publicnode.com'
const N = 128, COLS = 16, ROWS = 8, EMPTY = -1

async function call(method, params){
  const ctl = new AbortController(), t = setTimeout(()=>ctl.abort(), 9000)
  try{
    const r = await fetch(RPC,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:ctl.signal})
    const j = await r.json()
    if(j.error)throw Error(j.error.message)
    return j.result
  }finally{ clearTimeout(t) }
}
// A validator's colour: a stable hash of its address onto the 18 Piet hues.
const colourOf = key => { let h = 2166136261; for(const c of key)h = Math.imul(h ^ c.charCodeAt(0),16777619); return (h>>>0) % 18 }
const fmt = n => n.toLocaleString('en-GB')

export function mountLive(count, helpers){
  const box = $('#live'); if(!box)return
  const now = $('#live-now'), last = $('#live-last'), status = $('#live-status')
  const nowLabel = $('#live-now-label'), lastLabel = $('#live-last-label'), result = $('#live-result'), stack = $('#live-stack')
  const {outline, arrow, grid} = helpers
  let cur = null, prev = null, slot = 0, timer = 0, on = false, busy = false, runToken = 0, failures = 0
  const born = new Map()

  const pixelsOf = (p, upto) => Array.from({length:N},(_,i)=>{
    const s = p.start + i
    if(s > upto)return EMPTY
    return p.produced.has(s) ? colourOf(p.leaders[i]) : BLACK
  })
  const paint = (cnv, pixels, machine) => {
    const r = cnv.getBoundingClientRect(), d = Math.min(devicePixelRatio||1,2)
    const w = Math.round(r.width*d), h = Math.round(r.height*d)
    if(cnv.width!==w)cnv.width = w; if(cnv.height!==h)cnv.height = h
    const g = cnv.getContext('2d'), cw = w/COLS, ch = h/ROWS, t = performance.now()
    g.clearRect(0,0,w,h)
    let again = false
    pixels.forEach((p,i)=>{
      const x = i%COLS*cw, y = Math.floor(i/COLS)*ch
      if(p===EMPTY){ g.fillStyle = '#eef0f5'; g.fillRect(x+cw*.42,y+ch*.42,cw*.16,ch*.16); return }
      const age = cnv===now ? t-(born.get(i)??0) : 1e9, k = Math.min(1,age/380)
      if(k<1)again = true
      if(age<0){ g.fillStyle = '#eef0f5'; g.fillRect(x+cw*.42,y+ch*.42,cw*.16,ch*.16); return }
      const s = .35+.65*k
      g.fillStyle = PALETTE[p]
      g.fillRect(x+cw*(1-s)/2,y+ch*(1-s)/2,cw*s+.5,ch*s+.5)
      if(k<1){ g.fillStyle = `rgba(255,255,255,${(1-k)*.8})`; g.fillRect(x,y,cw,ch) }
    })
    if(machine){
      const near = grid(COLS,ROWS)
      const rect = c => { const i = c.i ?? c; return [i%COLS*cw, Math.floor(i/COLS)*ch, (i%COLS+1)*cw, (Math.floor(i/COLS)+1)*ch] }
      g.strokeStyle = '#fff'; g.shadowColor = '#000a'; g.shadowBlur = 5
      outline(g,(machine.blocks[machine.pos]?.cells ?? [machine.pos]).map(near),rect,Math.max(2,cw*.12))
      g.shadowBlur = 0
      const [a,b,c,e] = rect(machine.pos); arrow(g,(a+c)/2,(b+e)/2,cw*.28,machine.dp)
    }
    if(again)requestAnimationFrame(()=>paint(cnv,pixels,machine))
  }

  const load = async index => {
    const start = index*N
    const leaders = await call('getSlotLeaders',[start,N])
    return {index,start,leaders,produced:new Set()}
  }
  const fill = async (p, upto) => {
    const end = Math.min(upto, p.start+N-1)
    if(end < p.start)return
    const list = await call('getBlocks',[p.start,end,{commitment:'confirmed'}])
    p.produced = new Set(list); p.upto = end
  }

  const describe = m => {
    if(/top-left/.test(m.error))return 'The first slot was skipped, so the picture starts on a wall and cannot run.'
    if(/step limit/.test(m.error))return 'It never stops: still going after 10,000 steps.'
    const said = m.output.replace(/\s+/g,' ').trim()
    if(/Input/.test(m.error))return `It ran ${fmt(m.steps)} steps${said ? `, printed “${said}”` : ''} and stopped when it asked for more input than it had.`
    if(m.error)return 'It stopped: '+m.error
    const out = m.output.replace(/\s+/g,' ').trim()
    return out ? `It ran ${fmt(m.steps)} steps and printed “${out}”.` : `It ran ${fmt(m.steps)} steps, printed nothing and stopped.`
  }
  const runLast = async () => {
    if(!prev)return
    const me = ++runToken
    const pixels = pixelsOf(prev, prev.start+N-1)
    const model = {width:COLS,height:ROWS,pixels}
    lastLabel.textContent = `Picture #${fmt(prev.index)} · slots ${fmt(prev.start)}–${fmt(prev.start+N-1)}`
    const skipped = pixels.filter(p=>p===BLACK).length
    if(reduced.matches){
      const m = new Machine(model,String(prev.start)).run(); count(m.steps)
      paint(last,pixels,null); result.textContent = describe(m)+` ${skipped} of 128 slots were skipped.`; return
    }
    const m = new Machine(model,String(prev.start))
    result.textContent = 'Running…'
    paint(last,pixels,m)
    while(!m.done && me===runToken){
      await new Promise(r=>setTimeout(r, m.steps<120 ? 260 : 0))
      if(me!==runToken)return
      if(m.steps>=120){ const before = m.steps; m.run(); count(m.steps-before); break }
      const before = m.steps; m.step(); count(m.steps-before)
      stack.innerHTML = m.stack.slice(-6).map(v=>`<i>${v}</i>`).join('')
      result.textContent = m.action
      paint(last,pixels,m)
    }
    if(me!==runToken)return
    stack.innerHTML = m.stack.slice(-6).map(v=>`<i>${v}</i>`).join('')
    result.textContent = describe(m)+` ${skipped} of 128 slots were skipped.`
    paint(last,pixels,null)
  }

  const tick = async () => {
    clearTimeout(timer)
    if(!on || document.hidden || busy)return
    busy = true
    try{
      slot = await call('getSlot',[{commitment:'confirmed'}])
      const index = Math.floor(slot/N)
      if(!prev){
        prev = await load(index-1); await fill(prev, prev.start+N-1)
        runLast()
      }
      if(!cur || cur.index!==index){
        if(cur && cur.index===index-1){ await fill(cur, cur.start+N-1); prev = cur; runLast() }
        cur = await load(index); born.clear()
      }
      const before = cur.upto ?? cur.start-1
      await fill(cur, slot)
      const gap = Math.min(90,1500/Math.max(1,cur.upto-before))
      for(let s=before+1;s<=cur.upto;s++)born.set(s-cur.start,performance.now()+(s-before-1)*gap)
      const filled = cur.upto-cur.start+1
      nowLabel.textContent = `Picture #${fmt(cur.index)} · ${filled} of 128 slots`
      paint(now,pixelsOf(cur,cur.upto),null)
      status.textContent = `Mainnet slot ${fmt(slot)} · read ${new Date().toLocaleTimeString('en-GB')}`
      status.classList.remove('off'); failures = 0
    }catch{
      failures++
      status.textContent = 'Can’t reach a mainnet node right now. Nothing here is made up, so the picture waits.'
      status.classList.add('off')
    }finally{ busy = false }
    if(on)timer = setTimeout(tick, failures ? Math.min(30000,4000*failures) : 3000)
  }
  new IntersectionObserver(es=>{ on = es[0].isIntersecting; if(on)tick(); else clearTimeout(timer) },{rootMargin:'200px 0px'}).observe(box)
  document.addEventListener('visibilitychange',()=>{ if(!document.hidden && on)tick() })
  new ResizeObserver(()=>{ if(cur)paint(now,pixelsOf(cur,cur.upto),null) }).observe(now)
}
