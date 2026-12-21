/* Piet runtime. A codel is a single PNG pixel. Colours are in hue-major order. */
export const PALETTE = 'ffc0c0 ff0000 c00000 ffffc0 ffff00 c0c000 c0ffc0 00ff00 00c000 c0ffff 00ffff 00c0c0 c0c0ff 0000ff 0000c0 ffc0ff ff00ff c000c0 ffffff 000000'.split(' ').map(s=>'#'+s)
export const NAMES = ['red','yellow','green','cyan','blue','magenta'].flatMap(h=>['Light '+h,h[0].toUpperCase()+h.slice(1),'Dark '+h]).concat('White','Black')
export const OPS = ['Move','Push','Pop','Add','Subtract','Multiply','Divide','Modulo','Not','Greater','Pointer','Switch','Duplicate','Roll','Read number','Read character','Write number','Write character']
export const BLACK=19, WHITE=18
const RGB = PALETTE.map(s=>parseInt(s.slice(1),16))
export function decode({width,height,data}) {
  const pixels=new Uint8Array(width*height)
  for(let i=0;i<pixels.length;i++){
    const p=i*4, colour=RGB.indexOf((data[p]<<16)+(data[p+1]<<8)+data[p+2])
    if(colour<0 || data[p+3]!==255) throw Error('Use an opaque PNG with the 20 Piet colours. Check pixel ('+(i%width)+', '+Math.floor(i/width)+').')
    pixels[i]=colour
  }
  return {width,height,pixels}
}
export const command=(from,to)=>((Math.floor(to/3)-Math.floor(from/3)+6)%6)*3+(to-from+18)%3
const axes=[[1,0],[0,1],[-1,0],[0,-1]]
function compileBlocks({width:w,height:h,pixels}){
  const blocks=new Array(w*h)
  const next=(at,d)=>{
    const x=at%w+axes[d][0], y=Math.floor(at/w)+axes[d][1]
    return x<0||y<0||x>=w||y>=h?-1:y*w+x
  }
  for (let i=0;i<pixels.length;i++){
    if(blocks[i] || pixels[i]>=WHITE)continue
    const block={edges:Array(8).fill(-1),cells:[i]}, scores=Array(8).fill(-Infinity)
    blocks[i]=block
    for(const cell of block.cells){
      const x=cell%w,y=Math.floor(cell/w)
      for(let d=0;d<4;d++){
        const id=next(cell,d),[dx,dy]=axes[d]
        if(!blocks[id] && pixels[id]===pixels[i]){blocks[id]=block;block.cells.push(id)}
        for(let cc=0;cc<=1;cc++){
          const index=d*2+cc
          const score=(dx*x+dy*y)*(w+h)+(cc?-1:1)*(dy*x-dx*y)
          if(score>scores[index]){scores[index]=score;block.edges[index]=cell}
        }
      }
    }
  }
  return {next,blocks}
}
const limit=1n<<1024n
function floorDiv(a,b){return a/b - ((a<0n)!==(b<0n) && a%b!==0n ? 1n:0n)}
export class Machine{
  constructor(image,input=''){
    const {next,blocks}=compileBlocks(image)
    Object.assign(this,{image,next,blocks,input:String(input),pos:0,dp:0,cc:0,stack:[],output:'',steps:0,travel:0,done:false,error:'',action:'Start',last:-1})
    if(image.pixels[0]===BLACK)this.stop('Start with a colour in the top-left corner.')
  }
  stop(message=''){ this.error=message; this.done=true;return false }
  crossWhite(cell){
    const visited=new Set()
    while(this.image.pixels[cell]===WHITE){
      if(++this.travel>100000)return this.stop('White path limit reached.')
      const key=cell*4+this.dp
      if(visited.has(key))return this.stop()
      visited.add(key)
      const n=this.next(cell,this.dp)
      if(n<0||this.image.pixels[n]===BLACK){this.cc^=1; this.dp=(this.dp+1)%4}
      else cell=n
    }
    this.pos=cell; this.action='Cross white'; this.steps++;return true
  }
  step(){
    if(this.done)return false
    if(this.steps>=10000)return this.stop('Paused at the 10,000 step limit. Check for a loop.')
    const {pixels}=this.image, from=pixels[this.pos],start=this.blocks[this.pos]
    if(from===WHITE)return this.crossWhite(this.pos)
    for(let i=0;i<8;i++){
      const end=start.edges[this.dp*2+this.cc],to=this.next(end,this.dp)
      if(to<0||pixels[to]===BLACK){
        if(i%2)this.dp=(this.dp+1)%4
        else this.cc^=1
        continue
      }
      this.last=end
      if(pixels[to]===WHITE)return this.crossWhite(to)
      const op=command(from,pixels[to])
      this.pos=to;this.steps++
      this.action=OPS[op]+(op===1?' '+start.cells.length:'')
      this.instruction(op,BigInt(start.cells.length))
      return !this.done
    }
    return this.stop()
  }
  run(){while(this.step()){}return this}
  instruction(op,size=0n){
    const s=this.stack,n=s.length,a=s[n-2],b=s[n-1]
    const ignore=()=>{this.action+=' (ignored)'}
    if([3,4,5,6,7,9,13].includes(op)&&n<2)return ignore()
    if(![0,1,14,15].includes(op)&&!n)return ignore()
    if((op===6||op===7)&&b===0n)return ignore()
    const pair=v=>s.splice(-2,2,v)
    switch(op){
      case 1:s.push(size);break
      case 2:s.pop();break
      case 3:pair(a+b);break
      case 4:pair(a-b);break
      case 5:pair(a*b);break
      case 6:pair(floorDiv(a,b));break
      case 7:pair(a-b*floorDiv(a,b));break
      case 8:s[n-1]=b===0n?1n:0n;break
      case 9:pair(a>b?1n:0n);break
      case 10:this.dp=(this.dp+Number(s.pop()%4n)+4)%4;break
      case 11:this.cc^=Number(s.pop()&1n);break
      case 12:s.push(b);break
      case 13:{
        if(a<=0n||a>BigInt(n-2))return ignore()
        s.length=n-2
        const depth=Number(a), r=Number((b%a+a)%a)
        if(r){const tail=s.splice(-r);s.splice(s.length-depth+r,0,...tail)}
        break
      }
      case 14:{
        const v=this.input.match(/^\s*([+-]?\d+)/)
        if(!v)return this.stop('Enter a whole number in Input and run again.')
        this.input=this.input.slice(v[0].length)
        s.push(BigInt(v[1]));break
      }
      case 15:{
        if(!this.input)return this.stop('Enter a character in Input and run again.')
        const ch=this.input.codePointAt(0);this.input=this.input.slice(ch>65535?2:1);s.push(BigInt(ch));break
      }
      case 16:this.output+=String(s.pop());break
      case 17:
        if(b<0n||b>1114111n||(b>=55296n&&b<=57343n))return this.stop('Character code is outside the Unicode range.')
        this.output+=String.fromCodePoint(Number(s.pop()));break
    }
    if(s.length>2048 || s.at(-1)>=limit || s.at(-1)<=-limit)this.stop('Piet Studio reached its number or stack limit.')
    if(this.output.length>8192)this.stop('Output stopped at 8,192 characters.')
  }
}
