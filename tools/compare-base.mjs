import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
const root=fileURLToPath(new URL('../',import.meta.url))
const saved=JSON.parse(readFileSync(join(root,'tests/baseline.json'),'utf8'))
let bad=0
for(const [file,hash] of Object.entries(saved.files)){
  try{
    if(createHash('sha256').update(readFileSync(join(root,file))).digest('hex')!==hash){
      console.info('Changed  '+file)
      bad++
    }
  }catch{console.info('Missing  '+file);bad++}
}
console.info((Object.keys(saved.files).length-bad)+' of '+Object.keys(saved.files).length+' original website files match the published version. New files are allowed.')
if(bad)process.exitCode=1
