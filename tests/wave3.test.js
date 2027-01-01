// Wave 3: mount points, Refuse to build, heartbeat and proof numbers.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {decode,Machine,BLACK} from '../dist/piet.js'
import {audit,guilty,isPayout,PROBES} from '../dist/refuse.js'
import {badges,clock} from '../dist/heartbeat.js'
import {proofFile} from '../backend/verify/bench.mjs'
import {liveBody} from '../backend/service/live.mjs'
const {PNG}=createRequire(import.meta.url)('pngjs')
const root=new URL('../',import.meta.url)
const read=p=>readFileSync(new URL(p,root),'utf8')
const image=f=>decode(PNG.sync.read(readFileSync(new URL('dist/art/'+f+'.png',root))))
const html=read('dist/index.html'),main=read('dist/main.js'),studio=read('dist/studio.js')
const copy=m=>({...m,pixels:m.pixels.slice()})

test('Mount points exist with their modules, and every old route is kept',()=>{
  for(const [id,mod] of [['live-beat','live.js'],['paint-ai','paintai.js'],['earn','earn.js'],['onchain','onchain.js'],['index','indexer.js']])
    assert.match(html,new RegExp('id="'+id+'"[^>]*data-module="'+mod.replace('.','\\.')+'"'),id)
  assert.match(html,/id="live"/)
  assert.match(studio,/id="bytes" data-module="bytes\.js" hidden/)
  assert.match(studio,/import\('\.\/bytes\.js'\)/)
  for(const id of ['how','gallery','paid','solana','studio','docs','verify','index','wall','yours','loops'])assert.match(html,new RegExp('id="'+id+'"'),id)
  assert.match(html,/<nav id="nav"[^]*?<a href="#index">Index<\/a>/)
  assert.match(main,/const PAGES=\['studio','docs','verify','index'\]/)
  // A failed import leaves the mount empty: the loader swallows errors.
  assert.match(main,/import\('\.\/'\+file\)\.catch\(\(\)=>null\)/)
})

test('Feature labels start at Planned and are honest',()=>{
  for(const id of ['paint-ai','earn','onchain','bytes'])assert.match(html,new RegExp('data-status-for="'+id+'"[^>]*>Planned<'),id)
  assert.ok(!/devnet/i.test(html.replace(/There is no devnet stage\./,'')),'no devnet stage on the home page')
  assert.ok(html.includes('Local validator, then mainnet'))
  assert.ok(!/(?<!No Piet program )is live on mainnet|now live on mainnet/i.test(html))
})

test('Refuse to build accepts the real splits and passes non-payout pictures',()=>{
  const p=image('piet'),e=copy(p);e.pixels[40]=e.pixels[41]
  for(const m of [p,e]){assert.equal(isPayout(m),true);assert.deepEqual(audit(m,'100'),{payout:true,ok:true,inputs:PROBES.length})}
  assert.equal(new Machine(p,'100').run().output,'20\n80')
  assert.equal(new Machine(e,'100').run().output,'25\n75')
  for(const f of ['heart','bot','flower','loop','strip'])assert.equal(audit(image(f),'100').payout,false,f)
})

test('Refuse to build finds the amount that loses lamports and blames the edited block',()=>{
  const p=image('piet')
  // Every single-pixel edit that still pays out two shares is audited; at least one loses or overdraws.
  let refused=0,checked=0
  for(let i=0;i<256;i++)for(const c of [0,4,8,13,18,BLACK]){
    if(p.pixels[i]===c)continue
    const q=copy(p);q.pixels[i]=c
    const v=audit(q,'100')
    if(!v.payout)continue
    checked++
    // Ground truth from the interpreter, independent of the verdict.
    const bad=PROBES.some(n=>{const m=new Machine(q,n).run();const s=m.output.split('\n').filter(Boolean);return m.error||s.length!==2||s.some(x=>BigInt(x)<0n)||BigInt(s[0])+BigInt(s[1])!==BigInt(n)})
    assert.equal(v.ok,!bad,'pixel '+i+' colour '+c)
    if(!v.ok){
      refused++
      const out=new Machine(q,v.input).run().output.split('\n').map(BigInt)
      if(v.reason==='lost'||v.reason==='over'){
        assert.deepEqual(v.shares,out);assert.equal(v.lost,BigInt(v.input)-out[0]-out[1])
        assert.match(v.message,/^Input [\d,]+ pays [\d,]+ \+ [\d,]+ = [\d,]+\. /)
      }
      const g=guilty(q,v,p)
      assert.ok(g.includes(i),'blames the edited pixel '+i)
      assert.ok(guilty(q,v).length>0,'blames something without a reference')
    }
  }
  assert.ok(checked>5&&refused>3,checked+' checked, '+refused+' refused')
})

test('Refuse to build message reads like the brief: 20 + 70 = 90, 10 lost',()=>{
  // A one-pixel picture is not a payout.
  const v=audit({width:1,height:1,pixels:[0]},'100')
  assert.equal(v.payout,false)
  // The sentence builder on a real refused edit uses the same wording.
  const p=image('piet');let found=null
  for(let i=0;i<256&&!found;i++)for(let c=0;c<20&&!found;c++){const q=copy(p);q.pixels[i]=c;const r=audit(q,'100');if(r.reason==='lost')found=r}
  assert.ok(found);assert.match(found.message,/lamports? would be lost\.$/)
})

test('Studio blocks Build and Deploy on refusal but never blocks saving the PNG',()=>{
  assert.match(studio,/if\(build&&refused\(\)\)/)
  assert.match(studio,/refused\}\)/)
  assert.match(read('dist/deploy.js'),/ctx\.refused\?\.\(\)/)
  assert.ok(!/#save'\)\.disabled/.test(studio))
})

test('Proof file matches committed evidence and the numbers on the page',()=>{
  const live=proofFile(),file=JSON.parse(read('dist/proof.json'))
  for(const k of ['programs','vectors','split','bench','settlement','walletFlow','dailyPay'])
    assert.deepEqual(file[k],live[k],k+' is stale: run node backend/verify/bench.mjs')
  assert.equal(file.vectors.failed,0)
  const num=k=>html.match(new RegExp('data-proof="'+k+'"><b>([\\d,]+)</b>'))[1].replace(/,/g,'')
  assert.equal(+num('splitBytes'),file.split.bytes)
  assert.equal(+num('splitCu'),file.split.computeUnits)
  assert.equal(+num('vectors'),file.vectors.matched)
  assert.equal(+num('programs'),file.programs)
  assert.ok(html.includes('<b>'+file.vectors.matched+'/'+file.vectors.total+'</b> transactions matched'))
  assert.ok(html.includes('<b>'+file.settlement.refusedBadSplits+'</b> bad splits refused onchain'))
  assert.ok(html.includes('<b>'+file.bench.piet.computeUnits.max+'</b> vs '+file.bench.handwritten.computeUnits.max+' compute units'))
  // Benchmark: both programs gave the same, correct answers for every amount.
  const b=JSON.parse(read('backend/artifacts/bench/bench-results.json'))
  for(const r of b.amounts){const a=BigInt(r.amount);for(const k of ['piet','handwritten']){assert.equal(r[k].err,null);assert.deepEqual(r[k].returned,[(a/5n).toString(),(a-a/5n).toString()])}}
  assert.equal(b.piet.bytes,file.split.bytes)
})

test('Heartbeat badges show only facts a source provided',async()=>{
  const proof=proofFile()
  assert.deepEqual(badges({proof,live:null,source:'static'}).map(b=>b.key),['vectors','programs','bytes'])
  assert.deepEqual(badges(null),[])
  const at=new Date('2026-12-31T23:00:00Z')
  const body=await liveBody({
    wall:()=>async()=>({status:200,body:{total:12,items:[]}}),
    config:()=>({dailyPoolLamports:50000000n}),
    store:()=>({submissions:()=>[{day:'2026-12-31',wallet:'a'},{day:'2026-12-31',wallet:'a'},{day:'2026-12-30',wallet:'b'}]}),
    now:()=>at})
  assert.equal(body.wall.paintings,12)
  assert.equal(body.dailyPay.secondsToPayout,3600)
  assert.equal(body.dailyPay.paintersToday,1)
  assert.equal(body.dailyPay.poolLamports,'50000000')
  assert.deepEqual(body.proof.vectors,proof.vectors)
  const keys=badges({proof:body.proof,live:body,source:'backend'})
  assert.deepEqual(keys.map(b=>b.key),['vectors','programs','bytes','wall','pool','payout'])
  assert.equal(keys.at(-1).value,'01:00:00');assert.equal(keys.at(-2).value,'0.05 SOL')
  assert.equal(clock(59),'00:00:59')
  // A broken wall or config leaves those facts out instead of inventing them.
  const bare=await liveBody({wall:()=>{throw Error('x')},config:()=>{throw Error('x')},store:()=>{throw Error('x')},now:()=>at})
  assert.equal(bare.wall.paintings,null);assert.equal(bare.dailyPay.poolLamports,null)
  assert.deepEqual(badges({proof:bare.proof,live:bare,source:'backend'}).map(b=>b.key),['vectors','programs','bytes','payout'])
})

test('GET /api/live is served by the API',async()=>{
  const {api}=await import('../backend/service/server.mjs')
  const r=await api({url:'/api/live',method:'GET',headers:{}})
  assert.equal(r.status,200)
  assert.equal(r.body.ok,true)
  assert.equal(r.body.proof.vectors.total,proofFile().vectors.total)
})
