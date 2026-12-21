// Bounded PNG reader for Piet sources. The PNG is untrusted input.
// Structure and size are validated before any pixel buffer is allocated.
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
import {CompileError} from './errors.mjs'

const {PNG} = createRequire(import.meta.url)('pngjs')

export const LIMITS = Object.freeze({
  maxFileBytes: 1 << 20,   // 1 MiB
  maxWidth: 256,
  maxHeight: 256,
  maxChunks: 4096,
})

import {PALETTE, WHITE, BLACK} from './palette.mjs'
export {PALETTE, WHITE, BLACK}
const INDEX = new Map(PALETTE.map((rgb, i) => [rgb, i]))

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
// Chunks that ask a viewer to colour-manage pixels. A browser canvas may then
// read different RGB values than the file stores, so the program is ambiguous.
const COLOUR_MANAGED = new Set(['gAMA', 'cHRM', 'iCCP'])
const ANIMATED = new Set(['acTL', 'fcTL', 'fdAT'])

function walkChunks(buf) {
  if (buf.length < SIGNATURE.length || !buf.subarray(0, 8).equals(SIGNATURE))
    throw new CompileError('not-png', 'The file is not a PNG.')
  const chunks = []
  let at = 8
  while (at < buf.length) {
    if (chunks.length >= LIMITS.maxChunks) throw new CompileError('png-chunks', 'The PNG has too many chunks.')
    if (at + 12 > buf.length) throw new CompileError('png-truncated', 'The PNG is truncated.')
    const length = buf.readUInt32BE(at)
    const type = buf.toString('latin1', at + 4, at + 8)
    if (!/^[A-Za-z]{4}$/.test(type)) throw new CompileError('png-corrupt', 'The PNG has an invalid chunk type.')
    if (at + 12 + length > buf.length) throw new CompileError('png-truncated', 'The PNG is truncated inside the ' + type + ' chunk.')
    chunks.push({type, length, offset: at + 8})
    at += 12 + length
    if (type === 'IEND') break
  }
  if (!chunks.length || chunks[0].type !== 'IHDR' || chunks[0].length !== 13)
    throw new CompileError('png-corrupt', 'The PNG must start with a 13-byte IHDR chunk.')
  if (chunks.at(-1).type !== 'IEND') throw new CompileError('png-truncated', 'The PNG has no IEND chunk.')
  if (at !== buf.length) throw new CompileError('png-trailing', 'The PNG has data after IEND.')
  return chunks
}

/** Reads header fields only. Throws on anything outside the supported envelope. */
export function inspectPng(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf)
  if (buf.length > LIMITS.maxFileBytes)
    throw new CompileError('png-too-large', `The PNG is ${buf.length} bytes. The limit is ${LIMITS.maxFileBytes}.`)
  const chunks = walkChunks(buf)
  const h = chunks[0].offset
  const header = {
    width: buf.readUInt32BE(h),
    height: buf.readUInt32BE(h + 4),
    bitDepth: buf[h + 8],
    colorType: buf[h + 9],
    interlace: buf[h + 12],
  }
  if (header.width < 1 || header.height < 1 || header.width > LIMITS.maxWidth || header.height > LIMITS.maxHeight)
    throw new CompileError('png-dimensions', `The PNG is ${header.width}×${header.height}. The limit is ${LIMITS.maxWidth}×${LIMITS.maxHeight} codels.`)
  if (header.bitDepth === 16)
    throw new CompileError('png-depth', 'Use an 8-bit PNG. 16-bit channels can round to more than one Piet colour.')
  for (const {type} of chunks) {
    if (COLOUR_MANAGED.has(type)) throw new CompileError('png-colour-managed', `Remove the ${type} chunk. Colour management can change what a browser reads from the pixels.`)
    if (ANIMATED.has(type)) throw new CompileError('png-animated', 'Animated PNGs are not supported.')
  }
  if (!chunks.some(c => c.type === 'IDAT')) throw new CompileError('png-corrupt', 'The PNG has no image data.')
  return {header, chunks: chunks.map(c => c.type)}
}

/** Decodes a PNG into one Piet colour index per codel (1 pixel = 1 codel). */
export function readPietPng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const {header} = inspectPng(buf)
  let png
  try {
    png = PNG.sync.read(buf, {checkCRC: true})
  } catch (e) {
    throw new CompileError('png-corrupt', 'The PNG could not be decoded: ' + e.message)
  }
  if (png.width !== header.width || png.height !== header.height)
    throw new CompileError('png-corrupt', 'Decoded size does not match the PNG header.')
  const {width, height, data} = png
  const pixels = new Uint8Array(width * height)
  for (let i = 0; i < pixels.length; i++) {
    const p = i * 4
    const colour = INDEX.get((data[p] << 16) | (data[p + 1] << 8) | data[p + 2])
    if (colour === undefined || data[p + 3] !== 255) {
      const hex = [data[p], data[p + 1], data[p + 2], data[p + 3]].map(v => v.toString(16).padStart(2, '0')).join('')
      throw new CompileError('png-colour', `Pixel #${hex} is not one of the 20 opaque Piet colours.`, {x: i % width, y: Math.floor(i / width)})
    }
    pixels[i] = colour
  }
  return {width, height, pixels}
}

/**
 * Canonical decoded-pixel form: ASCII "PIETPX1\n", width and height as
 * big-endian u32, then one byte per codel (palette index 0-19) in row-major
 * order. Any lossless encoding of the same pixels yields the same bytes.
 */
export function canonicalPixels({width, height, pixels}) {
  const out = Buffer.alloc(16 + pixels.length)
  out.write('PIETPX1\n', 0, 'latin1')
  out.writeUInt32BE(width, 8)
  out.writeUInt32BE(height, 12)
  out.set(pixels, 16)
  return out
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
