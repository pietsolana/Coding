// Refuse to build. A picture that pays out (it reads one amount and prints a
// fixed number of shares that depend on it) must pay out exactly what it
// reads, for every amount. This module finds the amount where it does not,
// and the colour blocks to blame. Pure functions, no DOM: tested in
// studio.test.js. Everything comes from running the actual pixels with the
// site's interpreter; nothing is selected by name, hash or preset.
import {Machine,BLACK,WHITE} from './piet.js'
import {check} from './compiler/core.mjs'
import {blockCells} from './explain.js'

// Amounts every payout picture is tried with, after the one the user typed.
export const PROBES=['100','101','1','0','7','3','99','1000','12345','999999','1000000007']

const run=(model,input)=>{
  const m=new Machine(model,input).run()
  const parts=m.output.split('\n').filter(s=>s!=='')
  return {m,parts,numbers:parts.every(p=>/^-?\d+$/.test(p))?parts.map(BigInt):null}
}

/** True when the picture behaves like a payout: fixed share count ≥ 2 that depends on the amount. */
export function isPayout(model){
  let c
  try{c=check(model)}catch{return false}
  if(!c.ok||typeof c.outputs!=='number'||c.outputs<2)return false
  const a=run(model,'100'),b=run(model,'101')
  return !!a.numbers&&a.numbers.length===c.outputs&&(!b.numbers||b.parts.join()!==a.parts.join())
}

/**
 * {payout:false} for pictures that do not pay out; {payout:true, ok:true} when
 * every probe conserves; otherwise {payout:true, ok:false, input, shares (BigInt[]),
 * sum, lost, reason, message}. lost > 0: lamports vanish; lost < 0: overdraws.
 */
export function audit(model,typed=''){
  if(!model||!isPayout(model))return {payout:false}
  const expected=check(model).outputs
  const inputs=[...new Set([/^\d{1,12}$/.test(typed.trim())?String(BigInt(typed.trim())):null,...PROBES].filter(Boolean))]
  for(const input of inputs){
    const {m,numbers}=run(model,input),n=BigInt(input)
    if(m.error)return fail(input,[],0n,n,'error','Input '+fmt(n)+' stops the picture: '+m.error.replace(/\.$/,'')+'. Nothing could be paid.')
    if(!numbers||numbers.length!==expected)return fail(input,numbers??[],0n,n,'shape','Input '+fmt(n)+' prints '+(numbers?numbers.length:'something other than')+' shares instead of '+expected+'.')
    const sum=numbers.reduce((a,b)=>a+b,0n),lost=n-sum
    const neg=numbers.find(x=>x<0n)
    if(neg!==undefined)return fail(input,numbers,sum,lost,'negative',sentence(n,numbers,sum)+' A share of '+fmt(neg)+' would take money from a wallet.')
    if(lost>0n)return fail(input,numbers,sum,lost,'lost',sentence(n,numbers,sum)+' '+fmt(lost)+(lost===1n?' lamport':' lamports')+' would be lost.')
    if(lost<0n)return fail(input,numbers,sum,lost,'over',sentence(n,numbers,sum)+' That is '+fmt(-lost)+(lost===-1n?' lamport':' lamports')+' more than it was paid, so every payout would fail.')
  }
  return {payout:true,ok:true,inputs:inputs.length}
}
const fmt=n=>BigInt(n).toLocaleString('en-GB')
const sentence=(n,shares,sum)=>'Input '+fmt(n)+' pays '+shares.map(fmt).join(' + ')+' = '+fmt(sum)+'.'
const fail=(input,shares,sum,lost,reason,message)=>({payout:true,ok:false,input,shares,sum,lost,reason,message})

/**
 * Cells to highlight. With a reference picture that conserved (an earlier
 * version), the blame goes to the colour blocks that changed since. Without
 * one, to the blocks that pushed numbers or did arithmetic on the way to the
 * shares for the failing amount.
 */
export function guilty(model,verdict,reference=null){
  if(!verdict||verdict.ok!==false)return []
  const cells=new Set(),add=i=>{if(model.pixels[i]!==BLACK&&model.pixels[i]!==WHITE)for(const c of blockCells(model,i))cells.add(c)}
  if(reference&&reference.width===model.width&&reference.height===model.height){
    model.pixels.forEach((p,i)=>{if(reference.pixels[i]!==p){add(i);if(p===BLACK||p===WHITE)cells.add(i)}})
    if(cells.size)return [...cells].sort((a,b)=>a-b)
  }
  const m=new Machine(model,verdict.input)
  let guard=0
  while(!m.done&&guard++<400){
    const from=m.pos
    m.step()
    if(/^Push \d+$/.test(m.action))add(from)
    else if(/^(Add|Subtract|Multiply|Divide|Modulo)$/.test(m.action))add(m.pos)
  }
  return [...cells].sort((a,b)=>a-b)
}
