# Piet easel: notes for the outside review

The easel is one Solana program that runs any Piet picture. A picture's codels go
into a canvas account, `Seal` freezes them, and `Run` interprets them on chain. It
holds no funds and moves no lamports, except `Close`, which returns an unsealed
canvas's rent to its authority.

**Status:** built and verified on a private local validator only. It is not
deployed to devnet or mainnet. Deploying is the owner's decision.

## Files

| Path | What |
|---|---|
| `src/lib.rs` | Entrypoint, account parsing, instruction dispatch, fault codes, arithmetic helpers |
| `src/canvas.rs` | Account layout, InitCanvas, WriteChunk, Seal labelling (`label_step`). Safe Rust |
| `src/machine.rs` | Run: the interpreter. Safe Rust |
| `src/vm.rs` | Byte-for-byte copy of `backend/program/src/vm.rs` plus one marked `top()` accessor. `easel.test.mjs` fails if the copy drifts |
| `src/sys.rs` | Syscalls by murmur3 hash (same scheme as `backend/program`, `backend/paypool`) |
| `client.mjs`, `reference.mjs` | JS client, and the expected answers derived from `dist/piet.js` |
| `verify-local.mjs`, `local-run.sh` | End-to-end run on a private validator. Both refuse mainnet and devnet genesis hashes |
| `artifacts/` | `piet_easel.so`, `build-info.json`, `program-show.txt`, `local-validator-results.json` |

## Trust model

- **Who may change a canvas.** Only its authority (the key in bytes 8..40, set at
  InitCanvas) may write, seal or close it. The authority must sign. A duplicate
  account in the authority slot is refused.
- **Taking over a canvas.** InitCanvas requires the canvas key itself to sign and
  the header to be all zeros. Someone who did not create the account cannot claim
  it. An account owned by this program with a zero header was never initialised:
  only InitCanvas writes a header.
- **After Seal, nothing changes.** WriteChunk, Seal and Close all return `Sealed`
  (25). There is no instruction that clears `sealed`. The hash stored at bytes
  56..88 is `sha256(width u16 LE ‖ height u16 LE ‖ codels)`, which anyone can
  recompute from a PNG (`client.mjs canvasHash`).
- **Reviewer focus: permanence relies on Close refusing sealed canvases.** If
  Close ever accepted a sealed canvas, the lamports could be drained and the
  address re-created with different codels. Clients should still check `sealed`
  and the hash before trusting a canvas.
- **Labels and blocks are computed on chain.** Seal writes them from the codels.
  The client never supplies labels, so a forged block table is impossible. The
  only client input is `capacity` (the number of blocks to reserve space for). If
  it is too small, Seal fails with `TooManyBlocks` (30) and the authority can
  Close the canvas to recover the rent.
- **Run is read-only.** It takes exactly one account, owned by this program,
  sealed, with a header consistent with the account length. Anyone can call it.
  It writes nothing.

## Things to check

1. **`unsafe` code is limited to the entrypoint.** It covers input parsing (the
   same pattern as `backend/paypool`), lamport moves in Close, and two raw
   pointers to the heap at `0x300000000`:
   - **Seal:** a `u16` depth-first stack of n entries (2·n bytes). Above 16,384
     codels this needs `RequestHeapFrame`, which the client sends. If the heap is
     too small, the access faults and the transaction fails. Nothing is
     corrupted.
   - **Run:** a bitset of white-slide marks, 4·n bits. That is at most 32 KiB at
     the maximum of 65,536 codels, which is the default heap. The bitset is
     cleared after every slide (it walks the same slide again). A host test
     checks it is left all zero.

   `canvas.rs` and `machine.rs` are `#![forbid(unsafe_code)]`. Every index into
   account data is bounds-checked.
2. **Wrapping arithmetic.** Checked multiplication is a slow software call on
   sBPF, so a few places use wrapping maths. Each is bounded:
   - Block-record offsets use `id · 36`, with id < 65,535.
   - Exit codels use `y·w + x`, which is below 65,536.
   - The i64/i32 fast paths in `mul`, `floor_div` and `floor_mod` are only taken
     when the operands fit. A host test compares them with plain 128-bit
     arithmetic on edge values (`fast_paths_match_wide_arithmetic`).

   All other arithmetic is checked, with `overflow-checks = true`.
3. **Account sizes.** `data_len = 88 + 3n + 36·capacity`, with n ≤ 65,536 and
   capacity ≤ min(n, 65,534). `header()` re-derives this on every call and
   refuses any mismatch. It also refuses magic, sealed or labelling bytes that
   are not exactly 0 or 1.
4. **Stepwise Seal.** `Seal [2, budget u32]` labels whole blocks from a cursor
   (bytes 50..54) until the work reaches the budget. `labelling` (byte 47) blocks
   WriteChunk from the first Seal call on, so labels can never go stale
   (`SealInProgress`, 32). A host test seals in many random steps and checks the
   account bytes equal a one-step seal. The client plans budgets with the same
   rule (`sealBudgets`), and a node test simulates the program's loop against
   those budgets.
5. **Same result as the browser.** The step loop, white sliding, the 8-attempt
   exit rule, skipped instructions and the step and white-path limits follow
   `dist/piet.js`. Block exits are computed with extremes instead of the
   browser's score formula. A host test checks the two agree on 300 random
   pictures (`exits_match_the_browser_score_rule`).

   The on-chain rules are stricter than the browser in a few places, and fault
   instead of continuing:
   - more than 64 stack values (14);
   - a value outside signed 128 bits (3);
   - a negative or larger-than-u64 Write number (4);
   - more than 128 numbers written (16).

   `reference.mjs` encodes exactly these rules. Inputs are u64 words, and
   Read character takes the next word as the character code.
6. **Compute.** Run costs about 162 CU per step plus about 2,350 CU, measured
   over 45 runs. With the 1.4M CU cap, that is roughly 8,600 steps. A picture
   that needs more steps (including any runaway loop that the browser would stop
   at 10,000 with "step limit") ends with "exceeded CUs meter". It does not
   return `StepLimit` (13). The transaction simply fails and nothing is
   returned. This happened in 17 of the 85 recorded runs, all of them cases where
   the browser hits the 10,000-step limit. Some instructions take longer than the
   average step: white slides cost per codel, and Roll uses 128-bit remainder.
7. **Logs.** Run logs `piet: <steps> steps, out <n>…` (at most 8 numbers) and
   `piet text: <output>`. The text is cut at 180 bytes, on whole characters, and
   ends with "..." if cut. Logs are informational only. The return data (one u64
   LE per Write number) is the result.
8. **Rent and denial of service.** Canvas rent is paid by its creator. Sealed
   canvases are permanent, so their rent cannot be recovered. A 256×256 canvas
   costs about 1.63 SOL in rent, and a 16×16 one about 0.0096 SOL. Run is free
   to call, and each caller pays their own compute.
9. **Upgrade authority.** On the local validator the deployer key is the upgrade
   authority (`artifacts/program-show.txt`). A public deployment needs a decision:
   an immutable program, or a multisig authority.

## Evidence

All commands run from the repository root. WSL or Linux is needed for the build
and the validator.

- **Rust host tests:** copy `backend/easel` to a temp dir, then run
  `cargo test --offline --release`. Result: **20 passed**. This includes the
  492-case corpus generated from `dist/piet.js` (`fixtures/corpus.txt`): logo,
  75/25 edit, loop, gallery pictures, name pictures, 60 random edits of the logo
  and 400 random pictures and inputs.
- **Node tests:** `node --test backend/easel/easel.test.mjs`, which is also part
  of `npm test`. Result: **11 passed**. These check:
  - the corpus still matches `dist/piet.js`;
  - `vm.rs` is identical to `backend/program/src/vm.rs`;
  - the fault table matches the Rust enum;
  - every transaction is 1,232 bytes or less;
  - the Seal budgets are correct;
  - the website module agrees with the reference on every corpus case;
  - every recorded on-chain answer, re-derived from `dist/piet.js`, is equal.
- **Local validator:** `bash backend/easel/local-run.sh`, with ports set by
  `EASEL_*` env vars. It builds with the pinned toolchain, deploys with
  `solana program deploy`, checks the deployed bytes against the build, and
  runs `verify-local.mjs`. Result: **152 checks passed, 0 failed**. That covers:
  - the logo, 100 → 20, 80;
  - the 75/25 edit, 100 → 25, 75;
  - the loop, 5 → 5 4 3 2 1 (text "54321");
  - four name pictures, which print themselves exactly;
  - 16 random inputs;
  - about 50 unseen pictures, from the corpus and freshly generated;
  - 15 refusals, each returning the expected fault code;
  - canvases up to 256×256 (65,536 codels, 89 transactions, largest Seal
    transaction 1,029,706 CU);
  - 80×80 checkerboards (6,400 one-codel blocks).
- **Reproducible build:** two builds from a clean temp dir gave the same sha256,
  `544cb7ef…77419`. That equals the bytes dumped back from the validator.

## Open items

- No external audit yet, and no fuzzing beyond the random corpus. Suggested:
  - property tests over `label_step` with adversarial budgets;
  - a check that Run never panics on any sealed account, using a host fuzzer over
    arbitrary codel grids.
- A single colour block larger than about 7,000 codels cannot be sealed in one
  transaction. The client refuses such a picture up front.
- Runs above about 8,600 steps do not fit one transaction (see point 6).
  Resumable Run state is out of scope for this calculation-only program.
