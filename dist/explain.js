// Plain-English explanations and the guided split. Pure functions (no DOM),
// tested in backend/tests/explain.test.mjs. Every preview comes from running
// the actual pixels; nothing here selects logic by name, hash or preset.
import {Machine,NAMES,BLACK,WHITE} from './piet.js'
import {check} from './compiler/core.mjs'

const plain={
  'Push':n=>'Put '+n+' on the stack. That is the size of the block it just left.',
  'Pop':()=>'Throw away the top number.',
  'Add':()=>'Replace the top two numbers with their sum.',
  'Subtract':()=>'Replace the top two numbers with the second minus the top.',
  'Multiply':()=>'Replace the top two numbers with their product.',
  'Divide':()=>'Divide the second number by the top one, rounding down.',
  'Modulo':()=>'Keep the remainder of the second number divided by the top one.',
  'Not':()=>'Turn zero into one and anything else into zero.',
  'Greater':()=>'Put 1 if the second number is bigger than the top one, else 0.',
  'Pointer':()=>'Turn clockwise by the top number. The path now depends on data.',
  'Switch':()=>'Flip the side it prefers by the top number. The path now depends on data.',
  'Duplicate':()=>'Copy the top number.',
  'Roll':()=>'Rotate part of the stack.',
  'Read number':()=>'Read a whole number from Input.',
  'Read character':()=>'Read one character from Input as its code.',
  'Write number':()=>'Print the top number.',
  'Write character':()=>'Print the top number as a character (10 is a new line).',
  'Cross white':()=>'Slide across white without doing anything.',
  'Start':()=>'Ready at the top-left pixel, facing right.'
}
/** Plain-English sentence for a Machine.action string such as "Push 5" or "Add (ignored)". */
export function describe(action=''){
  const ignored=action.endsWith(' (ignored)'),base=action.replace(' (ignored)','')
  const m=/^Push (\d+)$/.exec(base),name=m?'Push':base
  const text=plain[name]?plain[name](m?.[1]):''
  return ignored?(text?text+' ':'')+'Skipped: the stack did not hold enough numbers, or it would divide by zero.':text
}

/** Explains how a finished (or stopped) run ended, with a concrete next step. */
export function explainRun(m,input=''){
  const at=i=>'('+i%m.image.width+', '+Math.floor(i/m.image.width)+')'
  if(m.image.pixels[0]===BLACK)return 'Execution starts at the top-left pixel (0, 0), which is black. Paint it any colour.'
  if(/whole number/.test(m.error))return input.trim()?'The program reads a whole number, but Input does not start with one. Type digits such as 100.':'The program asks for a number. Type one in Input, then run again.'
  if(/character in Input/.test(m.error))return 'The program reads a character. Type one in Input, then run again.'
  if(/step limit/.test(m.error))return 'The path keeps going round in a loop. Paint a black pixel across the loop or end the path in a block with no way out.'
  if(/White path/.test(m.error))return 'The path wanders through a very long white area. Add black walls to guide it.'
  if(m.error)return m.error
  if(!m.done)return ''
  if(m.steps===0)return m.image.pixels[0]===WHITE?'The start sits in white with no coloured block to reach. Paint a colour next to it.':'Nothing happened. The start block at (0, 0) has no coloured neighbour to move into. Paint a different colour beside it.'
  const out=m.output
  if(!out)return 'It ran '+m.steps+(m.steps===1?' step':' steps')+' but never printed. To print the top number, step five hues and one shade on (for example red to dark magenta).'
  return 'Printed '+JSON.stringify(out)+' after '+m.steps+(m.steps===1?' step':' steps')+'. It stopped at '+at(m.pos)+' because every exit is blocked.'
}

/** Cells of the 4-connected block containing cell i. */
export function blockCells({width:w,height:h,pixels},i){
  const c=pixels[i],seen=new Set([i]),q=[i]
  for(const a of q){
    const x=a%w,y=Math.floor(a/w)
    for(const [nx,ny] of [[x+1,y],[x-1,y],[x,y+1],[x,y-1]]){
      const n=ny*w+nx
      if(nx>=0&&ny>=0&&nx<w&&ny<h&&!seen.has(n)&&pixels[n]===c){seen.add(n);q.push(n)}
    }
  }
  return [...seen]
}

const split=(model,n)=>{
  const m=new Machine(model,String(n)).run()
  if(m.error)return null
  const parts=m.output.split('\n')
  if(parts.length!==2||!parts.every(p=>/^\d+$/.test(p)))return null
  const [community,creator]=parts.map(Number)
  return community+creator===n?{community,creator}:null
}

/**
 * Reads a split rule from the actual pixels: the program must compile to
 * Read number, …, Push d, Divide, … and give floor(n/d) / n − floor(n/d)
 * for several amounts. Returns {divisor, block (cells), pushStep} or null.
 */
export function readSplit(model){
  const c=check(model)
  if(!c.ok||c.outputs!==2)return null
  const k=c.actions.findIndex((a,i)=>/^Push \d+$/.test(a)&&c.actions[i+1]==='Divide')
  if(k<0)return null
  const step=c.steps[k],divisor=step.block.size
  for(const n of [0,1,7,100,101,999,123457]){
    const s=split(model,n),q=Math.floor(n/divisor)
    if(!s||s.community!==q||s.creator!==n-q)return null
  }
  const exit=step.exit.y*model.width+step.exit.x,entry=step.entry.y*model.width+step.entry.x
  return {divisor,block:blockCells(model,exit),next:model.pixels[entry],colour:model.pixels[exit],pushStep:k}
}

/** Divisors whose compiled program has been executed as sBPF (backend/artifacts). */
export const VERIFIED_DIVISORS=[5,4,3]

/**
 * Guided split: every single-pixel edit that shrinks or grows the divisor
 * block and still yields a working split with a verified divisor. Each
 * option is checked by running the edited pixels, not predicted.
 */
export function guidedOptions(model){
  const rule=readSplit(model)
  if(!rule)return {rule:null,options:[]}
  const {width:w,height:h,pixels}=model,inBlock=new Set(rule.block),cands=new Map()
  for(const i of rule.block)cands.set(i,rule.next)
  for(const i of rule.block){
    const x=i%w,y=Math.floor(i/w)
    for(const [nx,ny] of [[x+1,y],[x-1,y],[x,y+1],[x,y-1]]){
      const n=ny*w+nx
      if(nx>=0&&ny>=0&&nx<w&&ny<h&&!inBlock.has(n)&&pixels[n]===rule.next)cands.set(n,rule.colour)
    }
  }
  const options=[]
  for(const [cell,colour] of cands){
    const edited={...model,pixels:pixels.slice()}
    edited.pixels[cell]=colour
    const r=readSplit(edited)
    if(!r||r.divisor===rule.divisor||!VERIFIED_DIVISORS.includes(r.divisor))continue
    const s=split(edited,100)
    options.push({cell,x:cell%w,y:Math.floor(cell/w),colour,divisor:r.divisor,creator:s.creator,community:s.community,
      text:'Paint ('+cell%w+', '+Math.floor(cell/w)+') '+NAMES[colour].toLowerCase()+'. The '+NAMES[rule.colour].toLowerCase()+' block '+(r.divisor<rule.divisor?'shrinks':'grows')+' from '+rule.divisor+' to '+r.divisor+' pixels, so the program pushes '+r.divisor+' and the community gets 1/'+r.divisor+': creator '+s.creator+', community '+s.community+' of 100.'})
  }
  return {rule,options}
}
