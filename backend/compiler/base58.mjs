const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

export function b58encode(bytes) {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0')), s = ''
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n }
  for (const b of bytes) { if (b) break; s = '1' + s }
  return s
}

export function b58decode(str) {
  if (typeof str !== 'string' || str.length > 64) throw new Error('bad base58')
  let n = 0n
  for (const c of str) {
    const i = ALPHABET.indexOf(c)
    if (i < 0) throw new Error('bad base58')
    n = n * 58n + BigInt(i)
  }
  let hex = n ? n.toString(16) : ''
  if (hex.length % 2) hex = '0' + hex
  const lead = str.match(/^1*/)[0].length
  return Buffer.concat([Buffer.alloc(lead), Buffer.from(hex, 'hex')])
}

/** Decodes a Solana address; throws unless it is exactly 32 bytes. */
export function address(str) {
  let b
  try { b = b58decode(str) } catch { throw new Error(`Not a valid Solana address: ${str}`) }
  if (b.length !== 32 || b58encode(b) !== str) throw new Error(`Not a valid Solana address: ${str}`)
  return b
}
