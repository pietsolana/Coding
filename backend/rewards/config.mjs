// Daily Paint Pay settings. Read from the JSON file named by PIET_REWARDS_CONFIG,
// falling back to these defaults. No key or secret belongs in this file: the
// payout key is a separate file named on the payout command line.
//
// {
//   "rpc": "http://127.0.0.1:18899",        any Solana RPC (mainnet, devnet or local)
//   "dataDir": "/var/lib/piet-rewards",      submissions, payouts and pictures
//   "dailyPoolLamports": "50000000",         the day's pool, split equally (set it from your $/week budget)
//   "tokenMint": null,                       the project token; null until it exists
//   "minHoldBps": 30,                        30 basis points = 0.3% of the token's supply
//   "tokenProgram": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
//   "payProgram": null,                      Daily Paint Pay vault program (backend/paypool/)
//   "payVault": null                         vault account; payouts then come from it, capped per day on-chain
// }
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAvS5EPwvrpypeGwFgy7x1L6'

export const DEFAULTS = Object.freeze({
  rpc: 'http://127.0.0.1:18899',
  dataDir: fileURLToPath(new URL('./data/', import.meta.url)),
  dailyPoolLamports: '50000000',
  tokenMint: null,
  minHoldBps: 30,
  tokenProgram: TOKEN_PROGRAM,
  payProgram: null,
  payVault: null,
})

export function loadConfig(path = process.env.PIET_REWARDS_CONFIG, overrides = {}) {
  const file = path ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const c = {...DEFAULTS, ...file, ...overrides}
  c.dailyPoolLamports = BigInt(c.dailyPoolLamports)
  if (c.dailyPoolLamports <= 0n) throw new Error('dailyPoolLamports must be positive')
  if (!Number.isInteger(c.minHoldBps) || c.minHoldBps < 0 || c.minHoldBps > 10000) throw new Error('minHoldBps must be 0-10000')
  if (![TOKEN_PROGRAM, TOKEN_2022].includes(c.tokenProgram)) throw new Error('tokenProgram must be SPL Token or Token-2022')
  if (!!c.payProgram !== !!c.payVault) throw new Error('Set both payProgram and payVault, or neither')
  return Object.freeze(c)
}
