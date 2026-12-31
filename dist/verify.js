// Public Verify page (#verify, #verify/<address>[/<network>]). Address
// inspection reads the chosen RPC directly from the browser, so it works with
// no Piet server. Rebuild-and-compare needs the pinned toolchain, which runs in
// the compiler service; without it the answer is "unavailable", never a guess.
import {$,icon,readPng} from './common.js'
import {check} from './compiler/core.mjs'
import * as S from './solana.js'
import {inspectProgram,PIET_SBF} from './inspect.js'

const GITHUB='https://github.com/pietsolana/Coding'
const page=`<div class="wrap verify-wrap">
  <div class="doc-copy verify-head">
    <div class="kicker">${icon('sol')} Verify</div>
    <h1>Check a program.</h1>
    <p class="intro">Paste any Solana program address. This page reads it straight from the network you choose: who can change it, when it was deployed and a fingerprint of its executable. Nothing is signed and no Piet server is needed.</p>
  </div>
  <div class="verify-grid">
    <section class="side-card verify-card" aria-labelledby="vf-title">
      <div class="studio-row"><h2 id="vf-title">Program</h2><span id="vf-net" class="micro">Not checked</span></div>
      <form id="vf-form" novalidate>
        <label for="vf-address">Program address</label><input id="vf-address" autocomplete="off" spellcheck="false" placeholder="Solana address">
        <label for="vf-network">Network</label><select id="vf-network">${Object.entries(S.NETWORKS).map(([k,n])=>`<option value="${k}">${n.label}</option>`).join('')}</select>
        <label for="vf-rpc">RPC address (optional, for your own or a custom RPC)</label><input id="vf-rpc" autocomplete="off" spellcheck="false">
        <button type="submit" id="vf-go" class="btn compact primary">Inspect program</button>
      </form>
      <div id="vf-result" aria-live="polite"></div>
    </section>
    <section class="side-card verify-card" aria-labelledby="vf-cmp-title">
      <div class="studio-row"><h2 id="vf-cmp-title">Compare with a PNG</h2><span class="micro">Optional</span></div>
      <p class="sol-note">Rebuild the program from its original PNG and compare it byte for byte with the address above.</p>
      <label for="vf-png">Original PNG</label><input id="vf-png" type="file" accept="image/png,.png">
      <p id="vf-png-check" class="sol-note"></p>
      <label for="vf-recipients">Recipients (settlement programs only)</label><input id="vf-recipients" autocomplete="off" spellcheck="false" placeholder="Addresses in output order, comma separated">
      <button type="button" id="vf-compare" class="btn compact outline">Rebuild and compare</button>
      <p id="vf-service" class="sol-note"></p>
      <div id="vf-compare-result" aria-live="polite"></div>
    </section>
  </div>
  <p class="verify-empty" id="vf-empty">Piet's example programs are not deployed on any public network yet. When they are, their addresses will be listed here with links to check them. Until then you can inspect any program, or one you deployed yourself.</p>
  <p class="sol-note verify-foot">Command line: <code>node backend/deploy/piet-deploy.mjs verify --url &lt;rpc&gt; --program &lt;address&gt; --png &lt;png&gt;</code>. <a href="#docs/verifying">How we verify</a> · <a href="${GITHUB}" target="_blank" rel="noopener">Source on GitHub</a></p>
</div>`

let mounted=false,service,ticket=0,png=null
const rpcUrl=()=>$('#vf-rpc').value.trim()||S.NETWORKS[$('#vf-network').value].rpc
const label=n=>S.NETWORKS[n]?.label??(n==='testnet'?'Testnet':n==='local'?'Local or unknown network':n)
function rows(list){
  const dl=document.createElement('dl');dl.className='checks'
  for(const [k,v,cls] of list){
    const d=document.createElement('div'),dt=document.createElement('dt'),dd=document.createElement('dd')
    dt.textContent=k;dd.textContent=v;if(cls)dd.className=cls
    d.append(dt,dd);dl.append(d)
  }
  return dl
}
function say(el,text,cls){const p=document.createElement('p');p.className=cls;p.textContent=text;el.replaceChildren(p);return p}

async function inspect(){
  const mine=++ticket,out=$('#vf-result'),address=$('#vf-address').value.trim(),net=$('#vf-network').value,url=rpcUrl()
  if(!address){say(out,'Enter the program address to check.','v-unavailable');return}
  if(!S.isAddress(address)){say(out,'This is not a Solana address. Addresses are 32 to 44 base58 characters.','v-unavailable');return}
  const custom=!!$('#vf-rpc').value.trim()
  history.replaceState(null,'','#verify/'+address+(net==='mainnet-beta'?'':'/'+net))
  $('#vf-go').disabled=true;$('#vf-net').textContent=custom?'Custom RPC':label(net)
  say(out,'Reading '+url+'…','v-unavailable')
  try{
    const r=await inspectProgram(url,address)
    if(mine!==ticket)return
    $('#vf-empty').hidden=true
    const onNet=r.network===net||(net==='local'&&!S.NETWORKS[r.network])
    say(out,!r.exists?'No program. '+r.reason:!r.program||r.closed||r.builtin?'Not a readable program. '+r.reason:'Program found.',r.exists&&r.program&&!r.closed&&!r.builtin?'v-match':'v-unavailable')
    const list=[['Network',label(r.network)+(onNet||custom?'':' (you chose '+label(net)+')'),onNet||custom?'':'v-mismatch'],['Address',r.address]]
    if(r.exists){
      list.push(['Program',r.program?'Yes':'No, owner '+r.owner],['Loader',r.loader??r.owner])
      if(r.programData)list.push(['Program data',r.programData])
      if(r.executableBytes!=null){
        list.push(
          ['Upgrades',r.permanent?'Permanent. Nobody can change it.':'Can be changed by '+r.upgradeAuthority,r.permanent?'v-match':''],
          ['Deployed slot',r.lastDeploySlot==null?'Not recorded by this loader':r.lastDeploySlot.toLocaleString('en-GB')],
          ['Executable',r.executableBytes.toLocaleString('en-GB')+' bytes'+(r.accountBytes>r.executableBytes?' (account holds '+r.accountBytes.toLocaleString('en-GB')+')':'')],
          ['SHA-256',r.sha256],
          ['sBPF',r.sbpf+(r.sbpfMatchesPiet?', the version Piet builds':'. Piet builds '+PIET_SBF+', so this was not built by Piet’s pinned toolchain'),r.sbpfMatchesPiet?'':'v-unavailable'],
          ['Read at slot',r.slot.toLocaleString('en-GB')])
        if(r.retracted)list.push(['Status','Retracted: it cannot be called right now'])
      }
    }
    out.append(rows(list))
    if(r.executableBytes!=null){
      const n=document.createElement('p');n.className='sol-note'
      n.textContent='This shows what is deployed, not what it does. To check that it is the program a PNG compiles to, use Compare with a PNG.'
      out.append(n)
    }
  }catch(e){
    if(mine!==ticket)return
    say(out,'Unavailable. '+e.message+(custom?'':' Try again, or enter your own RPC address.'),'v-unavailable')
  }finally{if(mine===ticket)$('#vf-go').disabled=false}
}

async function readFile(file){
  png=null;const note=$('#vf-png-check')
  if(!file){note.textContent='';return}
  let url
  try{
    if(file.size>1<<20)throw Error('Choose a PNG under 1 MB.')
    png=new Uint8Array(await file.arrayBuffer())
    url=URL.createObjectURL(file)
    const c=check(await readPng(url))
    note.textContent=c.ok?'Fits the Solana compiler: '+c.actions.length+' steps, '+c.outputs+(c.outputs===1?' output.':' outputs.'):'This PNG does not fit the Solana compiler, so no Piet program can be built from it. '+c.error.message
  }catch(e){png=null;note.textContent=e.message||'Could not read this PNG.'}
  finally{if(url)URL.revokeObjectURL(url)}
}

async function compare(){
  const out=$('#vf-compare-result'),address=$('#vf-address').value.trim(),net=$('#vf-network').value,custom=!!$('#vf-rpc').value.trim()
  const recipients=$('#vf-recipients').value.split(/[\s,]+/).filter(Boolean)
  if(!S.isAddress(address)){say(out,'Enter a program address above first.','v-unavailable');return}
  if(!png){say(out,'Choose the original PNG first.','v-unavailable');return}
  if(!service){say(out,'Unavailable. Rebuilding needs the pinned Solana toolchain, which runs in the compiler service. Start it with npm run backend:serve, or use the command line below.','v-unavailable');return}
  $('#vf-compare').disabled=true
  const b64=S.toBase64(png)
  try{
    let r
    if(!custom){
      say(out,'Rebuilding from this PNG and reading '+label(net)+'…','v-unavailable')
      const res=await fetch('/api/verify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({png:b64,program:address,cluster:net,recipients})})
      r=await res.json().catch(()=>({error:'The service sent an unreadable reply.'}))
      if(!res.ok)throw Error(r.error||res.statusText)
    }else{
      // Custom RPC: the service builds, this page reads the address itself.
      say(out,'Rebuilding from this PNG with the pinned toolchain…','v-unavailable')
      const res=await fetch('/api/build',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({png:b64,...(recipients.length?{recipients}:{})})})
      const b=await res.json().catch(()=>({error:'The service sent an unreadable reply.'}))
      if(!res.ok)throw Error(b.error||res.statusText)
      const rpc=new S.Rpc(rpcUrl()),c=await S.compareProgram(rpc,address,S.fromBase64(b.executable))
      r={status:c.status,reason:c.reason,network:(await rpc.network()).name,program:address,rebuiltExecutableSha256:c.expectedSha256,deployedExecutableSha256:c.deployedSha256,immutable:c.upgradeAuthority===null,upgradeAuthority:c.upgradeAuthority,lastDeploySlot:c.lastDeploySlot,checkedSlot:c.slot,
        note:recipients.length?'Recipients are compiled into the executable, so a match also verifies them.':'Calculation only: a match verifies the rule, not any recipients or transfers.'}
    }
    const lines={match:'Match. The program at this address is exactly what this PNG compiles to.',mismatch:'Mismatch. The program at this address is not what this PNG compiles to.',unavailable:'Unavailable. '+(r.reason||'No evidence could be read.')}
    say(out,lines[r.status]??lines.unavailable,'v-'+(lines[r.status]?r.status:'unavailable'))
    if(r.status==='match'||r.status==='mismatch'){
      const pre=document.createElement('pre')
      pre.textContent=['Network        '+r.network,'Rebuilt        '+r.rebuiltExecutableSha256,'Deployed       '+r.deployedExecutableSha256,
        'Upgrade        '+(r.immutable?'none (cannot be changed)':'can be changed by '+r.upgradeAuthority),'Deployed slot  '+r.lastDeploySlot,'Checked slot   '+r.checkedSlot,'',r.note].join('\n')
      out.append(pre)
    }
  }catch(e){say(out,'Unavailable. '+e.message,'v-unavailable')}
  finally{$('#vf-compare').disabled=false}
}

async function detectService(){
  try{const r=await fetch('/api/health',{cache:'no-store'});service=r.ok?await r.json():null}catch{service=null}
  $('#vf-service').textContent=service?'Compiler service connected (sBPF '+service.toolchain.SBF_ARCH+'). It rebuilds the program; it never holds keys.':'Compiler service offline. Address inspection above still works. Rebuilding needs npm run backend:serve.'
}

function mount(){
  mounted=true
  $('#verify').innerHTML=page
  const def=()=>{$('#vf-rpc').placeholder=S.NETWORKS[$('#vf-network').value].rpc}
  $('#vf-network').onchange=def;def()
  $('#vf-form').onsubmit=e=>{e.preventDefault();inspect()}
  $('#vf-png').onchange=e=>readFile(e.target.files[0])
  $('#vf-compare').onclick=compare
  detectService()
}
export function openVerify(address,network){
  if(!mounted)mount()
  // A link names a public network, so it uses that network's default RPC.
  if(network&&S.NETWORKS[network]){$('#vf-network').value=network;$('#vf-rpc').value='';$('#vf-network').onchange()}
  if(address&&address!==$('#vf-address').value.trim()){
    $('#vf-address').value=address
    inspect()
  }
}
