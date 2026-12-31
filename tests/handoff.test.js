import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {PNG} from 'pngjs'
import {Machine,decode} from '../dist/piet.js'
import {serve} from '../tools/serve.mjs'

const read=file=>readFileSync(new URL('../'+file,import.meta.url))
const {fixtures}=JSON.parse(read('tests/fixtures/split.json'))
const load=entry=>decode(PNG.sync.read(read(entry.file)))

test('The supplied PNGs differ at precisely one pixel',()=>{
  const [a,b]=fixtures.map(load)
  for(const image of [a,b])assert.deepEqual([image.width,image.height],[16,16])
  const diff=[...a.pixels.keys()].filter(i=>a.pixels[i]!==b.pixels[i])
  assert.deepEqual(diff,[40])
  assert.equal(a.pixels[40],15)
  assert.equal(b.pixels[40],16)
})

test('28 compiler reference cases match both the browser and exact integer arithmetic',()=>{
  for(const [index,f] of fixtures.entries()){
    const model=load(f)
    assert.equal(createHash('sha256').update(read(f.file)).digest('hex'),f.fileSha256)
    for(const c of f.cases){
      const amount=BigInt(c.input),community=amount/(index===0?5n:4n)
      const creator=amount-community
      const m=new Machine(model,c.input),ops=[]
      while(m.step())ops.push(m.action)
      assert.equal(m.error,'')
      assert.deepEqual(ops,f.ops)
      assert.equal(c.community,String(community))
      assert.equal(c.creator,String(creator))
      assert.equal(c.stdout,community+'\n'+creator)
      assert.equal(m.output,c.stdout)
    }
  }
})

test('Preview serves every shipped asset without exposing project files',()=>{
  const {files}=JSON.parse(read('tests/baseline.json'))
  function response(url,method='GET'){
    const result={}
    serve({url,method},{writeHead(status,headers){Object.assign(result,{status,headers})},end(body){result.body=body}})
    return result
  }
  for(const file of Object.keys(files)){
    const r=response(file.slice(4))
    assert.equal(r.status,200)
    assert.deepEqual(r.body,read(file))
  }
  assert.deepEqual(response('/').body,read('dist/index.html'))
  assert.equal(response('/main.js?check=1','HEAD').status,200)
  assert.equal(response('/','POST').status,405)
  for(const blocked of ['/CLAUDE.md','/package.json','/../BACKEND.md','/%2e%2e/.env','/tests/baseline.json'])assert.equal(response(blocked).status,404)
})
