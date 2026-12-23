// Regenerates backend/tests/fixtures from dist/art/piet.png. Deterministic.
//   node backend/scripts/make-fixtures.mjs
//
// piet-push3.png     The supplied one-pixel edit plus one more: codels (8, 2) and
//                    (9, 1) change from light magenta to magenta, so the light
//                    magenta block has 3 codels and the third operation is Push 3.
// piet-rgba.png      The original pixels re-encoded as 8-bit RGBA (the original
//                    is 8-bit RGB). Different file bytes, identical pixels.
// piet-paletted.png  The original pixels as an indexed-colour PNG with a PLTE chunk.
// piet-translucent.png  Invalid: one codel has alpha 254.
import {readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import {createRequire} from 'node:module'
import {deflateSync, crc32} from 'node:zlib'

const {PNG} = createRequire(import.meta.url)('pngjs')
const root = new URL('../../', import.meta.url)
const dir = new URL('backend/tests/fixtures/', root)
mkdirSync(dir, {recursive: true})
const src = PNG.sync.read(readFileSync(new URL('dist/art/piet.png', root)))

function encode(data, opts) {
  const png = new PNG({width: src.width, height: src.height})
  png.data = Buffer.from(data)
  return PNG.sync.write(png, opts)
}
const setPixel = (data, x, y, rgba) => data.set(rgba, (y * src.width + x) * 4)

const push3 = Buffer.from(src.data)
for (const [x, y] of [[8, 2], [9, 1]]) setPixel(push3, x, y, [0xff, 0x00, 0xff, 0xff])
writeFileSync(new URL('piet-push3.png', dir), encode(push3, {colorType: 2}))

writeFileSync(new URL('piet-rgba.png', dir), encode(src.data, {colorType: 6, filterType: 4}))

// Indexed colour, written by hand (pngjs does not write palettes).
function chunk(type, body) {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), body])), 8 + body.length)
  return out
}
const colours = []
const rows = []
for (let y = 0; y < src.height; y++) {
  const row = [0]
  for (let x = 0; x < src.width; x++) {
    const p = (y * src.width + x) * 4, key = src.data.readUIntBE(p, 3)
    let i = colours.indexOf(key)
    if (i < 0) i = colours.push(key) - 1
    row.push(i)
  }
  rows.push(Buffer.from(row))
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(src.width, 0); ihdr.writeUInt32BE(src.height, 4)
ihdr[8] = 8; ihdr[9] = 3
const plte = Buffer.alloc(colours.length * 3)
colours.forEach((c, i) => plte.writeUIntBE(c, i * 3, 3))
writeFileSync(new URL('piet-paletted.png', dir), Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', deflateSync(Buffer.concat(rows), {level: 9})), chunk('IEND', Buffer.alloc(0)),
]))

const translucent = Buffer.from(src.data)
translucent[(2 * src.width + 3) * 4 + 3] = 254
writeFileSync(new URL('piet-translucent.png', dir), encode(translucent, {colorType: 6}))
console.log('Wrote fixtures to', dir.pathname)
