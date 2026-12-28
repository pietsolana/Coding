// Static Piet tracer. Follows the block traversal, edge-codel choice, white
// sliding and direction changes of the reference interpreter (dist/piet.js),
// but is written separately so the two can be cross-checked.
//
// Without Pointer and Switch, control flow does not depend on the data, so the
// path through the picture is fixed. The tracer stops at the first instruction
// that would make control flow depend on data, and rejects revisited states.
import {CompileError} from './errors.mjs'
import {WHITE, BLACK} from './palette.mjs'

export const OPS = ['Move', 'Push', 'Pop', 'Add', 'Subtract', 'Multiply', 'Divide', 'Modulo', 'Not', 'Greater',
  'Pointer', 'Switch', 'Duplicate', 'Roll', 'Read number', 'Read character', 'Write number', 'Write character']
export const COLOUR_NAMES = ['red', 'yellow', 'green', 'cyan', 'blue', 'magenta']
  .flatMap(h => ['light ' + h, h, 'dark ' + h]).concat('white', 'black')

export const TRACE_LIMITS = Object.freeze({maxSteps: 1024, maxWhiteTravel: 100000})
const DATA_DEPENDENT_CONTROL = new Set([10, 11]) // Pointer, Switch

const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]] // right, down, left, up

/** Piet instruction from a colour change: hue steps * 3 + lightness steps. */
export function instruction(from, to) {
  const hue = ((Math.floor(to / 3) - Math.floor(from / 3)) % 6 + 6) % 6
  const light = ((to % 3) - (from % 3) + 3) % 3
  return hue * 3 + light
}

/** Labels 4-connected colour blocks. White and black codels get no block. */
export function findBlocks({width, height, pixels}) {
  const label = new Int32Array(width * height).fill(-1)
  const blocks = []
  for (let seed = 0; seed < pixels.length; seed++) {
    if (label[seed] >= 0 || pixels[seed] >= WHITE) continue
    const colour = pixels[seed], id = blocks.length, cells = [seed]
    label[seed] = id
    for (let k = 0; k < cells.length; k++) {
      const x = cells[k] % width, y = (cells[k] - x) / width
      for (const [dx, dy] of DIRS) {
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        const n = ny * width + nx
        if (label[n] < 0 && pixels[n] === colour) { label[n] = id; cells.push(n) }
      }
    }
    blocks.push({id, colour, cells, size: cells.length, exits: new Map()})
  }
  return {label, blocks}
}

/**
 * Codel of `block` that is furthest along dp, then furthest towards the
 * codel chooser: cc 0 is to the left of dp, cc 1 is to the right.
 */
export function exitCodel(block, dp, cc, width) {
  const key = dp * 2 + cc
  if (block.exits.has(key)) return block.exits.get(key)
  const [dx, dy] = DIRS[dp]
  const [sx, sy] = cc === 0 ? [dy, -dx] : [-dy, dx]
  let best = -1, bestP = -Infinity, bestS = -Infinity
  for (const c of block.cells) {
    const x = c % width, y = (c - x) / width
    const p = dx * x + dy * y, s = sx * x + sy * y
    if (p > bestP || (p === bestP && s > bestS)) { best = c; bestP = p; bestS = s }
  }
  block.exits.set(key, best)
  return best
}

const xy = (cell, width) => ({x: cell % width, y: Math.floor(cell / width)})

/**
 * Returns the ordered list of executed steps. Each instruction step carries
 * the operation, the block it leaves, the codels it leaves from and enters,
 * the size of the block left (the Push value), and dp/cc at that moment.
 */
export function trace(image) {
  const {width, height, pixels} = image
  const {label, blocks} = findBlocks(image)
  const neighbour = (cell, dp) => {
    const x = cell % width + DIRS[dp][0], y = Math.floor(cell / width) + DIRS[dp][1]
    return x < 0 || y < 0 || x >= width || y >= height ? -1 : y * width + x
  }
  const blocked = cell => cell < 0 || pixels[cell] === BLACK
  if (pixels[0] === BLACK) throw new CompileError('start-black', 'The top-left codel is black, so the program cannot start.', {x: 0, y: 0})

  const steps = []
  const seen = new Set()
  let pos = 0, dp = 0, cc = 0, travel = 0, ending = 'blocked'

  // Slides through white in a straight line, turning on walls. Returns the
  // first coloured codel reached, or -1 when the slide revisits a state, which
  // ends the program (as in the reference interpreter).
  const slide = start => {
    const visited = new Set()
    let cell = start
    while (pixels[cell] === WHITE) {
      if (++travel > TRACE_LIMITS.maxWhiteTravel)
        throw new CompileError('white-limit', 'The white path is longer than the supported limit.', xy(cell, width))
      const key = cell * 4 + dp
      if (visited.has(key)) return -1
      visited.add(key)
      const n = neighbour(cell, dp)
      if (blocked(n)) { cc ^= 1; dp = (dp + 1) % 4 } else cell = n
    }
    return cell
  }

  for (;;) {
    const state = pos * 8 + dp * 2 + cc
    if (seen.has(state))
      throw new CompileError('cycle', 'The program returns to a state it already visited, so it would never stop.', xy(pos, width), {step: steps.length})
    seen.add(state)
    if (steps.length >= TRACE_LIMITS.maxSteps)
      throw new CompileError('step-limit', `The program runs more than ${TRACE_LIMITS.maxSteps} steps.`, xy(pos, width))

    if (pixels[pos] === WHITE) { // only possible at the start
      const from = pos, dpIn = dp, ccIn = cc, to = slide(pos)
      if (to < 0) { ending = 'white-loop'; break }
      steps.push({kind: 'white', from: xy(from, width), to: xy(to, width), dp: dpIn, cc: ccIn})
      pos = to
      continue
    }

    const block = blocks[label[pos]]
    let moved = false
    for (let attempt = 0; attempt < 8; attempt++) {
      const exit = exitCodel(block, dp, cc, width)
      const next = neighbour(exit, dp)
      if (blocked(next)) {
        if (attempt % 2) dp = (dp + 1) % 4
        else cc ^= 1
        continue
      }
      moved = true
      if (pixels[next] === WHITE) {
        const dpIn = dp, ccIn = cc, to = slide(next)
        if (to < 0) { ending = 'white-loop'; break }
        steps.push({kind: 'white', from: xy(exit, width), to: xy(to, width), dp: dpIn, cc: ccIn})
        pos = to
        break
      }
      const op = instruction(block.colour, pixels[next])
      const step = {
        kind: 'op', op, name: OPS[op],
        block: {colour: block.colour, colourName: COLOUR_NAMES[block.colour], size: block.size},
        exit: xy(exit, width), entry: xy(next, width), dp, cc,
      }
      steps.push(step)
      if (DATA_DEPENDENT_CONTROL.has(op))
        throw new CompileError('unsupported-op', `${OPS[op]} makes the path depend on data, which this compiler does not support yet.`, step.exit, {step: steps.length - 1})
      pos = next
      break
    }
    if (!moved || ending === 'white-loop') break
  }
  return {steps, ending, blocks: blocks.length}
}

/** Text for each step in the same words the browser uses for `Machine.action`. */
export const actionText = s => s.kind === 'white' ? 'Cross white' : s.name + (s.op === 1 ? ' ' + s.block.size : '')
