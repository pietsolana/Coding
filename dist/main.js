import {Machine,NAMES} from './piet.js'
import {readSplit} from './explain.js'
import {$,$$,icon,works,urlFor,draw,readPng,editedPiet,notify,chime,toggleSound,reduced,pngLink,saveFallback} from './common.js'
let selected=0,edit=false,base
const menu=$('.menu-btn'),nav=$('#nav')
function openMenu(open){
  menu.setAttribute('aria-expanded',String(open))
  menu.innerHTML=icon(open?'close':'menu');nav.classList.toggle('open',open)
}
menu.onclick=()=>openMenu(!nav.classList.contains('open'))
document.addEventListener('click',e=>{
  // composedPath, not contains: openMenu swaps the icon, detaching the tapped <use> before this runs.
  if(nav.classList.contains('open')&&!e.composedPath().includes(menu))openMenu(false)
})
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&nav.classList.contains('open')){openMenu(false);menu.focus()}})
$('#sound').onclick=toggleSound
$('.to-top').onclick=()=>window.scrollTo({top:0,behavior:reduced.matches?'instant':'smooth'})

// Each 3D sculpture corresponds to a real, editable 16 × 16 PNG.
const figure=$('#exhibit'),buttons=$$('.switcher button')
let change=0
async function selectArtwork(n){
  const ticket=++change,work=works[n]
  const picture=new Image();picture.src='art/'+work.id+'.webp'
  try{await picture.decode()}catch{notify('Unable to load sculpture.');return}
  if(ticket!==change)return
  chime(n+1);selected=n
  buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===n)))
  const art=$('#statue')
  art.src=picture.src;art.alt=work.alt
  $('#paint').href='#studio/'+work.id
  if(!reduced.matches){
    $('#sculpture').animate([{scale:'.78',rotate:'-7deg',opacity:.28},{scale:'1.045',rotate:'1deg',opacity:1,offset:.7},{scale:'1',rotate:'0deg',opacity:1}],{duration:420,easing:'ease-out'})
    $$('.space img').forEach((el,i)=>el.animate([{scale:1},{scale:1.27,rotate:(i%2?25:-25)+'deg'},{scale:1}],{duration:450,delay:i*20}))
    $('.mouse-pixel').animate([{scale:1},{scale:.8},{scale:1}],240)
  }
}
buttons.forEach((b,i)=>b.onclick=()=>selectArtwork(i))
$('#sculpture').onclick=()=>selectArtwork((selected+1)%works.length)
$('#paint').href='#studio/p'
figure.onpointermove=e=>{
  if(e.pointerType!=='mouse'||reduced.matches)return
  const r=figure.getBoundingClientRect()
  figure.style.setProperty('--rx',((e.clientX-r.left)/r.width-.5)*17+'px')
  figure.style.setProperty('--ry',((e.clientY-r.top)/r.height-.5)*15+'px')
}
figure.onpointerleave=()=>{figure.style.removeProperty('--rx');figure.style.removeProperty('--ry')}
$('#works').innerHTML=works.map(w=>'<a class="work" href="#studio/'+w.id+'" aria-label="Edit '+w.title+' in the studio"><div class="work-art" style="--surface:'+w.paper+'"><img loading="lazy" src="art/'+w.id+'.webp" alt=""></div><div class="work-text"><div><h3>'+w.title+'</h3><p>'+w.task+'</p></div><span class="work-link">'+icon('play')+'</span></div></a>').join('')

// Colour frieze. Align cells to whole physical pixels, including at fractional zoom.
function frieze(){
  const cnv=$('#frieze'),width=cnv.clientWidth,height=cnv.clientHeight
  if(!width||!height)return
  const dpr=Math.min(devicePixelRatio,2),w=cnv.width=Math.round(width*dpr),h=cnv.height=Math.round(height*dpr)
  const ctx=cnv.getContext('2d')
  const colors=['#5938fb','#354aff','#176bff','#08a3ff','#00cef4','#00d7bd','#12d787','#91e746','#ffda1b','#ff9d22','#ff642c','#ff3c4f','#ff3885','#f532c0','#bb44f4','#8540ff']
  const total=Math.round(Math.min(w/(dpr*11),76)),size=w/total
  let seed=491;const rand=()=>((seed=seed*16807%2147483647)/2147483647)
  for(let i=0;i<total;i++){
    const start=Math.round(i*size),stop=Math.round((i+1)*size)
    const high=1.35+.9*Math.cos(i/total*Math.PI*4)+.48*Math.sin(i/total*18.5)
    const count=Math.floor(high+rand()*1.7)
    for(let j=0;j<Math.ceil(h/size);j++){
      const extra=(j>=Math.max(count,1)),hit=rand()
      const a=extra?(hit<.69?0:.14+rand()*.32):(j===0?.85+rand()*.15:.45+rand()*.51)
      ctx.globalAlpha=a
      ctx.fillStyle=colors[Math.max(0,Math.min(colors.length-1,Math.floor(i/total*colors.length+rand()*1.7-.85)))]
      ctx.fillRect(start,Math.round(h-(j+1)*size),stop-start,Math.round(h-j*size)-Math.round(h-(j+1)*size))
    }
  }
}
new ResizeObserver(frieze).observe($('.spectrum'))
frieze()
const amount=$('#amount')
function refresh(){
  if(!base)return
  const m=edit?editedPiet(base):base
  const source=$('#p-logo')
  draw(source,m)
  $$('.flip').forEach(b=>b.setAttribute('aria-pressed',String(edit)))
  $('.flip span').textContent=edit?'Restore pixel':'Change one pixel'
  $('#hotspot').setAttribute('aria-label',edit?'Restore the highlighted pixel':'Change the highlighted pixel')
  $('#hotspot').title=$('#hotspot').getAttribute('aria-label')
  const file=edit?'piet-edit.png':'piet.png'
  $('#filename').textContent=file
  const link=$('#example-save')
  if(link.download!==file){
    if(edit)pngLink(link,source,file)
    else{
      const old=link.href;link.href=urlFor(works[0]);link.download=file
      if(old.startsWith('blob:'))setTimeout(()=>URL.revokeObjectURL(old),2000)
    }
  }
  const value=amount.value
  const valid=/^\d{1,6}$/.test(value)
  const results=new Machine(m,valid?value:'100').run()
  const [community,creator]=results.output.split('\n').map(Number)
  $('#creator').value=valid?creator.toLocaleString('en-GB'):'–'
  $('#community').value=valid?community.toLocaleString('en-GB'):'–'
  $('.split-bar span').style.width=((valid&&+value)?creator/+value*100:edit?75:80)+'%'
  // The divisor and its highlighted block are read from the pixels being run.
  const rule=readSplit(m),d=rule?.divisor
  let marks=$('.block-marks')
  if(!marks){marks=document.createElement('div');marks.className='block-marks';marks.setAttribute('aria-hidden','true');$('.source-area').prepend(marks)}
  marks.innerHTML=(rule?.block??[]).map(i=>'<i style="left:'+(i%16)*6.25+'%;top:'+Math.floor(i/16)*6.25+'%"></i>').join('')
  const shade=rule?NAMES[rule.colour].toLowerCase():''
  $('#fee-note').textContent=!valid?'Enter a whole number up to 999,999.':!rule?'':edit?'One pixel changed, so the '+shade+' block has '+d+' pixels and the community gets 1/'+d+', rounded down.':'The '+d+' '+shade+' pixels set the divisor, so the community gets 1/'+d+', rounded down.'
  $('#inspect').href='#studio/'+(edit?'edited':'p')+'/'+(valid?value:'100')
}
readPng(urlFor(works[0])).then(model=>{base=model;refresh()}).catch(()=>notify('Unable to open the logo. Please reload.'))
amount.oninput=refresh
saveFallback($('#example-save'))
$$('.flip').forEach(b=>b.onclick=()=>{edit=!edit;chime(edit?4:2);refresh()})

// Feature mounts. Each element with data-module loads dist/<module> when it
// comes near the screen and calls its mount(el). A missing or failing module
// leaves the mount empty and its label at "Planned": nothing is shown that
// did not load. A module may export status = 'live' | 'built' | 'planned'.
const STATES={live:['Live','live'],built:['Built (local)','built'],planned:['Planned','planned']}
const modules=new Map()
const loadModule=file=>{if(!modules.has(file))modules.set(file,import('./'+file).catch(()=>null));return modules.get(file)}
function label(id,m){
  const [text,state]=STATES[m?.status]??STATES[m?'built':'planned']
  for(const tag of $$('[data-status-for="'+id+'"]')){tag.textContent=text;tag.dataset.state=state}
}
function mountFeature(el){
  if(!el||el.dataset.mounted)return
  el.dataset.mounted='1'
  loadModule(el.dataset.module).then(m=>{
    if(typeof m?.mount!=='function')return
    try{m.mount(el)}catch{el.replaceChildren();return}
    label(el.id,m)
  })
}
// Empty mounts are display:none, which never intersects, so watch the section around each one.
const watched=new Map()
const nearby=new IntersectionObserver(es=>{for(const e of es)if(e.isIntersecting){nearby.unobserve(e.target);mountFeature(watched.get(e.target))}},{rootMargin:'700px 0px'})
for(const el of $$('#home [data-module]')){const box=el.closest('section')||el.parentElement;watched.set(box,el);nearby.observe(box)}
// Proof numbers (numbers section, roadmap) fill from live.js even if the hero was never near.
const proofs=new IntersectionObserver(es=>{if(es.some(e=>e.isIntersecting)){proofs.disconnect();loadModule('live.js').then(m=>m?.fillPage?.())}},{rootMargin:'700px 0px'})
for(const el of $$('#numbers,#solana'))proofs.observe(el)
// Labels for features that live elsewhere (the byte view is inside the studio).
for(const tag of $$('[data-module-probe]'))loadModule(tag.dataset.moduleProbe).then(m=>{if(typeof m?.mount==='function')label(tag.dataset.statusFor,m)})

const PAGES=['studio','docs','verify','index']
let routeId=0,paidLoaded=false
async function route(initial=false){
  const v=++routeId,[page,sub,arg]=location.hash.slice(1).split('/')
  const top=PAGES.includes(page)
  const previous=document.body.dataset.page
  document.body.dataset.page=page||'home'
  $('#home').hidden=top
  for(const p of PAGES)$('#'+p).hidden=page!==p
  $('.site-foot').hidden=page==='studio'
  $('.head-tools .btn').hidden=page==='studio'
  openMenu(false)
  for(const a of $$('#nav a')){
    if(a.hash==='#'+page)a.setAttribute('aria-current','page')
    else a.removeAttribute('aria-current')
  }
  if(page==='studio'){
    document.title='Studio — Piet'
    const {openStudio}=await import('./studio.js')
    if(v!==routeId)return
    await openStudio(sub,arg)
  }else if(page==='docs'){
    document.title='Docs — Piet'
    const {openDocs}=await import('./docs.js')
    if(v!==routeId)return
    openDocs(sub)
  }else if(page==='verify'){
    document.title='Verify — Piet'
    const {openVerify}=await import('./verify.js')
    if(v!==routeId)return
    openVerify(sub,arg)
  }else if(page==='index'){
    document.title='Piet Index — Piet'
    const el=$('#index')
    if(!el.dataset.mounted&&!el.childElementCount)el.innerHTML='<div class="wrap index-wait"><p class="micro">Loading the Piet Index…</p></div>'
    const m=await loadModule(el.dataset.module)
    if(v!==routeId)return
    if(typeof m?.mount!=='function')el.innerHTML='<div class="wrap index-wait"><h1>Piet Index</h1><p>The index is not available in this copy of the site.</p></div>'
    else{
      if(!el.dataset.mounted){el.replaceChildren();el.dataset.mounted='1';try{m.mount(el)}catch{}}
      if(typeof m.open==='function')try{m.open(sub,arg)}catch{}
    }
  }else{
    document.title='Piet — Code with pixels'
    import('./wow.js').then(m=>m.mountHome()).catch(()=>{})
    if(!paidLoaded){paidLoaded=true;import('./rewards.js').then(m=>m.mountHome()).catch(()=>{paidLoaded=false})}
    import('./rewards.js').then(m=>m.showCard(page==='paid'?sub:null)).catch(()=>{})
  }
  if(v!==routeId)return
  const el=['how','gallery','paid','solana','content','loops','machine','yours','ai','wall','earning','live','anypicture','numbers'].includes(page)?document.getElementById(page):null
  const behavior=(initial||top||PAGES.includes(previous)||reduced.matches)?'instant':'smooth'
  if(el)el.scrollIntoView({block:'start',behavior})
  else window.scrollTo({top:0,behavior})
}
window.addEventListener('hashchange',()=>route())
route(true)
