// Share vault compiler: PNG → crate. Reuses the Piet compiler for the
// calculation (generated.rs is byte-identical to the calculator's and the
// settlement program's) and pairs it with the fixed share-vault template in
// this folder. Pure function of the PNG bytes: no file names, recipients,
// presets or amounts influence the output. The share tokens are chosen at
// run time (Init), so nothing about holders is compiled in.
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {compile, CompileError} from '../compiler/index.mjs'

export const SHARES_TEMPLATE_FILES = ['Cargo.toml', 'Cargo.lock', 'src/lib.rs', 'src/sys.rs', 'src/vm.rs', 'src/tests.rs']
export const MAX_SHARES = 16
const TEMPLATE_URL = new URL('./', import.meta.url)
const sha256 = s => createHash('sha256').update(s).digest('hex')

export const readSharesTemplate = () => Object.fromEntries(SHARES_TEMPLATE_FILES.map(f => [f, readFileSync(new URL(f, TEMPLATE_URL), 'utf8').replace(/\r\n/g, '\n')]))

/** Vault account size for n shares: 32-byte header + 40 bytes per share. */
export const vaultSize = n => 32 + 40 * n

/**
 * Compiles a picture into a share-vault program. Each Write number becomes
 * one share; output i is paid to whoever holds share token i.
 */
export function compileShares(pngBytes) {
  const base = compile(pngBytes)
  if (base.ir.kind === 'machine' && !base.ir.exact)
    throw new CompileError('variable-outputs', 'This picture can write a different number of numbers depending on the input, so it cannot have a fixed set of shares. It can still be built as a calculator.')
  const n = base.ir.numberOutputs
  if (n < 1 || n > MAX_SHARES)
    throw new CompileError('shares', `A share vault needs 1 to ${MAX_SHARES} shares; this picture writes ${n} numbers.`)
  const crate = {...readSharesTemplate(), 'src/generated.rs': base.crate['src/generated.rs']}
  const manifest = {
    ...base.manifest,
    kind: 'shares',
    shares: n,
    vaultBytes: vaultSize(n),
    interface: {
      calculate: 'data [0, u64 LE amount], no accounts; return data: outputs as u64 LE',
      init: `data [2]; accounts: vault (writable, signer, owned by the program, ${vaultSize(n)} zero bytes), then ${n} share mint(s): classic SPL Token, supply 1, 0 decimals, no mint or freeze authority`,
      distribute: `data [1] or [1, skip u16 LE]; accounts: vault (writable), then for each share not skipped, in share order: its token account, its holder wallet (writable); return data: amount, ${n} outputs, ${n} paid, as u64 LE`,
      amount: 'vault lamports above its rent-exempt minimum and above lamports already earmarked for skipped shares',
      conservation: 'outputs must add up to exactly the amount, or the transaction fails; skipped shares keep their part in the vault until paid',
      holder: 'the owner of the one token account holding amount 1 of the share mint',
    },
    crateSha256: sha256(Object.keys(crate).sort().map(k => k + '\0' + crate[k]).join('\0')),
  }
  return {...base, manifest, crate}
}
