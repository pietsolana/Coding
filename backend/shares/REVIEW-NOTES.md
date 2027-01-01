# Share vault: notes for the outside audit

Scope: `backend/shares/src/lib.rs` (the fixed template; `generated.rs` is the same calculation already in scope for the settlement review), `backend/shares/compile.mjs` and `backend/shares/client.mjs`. Status: local validator only. Nothing is deployed and no real funds have moved.

## Invariants the program must hold

1. **Conservation.** For every Distribute, `vault_before − total_paid = rent_reserve + Σ accrued_after`, and the compiled outputs add up to exactly the new amount (`split()`; `NotConserved` otherwise). Checked twice in `plan()`: by `split()`, and again with the explicit `left == reserve + new_held` check.
2. **Only the current holder of share i can receive share i's lamports.** That means the owner of a classic SPL token account (owner == Tokenkeg…) of length 165 whose mint is the recorded mint `i`, with state Initialised (1) and amount 1.
3. **Only one such account can exist per share.** Init requires supply 1, decimals 0, mint authority None and freeze authority None. With no mint authority the supply can never increase. That rules out two "holders" of the same share, and freezing.
4. **Mints are fixed once.** Init requires the vault's signature and fully zeroed data (`AlreadyInitialized` otherwise). No instruction rewrites mints.
5. **Skipping never moves value between shares.** A skipped share's output is added to its own `accrued` and paid only to that share's future holder. Accrued lamports are excluded from the next "new amount", so they are never split again.
6. **The percentages can't change.** They are compiled into the executable. Nothing at run time selects or alters the rule.

## Account-parsing points to check

- Duplicate accounts. Token accounts may never be duplicates. A holder wallet may duplicate only an earlier holder wallet: index ≥ 2 and even, in the `[vault, tok0, wallet0, tok1, wallet1, …]` layout. This lets one wallet hold several shares, but a wallet can never alias the vault or a token account. Duplicate entries copy the first occurrence's pointers, so lamport credits land in the shared account. Init refuses all duplicates.
- A dup marker index `>= i` is refused. The runtime never produces one, but the check is there.
- `MAX_ACCOUNTS = 1 + 2N` caps the parse loop. Account count must equal `1 + 2·(shares not skipped)` for Distribute and `1 + N` for Init.
- Skip mask bits at or above N are refused (`InvalidSkip`).
- The rent reserve uses the vault's real data length (`32 + 40N`), read from the Rent sysvar at run time.
- `plan()` mutates vault data before lamports move. Any later error fails the whole transaction, so the mutation is rolled back.
- Writable is required on the vault and on each holder wallet. Token accounts are read-only.

## Attacks exercised on the local validator (`backend/verify/shares-flow.mjs`, 48 of 48 checks)

Each one is refused with the expected code, and no account except the fee payer changes balance:

| Attempt | Code |
| --- | --- |
| Old holder uses their emptied token account (amount 0) | NotHolder (22) |
| Ex-holder claims while the vault holds funds | NotHolder |
| Right token account, wrong wallet | WrongHolder (23) |
| Attacker's own supply-1 token (other mint) | WrongMint (21) |
| Shares passed in the wrong order | WrongMint |
| Byte-perfect share-0 token account owned by Token-2022 (loaded at genesis) | WrongTokenProgram (20) |
| Byte-perfect share-0 token account owned by a made-up program | WrongTokenProgram |
| Mint account passed in place of a token account | NotHolder |
| Same token account for both shares | InvalidAccounts (7) |
| Vault as a holder wallet | InvalidAccounts |
| Token account repeated as a holder wallet | InvalidAccounts |
| Read-only holder wallets | InvalidAccounts |
| Missing share accounts | InvalidAccounts |
| Skip bit for a share that does not exist | InvalidSkip (26) |
| Vault not owned by the program / uninitialised vault | InvalidVault (8) |
| Repeat distribute with nothing new | NothingToDistribute (10) |
| Re-init to swap mints | AlreadyInitialized (25) |
| Init with mint authority kept / supply 2 / freeze authority set | InvalidShareMint (24) |
| Init with a perfect-looking mint owned by a made-up program | WrongTokenProgram |
| Init with the same mint twice | InvalidAccounts |
| Init without the vault's signature (front-running) | InvalidAccounts |
| Non-conserving picture (outputs 1000 + 1000 for 1000) | NotConserved (6) |

Positive paths verified with real lamport deltas: 80/20 for 1,000,000,101 / 101 / 7 lamports. After a sale, the 80% goes to the buyer and the seller gets 0. Skip accrues 800, then 1,200, and pays it later. One wallet holding both shares (a repeated holder) gets everything in one transaction. The edited picture splits 25/75. Calculate(101) returns 20 and 81.

## Known limits and decisions for the auditor

1. **Burned share.** Its part can never be paid and accrues in the vault for good. This is the burner's own loss and other shares are unaffected. Alternative considered and not chosen: redistributing to the other shares, which would change the compiled percentages.
2. **Holder that can't receive lamports** (for example an executable account as token owner). Callers skip it. The holder can move the token to a normal wallet and collect the accrued amount later.
3. **Marketplace escrow.** While a token sits in an escrow-owned token account, the escrow's owner is the holder, and a permissionless distribute pays it. Wallet tooling should skip a share whose holder is a known escrow program. See README for the planned Master Edition path (delegate-style listings).
4. **No metadata yet.** Shares show as unnamed tokens in wallets. Planned: accept a Master Edition PDA (max supply 0) as the mint authority at Init, derived on chain.
5. **Classic SPL Token only.** Token-2022 is refused.
6. **Front-running Init.** The vault must sign Init, so a third party can't initialise someone else's freshly created vault with their own mints. The client creates and initialises the vault in one transaction.
7. **Upgrade authority.** As with every Piet program, a vault is only as permanent as its program. Deploy Permanent (no upgrade authority) for the "can never change" claim to hold.
8. **Compute.** Distribute for 2 shares used 1,617 CU on the local validator. The executable is 16,616 bytes (sBPF v3) and builds reproducibly (two clean builds, byte-identical).

## Reproduce

```sh
node --test backend/tests/shares.test.mjs
(cd backend/artifacts/shares/original/program && cargo test --offline --locked)   # 13 tests
node backend/verify/shares-flow.mjs                                               # WSL/Linux, pinned toolchain
```
