import {PALETTE,decode} from './piet.js'
export const $=(s,root=document)=>root.querySelector(s)
export const $$=(s,root=document)=>Array.from(root.querySelectorAll(s))
export const icon=name=>'<svg class="icon" aria-hidden="true"><use href="#i-'+name+'"/></svg>'
export const works=[
  {id:'p',file:'piet',title:'Fee splitter',alt:'A letter P built from multicoloured cubes',task:'Split a fee',intro:'Enter a whole number. The first output is the community share and the second is the creator share.',input:'100',paper:'#e8edff'},
  {id:'heart',file:'heart',title:'Double love',alt:'A bright red voxel heart',task:'Double a number',intro:'Type a number and run. The heart copies it and adds both values together.',input:'21',paper:'#ffeaeb'},
  {id:'bot',file:'bot',title:'Parity bot',alt:'A turquoise pixel robot',task:'Check odd or even',intro:'The robot divides your input by two and prints the remainder. Zero means even and one means odd.',input:'7',paper:'#def6ff'},
  {id:'flower',file:'flower',title:'Type bloom',alt:'A pink flower made from colourful blocks',task:'Read a character',intro:'Type a letter or emoji. The bloom returns its Unicode code point as a number.',input:'A',paper:'#fff4ce'}
]
export const clone=m=>({...m,pixels:m.pixels.slice()})
export const urlFor=art=>'art/'+art.file+'.png'
export function draw(canvas,model){
  const {pixels,width,height}=model
  if(canvas.width!==width)canvas.width=width
  if(canvas.height!==height)canvas.height=height
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  for(let i=0;i<pixels.length;i++){
    ctx.fillStyle=PALETTE[pixels[i]]
    ctx.fillRect(i%width,Math.floor(i/width),1,1)
  }
}
export async function readPng(url){
  const image=new Image()
  image.src=url
  await image.decode()
  const w=image.naturalWidth,h=image.naturalHeight
  if(w>64||h>64||!w||!h)throw Error('Use a PNG up to 64 × 64 pixels.')
  const canvas=document.createElement('canvas')
  canvas.width=w;canvas.height=h
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  ctx.drawImage(image,0,0)
  return decode(ctx.getImageData(0,0,w,h))
}
export function editedPiet(model){
  const m=clone(model)
  m.pixels[40]=m.pixels[41]
  return m
}
let timer
export function notify(message){
  const el=$('#toast')
  el.textContent=message
  el.classList.add('visible')
  clearTimeout(timer)
  timer=setTimeout(()=>el.classList.remove('visible'),3200)
}
export const reduced=matchMedia('(prefers-reduced-motion: reduce)')
let audio, sound=false
export function chime(which=0){
  if(!sound)return
  try{
    audio??=new AudioContext()
    if(audio.state==='suspended')audio.resume().catch(()=>{})
    const t=audio.currentTime,osc=audio.createOscillator(),gain=audio.createGain()
    osc.type='triangle';osc.frequency.value=[392,494,587,784,1046,1174][which%6]
    gain.gain.setValueAtTime(.0001,t)
    gain.gain.exponentialRampToValueAtTime(.11,t+.009)
    gain.gain.exponentialRampToValueAtTime(.0001,t+.19)
    osc.connect(gain);gain.connect(audio.destination)
    osc.start(t);osc.stop(t+.21)
  }catch{notify('Audio is unavailable in this browser.')}
}
export function toggleSound(){
  sound=!sound
  const button=$('#sound')
  button.title=sound?'Turn sound off':'Turn sound on'
  button.setAttribute('aria-label',button.title)
  button.setAttribute('aria-pressed',String(sound))
  button.innerHTML=icon(sound?'sound':'audio')
  chime(3)
}

// Give the browser a local file URL for the native download action.
export function pngLink(link,canvas,file){
  const old=link.getAttribute('href')
  const encoded=canvas.toDataURL('image/png').split(',')[1]
  const bytes=Uint8Array.from(atob(encoded),s=>s.charCodeAt(0))
  link.href=URL.createObjectURL(new Blob([bytes],{type:'image/png'}))
  link.download=file
  if(old?.startsWith('blob:'))setTimeout(()=>URL.revokeObjectURL(old),2000)
}

// Some embeds (such as a sandboxed preview frame) block file downloads. There, saving shows the PNG
// full size instead, so it can still be kept with right-click or a long press. Normal pages are untouched.
const framed=(()=>{try{return window.top!==window.self}catch{return true}})()
export function saveFallback(link,file=()=>link.download||'piet.png'){
  if(!framed||link.dataset.fallback)return
  link.dataset.fallback='1'
  link.addEventListener('click',e=>{
    const href=link.getAttribute('href')
    if(!href||href==='#')return
    e.preventDefault()
    $('#save-sheet')?.remove()
    const sheet=document.createElement('div')
    sheet.id='save-sheet'
    sheet.setAttribute('role','dialog')
    sheet.setAttribute('aria-label','Save the picture')
    sheet.style.cssText='position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(16,17,21,.55);padding:24px'
    sheet.innerHTML=`<div style="background:#fff;border-radius:20px;padding:24px;max-width:min(560px,100%);text-align:center;box-shadow:0 30px 80px rgba(0,0,0,.25)">
      <img alt="${file()}" style="display:block;margin:0 auto 16px;width:min(100%,360px);image-rendering:pixelated;border:1px solid #e1e3e9;border-radius:8px">
      <p style="margin:0 0 6px;font-weight:700;color:#101115">This preview blocks downloads</p>
      <p style="margin:0 0 16px;color:#505361;font-size:15px">Right-click the picture and choose <b>Save image</b>, or press and hold it on a phone. The saved PNG runs exactly like the original.</p>
      <button type="button" class="btn dark compact">Done</button></div>`
    sheet.querySelector('img').src=href
    const close=()=>sheet.remove()
    sheet.querySelector('button').onclick=close
    sheet.addEventListener('click',ev=>{if(ev.target===sheet)close()})
    document.addEventListener('keydown',function esc(ev){if(ev.key==='Escape'){close();document.removeEventListener('keydown',esc)}})
    document.body.append(sheet)
    sheet.querySelector('button').focus()
  })
}
