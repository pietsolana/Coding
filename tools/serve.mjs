// Developer preview for the portable copy. Serve only regular files in dist.
import http from 'node:http'
import {readFileSync, readdirSync} from 'node:fs'
import {join, extname} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'

const root=fileURLToPath(new URL('../dist/',import.meta.url))
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8','.json':'application/json','.wasm':'application/wasm'}
const files=new Map()
function walk(dir,base=''){
  for(const entry of readdirSync(dir,{withFileTypes:true})){
    if(entry.name.startsWith('.'))continue
    const path=join(dir,entry.name),key=base+'/'+entry.name
    if(entry.isDirectory())walk(path,key)
    else if(entry.isFile()&&types[extname(path)])files.set(key,path)
  }
}
walk(root)
files.set('/',files.get('/index.html'))
export function serve(req,res){
  const fail=(status,text)=>{res.writeHead(status,{'Content-Type':'text/plain'});res.end(text)}
  if(!['GET','HEAD'].includes(req.method))return fail(405,'GET or HEAD only')
  let key
  try{key=decodeURIComponent(req.url.split('?')[0])}catch{return fail(400,'Invalid path')}
  const path=files.get(key)
  if(!path)return fail(404,'File not found')
  let body
  try{body=readFileSync(path)}catch{return fail(404,'File not found')}
  res.writeHead(200,{'Content-Type':types[extname(path)],'Content-Length':body.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
  res.end(req.method==='HEAD'?undefined:body)
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const port=Number(process.argv[2]||4173)
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('Choose a port between 1 and 65535.')
  const server=http.createServer(serve)
  server.on('error',e=>{console.error(e.code==='EADDRINUSE'?'Port in use. Try npm start -- '+(port+1):e.message);process.exitCode=1})
  server.listen(port,'127.0.0.1',()=>console.log('Piet Studio at http://127.0.0.1:'+port+'/'))
}
