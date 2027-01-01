# Piet → Solana backend

This folder compiles the pixels of a Piet PNG into Solana programs. It builds them reproducibly, runs them on a local validator, and deploys and verifies them on any cluster.

The browser interpreter in `dist/piet.js` remains the reference, and the website works without anything in this folder.

## Status

| Stage | State | Evidence |
| --- | --- | --- |
| Compiler (PNG → trace → checked calculation → Rust) | Works | `npm run backend:test` and the root `npm test` (41 tests), including 4,000 random programs and 3,000 random pixel edits compared with `dist/piet.js` |
| sBPF build (v3, the only version mainnet accepts for new programs) | Works, reproducible | `artifacts/*/build-info.json`: two clean builds per source, byte-identical |
| Calculator on a local validator | Works | `artifacts/local-validator-results.json`: 111 of 111 transactions |
| Settlement (fee distribution) on a local validator | Works | `artifacts/settlement/local-settlement-results.json`: 37 of 37 checks, real lamport transfers |
| Deploy, verify and operate (`solana program deploy`) | Rehearsed locally | `verify/deploy-rehearsal.sh`: deploy, verify (match, mismatch, unavailable), vault and distribution, and the mainnet guard (`tests/mainnet-guard.test.mjs`: every signing command refuses mainnet without `--confirm-mainnet` and sends nothing) |
| Compiler service and studio integration | Works | `backend/tests/service.test.mjs`, and `tools/browser-check.mjs` passed 51 of 51 |
| Deploy and operate from the website with the user's own wallet | Works on a local validator | `backend/verify/wallet-flow.mjs`: 16 of 16 (`artifacts/wallet-flow/`); browser journey in `tools/browser-check.mjs` section 9 |
| Daily Paint Pay (daily pool split between painters) | Works on a local validator | `tests/rewards.test.mjs` (10), `verify/rewards-flow.mjs` 31 of 31 with a real SPL token and real payouts (`artifacts/rewards/`), `browser:check` section 10 |
| Pay vault with on-chain daily cap (`paypool/`) | Compiles, unit-tested, works on a local validator | 6 Rust unit tests (`cargo test`), reproducible sBPF build (16,648 bytes), `rewards-flow` vault section: over-cap, wrong key, takeover and below-rent attempts all refused by the program |
| Public hosting of the website and service | Not done | `backend/Dockerfile` is written but has not been built or run |
| Devnet | Not done | The owner moved to mainnet. The devnet faucet was closed. |
| **Mainnet** | **Not deployed** | Needs the owner's go-ahead, a funded deployer key and the real recipient addresses (see below) |

**Re-run on 2026-12-28 (WSL, pinned toolchain), all passing:** `npm test` 94 of 97 (3 build tests run in WSL instead), backend tests with `PIET_TEST_BUILD=1` 84 of 84, pay-vault Rust tests 8 of 8, calculator and state machines 174 of 174 transactions, settlement all checks, deploy rehearsal exit 0, wallet flow 16 of 16, Daily Paint Pay 36 of 36, `browser:check` 93 of 93. Fixes from the internal vault review (backend/review/VAULT-REVIEW.md) are applied and covered by `tests/review-payout.test.mjs`.

## Commands

```sh
npm test                         # website + backend tests (Node 24, any OS)
npm run backend:serve            # studio + compiler service on http://127.0.0.1:4174
npm run browser:check            # headless Chrome check of the user journey (service must be running)
node backend/cli.mjs inspect dist/art/piet.png
node backend/cli.mjs run dist/art/piet.png 101             # 20\n81
node backend/cli.mjs compile dist/art/piet.png --out out/piet
node backend/cli.mjs settlement dist/art/piet.png --recipients <community>,<creator> --out out/settle

# Linux or WSL (pinned Solana tools)
bash backend/scripts/build-sbf.sh out/piet/program out/piet/build
node backend/verify/local.mjs            # calculator: 6 sources, rebuilds, 111 local transactions
node backend/verify/settlement.mjs       # settlement: real transfers on a private validator
bash backend/verify/deploy-rehearsal.sh  # full deploy/verify/operate path on a private validator
node backend/deploy/piet-deploy.mjs …    # deploy | verify | create-vault | distribute | calculate
```

From Windows, prefix the Linux commands with `wsl -d Ubuntu --cd /mnt/c/<path>/Piet -- bash -lc '…'`. The service and `scripts/build.mjs` call WSL automatically.

Local validators use `127.0.0.1` ports 18899 (RPC), 19900, 18000 and 18100-18400 with throwaway ledgers. Their keys exist only in memory or in temporary folders that are deleted afterwards.

## Pinned build environment (`toolchain.env`)

| Tool | Version |
| --- | --- |
| solana-cli (Agave) | 4.1.2 |
| cargo-build-sbf | 4.1.0 |
| platform-tools | v1.57 (rustc 1.95.0-dev) |
| sBPF | **v3**. Mainnet disabled new v0, v1 and v2 deployments (SIMD-0500, epoch 1111). |
| Crate dependencies | none |

v3 calls syscalls by murmur3 hash. `program/src/sys.rs` does this the same way as the official `solana-define-syscall` crate, so the programs keep zero dependencies. A v0 build loaded at genesis ran fine, but the deploy rehearsal showed this runtime refuses to deploy it, which is why the pin moved to v3.

## Compiler

1. **`png.mjs`** treats the PNG as untrusted. It checks size (≤ 1 MiB), dimensions (≤ 256×256), structure and 8-bit depth before allocating pixels, and rejects colour-managed or animated PNGs. Only the 20 opaque Piet colours are accepted.
2. **`trace.mjs`** follows the same blocks, edges, white slides and turns as `dist/piet.js`, written separately and cross-checked. Without Pointer or Switch the path does not depend on data. A repeated state is a cycle.
3. **`lower.mjs`** resolves the stack at compile time into straight-line SSA with checked i128 and floor division.
4. **`emit.mjs`** writes `generated.rs`, which contains only value ids, integer literals and calls to fixed helpers.
5. **`machine.mjs`** compiles every picture the straight-line path rejects for control flow (Pointer, Switch, Roll, Read character, a second read, cycles, more than 1,024 steps, stack underflow, a zero or input-dependent divisor, any Write character). It lists every reachable (block, direction pointer, codel chooser) state, works out each move statically, and emits one `match` arm per state. Only Pointer and Switch choose the next state at run time. The arms call a fixed runtime, `program/src/vm.rs`, which is the same for every picture.
6. **`core.mjs`** is the browser-safe front end. It tries the fast path first, then the state machine. Together with `trace`, `lower`, `machine`, `errors` and `palette` it is copied byte-for-byte to `dist/compiler/` by `scripts/sync-browser-compiler.mjs` (a test checks the copies).

**Supported (developer preview, local validator only):** all 17 Piet operations, including loops.

- **Straight-line pictures** (the logo, the edited logo, Push 3) take the fast path. They compile to the same executables as before; `tests/machine-build.test.mjs` rebuilds them and checks the recorded SHA-256.
- **Looping pictures** follow the browser exactly, including skipped instructions (too few values, divide by zero, a bad Roll depth, Pointer or Switch on an empty stack), the 10,000-step limit, the 100,000-codel white-slide limit and the 8,192-character text limit. On-chain limits: at most 64 stack values (the browser allows 2,048) and checked i128 numbers (the browser allows 1,024-bit numbers). Either limit makes the call fail rather than return a wrong answer.
- **Inputs (looping pictures):** instruction data is 0 to 16 u64 little-endian words. Read number and Read character each take the next word; for Read character the word is the character code. Running out of words fails with `InputMissing`, as the browser stops with "Enter a whole number".
- **Outputs (looping pictures):** the compiler explores every path, treating input values as unknown, and if every path that finishes writes the same number of numbers it fixes that count (`exact`). Otherwise the calculator returns 0 to 32 numbers (8 bytes each, in order) and fails with `OutputCount` if a run writes more. Characters are checked like the browser but are not returned.
- **Cost:** about 55 compute units per step on the local validator. `loop-sum.png` at 434 (9,991 steps) used 553,621; a run stopped at the 10,000-step limit used 554,081. The default limit is 200,000 per instruction, so long loops need `SetComputeUnitLimit` (the maximum is 1,400,000, which is enough for any run).

**Rejected with a code:**

- `cycle`: no path can ever finish (proved by exploring every path)
- `no-output`: the picture never writes a number
- `too-many-states`: more than 2,048 reachable states
- `start-black`: a black start pixel (with its codel position)
- `stack-limit` / `overflow`: a straight-line picture that always exceeds 64 values or i128
- settlement only, `variable-outputs`: the number of outputs is not provably fixed

**Numbers:** each input word is a u64. Intermediate values are i128 and checked; overflow fails the transaction. Each written number must fit a u64. The program never wraps or returns a partial result.

**Hand-made looping fixtures** (`tests/fixtures/`, drawn by `scripts/make-loop-fixtures.mjs`): `loop-sum.png` (1 + 2 + … + n), `loop-countdown.png` (n, n−1, …, 1: the output count depends on n, so calculator only) and `loop-split3.png` (a third, a third, the rest, by a loop that runs twice: proved to write 3 numbers, so it can settle).

## Direct sBPF backend (`compiler/sbpf/`): pixels straight to machine code

A second backend, no Rust and no LLVM: pure JavaScript with no dependencies writes the Solana executable directly from the same IR. The Rust path stays the default.

```sh
node backend/cli.mjs compile dist/art/piet.png --out out/piet --backend sbpf   # piet_program.so, manifest.json, instructions.txt
node backend/cli.mjs inspect dist/art/piet.png --backend sbpf                  # annotated disassembly
node backend/deploy/piet-deploy.mjs verify --url <rpc> --program <addr> --png <png> --backend sbpf
PIET_RPC_PORT=28899 node backend/verify/sbpf-local.mjs                        # Linux/WSL: deploy + run on a private validator
```

- **Format:** SBPF v3 (`e_flags` 3), the version the pinned 4.1.2 runtime accepts. The file is a 64-byte ELF header, one `PT_LOAD PF_X` header at `0x100000000` and the code: no sections, symbols, paths or timestamps, so the same pixels always give the same bytes. Syscalls are called by murmur3 hash, like `program/src/sys.rs` (`sol_set_return_data` = `0xa226d3eb`).
- **Behaviour:** the same instruction data, return data and error codes as `program/` (1, 2, 3, 4, 13–19), checked i128 arithmetic, the browser's skipped instructions, the 10,000-step, 64-value stack, 100,000-codel white and 8,192-character limits. Straight-line pictures use interval analysis to drop provably impossible overflow checks and use native 64-bit instructions where the values fit.
- **Pinned:** the manifest records `backend: {name: "piet-sbpf-direct", version: "1.0.0", sbpf: "v3"}` and the executable SHA-256; `verify --backend sbpf` rebuilds with it. Any change to the generated code bumps the version.
- **In the browser:** the modules are copied to `dist/compiler/sbpf/` (`scripts/sync-browser-compiler.mjs`, checked by `tests/browser-compiler.test.mjs`); `dist/bytes.js` compiles the studio picture on every pixel.
- **Settlement:** not yet (calculators only). Settlement programs still use the Rust path.

**Evidence (2026-12-31, local validator only):** `npm test` includes `tests/sbpf.test.mjs` (14 tests: 600 random straight-line pictures, 700 hand-built i128 edge calculations, 400 synthetic op chains, 120 random looping pictures, 300 logo edits with undo, CLI). `verify/sbpf-local.mjs`: 46 pictures (every one `local.mjs` uses plus 34 unseen), all 42 distinct executables deployed with `solana program deploy` and read back byte for byte, **694 of 694** transactions equal to the JS reference, the browser and `split.json`, and **153 of 153** shared transactions identical to the Rust builds (`artifacts/sbpf/local-validator-results.json`).

| Picture | Rust bytes | Direct bytes | Rust CU | Direct CU |
| --- | --- | --- | --- | --- |
| Logo (÷5), edited (÷4), Push 3 | 720 | 432 | 124 | 133 |
| loop-sum (per step) | 26,184 | 6,720 | 55.4 | 26.1 |
| loop-sum, 9,991 steps | | | 553,471 | 260,712 |
| loop-split3 (mean) | 36,224 | 9,648 | 4,608 | 2,019 |

**Fixed (31 Dec 2026):** `i128::MIN mod -1` used to fault with Overflow (3) in the Rust template because `checked_rem` refuses it, while the browser and the JS reference give 0. `floor_mod` now returns 0 for any value mod -1 in every Rust program (calculator, settlement, shares, easel), so all three backends agree.

## Programs

### Calculator (`program/`)

- **Instruction data:** 8 bytes, the amount as u64 little-endian (looping pictures: 0 to 16 u64 words).
- **Accounts:** none.
- **Return data:** one u64 little-endian per Write number (logo: community, then creator).
- **Errors:** 1 accounts given, 2 data not 8 bytes (looping: not whole words, or more than 16), 3 overflow, 4 output out of range. Looping pictures add 13 step limit, 14 stack limit, 15 input missing, 16 output count, 17 text limit, 18 invalid character, 19 white-slide limit (settlement uses the same codes).
- **Size and cost:** 720 bytes, 124 compute units.

| Source | Rule | Executable SHA-256 (v3) |
| --- | --- | --- |
| `dist/art/piet.png` (also its RGBA and paletted re-encodings) | ÷5 | `1c060601fbf6bec33c123f2b7601b874706e07c6fe54dc2c763a4f69f8b733d6` |
| `tests/fixtures/piet-edited.png` (also when renamed `piet.png`) | ÷4 | `f0670b3a42564d6b573b40cfbfe32353cbb2df483cc918a3ee3a2eff86564593` |
| `backend/tests/fixtures/piet-push3.png` | ÷3 | `8a4a874070723ffa9e6272e4cc7178a4ed60c2b8369205a70b2aaf90210066e3` |

### Settlement (`settlement/`)

Fees are paid into a **vault**: an account owned by the program that holds no data. Anyone may call **Distribute** (`[1]`, accounts: vault, then one recipient per output). The program:

1. takes the vault's balance above its rent-exempt minimum, read from the Rent sysvar at run time
2. runs the compiled rule on that amount
3. **fails unless the outputs add up to exactly that amount**
4. moves the lamports to the recipient addresses compiled into the executable

The remainder goes to the creator. Calling again with no new fees fails and moves nothing. Wrong, missing, read-only or duplicated recipients fail. So does any vault the program does not own, or one that holds data. No key, including the vault's own, can send vault funds anywhere else. `[0, u64]` is a calculate-only instruction.

**Errors:** 6 not conserved, 7 accounts, 8 vault, 9 wrong recipient, 10 nothing to distribute.

**Asset:** native SOL (lamports). SPL tokens are not supported yet.

## Deploy, verify, operate (`deploy/piet-deploy.mjs`)

Keys are read only from files you name. Every signing command refuses mainnet without `--confirm-mainnet`, and prints the plan and cost first.

- **`deploy`** builds from the PNG with the pinned toolchain and runs `solana program deploy`. It then reads the program data back and compares it with the build, calls the program for 100 and 101, and re-reads those transactions. It records the cluster, program ID, deploy signature, authority and slots in `backend/deployments/<network>/`.
- **`verify`** gives `match`, `mismatch` or `unavailable` for any address and PNG. A calculator match verifies the rule only. A settlement match also verifies its recipients, because they are compiled in.
- **`create-vault`**, **`distribute`** and **`calculate`** operate a deployed program and record each transaction.

## Deploying from the website (users' own wallets)

`dist/solana.js` finds wallets through the Wallet Standard (Phantom, Solflare, Backpack and others) and builds every transaction in the page. The service builds the program from the canvas pixels and returns the executable. The page then deploys it with the upgradeable loader, using the same accounts as `solana program deploy`. The user's wallet approves two transactions and pays all rent and fees:

1. Create and fund an upload buffer.
2. Create the program.

One-off keys made in the page hold the new program address and write the upload. The helper's leftover SOL returns to the wallet in the second transaction. The upgrade authority ends as the user's wallet, or none if the user chooses Permanent. The page reads the program back and compares it byte for byte. It then offers the PNG, a receipt (JSON) and the executable for download.

**Vault and payouts:** create a vault (one approval), deposit, check and distribute. Fees enter the vault as plain SOL transfers from anyone. Distribute is permissionless and pays only the compiled recipients. Nothing runs automatically.

**After deployment** the program, vault and payouts need no Piet server: any RPC and any wallet can deposit and distribute. The service is needed only to build (and, optionally, to rebuild-and-compare). Anyone can verify independently with the PNG, the recipients and the pinned toolchain: `node backend/deploy/piet-deploy.mjs verify --url <rpc> --program <address> --png <png> --recipients <a,b>`.

```sh
npm run backend:validator     # terminal 1 (Linux/WSL): private local validator
npm run backend:wallet-flow   # deploy, verify, vault, deposit, distribute through dist/solana.js
npm run backend:serve && npm run browser:check   # the same journey in headless Chrome
```

## Daily Paint Pay (`rewards/`)

Owner-funded daily payouts for painting. The pool is set in lamports (about $50 a week, so roughly $7 a day). Each UTC day the pool is split **equally** between every wallet that:

1. submitted a painting that day, signed by the wallet. This is a message signature only, with no transaction and no fee. The signature covers the PNG's hash, the wallet and the day.
2. whose program **has never been submitted before by anyone**. A program is identified by what it does: it is run on a fixed set of inputs and its answers are compared, so re-encoding, recolouring, moving the picture, adding detours or wrapping a copy in a loop does not count as new. The painting must compile to the Solana subset and print at least one number.
3. holds at least **0.3% of the project token's supply** at payout time (`minHoldBps: 30`). Each token unit can only sit in one wallet at that moment, so splitting a holding across wallets does not help. Until `tokenMint` is set, nobody qualifies and the payout command refuses to run.

There is one payout per wallet per day. The share does not depend on how much is held.

**Parts**

- `rewards/api.mjs`: routes on the existing service (`/api/rewards/today`, `submit`, `check` (works on Solana and new today, before any wallet; stores nothing), `paid`, `wallet/<address>`, `picture/<sha>.png`, `card/<sha>` and `card/<sha>.svg` share cards). The service still holds no key and signs nothing.
- `paypool/` (Rust, no dependencies): a program-owned vault. The **owner** (a cold wallet) can withdraw and change settings. The **operator** (the payout job's key) can only pay out, and never more than `daily_cap` per UTC day by the chain's own clock. If the operator key leaks, at most one day's cap can leave. Set `payProgram` and `payVault` in the config to pay from it; the operator key then only needs fees.
- `rewards/payout.mjs`: the only part with a key, run once a day after midnight UTC, for example from cron. For each day it writes a plan once (who qualifies and the amount each). It never recomputes the plan, so a day can never pay out more than its pool. Each batch of 20 transfers is logged as `sent` before broadcast and then `confirmed` or `failed`. A rerun first settles anything `sent` from the chain and resends only what definitely did not land. It refuses mainnet without `--confirm-mainnet` and refuses if the payout wallet cannot cover the day.
- Studio **Daily pay** card (`dist/rewards.js`): connect a wallet, sign, submit. Home **Paid to painters** wall (`#paid`) lists confirmed payouts with their pictures and transactions, and shows nothing invented when the service is offline.

```sh
# settings: JSON file named by PIET_REWARDS_CONFIG (see rewards/config.mjs)
#   {"rpc": "...", "dataDir": "...", "dailyPoolLamports": "50000000", "tokenMint": "<mint>", "minHoldBps": 30}
PIET_REWARDS_CONFIG=rewards.json npm run backend:serve
PIET_REWARDS_CONFIG=rewards.json npm run rewards:pay -- --keypair <payout wallet file outside the repo> [--day YYYY-MM-DD] [--dry-run]
npm run backend:rewards-flow      # end to end on a private local validator (needs backend:validator running)
```

**Not done yet:**

- **Vault on mainnet.** The vault program is built and tested locally only. Deploying it and funding a vault needs the owner's go-ahead.
- **Token.** It doesn't exist yet. Set `tokenMint` once it does.
- **Pool price.** The pool is set in SOL, not dollars, so adjust `dailyPoolLamports` when the SOL price moves.
- **Paying in USDC.** Not supported; payouts are SOL only.

## Mainnet plan (Piet's own example programs)

Prepared, nothing sent. A dedicated deployer key and program keys are in WSL `~/.config/piet-mainnet/`, outside the repo, with mode 600. The deployer is `GbbXGPAVhJKmfsJbGuDkYE4LACtedStRoQdT5HzLUMJV`, balance 0.

Costs at the mainnet rent read on 2026-12-19 (2,575 lamports per byte-year, threshold 1.0):

| Item | SOL |
| --- | --- |
| Each calculator | ≈ 0.0027 |
| Settlement program | ≈ 0.0196 |
| Vault reserve | 0.0003 |
| **Total held as rent** | **≈ 0.025** (recoverable if the programs are closed) |

Add a temporary deploy buffer, which is refunded, and fees. Funding 0.06 SOL is enough.

Still needed from the owner:

1. Fund the deployer.
2. Provide the real creator and community wallet addresses for the settlement program.
3. Choose to keep the programs upgradeable by the deployer key, or make them immutable (`--final`).
4. Give a final go-ahead for the exact commands.
