// Share image for a submitted painting: a 1200 × 630 SVG with the real pixels
// drawn as rectangles (one per run of equal colour in a row) and plain text.
// No scripts, no external fonts or images, every text value escaped.
import {PALETTE} from '../compiler/palette.mjs'

const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]))
const hex = c => '#' + c.toString(16).padStart(6, '0')
export const solText = lamports => (Number(BigInt(lamports)) / 1e9).toLocaleString('en', {maximumFractionDigits: 9})

/** Pixel rectangles for {width, height, pixels}, scaled to fit a size × size box at (x, y). */
export function pixelRects({width, height, pixels}, x, y, size) {
  const cell = Math.max(1, Math.floor(size / Math.max(width, height)))
  const ox = x + Math.floor((size - cell * width) / 2), oy = y + Math.floor((size - cell * height) / 2)
  const out = []
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width;) {
      const c = pixels[row * width + col]
      let end = col + 1
      while (end < width && pixels[row * width + end] === c) end++
      out.push(`<rect x="${ox + col * cell}" y="${oy + row * cell}" width="${(end - col) * cell}" height="${cell}" fill="${hex(PALETTE[c])}"/>`)
      col = end
    }
  }
  return out.join('')
}

/**
 * card: {image: {width, height, pixels}, day, programKey, sample: {input, output} | null,
 *        payout: {lamports, cluster} | null}
 */
export function cardSvg(card) {
  const font = `font-family="Inter, 'Helvetica Neue', Arial, sans-serif"`, mono = `font-family="ui-monospace, 'SF Mono', Menlo, Consolas, monospace"`
  const lines = card.sample ? card.sample.output.split('\n').filter(Boolean).slice(0, 3).map(l => l.length > 22 ? l.slice(0, 21) + '…' : l) : []
  const paid = card.payout
    ? `<text x="640" y="500" ${font} font-size="40" font-weight="700" fill="#0b7a3e">Paid ${esc(solText(card.payout.lamports))} SOL</text>`
      + `<text x="640" y="534" ${font} font-size="22" fill="#5c6478">${card.payout.cluster === 'mainnet-beta' || card.payout.cluster === 'devnet' ? 'Solana ' + esc(card.payout.cluster) : 'Local test chain'}</text>`
    : `<text x="640" y="500" ${font} font-size="32" font-weight="650" fill="#141824">Submitted for daily pay</text>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="Piet painting ${esc(card.pngSha256 ?? '')}">`
    + `<rect width="1200" height="630" fill="#ffffff"/>`
    + `<rect x="40" y="40" width="550" height="550" rx="28" fill="#f4f5f9"/>`
    + `<g shape-rendering="crispEdges">${pixelRects(card.image, 75, 75, 480)}</g>`
    + `<text x="640" y="122" ${font} font-size="72" font-weight="760" letter-spacing="-3" fill="#141824">Piet</text>`
    + `<text x="640" y="172" ${font} font-size="26" fill="#5c6478">Pixel art that runs · ${esc(card.day)}</text>`
    + (card.sample
      ? `<text x="640" y="262" ${font} font-size="24" fill="#5c6478">Input ${esc(card.sample.input)} prints</text>`
        + lines.map((l, i) => `<text x="640" y="${316 + i * 50}" ${mono} font-size="42" font-weight="600" fill="#141824">${esc(l)}</text>`).join('')
      : '')
    + paid
    + `<text x="640" y="590" ${mono} font-size="20" fill="#8a91a3">program ${esc(String(card.programKey ?? '').slice(0, 16))}</text>`
    + `</svg>`
}
