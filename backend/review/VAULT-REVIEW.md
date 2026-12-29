# Vault and payout security review

**This is an internal, independent review.** It was done by a reviewer who did not write the code. It is **not a third-party audit**. Get an outside audit before mainnet funds go into any vault.

Date: 2026-12-28. Scope:

- `backend/paypool/src/{lib,sys}.rs`: the Daily Paint Pay vault
- `backend/settlement/src/{lib,sys}.rs`: the fee-split vault
- `backend/program/src/lib.rs`: the calculator template
- `backend/rewards/{payout,paypool,store,api,rules,token}.mjs`
- `dist/solana.js`, `dist/deploy.js` and `backend/deploy/piet-deploy.mjs`

Nothing was deployed and nothing was signed. No validator was run. Generated `generated.rs` code may change at the same time as this review (compiler work). The template checks below do not depend on it, except where noted.

## Summary

| ID | Severity | Status | Where | One line |
|----|----------|--------|-------|----------|
| R1 | **High** | Confirmed (test) | `backend/rewards/payout.mjs:128-133` | Any `sendTransaction` error is logged as "failed". If the reply is lost after the tx landed, the next run pays everyone again |
| R2 | **High** | Confirmed (test) | `backend/rewards/payout.mjs:136-139` | If `getTransaction` returns `null` for a confirmed tx, the batch is marked "failed" and paid again |
| R3 | Medium | Confirmed (test) | `backend/rewards/payout.mjs:55-94` | Two runs at once (overlapping cron jobs, or a manual run during cron) both plan and pay the day |
| R4 | Medium | Confirmed (test) | `backend/rewards/token.mjs:26`, `payout.mjs:78` | The token gate checks wallets one at a time, so one 0.3% bag moved between checks qualifies several wallets |
| R5 | Medium | Plausible, not run on a validator | `backend/rewards/payout.mjs:81-88, 31` | One painter can make their whole batch of 20 fail on every retry, e.g. if their "wallet" is an executable program account |
| S1 | Medium (trust) | Confirmed by reading | `settlement/src/lib.rs:11`, `dist/deploy.js:19,30`, `piet-deploy.mjs:163,171` | Fee-split programs are upgradeable by default. The upgrade key can replace the code and drain every vault, which contradicts "nobody holds a key that can move vault funds" |
| P1 | Low | Hardening | `paypool/src/lib.rs:283-304` | `Init` needs no signer. A vault created in one tx and initialised in another can be taken over |
| P2 | Low | Hardening | `paypool/src/lib.rs` (whole file) | The owner key cannot be rotated. If the owner key is lost, funds above the cap can only leave through the operator |
| P3 | Low / doc | Confirmed (Rust test) | `paypool/src/lib.rs:8` | A leaked operator key can move 2× the cap within two seconds around UTC midnight, then 1× per day after that |
| S2 | Low | Confirmed by reading | `dist/deploy.js:128-139` | Recipients are not checked for being executable or program-owned. With `--final`, one bad recipient locks the vault forever |
| I1 | Info | — | `dist/deploy.js:141-153` | The browser deploys whatever `.so` the same-origin `/api/build` returns. `compareProgram` checks the upload, not the build |
| I2 | Info | — | `piet-deploy.mjs:54-68`, `payout.mjs:58-62` | The mainnet guard trusts the RPC's `getGenesisHash`. Balances, holdings and statuses are also taken from one RPC |
| I3 | Info | — | `store.mjs:10` | A half-written last line after a crash makes `JSON.parse` throw, which stops both the service and the payout job until someone fixes the file by hand |

No critical bugs were found in the on-chain programs. The money-losing bugs are all in the off-chain payout job (R1–R3).

## Checked with no issue found

- **Loader ABI parsing** (paypool `run`, settlement `run`):
  - Account offsets are correct: key +8, owner +40, lamports +72, data_len +80, data +88.
  - Duplicate entries are correct: 8 bytes, index in the first byte.
  - Each account skips `data_len + 10 KiB` (MAX_PERMITTED_DATA_INCREASE), then aligns to 8, then skips the 8-byte rent epoch.
  - `count` is bounded before it indexes the fixed array.
  - The paypool Clock read at offset 32 is `unix_timestamp`. The 17-byte Rent read is correct.
- **Duplicates and account substitution**: every role rejects a duplicate entry.
  - Paypool Pay: a recipient equal to the vault or the operator arrives as a duplicate and is refused.
  - Paypool Withdraw: only `dup_of == 1` (the owner) is allowed as the destination. `dup_of == 0` (the vault) is refused.
  - Settlement Distribute: each recipient is pinned to `RECIPIENTS[i]`. The compiler refuses duplicate recipients (`compiler/index.mjs:90`).
- **Owner, signer and writable checks**:
  - The vault must be owned by the program, writable, the exact size and not a duplicate.
  - The operator or owner must sign and must match the stored key.
- **Arithmetic**:
  - Totals use `checked_add`.
  - The vault debit happens only after `total <= balance - reserve`, so it cannot underflow.
  - Recipient credits use `checked_add`.
  - Settlement checks that the outputs add up exactly to the amount.
- **Cap across instructions**: two Pay instructions in one transaction see the first one's written state, so the cap still holds. A Rust test confirms this (`second_pay_in_same_day_is_capped`).
- **Re-initialisation**: `Init` needs all-zero data, and only the program can write data. Takeover after Init is not possible (`rewards-flow.mjs:158` also covers this).
- **Reentrancy and CPI**: neither vault program makes CPI calls. A CPI caller still goes through the same signer and owner checks.
- **Clock going backwards** is refused (`ClockWentBackwards`). This can only cause a short delay, never an overpayment.
- **Settlement vault front-running**: the vault address is a keypair that must sign `createAccount`, so nobody can create it first. Anyone can make *other* zero-data accounts owned by the program, but they can only pay the compiled recipients.
- **Submission signatures**: the signed text binds the wallet, the day and the PNG hash, so replaying it gives `already-today`. It cannot be parsed as a transaction.
- **Calculator template**: it takes no accounts and moves no funds.

## Findings

### R1 (High): a lost send reply leads to a second payment

**Problem.** `payout.mjs:128-133` logs every exception from `sendTransaction` as `failed` with the reason "rejected before broadcast". But an exception can also mean "the RPC forwarded the tx and then the reply was lost", for example:

- fetch `TypeError` or a connection reset
- an HTTP 502 or 504 from the provider's load balancer, which makes `res.json()` throw

`settleSent` only looks at `sent` records, so the next run re-signs the batch with a new blockhash and pays every wallet in it again.

**Limits.** Without a vault, the only limit is the payer's balance. With a vault, the cap limits the damage on the same chain day. But the cap resets at the next chain day, and a rerun on D+2 pays again.

**Exploit scenario.** No attacker is needed: a flaky RPC is enough. An RPC operator, or anyone on the network path who can reset connections, can cause it on purpose.

**Proof.** `backend/tests/review-payout.test.mjs`, test R1. Each wallet ends with 2× its share.

**Patch** (verified on a scratch copy: R1 passes):
```diff
     catch (e) {
+      // Only a definite preflight rejection proves nothing moved. Anything else (timeout,
+      // reset, 5xx) may have been forwarded: leave the batch "sent" and settle it next run.
+      if (![-32002, -32003].includes(e.rpc?.code)) throw new PayoutRefused(`No clear answer for ${tx.signature} (${e.message}). It may have landed. Run again in a minute: it is checked on the chain first.`)
       // Rejected in preflight: the network did not accept it, so nothing moved.
```

**Test to update.** With this patch, `rewards.test.mjs` "a crash after broadcast…" must call `rpc.expire()` before its second run. Its batch never landed, so it can be resent only once the blockhash has expired, which is the safe behaviour.

### R2 (High): a confirmed transaction that cannot be read yet is paid again

**Problem.** After `waitFor` sees the transaction confirmed, `getTransaction` can still return `null`. This happens when a load-balanced RPC answers from a node that has not indexed the transaction yet. Then `ok` is false and the batch is written as `failed`, so the next run pays it again.

**Proof.** Test R2.

**Patch** (verified):
```diff
     const got = await rpc.call('getTransaction', [...])
-    const ok = got && !got.meta.err
+    if (!got) { log(`  batch ${i / BATCH + 1}: confirmed but not readable yet; left as sent  ${tx.signature}`); sent.push({signature: tx.signature, ok: false, count: batch.length}); continue }
+    const ok = !got.meta.err
```

### R3 (Medium): concurrent runs both pay

**Problem.** There is no mutual exclusion. Both runs see an empty state, both write a plan and both send.

**Proof.** Test R3.

**Patch** (verified). It adds an exclusive lock file. A stale lock left after a crash has to be deleted by hand, and the error message says so.
```diff
+import {openSync, closeSync, unlinkSync} from 'node:fs'
+import {join} from 'node:path'
-export async function payDay({config, store, rpc, payer, day, dryRun = false, ...}) {
+export async function payDay(opts) {
+  if (opts.dryRun) return payDayUnlocked(opts)
+  const lock = join(opts.store.dir, 'payout.lock')
+  let fd
+  try { fd = openSync(lock, 'wx') } catch { throw new PayoutRefused(`Another payout run holds ${lock}. If none is running, delete it and run again.`) }
+  try { return await payDayUnlocked(opts) } finally { closeSync(fd); unlinkSync(lock) }
+}
+async function payDayUnlocked({config, store, rpc, payer, day, dryRun = false, ...}) {
```

### R4 (Medium): the token gate can be bypassed by moving tokens

**Problem.**
- `gate.check(w)` runs once per wallet, in submission order, each check at a different slot.
- A holder can move a 0.3% bag from wallet A to wallet B right after A has been checked. Changing an SPL token account's owner with `SetAuthority` is one cheap instruction.
- Holdings are not checked at submission at all, only at payout.

Novel programs are easy to generate (change one constant), so one bag can earn many shares of the pool.

**Proof.** Test R4: one 3,000-token bag qualifies two wallets.

**Patch** (verified). It takes one atomic snapshot of all holders from a single `getProgramAccounts` call:
```diff
 // token.mjs, inside tokenGate's returned object
+    async snapshot() {
+      const accts = await rpc.call('getProgramAccounts', [config.tokenProgram, {encoding: 'jsonParsed', commitment: 'confirmed', filters: [{memcmp: {offset: 0, bytes: config.tokenMint}}]}])
+      const m = new Map()
+      for (const a of accts) { const i = a.account.data.parsed.info; m.set(i.owner, (m.get(i.owner) ?? 0n) + BigInt(i.tokenAmount.amount)) }
+      return m
+    },
 // payout.mjs:78
-      for (const w of entries) { const c = await gate.check(w); ...; if (c.ok) qualified.push(w) }
+      const snap = await gate.snapshot()
+      for (const w of entries) { const held = snap.get(w) ?? 0n, ok = held >= gate.threshold && held > 0n; ...; if (ok) qualified.push(w) }
```

**Also recommended:**
- Record the holding at submission time too, and pay only if the wallet qualifies at both moments.
- Some public RPCs disable `getProgramAccounts` for big programs. Use a provider that allows it for this filter.

**Test to update.** The existing `rewards.test.mjs` fake chain needs a `getProgramAccounts` case.

### R5 (Medium, plausible): one painter can block a batch

**Problem.**
- Transfers go out 20 per transaction (`BATCH`).
- The plan only checks that a recipient's balance is non-zero, and only when the share is below rent.
- A painter whose "wallet" is an account that cannot be credited makes the whole transaction fail on every retry. The 19 other painters are never paid. One likely case: a program deployed at the painter's own keypair address, where the runtime refuses lamport changes on executable accounts.
- The same happens in vault mode (Pay instruction) and in plain transfers.

**Status.** Not run on a validator.

**Patch.** At plan time, read all recipient accounts with `getMultipleAccounts`. Skip any that is `executable`, or not owned by the System Program and also not empty. Log the reason. Also, when a batch fails, retry its wallets one at a time so one bad recipient cannot block the others.

### S1 (Medium, trust model): upgradeable fee-split programs

**Problem.** The browser defaults to "Upgradeable by my wallet" (`dist/deploy.js:19`). The CLI is upgradeable unless you pass `--final` (`piet-deploy.mjs:163,171`).

The upgrade key holder can:
- replace the program with one that sends every vault's balance anywhere, or
- close the program, which leaves vault funds stranded.

Meanwhile three places tell fee payers something stronger:
- `settlement/src/lib.rs:11`: "Nobody holds a key that can move vault funds anywhere else"
- the panel note at `dist/deploy.js:30`: "the program pays the compiled wallets and nobody else"
- the docs

**Patch:**
```diff
- //! recipients. Nobody holds a key that can move vault funds anywhere else.
+ //! recipients. Once the program is immutable (deployed with --final / "Permanent"),
+ //! nobody holds a key that can move vault funds anywhere else. While it is
+ //! upgradeable, the upgrade authority can replace this code.
```

**UI follow-ups (owner decision, so not patched here):**
- Show the upgrade authority in "Check vault" (`vaultStatus`), so people paying in can see it.
- Make "Permanent" the default for Fee split, or require ticking a box to keep it upgradeable on mainnet.

**Paypool.** The paypool program has the same issue: the cap means nothing against its upgrade authority. Set that authority to the vault owner's cold wallet, or make the program final.

### P1 (Low, hardening): Init does not need the vault to sign

`createVaultIxs` puts create and Init in one transaction, so the current clients are safe. But any other flow, such as a separate create or an allocate-then-assign, lets anyone call Init first and become the owner.

The fix is cheap, because the vault keypair already signs `createAccount`:
```diff
                 let vault = &accounts[0];
-                if vault.dup || !vault.is_writable || &*vault.owner != program_id || vault.data_len != DATA_LEN as u64 {
+                if vault.dup || !vault.is_writable || !vault.is_signer || &*vault.owner != program_id || vault.data_len != DATA_LEN as u64 {
```
This needs `{address: vault, writable: true, signer: true}` in `createVaultIxs` as well.

### P2 (Low): no owner rotation

Add a `SetOwner [4, new_owner]` instruction, signed by the current owner, or document that the owner is fixed for the vault's lifetime. A zero owner or zero operator passed at Init is accepted, which locks the funds. Reject `[0; 32]` for both.

### P3 (Low, doc): the cap is per calendar day, not per 24 hours

A Rust test on a scratch copy of the crate (`two_caps_across_midnight`) confirms that 2× the cap passes within two seconds around midnight. The chain clock (`unix_timestamp`) can also differ from wall-clock UTC by minutes.

Change `lib.rs:8` to: "If the operator key leaks, at most two days' caps can leave before the next UTC day, and one cap per day after that until the owner runs Configure."

### S2 (Low): recipients that can never be paid

A recipient that is executable (e.g. a program id), or that the runtime refuses to credit, makes Distribute fail forever. If the program is final, the vault is locked for good. `deployNow` only warns about empty accounts.

**Patch.** In `deployNow`, refuse recipients where `rpc.account(r)?.executable` is true. Warn when the owner is not the System Program, because a token account or PDA can receive lamports, but they are awkward to recover.

### I1–I3 (Info)

- **I1.** The deploy flow trusts the site's own build service. The receipt's `verify` command lets anyone rebuild the program independently. Say "verify before funding" next to the vault controls.
- **I2.** Use your own trusted RPC for payouts and mainnet deploys. A lying RPC can bypass the genesis-hash guard, and it can fake statuses (see R1 and R2).
- **I3.** Make `readLines` skip and report a final line that does not parse, instead of throwing.

## Evidence

**Node tests:**
```
node --test backend/tests/review-payout.test.mjs
ℹ tests 4  ℹ pass 0  ℹ fail 0  ℹ todo 4
```
All four fail as expected: R1–R3 pay each wallet 2× (2000001 lamports instead of 1000001), and R4 qualifies 2 wallets from one bag. They are marked `todo`, so the suite stays green. Remove the `todo` markers once the fixes land.

**Proposed patches.** These were applied to a scratch copy of the repo only. No file in the repo was changed. Result there: R1–R4 all pass. The existing `rewards.test.mjs` then needs a `getProgramAccounts` case in its fake chain and an `rpc.expire()` in the crash test, as noted above.

**Rust host tests.** These ran on a scratch copy of `backend/paypool` in WSL (`cargo test --offline`): 9 passed, 6 existing and 3 from this review (`two_caps_across_midnight`, `second_pay_in_same_day_is_capped`, `cap_lowered_below_spent`).
