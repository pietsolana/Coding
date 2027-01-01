import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {readFileSync} from 'node:fs'
import {Machine,BLACK,WHITE,decode,command} from './dist/piet.js'
const {PNG}=createRequire(import.meta.url)('pngjs')
const image=file=>decode(PNG.sync.read(readFileSync(new URL('./dist/art/'+file+'.png',import.meta.url))))
const sample=(pixels,input='')=>new Machine({width:pixels.length,height:1,pixels},input)
test('PNG logo preserves the full amount, including amounts with remainders',()=>{
  const p=image('piet')
  assert.equal(p.width,16);assert.equal(p.height,16)
  for(const divisor of [5,4]){
    if(divisor===4)p.pixels[40]=p.pixels[41]
    for(const n of [0,1,7,10,100,101,999999,...Array.from({length:300},(_,i)=>i*333)]){
      const m=new Machine(p,n).run()
      const share=Math.floor(n/divisor)
      assert.equal(m.output,share+'\n'+(n-share))
      assert.equal(m.steps,10); assert.equal(m.error,'')
    }
  }
})
test('All gallery PNGs produce the expected outputs',()=>{
  for(const [name,input,result] of [['bot','88','0'],['bot','7','1'],['heart','21','42'],['heart','-7','-14'],['flower','A','65'],['flower','🌈','127752']]){
    const machine=new Machine(image(name),input).run()
    assert.equal(machine.output,result)
    assert.equal(machine.error,'')
  }
})
test('All hue and lightness rotations preserve the instruction',()=>{
  for(let a=0;a<18;a++)for(let op=0;op<18;op++){
    const b=((Math.floor(a/3)+Math.floor(op/3))%6)*3+(a+op)%3
    assert.equal(command(a,b),op)
  }
})
test('Step matches run and exposes the divisor',()=>{
  const m=new Machine(image('piet'),'100')
  m.step();m.step();m.step()
  assert.deepEqual(m.stack,[100n,100n,5n])
  assert.equal(m.action,'Push 5')
  assert.equal(m.run().output,'20\n80')
})
test('Invalid data, empty input, black walls and white loops terminate',()=>{
  assert.throws(()=>decode({width:1,height:1,data:[55,55,55,255]}))
  assert.ok(new Machine(image('bot'),'').run().error)
  assert.ok(sample([BLACK]).run().error)
  assert.equal(sample([WHITE,WHITE]).run().steps,0)
  assert.equal(sample([1,BLACK]).run().steps,0)
  assert.match(sample([0,1]).run().error,/limit/)
})
test('Arithmetic, negative divisions, roll and direction changes',()=>{
  for (const [op,x,y,result] of [[3,4,8,12],[4,4,8,-4],[5,4,8,32],[6,-7,3,-3],[7,-7,3,2],[9,4,3,1]]){
    const m=sample([1]);m.stack=[BigInt(x),BigInt(y)];m.instruction(op)
    assert.deepEqual(m.stack,[BigInt(result)])
  }
  const m=sample([1])
  m.stack=[1n,2n,3n,3n,1n];m.instruction(13);assert.deepEqual(m.stack,[3n,1n,2n])
  m.instruction(10);assert.equal(m.dp,2)
  m.instruction(11);assert.equal(m.cc,1)
  m.instruction(8);assert.deepEqual(m.stack,[0n])
  m.instruction(2);assert.deepEqual(m.stack,[])
})

// Verify page, live build readout, roadmap and links.
import {check} from './dist/compiler/core.mjs'
import {elfInfo,inspectProgram,programDigest,PIET_SBF} from './dist/inspect.js'
import {b58encode,LOADER} from './dist/solana.js'
import {compile} from './backend/compiler/index.mjs'
import {programKey} from './backend/rewards/rules.mjs'
const html=readFileSync(new URL('./dist/index.html',import.meta.url),'utf8')
test('Build readout digest equals the Daily pay program key, and edits change it',async()=>{
  for(const file of ['dist/art/piet.png','tests/fixtures/piet-edited.png']){
    const bytes=readFileSync(new URL('./'+file,import.meta.url))
    const c=check(decode(PNG.sync.read(bytes)))
    assert.ok(c.ok)
    assert.equal(await programDigest(c.ir),programKey(compile(bytes).manifest))
  }
  const a=image('piet'),b=image('piet');b.pixels[40]=b.pixels[41]
  assert.notEqual(await programDigest(check(a).ir),await programDigest(check(b).ir))
})
test('ELF reader finds the real executable length and sBPF version of a pinned build',()=>{
  const so=readFileSync(new URL('./backend/artifacts/original/piet_program.so',import.meta.url))
  const padded=new Uint8Array(so.length+500);padded.set(so)
  for(const bytes of [new Uint8Array(so),padded]){
    const e=elfInfo(bytes)
    assert.equal(e.size,so.length);assert.equal(e.sbpf,PIET_SBF)
  }
  assert.equal(elfInfo(new Uint8Array(100)),null)
})
test('Program inspection reads loader, authority, slot, size and hash from any RPC',async()=>{
  const so=new Uint8Array(readFileSync(new URL('./backend/artifacts/original/piet_program.so',import.meta.url)))
  const key=n=>b58encode(new Uint8Array(32).fill(n))
  const program=key(7),programData=key(8),authority=key(9)
  const make=auth=>{
    const prog=new Uint8Array(36);prog[0]=2;prog.set(new Uint8Array(32).fill(8),4)
    const pd=new Uint8Array(45+so.length+64);pd[0]=3;new DataView(pd.buffer).setBigUint64(4,1234n,true)
    if(auth){pd[12]=1;pd.set(new Uint8Array(32).fill(9),13)}
    pd.set(so,45)
    const accounts={[program]:{owner:LOADER,executable:true,data:prog,slot:99},[programData]:{owner:LOADER,executable:false,data:pd,slot:99},[authority]:{owner:'11111111111111111111111111111111',executable:false,data:new Uint8Array(0),slot:99}}
    return {network:async()=>({name:'devnet',genesis:'x'}),account:async a=>accounts[a]??null}
  }
  const r=await inspectProgram(make(true),program)
  assert.equal(r.program,true);assert.equal(r.upgradeAuthority,authority);assert.equal(r.permanent,false)
  assert.equal(r.lastDeploySlot,1234);assert.equal(r.executableBytes,so.length);assert.equal(r.sbpf,'v3');assert.equal(r.sbpfMatchesPiet,true)
  assert.equal(r.sha256,(await import('node:crypto')).createHash('sha256').update(so).digest('hex'))
  assert.equal((await inspectProgram(make(false),program)).permanent,true)
  assert.equal((await inspectProgram(make(true),key(3))).exists,false)
  assert.equal((await inspectProgram(make(true),authority)).program,false)
  await assert.rejects(inspectProgram(make(true),'not-an-address'),/not a Solana address/)
})
test('Site keeps its routes and adds Verify, the roadmap and the GitHub links',()=>{
  for(const id of ['how','gallery','paid','solana','studio','docs','verify'])assert.match(html,new RegExp('id="'+id+'"'))
  assert.match(html,/<nav id="nav"[^]*?<a href="#verify">Verify<\/a>/)
  assert.match(html,/<footer[^]*https:\/\/github\.com\/pietsolana\/Coding/)
  for(const row of ['Compiler and local verification','Deploy from this page with your wallet','Daily pay vault','Loops and all 17 Piet commands','Local validator, then mainnet','Independent review','Mainnet <span>Planned','Token <span>Planned'])assert.ok(html.includes(row),row)
  assert.match(html,/Last verified \d+ \w+ 20\d\d/)
  const docs=readFileSync(new URL('./dist/docs.js',import.meta.url),'utf8')
  for(const s of ['How we verify','AI assistants','claude mcp add piet -- node backend/mcp/server.mjs','inspect_png','run_png','compile_png','is_new','verify_program','explain_error','developer preview','never signs','npm test','piet-deploy.mjs verify'])assert.ok(docs.includes(s),s)
})
test('Home page strip and loop are real programs',()=>{
  const s=new Machine(image('strip')).run()
  assert.equal(s.output,'PIET');assert.equal(s.error,'');assert.equal(s.steps,20)
  const l=new Machine(image('loop'),'5').run()
  assert.equal(l.output,'54321');assert.equal(l.error,'')
})
test('Name pictures print exactly the text they were made from',async()=>{
  const {makeProgram,checkText}=await import('./dist/namecode.js')
  let seed=7;const rand=n=>(seed=seed*16807%2147483647)%n
  const samples=['Piet','gm','Hello, Solana!','ÿ'.repeat(16),' ','~!@#$%^&*()']
  for(let i=0;i<300;i++)samples.push(String.fromCodePoint(...Array.from({length:1+rand(16)},()=>rand(4)?32+rand(95):160+rand(96))))
  for(const text of samples)for(const W of [24,32,44]){
    const img=makeProgram(text,W),m=new Machine(img).run()
    assert.equal(m.output,text,JSON.stringify(text));assert.equal(m.error,'')
  }
  assert.ok(checkText(''));assert.ok(checkText('x'.repeat(17)));assert.ok(checkText('日本'));assert.equal(checkText('Piet'),'')
})
