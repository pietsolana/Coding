# Share vault: pictures that earn

**Status: built and tested on a private local validator. Not deployed anywhere. Planned for mainnet after the outside audit.**

The settlement vault (`backend/settlement`) pays each output of a picture to a fixed wallet compiled into the program. The share vault keeps the part that matters, **the percentages come from the pixels and are compiled in, permanently**, and changes who gets paid: output `i` goes to **whoever currently holds share token `i`**. Selling the token sells that slice of the income.

The settlement vault is unchanged. The share vault sits alongside it as a separate program template.

## How it works

1. `compileShares(png)` (`compile.mjs`) runs the Piet compiler. `generated.rs` is byte-identical to the calculator's and the settlement program's. One share per Write number, 1 to 16 shares. Pictures whose output count depends on the input are refused (`variable-outputs`).
2. The creator mints one **share token** per output: a classic SPL Token mint with **supply 1, 0 decimals, no freeze authority**. The mint authority is removed in the same transaction (`client.mjs` `shareMintIxs`).
3. **Init** `[2]` creates the vault (owned by the program, `32 + 40·N` bytes). It records the mints in share order. The vault must sign. The program refuses any mint that is not owned by SPL Token, has supply other than 1, has decimals, or still has a mint or freeze authority.
4. Fees arrive as plain SOL transfers to the vault.
5. **Distribute** `[1]` (permissionless) takes, for each share, its token account and the holder wallet. The program checks that the token account is owned by SPL Token, is 165 bytes, is for that share's recorded mint, is initialised and holds amount 1. It also checks that the wallet is the token account's owner. It runs the compiled rule on the new lamports and refuses unless the outputs add up exactly. Then it pays.
6. **Skip** `[1, mask u16]` (optional): a share whose holder can't be paid right now (the token was burned, or its owner can't receive lamports) can be left out. Its part stays in the vault, earmarked in the vault data for that share. It is paid with the next distribution that includes the share and is never split again. Skipping can delay one share's payout but can never move value to another share, so no holder can block or take another holder's income.
7. **Calculate** `[0, u64]` returns the split for any amount.

Selling is a plain SPL Token transfer, either directly or through any marketplace. The vault doesn't notice and doesn't need to.

## Files

| File | What |
| --- | --- |
| `src/lib.rs` | Fixed template: account checks, vault state, `plan()` (conservation), entrypoint |
| `src/tests.rs` | Rust host tests (run in a compiled crate, e.g. `backend/artifacts/shares/original/program`) |
| `src/vm.rs`, `src/sys.rs` | Same as the settlement program (looping pictures; syscalls by murmur3 hash, sBPF v3) |
| `compile.mjs` | PNG → crate + manifest |
| `client.mjs` | Create vault, mint shares, transfer, distribute (incl. `distributeForVault`, which finds current holders on chain) |
| `../verify/shares-flow.mjs` | Full local-validator flow and attack suite |
| `../artifacts/shares/` | Compiled crates, executables, build info, `local-shares-results.json` |
| `../../dist/earn.js` | Browser explainer (no backend) |

## Commands

```sh
node --test backend/tests/shares.test.mjs                      # any OS
# WSL / Linux, pinned toolchain:
(cd backend/artifacts/shares/original/program && cargo test --offline --locked)
node backend/verify/shares-flow.mjs                             # own validator on 127.0.0.1:48899
```

## Why plain SPL mints instead of Metaplex Core

| | Plain SPL mint (chosen) | Metaplex Core asset |
| --- | --- | --- |
| Program dependency | None. The vault reads 165 bytes at fixed offsets | Must parse Core's account format (variable-length, plugins), which changes with Core versions |
| Proof of "one unit" | Supply 1 and mint authority None, checked once at Init; immutable afterwards | Single-account asset, unique by design |
| Holder lookup | Owner field of the token account holding amount 1 | `owner` field of the asset account |
| Cost per share | Mint (82 B) + token account (165 B) rent, about 0.0035 SOL at legacy rent | One account, cheaper |
| Wallet display | Shows as an unnamed token unless metadata is added | Name and image built in |
| Marketplace listing | Only with Metaplex Token Metadata + Master Edition (see below) | Supported natively by major marketplaces |
| Audit surface | Smallest: the SPL Token layout has been fixed for years | Larger: a second program's evolving format |

We chose zero dependencies and the smallest audit surface. The share is still a standard SPL token, so any wallet can hold and transfer it.

**Planned: marketplace-ready metadata.** Marketplaces list SPL NFTs that have a Metaplex Token Metadata account and a Master Edition. Creating a Master Edition moves the mint authority to the edition PDA instead of None, with max supply 0 so no prints are possible. To support it, Init would also accept a mint whose authority is exactly that mint's Master Edition PDA. The PDA would be derived on chain with `sol_create_program_address`, and its account checked for max supply 0. That is one more fixed-offset check and no crate dependency. Until then the share tokens have no metadata.

## Known limits (also in REVIEW-NOTES.md)

- **A burned share's part is stuck.** Burning the token is the holder destroying their own income. Callers skip that share and its part accrues in the vault for good. Other shares are unaffected.
- **Escrowed listings.** If a marketplace moves the token into an escrow account, that escrow's owner is the holder while it is listed, and a permissionless distribute pays it. Callers can skip a share whose holder is an escrow program. The planned Master Edition path supports delegate-style listings, where the token stays in the seller's account.
- **Classic SPL Token only.** Token-2022 mints and accounts are refused (`WrongTokenProgram`).
- **Native SOL only.** SPL-token fees are not split yet, the same as settlement.
