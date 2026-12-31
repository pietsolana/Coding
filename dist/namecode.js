// Turns a short text into a Piet picture that prints it.
//
// Each character is built as a·b + r (Push a, Push b, Multiply, Push r, Add)
// and written with Write character. The blocks are laid out as a snake:
// left to right, down, right to left, down, and so on. Rows are separated by
// black rows, which are walls in Piet.
//   Right edge: the last block runs off the edge and one cell down, so the
//   pointer turns down by itself; Push then Pop leaves the stack as it was.
//   Left edge: Push 3, Duplicate, Pointer turns it down, Pointer again turns
//   it right.
// The program ends in a block with no way out. The caller must still run the
// result through the interpreter before showing it.
import {BLACK} from './piet.js'

const PUSH = 1, POP = 2, ADD = 3, MUL = 5, POINTER = 10, DUP = 12, OUTC = 17
const after = (c, op) => ((Math.floor(c/3) + Math.floor(op/3)) % 6) * 3 + (c % 3 + op % 3) % 3
export const MAX_CODE = 255, MAX_LENGTH = 16

// The cheapest a·b + r with every part at most `cap`, as [size, command] blocks.
function encode(code, cap){
  if(code <= cap) return [[code, OUTC]]
  let best = null
  for(let a = 2; a <= cap; a++)for(let b = a; b <= cap; b++){
    const r = code - a*b
    if(r < 0 || r > cap) continue
    const cost = a + b + 1 + (r ? r + 1 : 0)
    if(!best || cost < best.cost) best = {a, b, r, cost}
  }
  if(!best) throw Error('Character code too large.')
  const out = [[best.a, PUSH], [best.b, PUSH], [1, MUL]]
  if(best.r) out.push([best.r, PUSH], [1, ADD])
  out.push([1, OUTC])
  return out
}
// A small code like 7 is Push 7 then Write character: the push block is 7 wide.
const tokens = text => [...text].flatMap(ch => {
  const t = encode(ch.codePointAt(0), 16)
  return t.length === 1 ? [[t[0][0], PUSH], [1, OUTC]] : t
})

export function checkText(text){
  const chars = [...text]
  if(!chars.length) return 'Type something first.'
  if(chars.length > MAX_LENGTH) return `Use up to ${MAX_LENGTH} characters.`
  if(chars.some(c => c.codePointAt(0) > MAX_CODE || c.codePointAt(0) < 32)) return 'Use letters, digits, spaces and punctuation from Latin-1.'
  return ''
}

export function makeProgram(text, W = 24, start = 13){
  const problem = checkText(text)
  if(problem) throw Error(problem)
  const rows = []                                    // rows[y] = array of colours
  const at = y => rows[y] ??= Array(W).fill(BLACK)
  const set = (x, y, c) => { at(y)[x] = c }
  let colour = start, y = 0, dir = 1, x = 0
  for(const [size, cmd] of tokens(text)){
    for(;;){
      if(dir > 0){
        if(size <= W - x - 1){
          for(let k = 0; k < size; k++) set(x + k, y, colour)
          x += size; colour = after(colour, cmd); break
        }
        // Right edge: this block takes the rest of the row and one cell down.
        for(let k = x; k < W; k++) set(k, y, colour)
        set(W - 1, y + 1, colour); colour = after(colour, PUSH)
        set(W - 1, y + 2, colour); colour = after(colour, POP)
        y += 2; dir = -1; x = W - 2
      }else{
        if(size <= x + 1 - 6){
          for(let k = 0; k < size; k++) set(x - k, y, colour)
          x -= size; colour = after(colour, cmd); break
        }
        // Left edge: Push 3, Duplicate, Pointer (left → down), Pointer (down → right).
        for(let k = 0; k < 3; k++) set(x - k, y, colour)
        colour = after(colour, PUSH); set(x - 3, y, colour)
        colour = after(colour, DUP);  set(x - 4, y, colour)
        colour = after(colour, POINTER)
        for(let k = 0; k <= x - 5; k++) set(k, y, colour)
        set(0, y + 1, colour); colour = after(colour, POINTER)
        y += 2; dir = 1; x = 0
      }
    }
  }
  // The last block is an L with no way out: walls or edges on every side.
  if(dir > 0){ set(x, y, colour); set(x, y + 1, colour); set(x - 1, y + 1, colour) }
  else       { set(x, y, colour); set(x, y + 1, colour); set(x + 1, y + 1, colour) }
  at(y + 1)
  return {width: W, height: rows.length, pixels: rows.flat()}
}
