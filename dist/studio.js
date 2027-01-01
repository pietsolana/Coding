import {Machine,BLACK,PALETTE,NAMES} from './piet.js'
import {$,$$,icon,works,urlFor,draw,readPng,editedPiet,notify,chime,clone,pngLink, saveFallback } from './common.js'
import {describe,explainRun,guidedOptions,readSplit} from './explain.js'
import {check} from './compiler/core.mjs'
import * as deploy from './deploy.js'
import * as rewards from './rewards.js'
import {programDigest} from './inspect.js'
import {audit,guilty} from './refuse.js'

const paths={
  undo:'M9 5 3 11l6 6M4 11h11a6 6 0 0 1 0 12',
  redo:'M15 5l6 6-6 6m5-6H9a6 6 0 0 0 0 12',
  eraser:'M3 13 14 2l8 8-11 11H7l-4-4zM8 8l8 8M9 21h12',
  picker:'m14 7 4-4c2-2 5 1 3 3l-4 4m-5-5 7 7M14 8 4 18l-1 3 4-1L17 10',
  bucket:'m3 12 9-9 9 9-9 9zm0 0h18M5 2l7 7m9 8c-3 5 3 5 0 0z',
  grid:'M3 3h18v18H3zM9 3v18m6-18v18M3 9h18M3 15h18',
  file:'M2 7h8l2 2h10l-2 11H4zM2 7V4h7l3 3h8v2',
  reset:'M4 9a9 9 0 1 1 1 8m-1-8H1m3 0V3',
  step:'M5 5v14l11-7zM20 5v14',
  plus:'M4 12h16M12 4v16',
  chevron:'M6 9l6 6 6-6'
}
const pic=name=>paths[name]?`<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[name]}" stroke="currentColor" fill="none" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"/></svg>`:icon(name)
const tool=(id,title,svg=id,more='')=>`<button class="tool" id="${id}" title="${title}" aria-label="${title}" ${more}>${pic(svg)}</button>`
const gallery=[...works,{id:'guided',file:'piet-guided',title:'Guided split',input:'100',intro:'Highlighted pixels change the divisor. Point at one to see what it would do, then click to paint it.'},{id:'edited',file:'piet-edit',title:'Fee splitter · 75/25',input:'100',intro:works[0].intro},{id:'blank',file:'untitled',title:'Blank canvas',input:'',intro:'Start in the top-left corner. Use adjacent colours to write instructions. Black pixels act as walls.'}]
const custom={id:'import',file:'import',title:'Imported PNG',input:'',intro:'Your PNG runs locally. Use Step to follow the path through its colours.'}
const studio=$('#studio')
const page=`<div class="wrap studio-wrap">
  <div class="studio-top">
    <div><h1>Studio</h1><span class="sub">Piet interpreter</span></div>
    <div class="files">
      <button id="open" class="btn outline compact">${pic('file')}Open PNG</button>
      <input id="upload" type="file" accept="image/png,.png" hidden>
      <a id="save" download class="btn dark compact">${icon('save')}Save PNG</a>
      <button id="hang" type="button" class="btn outline compact" hidden title="Put this painting on the public wall">${icon('grid')}Hang on the wall</button>
    </div>
  </div>
  <div class="modes" role="group" aria-label="Start painting">
    <a class="mode" href="#studio/guided" data-mode="guided">${pic('pen')}<span><strong>Guided split</strong>Change the fee split by painting</span></a>
    <a class="mode" href="#studio/blank" data-mode="blank">${pic('plus')}<span><strong>Blank canvas</strong>Draw any program</span></a>
    <button type="button" class="mode" id="mode-open">${pic('file')}<span><strong>Open PNG</strong>Run a file from your device</span></button>
  </div>
  <div class="workspace">
    <section class="canvas-card" aria-label="Drawing area">
      <div class="studio-row top-tools">
        <div class="selector"><select id="example-choice" aria-label="Choose program">${gallery.map(t=>`<option value="${t.id}">${t.title}</option>`).join('')}</select>${pic('chevron')}</div>
        <div class="tools">${tool('blank','New canvas','plus') }${tool('undo','Undo') }${tool('redo','Redo') }${tool('restore','Reset to original','reset')}</div>
      </div>
      <div class="easel">
        <div id="board" class="grid">
          <canvas width="16" height="16" id="drawing" tabindex="0" role="application" aria-label="Piet drawing. Move with arrow keys. Paint with Space."></canvas>
          <div class="guides"></div><div id="marks" aria-hidden="true"></div><i id="start-cell" title="Execution starts here"></i><i id="bad-cell" hidden></i><i id="focus-cell" hidden></i><i id="step-cell" hidden></i>
        </div>
      </div>
      <div class="studio-row bottom-tools">
        <div class="tools">
          ${tool('pencil','Pencil','pen','data-tool="pencil"')}
          ${tool('bucket','Fill area','bucket','data-tool="bucket"')}
          ${tool('picker','Pick colour','picker','data-tool="picker"')}
          ${tool('eraser','Eraser','eraser','data-tool="eraser"')}
          <span class="vline"></span>
          ${tool('grid','Show grid','grid','aria-pressed="true"')}
        </div>
        <span id="coords" class="micro"></span>
      </div>
    </section>
    <aside class="right-pane">
      <section class="side-card paint-panel">
        <div class="studio-row"><h2>Palette</h2><span id="current-colour"></span></div>
        <div class="paint-chips" role="group" aria-label="Piet palette">
          ${[0,3,6,9,12,15,18,1,4,7,10,13,16,19,2,5,8,11,14,17].map(n=>`<button type="button" class="paint-chip" data-index="${n}" style="--colour:${PALETTE[n]}" aria-pressed="false" aria-label="${NAMES[n]}" title="${NAMES[n]} · ${PALETTE[n]}"></button>`).join('')}
        </div>
      </section>
      <section class="side-card run-panel">
        <div class="studio-row"><h2>Interpreter</h2><a class="guide" href="#docs/studio">${icon('book')} Guide</a></div>
        <p id="caption"></p>
        <label for="read">Input</label>
        <div class="run-group"><input id="read" autocomplete="off" spellcheck="false" maxlength="512" placeholder="Value">
          <button type="button" id="step" class="btn compact outline">${pic('step')}Step</button>
          <button type="button" id="run" class="btn compact primary">${pic('play')}Run</button>
        </div>
        <div class="studio-row status"><label for="stdout">Output</label><span id="status" role="status"></span></div>
        <pre id="stdout" aria-live="polite"></pre>
        <div id="debug"><div><span>Instruction</span><strong id="action"></strong></div><div><span>Stack</span><strong id="stack"></strong></div></div>
        <div id="build" class="build-readout" aria-live="polite"><span id="build-ok"></span><span id="build-meta" class="micro"></span></div>
        <div id="refuse" class="refuse" hidden aria-live="polite"></div>
        <p id="explain" aria-live="polite"></p>
      </section>
      <section class="side-card bytes-panel" id="bytes" data-module="bytes.js" hidden></section>`+rewards.markup+`
      <details class="side-card solana-panel" id="sol-card">
        <summary class="studio-row"><h2 id="sol-title">Solana</h2><span id="sol-net" class="micro">No network</span></summary>
        <dl class="checks">
          <div><dt>Browser run</dt><dd id="chk-run">Not run yet</dd></div>
          <div><dt>Compiler</dt><dd id="chk-compile"></dd></div>
        </dl>
        <div class="sol-actions"><button type="button" id="sol-compile" class="btn compact outline">Compile PNG</button><button type="button" id="sol-build" class="btn compact outline">Build program</button></div>
        <p id="sol-service" class="sol-note"></p>
        <pre id="sol-out" hidden></pre>
        <details id="sol-verify"><summary>Verify a deployed program</summary>
          <label for="v-program">Program address</label><input id="v-program" autocomplete="off" spellcheck="false" placeholder="Solana address">
          <label for="v-cluster">Network</label><select id="v-cluster"><option value="mainnet-beta">Mainnet</option><option value="devnet">Devnet</option><option value="local">Local validator</option></select>
          <label for="v-recipients">Recipients (settlement programs only)</label><input id="v-recipients" autocomplete="off" spellcheck="false" placeholder="Addresses in output order, comma separated">
          <button type="button" id="v-run" class="btn compact primary">Rebuild and compare</button>
          <div id="v-result" aria-live="polite"></div>
        </details>`+deploy.markup+`
        <p class="sol-note">Piet never holds keys or funds. Nothing is signed unless you approve it in your own wallet. Running a picture here is a calculation, not a payment.</p>
      </details>
    </aside>
  </div>
  <div class="help-row"><span>Your PNG runs locally. Save it before closing this tab.</span><a href="#docs/colours">Colour reference</a></div>
</div>`

let loaded=false,request=0,current,model,start,brush=1,selectedTool='pencil',machine=null,history=[],future=[],alt=false,active=null,last=-1,keyboard=0,grid=true
let drawing,board,choice,input
const drafts=new Map()
// First-release additions: guided split, path trail, eligibility and the compiler service.
let guided={rule:null,options:[]},trail=[],edition=0,service=null
const cellStyle=i=>'left:'+(i%model.width)*100/model.width+'%;top:'+Math.floor(i/model.width)*100/model.height+'%;width:'+100/model.width+'%;height:'+100/model.height+'%'
function renderMarks(){
  const marks=[]
  if(current?.id==='guided'){
    for(const i of guided.rule?.block??[])marks.push('<i class="mark-block" style="'+cellStyle(i)+'"></i>')
    for(const o of guided.options)marks.push('<i class="mark-option" style="'+cellStyle(o.cell)+'"></i>')
  }
  for(const i of blame)marks.push('<i class="mark-guilty" style="'+cellStyle(i)+'"></i>')
  trail.forEach((i,k)=>marks.push('<i class="mark-trail" style="'+cellStyle(i)+'"><b>'+(k+1)+'</b></i>'))
  $('#marks').innerHTML=marks.join('')
}
function analyse(){
  edition++
  if(!model)return
  guided=current?.id==='guided'?guidedOptions(model):{rule:null,options:[]}
  if(current?.id==='guided'){
    const r=guided.rule
    $('#caption').textContent=r?'This picture splits by '+r.divisor+': of 100 units the creator gets '+(100-Math.floor(100/r.divisor))+' and the community '+Math.floor(100/r.divisor)+'. '+(guided.options.length?'Highlighted pixels change the divisor. Point at one to preview it, then click to paint it.':'No tested edit is available from here. Use Undo or Reset.'):'This picture is no longer a working split. Use Undo or Reset to return to one.'
  }
  const c=check(model),bad=$('#bad-cell')
  if(c.ok){
    const split=readSplit(model)
    $('#chk-compile').textContent='Fits the Solana subset: '+(c.kind==='machine'?c.actions.length+' instructions with loops or branches, ':c.actions.length+' steps, ')+c.outputs+(c.outputs===1?' output':' outputs')+(split?'. Split rule: community gets 1/'+split.divisor+'.':'.')
    bad.hidden=true
  }else{
    $('#chk-compile').textContent='Not eligible. '+c.error.message+(c.error.code==='cycle'||c.error.code==='step-limit'?'':' It can still run here in the browser.')
    if(c.error.at){position(bad,c.error.at.y*model.width+c.error.at.x);bad.title=c.error.message}else bad.hidden=true
  }
  $('#chk-run').textContent='Not run yet'
  $('#sol-out').hidden=true;$('#sol-out').textContent=''
  $('#v-result').textContent=''
  deploy.refresh()
  renderMarks()
  scheduleBuild()
}
// Live build readout: the browser compiler checks the pixels as you paint.
// The digest matches the program key Daily pay uses (calculation and output order).
let buildTimer=0,buildTicket=0
function scheduleBuild(){clearTimeout(buildTimer);buildTimer=setTimeout(readout,140)}
// Refuse to build: a picture that pays out must pay out exactly what it reads.
// If any amount loses or overdraws lamports, Build and Deploy are blocked and
// the blocks to blame glow on the canvas. Saving the PNG always stays possible.
let verdict={payout:false},blame=[]
const conserving=new WeakMap()
function conserves(m){if(!conserving.has(m)){const v=audit(m);conserving.set(m,!!(v.payout&&v.ok))}return conserving.get(m)}
function reference(){for(let k=history.length-1;k>=0;k--)if(conserves(history[k]))return history[k];return start&&conserves(start)?start:null}
const refused=()=>verdict.ok===false?verdict.message:''
function gateBuild(){
  const b=$('#sol-build');b.disabled=!service||!!refused();b.title=refused()?'Refused to build. '+refused():''
  deploy.refresh()
}
const big=n=>BigInt(n).toLocaleString('en-GB')
function refuseCheck(){
  const box=$('#refuse'),was=verdict.ok===false
  try{verdict=model?audit(model,input.value):{payout:false}}catch{verdict={payout:false}}
  try{blame=verdict.ok===false?guilty(model,verdict,reference()):[]}catch{blame=[]}
  renderMarks();gateBuild()
  if(verdict.ok!==false){
    if(was&&verdict.payout){box.hidden=false;box.className='refuse fixed';box.innerHTML='<p class="refuse-title">'+pic('play')+'Every lamport accounted for again</p>';setTimeout(()=>{if(verdict.ok!==false)box.hidden=true},2600)}
    else box.hidden=true
    return
  }
  const v=verdict,n=BigInt(v.input),total=v.sum>n?v.sum:n
  const seg=(w,cls,label,style='')=>'<i class="'+cls+'" style="flex-grow:'+w+';'+style+'" title="'+label+'"></i>'
  const colours=blame.length?[...new Set(blame.map(i=>model.pixels[i]))].filter(c=>PALETTE[c]):[]
  const parts=total>0n&&v.shares.every(x=>x>=0n)?v.shares.map((x,k)=>seg(Number(x*1000n/total),'refuse-share','Share '+(k+1)+': '+big(x),'--c:'+(k%2?'#2852ff':'#00a86b'))).join('')+(v.lost>0n?seg(Number(v.lost*1000n/total),'refuse-leak',big(v.lost)+' lost'):''):''
  const over=v.lost<0n&&total>0n?'<b class="refuse-line" style="left:'+Number(n*1000n/total)/10+'%"><span>'+big(n)+' paid in</span></b>':''
  box.className='refuse '+v.reason;box.hidden=false
  box.innerHTML='<p class="refuse-title"><span class="refuse-stop" aria-hidden="true"></span>Refused to build</p>'
    +'<p class="refuse-msg"></p>'
    +(parts?'<div class="refuse-bar" aria-hidden="true">'+parts+over+'</div>':'')
    +'<div class="refuse-foot">'+(colours.length?'<span class="refuse-blame">'+colours.map(c=>'<i style="--c:'+PALETTE[c]+'" title="'+NAMES[c]+'"></i>').join('')+(blame.length===1?'This pixel':'These blocks')+' to blame</span>':'<span></span>')
    +(input.value.trim()===v.input?'':'<button type="button" class="refuse-try">Try '+big(v.input)+'</button>')+'</div>'
  $('.refuse-msg',box).textContent=v.message+' A fee split must pay out exactly what it receives, so Build and Deploy stay locked until it does. You can still save the PNG.'
  const t=$('.refuse-try',box);if(t)t.onclick=()=>{input.value=v.input;run();refuseCheck()}
  if(!was)chime(0)
}
async function readout(){
  if(!model)return
  refuseCheck()
  window.dispatchEvent(new CustomEvent('piet:paint',{detail:{model}}))
  const mine=++buildTicket,ok=$('#build-ok'),meta=$('#build-meta')
  let c
  try{c=check(model)}catch{ok.textContent='Works on Solana: unknown (the compiler check failed)';ok.className='build-no';meta.textContent='';return}
  meta.title=''
  if(!c.ok){
    ok.textContent='Works on Solana: no ('+c.error.message.replace(/\.$/,'')+')';ok.className='build-no'
    meta.textContent=c.actions.length?c.actions.length+(c.actions.length===1?' step':' steps')+' before it stops':''
    return
  }
  ok.textContent='Works on Solana: '+(refused()?'refused as a fee split':'yes')+' ('+c.outputs+(c.outputs===1?' output':' outputs')+')';ok.className=refused()?'build-no':'build-yes'
  let digest=''
  try{digest=await programDigest(c.ir)}catch{}
  if(mine!==buildTicket)return
  meta.textContent=(c.kind==='machine'?c.actions.length+(c.actions.length===1?' instruction':' instructions')+', loops':c.actions.length+(c.actions.length===1?' step':' steps'))+(digest?' · digest '+digest.slice(0,12):'')
  meta.title=digest?'Program digest '+digest:''
}
function pngBytes(){
  const data=drawing.toDataURL('image/png').split(',')[1]
  return Uint8Array.from(atob(data),c=>c.charCodeAt(0))
}
const b64=bytes=>btoa(String.fromCharCode(...bytes))
async function callService(path,body,type){
  const res=await fetch(path,{method:'POST',headers:{'content-type':type},body})
  const out=await res.json().catch(()=>({error:'The service sent an unreadable reply.'}))
  if(!res.ok)throw Object.assign(Error(out.error||res.statusText),{at:out.at})
  return out
}
function showOut(text){const o=$('#sol-out');o.hidden=false;o.textContent=text}
async function compileNow(build){
  const mine=edition,btn=$(build?'#sol-build':'#sol-compile')
  if(build&&refused()){showOut('Refused to build. '+refused());return}
  btn.disabled=true;showOut(build?'Building with the pinned Solana toolchain…':'Compiling the exact pixels on the canvas…')
  try{
    const r=await callService(build?'/api/build':'/api/compile',pngBytes(),'image/png')
    if(mine!==edition)return
    const m=r.manifest
    showOut([
      'Compiled from the PNG on the canvas, not a preset.',
      'Pixels sha256  '+m.source.canonicalPixelsSha256,
      'Rule           '+m.trace.actions.join(' → '),
      'Rust sha256    '+m.generatedRsSha256,
      ...(build?['Program sha256 '+r.executableSha256,'Program size   '+r.executableBytes+' bytes','Toolchain      solana '+r.buildInfo.solanaCli+', platform-tools '+r.buildInfo.platformTools+', sBPF '+r.buildInfo.sbfArch]:[]),
      '','Nothing was deployed or signed.','',r.instructions].join('\n'))
  }catch(e){
    if(mine!==edition)return
    showOut((build?'Build':'Compile')+' failed: '+e.message)
    if(e.at)position($('#bad-cell'),e.at.y*model.width+e.at.x)
  }finally{btn.disabled=!service||(build&&!!refused())}
}
async function verifyNow(){
  const mine=edition,out=$('#v-result'),program=$('#v-program').value.trim(),cluster=$('#v-cluster').value
  const recipients=$('#v-recipients').value.split(/[\s,]+/).filter(Boolean)
  if(!program){out.textContent='Enter the program address to check.';return}
  $('#v-run').disabled=true;$('#sol-net').textContent=cluster;out.textContent='Rebuilding from this PNG and reading '+cluster+'…'
  try{
    const r=await callService('/api/verify',JSON.stringify({png:b64(pngBytes()),program,cluster,recipients}),'application/json')
    if(mine!==edition)return
    const lines={match:'Match. The program at this address is exactly what this PNG compiles to.',mismatch:'Mismatch. The program at this address is not what this PNG compiles to.',unavailable:'Unavailable. '+(r.reason||'No evidence could be read.')}
    out.innerHTML=''
    const p=document.createElement('p');p.className='v-'+r.status;p.textContent=lines[r.status];out.append(p)
    if(r.status!=='unavailable'){
      const pre=document.createElement('pre')
      pre.textContent=['Network        '+r.network,'Program        '+r.program,'Rebuilt        '+r.rebuiltExecutableSha256,'Deployed       '+r.deployedExecutableSha256,
        'Upgrade        '+(r.immutable?'none (cannot be changed)':'can be changed by '+r.upgradeAuthority),'Deployed slot  '+r.lastDeploySlot,'Checked slot   '+r.checkedSlot,
        ...(r.recipients?r.recipients.map(x=>'Output '+x.output+'       '+x.address):[]),'',r.note].join('\n')
      out.append(pre)
    }
  }catch(e){if(mine===edition)out.textContent='Could not verify: '+e.message}
  finally{$('#v-run').disabled=!service}
}
async function detectService(){
  try{
    const r=await fetch('/api/health',{cache:'no-store'})
    service=r.ok?await r.json():null
  }catch{service=null}
  for(const id of ['#sol-compile','#sol-build','#v-run'])$(id).disabled=!service
  gateBuild()
  $('#hang').hidden=!service?.wall
  deploy.refresh()
  $('#sol-service').textContent=service?'Compiler service connected (compiler '+service.compiler.version+', sBPF '+service.toolchain.SBF_ARCH+'). It compiles, builds and verifies. It never holds keys.':'Compiler service offline. The check above runs in your browser. To compile, build or verify, run npm run backend:serve and open that address.'
}
function guidedPaint(i){
  const o=guided.options.find(o=>o.cell===i)
  if(!o){notify('In Guided split only the highlighted pixels change the rule. Use Blank canvas to draw freely.');return}
  const before=clone(model);model.pixels[i]=o.colour;paint();saveUndo(before);chime(o.divisor);run(false,true)
}
function paint(){draw(drawing,model);scheduleBuild()}
function changed(){return !model.pixels.every((p,i)=>start.pixels[i]===p)}
function record(){
  if(!model)return
  drafts.set(current.id,{current,model,start,history,future,input:input.value})
}
function fresh(picture=true){
  machine=null;trail=[];$('#explain')&&($('#explain').textContent='')
  if(picture)analyse();else renderMarks()
  $('#status').textContent='Ready'
  $('#stdout').textContent='Run to see the result'
  $('#stdout').className='idle'
  $('#action').textContent='–';$('#stack').textContent='–';$('#step-cell').hidden=true
}
function coords(i){
  if(!model)return
  $('#coords').textContent=i==null?model.width+' × '+model.height+' px':'x '+i%model.width+'  y '+Math.floor(i/model.width)
}
function position(el,i){
  el.style.left=(i%model.width)*100/model.width+'%'
  el.style.top=Math.floor(i/model.width)*100/model.height+'%'
  el.hidden=false
}
function fit(){
  if(!model||studio.hidden)return
  const area=$('.easel'), maxWidth=area.clientWidth-34,maxHeight=area.clientHeight-34
  let scale=Math.max(1,Math.floor(Math.min(maxWidth/model.width,maxHeight/model.height)))
  board.style.width=scale*model.width+'px';board.style.height=scale*model.height+'px'
  board.style.setProperty('--cell',scale+'px')
}
function modified(){
  $('#undo').disabled=!history.length
  $('#redo').disabled=!future.length
  $('#restore').disabled=!changed()
  if(current.id!=='guided')$('#caption').textContent=changed()?'You edited this program. Run it or follow each instruction with Step.':current.intro
  pngLink($('#save'),drawing,current.file+(changed()?'-edit':'')+'.png')
}
function saveUndo(previous){
  if(previous.pixels.every((v,i)=>v===model.pixels[i]))return false
  history.push(previous)
  if(history.length>80)history.shift()
  future=[];fresh();modified()
  return true
}
function undo(redo=false){
  if(active!==null)return
  const src=redo?future:history,dst=redo?history:future
  if(!src.length)return
  dst.push(model);model=src.pop();fresh();paint();modified();chime(0)
}
function toolMode(mode){
  selectedTool=mode
  for(const button of $$('[data-tool]'))button.setAttribute('aria-pressed',String(button.dataset.tool===mode))
  board.dataset.mode=mode
}
function setColour(i){
  brush=i
  for(const el of $$('.paint-chip'))el.setAttribute('aria-pressed',String(+el.dataset.index===i))
  $('#current-colour').textContent=NAMES[i]
  if(selectedTool!=='bucket')toolMode('pencil')
}
function flood(i,colour){
  const {pixels,width:w,height:h}=model,old=pixels[i]
  if(old===colour)return
  const queue=[i]
  for(const a of queue){
    if(pixels[a]!==old)continue
    pixels[a]=colour
    if(a%w)queue.push(a-1)
    if(a%w<w-1)queue.push(a+1)
    if(a>=w)queue.push(a-w)
    if(a<w*(h-1))queue.push(a+w)
  }
}
function mark(i){
  if(i<0||i>=model.pixels.length)return
  if(selectedTool==='picker'){setColour(model.pixels[i]);return}
  if(selectedTool==='bucket'){flood(i,brush);return}
  const ink=selectedTool==='eraser'||alt?BLACK:brush
  const w=model.width
  const x=i%w,y=Math.floor(i/w)
  if(last>=0){
    const fromX=last%w,fromY=Math.floor(last/w),dx=x-fromX,dy=y-fromY,dist=Math.max(Math.abs(dx),Math.abs(dy))
    for(let s=1;s<dist;s++)model.pixels[Math.round(fromY+dy*s/dist)*w+Math.round(fromX+dx*s/dist)]=ink
  }
  model.pixels[i]=ink;last=i
}
function pixelIndex(e){
  const r=drawing.getBoundingClientRect()
  const x=Math.floor((e.clientX-r.left)*model.width/r.width),y=Math.floor((e.clientY-r.top)*model.height/r.height)
  return x<0||y<0||x>=model.width||y>=model.height?-1:y*model.width+x
}
function endStroke(e){
  if(active===null||e&&active.id!==e.pointerId)return
  const previous=active.before;active=null;last=-1;alt=false
  if(saveUndo(previous))chime(0)
}
function hover(i){
  if(i<0){$('#focus-cell').hidden=true;coords();return}
  position($('#focus-cell'),i);keyboard=i;coords(i)
  const o=current?.id==='guided'&&guided.options.find(o=>o.cell===i)
  if(o)$('#caption').textContent=o.text
}
function connectCanvas(){
  drawing.oncontextmenu=e=>e.preventDefault()
  drawing.onpointerdown=e=>{
    if(!model||active||!e.isPrimary||(e.button!==0&&e.button!==2))return
    const i=pixelIndex(e)
    if(i<0)return
    e.preventDefault();hover(i)
    if(current.id==='guided'){guidedPaint(i);return}
    if(e.altKey||selectedTool==='picker'){setColour(model.pixels[i]);chime(1);return}
    last=-1;alt=e.button===2
    active={id:e.pointerId,before:clone(model)}
    drawing.setPointerCapture(e.pointerId)
    mark(i);paint()
    if(selectedTool==='bucket')endStroke(e)
  }
  drawing.onpointermove=e=>{
    if(!model)return
    const i=pixelIndex(e);hover(i)
    if(active&&e.pointerId===active.id&&i!==last){if(i===-1)last=-1;else{mark(i);paint()}}
  }
  drawing.onpointerup=drawing.onlostpointercapture=drawing.onpointercancel=e=>endStroke(e)
  drawing.onpointerleave=drawing.onblur=()=>hover(-1)
  drawing.onfocus=()=>{if(model)hover(keyboard)}
  drawing.onkeydown=e=>{
    if(!model)return
    const w=model.width,x=keyboard%w,y=Math.floor(keyboard/w)
    const keys={ArrowUp:y?keyboard-w:keyboard,ArrowDown:y+1<model.height?keyboard+w:keyboard,ArrowLeft:x?keyboard-1:keyboard,ArrowRight:x+1<w?keyboard+1:keyboard}
    if(Object.hasOwn(keys,e.key)){e.preventDefault();hover(keys[e.key])}
    if(e.key===' '||e.key==='Enter'||e.key==='Delete'){
      if(e.ctrlKey||e.metaKey)return
      e.preventDefault()
      if(current.id==='guided'){guidedPaint(keyboard);return}
      const before=clone(model);last=-1;alt=e.key==='Delete';mark(keyboard);last=-1;alt=false;paint();saveUndo(before)
    }
  }
}
function run(step=false,quiet=false){
  if(!model)return
  endStroke()
  if(!step||!machine||machine.done){machine=new Machine(model,input.value);trail=[]}
  if(step)machine.step();else machine.run()
  const m=machine
  $('#status').textContent=(m.error?'Stopped':m.done?'Done':'Running')+' · '+m.steps+(m.steps===1?' step':' steps')
  const out=$('#stdout')
  out.textContent=m.error||m.output||(m.done?'No output':'Waiting for output')
  out.className=m.error?'failure':m.output?'':'idle'
  $('#stack').textContent=m.stack.length?(m.stack.length>8?'… ':'')+m.stack.slice(-8).join('  '):'Empty'
  $('#action').textContent=m.action
  if(step&&!m.done)position($('#step-cell'),m.pos)
  else $('#step-cell').hidden=true
  if(step&&m.steps&&trail.at(-1)!==m.pos&&!m.done)trail.push(m.pos)
  if(!step)trail=[]
  renderMarks()
  $('#explain').textContent=step&&!m.done?m.action+': '+describe(m.action):explainRun(m,input.value)
  $('#chk-run').textContent=m.error?'Stopped: '+(m.error.length>70?m.error.slice(0,70)+'…':m.error):m.done?(m.output?'Output '+JSON.stringify(m.output.length>40?m.output.slice(0,40)+'…':m.output):'Ran, no output')+' after '+m.steps+(m.steps===1?' step':' steps'):'Stepping · '+m.steps+(m.steps===1?' step':' steps')
  if(!quiet)chime(m.error?0:step?m.steps%6:4)
}
async function load(id,arg,imported=null){
  endStroke()
  const token=++request
  record()
  const item=gallery.find(t=>t.id===id)||(id==='import'&&drafts.has('import')||imported?custom:works[0])
  try{
    let draft=imported?null:drafts.get(item.id)
    if(!draft){
      let art
      if(imported)art=imported
      else if(item.id==='blank')art={width:16,height:16,pixels:new Uint8Array(256).fill(BLACK)}
      else if(item.id==='edited')art=editedPiet(await readPng(urlFor(works[0])))
      else if(item.id==='guided')art=await readPng(urlFor(works[0]))
      else art=await readPng(urlFor(item))
      if(token!==request)return
      draft={current:item,model:art,start:clone(art),history:[],future:[],input:item.input}
    }
    ;({current,model,start,history,future}=draft)
    choice.value=item.id;keyboard=0;hover(-1)
    for(const a of $$('.mode[data-mode]'))a.toggleAttribute('aria-current',a.dataset.mode===item.id)
    input.value=arg&&/^\d{1,6}$/.test(arg)?arg:draft.input
    fresh();fit();paint();modified()
    if(!['blank','import'].includes(item.id)&&!changed())run(false,true)
    record()
  }catch(err){
    notify(err.message||'Could not open this program.')
    if(current)choice.value=current.id
  }
}
async function handleFile(file){
  if(!file)return
  let url
  try{
    if(file.size>2e6||file.size<24)throw Error('Choose a small PNG up to 64 × 64 pixels.')
    const bytes=new DataView(await file.slice(0,24).arrayBuffer())
    if(bytes.getUint32(0)!==0x89504e47||bytes.getUint32(4)!==0x0d0a1a0a||bytes.getUint32(12)!==0x49484452)throw Error('Choose a valid PNG.')
    if(bytes.getUint32(16)>64||bytes.getUint32(20)>64)throw Error('Choose a PNG up to 64 × 64 pixels.')
    url=URL.createObjectURL(file)
    const image=await readPng(url)
    if(drafts.has('import')&&!confirm('Replace the previous imported image? Save a copy first to keep its edits.'))return
    if(!$('option[value="import"]',choice))choice.add(new Option('Imported PNG','import'))
    await load('import',undefined,image)
    historyURL('import');notify('PNG ready. Run or step through the image.')
  }catch(err){notify(err.message||'Could not open this PNG.')}
  finally{if(url)URL.revokeObjectURL(url)}
}
function historyURL(id){
  // The contents of user imports stay in the page, including when navigating back.
  window.history.replaceState(null,'','#studio'+(id==='import'?'':'/'+id))
}
function init(){
  loaded=true
  studio.innerHTML=page
  drawing=$('#drawing');board=$('#board');choice=$('#example-choice');input=$('#read')

  setColour(1);connectCanvas()
  $('#open').onclick=()=>$('#upload').click()
  $('#mode-open').onclick=()=>$('#upload').click()
  $('#sol-compile').onclick=()=>compileNow(false)
  $('#sol-build').onclick=()=>compileNow(true)
  $('#v-run').onclick=verifyNow
  deploy.mount({model:()=>model,pngBytes,service:()=>service,call:callService,refused})
  // Live machine code panel (dist/bytes.js, optional). It gets the picture on
  // the canvas now and a 'piet:paint' window event after every change.
  import('./bytes.js').then(m=>{
    if(typeof m?.mount!=='function')return
    const el=$('#bytes')
    try{
      const panel=m.mount(el,{model:()=>model,pngBytes});el.hidden=false
      if(panel?.update){panel.update(model);addEventListener('piet:paint',e=>panel.update(e.detail?.model||model))}
    }catch{el.replaceChildren();el.hidden=true}
  }).catch(()=>{})
  rewards.mountStudio({pngBytes})
  detectService()
  $('#upload').onchange=e=>{handleFile(e.target.files[0]);e.target.value=''}
  $('.easel').ondragover=e=>e.preventDefault()
  $('.easel').ondrop=e=>{e.preventDefault();handleFile(e.dataTransfer.files[0])}
  $('#save').onclick=()=>chime(2)
  saveFallback($('#save'))
  $('#hang').onclick=async()=>{
    const button=$('#hang');button.disabled=true
    try{
      const png=drawing.toDataURL('image/png').split(',')[1]
      const r=await fetch('/api/wall',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({png,from:'studio'})})
      const body=await r.json()
      if(!r.ok)throw Error(body.error)
      notify(body.already?'This painting is already on the wall.':'Hung on the wall. Find it on the home page.')
    }catch(e){notify('Could not hang it: '+e.message)}
    finally{button.disabled=false}
  }
  $('#undo').onclick=()=>undo()
  $('#redo').onclick=()=>undo(true)
  $('#restore').onclick=()=>{
    if(!model)return
    const before=model;model=clone(start);paint();saveUndo(before);run(false,true)
  }
  $('#blank').onclick=async()=>{
    await load('blank');historyURL('blank')
    if(changed()){
      const before=model;model=clone(start);paint();saveUndo(before)
    }
    setColour(1)
  }
  choice.onchange=()=>{historyURL(choice.value);load(choice.value)}
  $('#grid').onclick=e=>{grid=!grid;board.classList.toggle('grid',grid);e.currentTarget.setAttribute('aria-pressed',String(grid))}
  $$('[data-tool]').forEach(b=>b.onclick=()=>toolMode(b.dataset.tool))
  $$('.paint-chip').forEach(b=>b.onclick=()=>{setColour(+b.dataset.index);chime(Math.floor(brush/3))})
  input.oninput=()=>{fresh(false);if(verdict.payout)scheduleBuild()}
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.metaKey&&!e.ctrlKey)run()}
  $('#run').onclick=()=>run()
  $('#step').onclick=()=>run(true)
  document.addEventListener('keydown',e=>{
    if(studio.hidden||(!e.ctrlKey&&!e.metaKey))return
    if(e.key==='Enter'){e.preventDefault();run();return}
    if(e.target.matches('input,select'))return
    if(e.key.toLowerCase()==='z'){e.preventDefault();undo(e.shiftKey)}
    if(e.key.toLowerCase()==='y'){e.preventDefault();undo(true)}
    if(e.key.toLowerCase()==='s'){e.preventDefault();$('#save').click()}
  })
  new ResizeObserver(fit).observe($('.easel'))
}
export async function openStudio(id,arg){
  if(!loaded)init()
  if(!id&&model){fit();return}
  await load(id||'p',arg)
}

