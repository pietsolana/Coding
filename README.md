<p align="center">
  <img src=".github/assets/hero.webp" alt="Piet: a letter P built from coloured voxels" width="420">
</p>

<h1 align="center">Piet</h1>

<p align="center"><strong>Pictures that run.</strong><br>
Paint a program in pixels, run it in the browser, and compile the exact same picture into a Solana program anyone can verify.</p>

<p align="center">
  <img alt="Piet commands" src="https://img.shields.io/badge/Piet_commands-17_of_17-2852ff">
  <img alt="Loops" src="https://img.shields.io/badge/loops-on_Solana-c000c0">
  <img alt="Target" src="https://img.shields.io/badge/target-sBPF_v3-00c000">
  <img alt="Builds" src="https://img.shields.io/badge/builds-reproducible-d9a400">
  <img alt="Status" src="https://img.shields.io/badge/mainnet-not_deployed-101115">
</p>

---

## What it is

[Piet](https://www.dangermouse.net/esoteric/piet.html) is a programming language in which the source code is a picture. Blocks of colour hold values; the change in hue and lightness from one block to the next is the instruction. A pointer travels across the image, turning at edges, and the program is whatever path it takes.

This project makes that practical:

- **A studio** for painting, stepping through and running Piet programs in the browser, with PNG import and export. It needs no server and no wallet.
- **Two compilers** that read the actual pixels of a PNG and emit a Solana (sBPF) program with the same behaviour. All 17 Piet commands compile, including loops. One goes through Rust and the pinned Solana toolchain; the other writes sBPF machine code directly in JavaScript, with no Rust and no LLVM, and also runs in the browser, so the studio shows a picture's machine code changing as you paint.
- **Refuse to build**: the studio will not build or deploy a fee split that would lose or overpay a single lamport. It shows the amount that breaks it and lights up the colour blocks to blame.
- **On-chain programs** compiled from pictures: pure calculators, and fee splitters that pay out to recipients fixed in the executable. Fee splits are permanent by default.
- **Pictures that earn**: a share vault where the percentages come from the pixels and can never change, but each share is a one-of-one token. The vault pays whoever holds the token, so selling it sells that slice of the income.
- **One program for any picture**: a single Piet machine on Solana (the easel). Upload a painting's pixels once, seal them so they can never change, then send inputs and the program walks the colours itself. No compiler and no new deploy per drawing.
- **Verification**: rebuild any deployed program from its PNG with a pinned toolchain and compare it byte for byte, or inspect any program address on the Verify page.
- **The Piet Index**: every known Piet program shown as its painting, with a Run button and a badge from rebuilding it: match, match but changeable, differs or gone.
- **AI paints programs**: ask for a 70/30 split, a name, a countdown or a sum, and get a working picture that has been run, and for splits compiled, before you see it.
- **Daily Paint Pay**: a daily pool shared equally between holders who paint a program nobody has painted before, paid from a vault whose daily limit is enforced on-chain.
- **A tool for AI assistants**: a read-only MCP server that lets assistants inspect, run, compile, verify and paint programs, and trace a failed transaction back to the colour block that caused it. It never signs.
- **A home page that runs**: everything that moves on it is the interpreter running a real picture, including a live picture painted by Solana mainnet itself and a public wall of paintings people have hung.

## One pixel, a different program

The Piet logo is a working program. Give it an amount and it prints two numbers: the community share, then the creator share.

<table>
  <tr>
    <td align="center"><img src=".github/assets/program-80-20.png" width="200" alt="The original logo program"></td>
    <td align="center"><img src=".github/assets/program-75-25.png" width="200" alt="The logo with one pixel repainted"></td>
  </tr>
  <tr>
    <td align="center"><code>101 → 20, 81</code><br>community gets ⌊amount ÷ 5⌋</td>
    <td align="center"><code>101 → 25, 76</code><br>community gets ⌊amount ÷ 4⌋</td>
  </tr>
</table>

The only difference is the pixel at (8, 2). Repainting it shrinks the light magenta block from five codels to four, and in Piet the size of a block is the number it pushes. The divisor lives in the artwork, so the compiled program changes with it, and anyone holding the PNG can check which rule a deployed program runs.

## Pictures that go round

<table>
  <tr>
    <td><img src=".github/assets/program-loop.png" width="240" alt="An 8 by 6 pixel ring-shaped Piet program"></td>
    <td>This 8 × 6 ring is a countdown. Each lap around the colours prints the next number; when the count reaches zero, a Pointer turns the path out of the ring.<br><br><code>5 → 5, 4, 3, 2, 1</code> in 112 steps.<br><br>Loops, Pointer, Switch, Roll, several inputs and characters all compile to Solana and give the same answers on-chain as in the browser.</td>
  </tr>
</table>

## The page is the program

Every animation on the home page is the reference interpreter running a real PNG, never decoration:

| Piece | What really happens |
| --- | --- |
| **Hero strip** | The bottom of the rainbow is a 42 × 2 program (`dist/art/strip.png`). The pointer walks it, prints `PIET` and stops. |
| **Loop card** | A countdown ring runs live. Click any pixel to repaint it and the program re-runs and says what changed. |
| **Gallery** | Hovering a work runs its PNG, with a bar per step and the real output. |
| **Your name, as a program** | Generates a picture that prints what you type (`dist/namecode.js`), runs it, and only offers it when the output matches exactly. |
| **Solana is painting** | One square per Solana mainnet slot: the colour is the slot's leader, a skipped slot is black (a wall in Piet). Every 128 slots the picture is run with its first slot as input. Read-only calls to a public node. |
| **The wall** | Paintings people chose to hang (`backend/wall/`), each run in the browser, one at a time. |
| **Footer** | Counts the interpreter steps actually run on the page. |

## How the compiler works

```mermaid
flowchart LR
    A[PNG] --> B[Decode<br/>20-colour palette]
    B --> C[Trace<br/>blocks, edges, turns]
    C -->|path fixed| D[Lower<br/>straight-line SSA,<br/>checked i128]
    C -->|loops, branches| M[Machine<br/>state per block,<br/>direction, chooser]
    D --> E[Emit<br/>Rust]
    M --> E
    E --> F[cargo-build-sbf<br/>pinned toolchain]
    F --> G[sBPF v3<br/>executable]
    D --> S[Direct sBPF<br/>JavaScript, no LLVM]
    M --> S
    S --> G
```

| Stage | What it guarantees |
| --- | --- |
| **Decode** (`png.mjs`) | The PNG is untrusted input. Size, dimensions and bit depth are checked before any pixels are allocated. Colour-managed, animated and off-palette images are rejected. |
| **Trace** (`trace.mjs`) | Follows the Piet specification for block selection, codel choosers, white slides and blocked exits. It is checked against the browser interpreter on thousands of random programs. |
| **Lower** (`lower.mjs`) | Resolves the stack at compile time into straight-line SSA. Arithmetic is i128 with overflow checks, and division is floor division. This fast path handles pictures whose path never depends on data. |
| **Machine** (`machine.mjs`) | For everything else (loops, Pointer, Switch, Roll, several reads), lists every reachable block-direction-chooser state and compiles them into a Rust `loop { match state }` over a fixed 64-value stack (`program/src/vm.rs`). It follows the browser's rules, including which instructions are skipped and the 10,000-step limit. It is checked against the browser interpreter on thousands of random looping programs. |
| **Emit** (`emit.mjs`) | Writes `generated.rs`, which contains only value ids, integer literals and calls to fixed helpers, into a dependency-free program template. |
| **Direct sBPF** (`compiler/sbpf/`) | The second backend. Assembles the same lowered program straight into an sBPF v3 ELF in plain JavaScript: same instruction data, outputs and error codes as the Rust build, deterministic bytes, and a compiler version recorded in the manifest so verify rebuilds with the same one. Loop programs come out about 4× smaller and cost about half the compute units. The Rust path is the default for now (`--backend sbpf` selects this one). |

The program identity is a pure function of the pixels. File names, timestamps and the input amount have no effect, and two lossless encodings of the same pixels compile to the same executable.

**Supported (developer preview, local validator only, not deployed):** all 17 Piet operations: push, pop, add, subtract, multiply, divide, modulo, not, greater, pointer, switch, duplicate, roll, read number, read character, write number and write character, with loops.

**On-chain limits for looping pictures:** up to 16 u64 input words, read in order by Read number and Read character (one word is one character code); at most 10,000 steps; at most 64 stack values; numbers are checked i128; up to 32 numbers are returned. A step costs about 55 compute units, so a full 10,000-step run is about 554,000; transactions request the full compute budget.

**Rejected with a diagnostic:** pictures that can never finish, never write a number, have more than 2,048 reachable states, or start on black. A settlement also needs a number of outputs the compiler can prove is fixed.

## Programs

| Program | What it does | Size and cost |
| --- | --- | --- |
| **Calculator** | Takes the input words as instruction data and returns one u64 per printed number. Moves no funds. | Fee splitter: 720 bytes, 124 compute units |
| **Settlement** | Fees accumulate in a program-owned vault. Anyone can trigger *distribute*, which runs the compiled rule on the vault balance and pays recipients whose addresses are compiled into the executable. It refuses to move funds unless the outputs add up to exactly the amount available. | Distribute: a few hundred compute units for a straight-line split, about 5,250 for a three-way looping split |
| **Share vault** | Like settlement, but each share is paid to the current holder of that share's one-of-one SPL token (supply 1, no mint or freeze authority). Distribute is permissionless and conserves every lamport; a share whose holder cannot be paid is skipped and its part stays reserved for it. | 16,616 bytes, no dependencies |
| **Easel** | One program that runs any picture. A canvas account holds the codels; *Seal* finds the colour blocks on-chain, stores the picture's SHA-256 and freezes it; *Run* executes it exactly like the browser interpreter and returns the numbers it writes. | About 162 compute units per step; pictures up to 256 × 256 |
| **Pay vault** | Holds the Daily Paint Pay budget. The owner key can withdraw, reconfigure and hand over ownership; the payout key can only pay, and never more than the daily cap by the chain's own clock. | 96-byte account, no dependencies |

Fee splits are deployed **permanent** by default: after deployment no key, including the deployer's, can change where the money goes. Upgradeable is an explicit opt-in.

## Daily Paint Pay

A small daily pool, funded by the project, shared **equally** between every wallet that on a given UTC day:

1. submits a painting that compiles and prints a number, signed by the wallet (a message signature, no transaction, no fee);
2. whose program has never been painted before. A program is identified by **what it does**: it is run on a fixed set of inputs and its answers are compared, so moving, recolouring, adding detours or wrapping a copy in a loop does not make it new;
3. holds at least 0.3% of the project token's supply at payout time, read in a single snapshot so one holding cannot qualify two wallets.

The payout job writes each day's plan once, logs every batch before it is sent, settles anything uncertain from the chain before sending again, runs one at a time, and refuses mainnet without an explicit flag. Payouts come from the pay vault, so a leaked payout key can move at most the daily cap. The site shows today's pool, a countdown to the payout, and a public wall of paid paintings with share cards.

## Verify

Every deployed Piet program can be checked by anyone:

- **From the PNG:** rebuild with the pinned toolchain and compare byte for byte. The answer is `match`, `mismatch` or `unavailable`. For a settlement program the recipients are compiled in, so a match verifies them too.
- **From the address alone:** the Verify page reads any Solana program directly over RPC: who can upgrade it (or *Permanent*), its last deployment, its size, its SHA-256 and whether it is sBPF v3. No server is needed.

A match proves which picture a program was built from. It does not prove that the picture does what you want; run it first.

## For AI assistants

`backend/mcp/` is a read-only [Model Context Protocol](https://modelcontextprotocol.io) server with no dependencies:

```sh
claude mcp add piet -- node backend/mcp/server.mjs
```

| Tool | Purpose |
| --- | --- |
| `inspect_png` | Size, colour blocks, palette check and whether the compiler accepts it |
| `run_png` | Runs the picture with the reference interpreter |
| `compile_png` | Manifest, instruction listing and generated Rust, or the reason it does not compile |
| `is_new` | Whether the program has been submitted to Daily Paint Pay before |
| `verify_program` | Reads a program address and compares it with a PNG |
| `explain_error` | Names the program fault behind a failed transaction |
| `paint_program` | Paints a working picture from a plain request and proves it before returning the PNG |
| `explain_failure` | Points a failed transaction at the colour block, step and fix |

It also offers prompts (`write_program`, `verify_deployment`, `review_program`) and reference resources.

It only calls read-only RPC methods. It cannot sign, send transactions or read key files.

## Status

| Component | State |
| --- | --- |
| Browser studio and interpreter | Works |
| Compiler, all 17 commands and loops | Works, with reproducible builds |
| Calculator, settlement and pay vault programs | Verified on a private local validator |
| Deploy and verify from a user's wallet | Verified on a private local validator |
| Daily Paint Pay | Verified on a private local validator with a real SPL token |
| Internal security review of the vaults and payout job | Done; fixes applied and covered by tests |
| Refuse to build (studio blocks fee splits that lose or overdraw lamports, with a counterexample) | Works in the browser; the settlement program also refused both non-conserving pictures on a private local validator |
| Heartbeat (`GET /api/live`, hero badges, roadmap numbers) | Works locally; falls back to `dist/proof.json` from committed evidence |
| Benchmark: 80/20 split from the PNG vs the same split hand-written in Rust | Measured on a private local validator: 720 vs 672 bytes, 124 vs 118 compute units, same answers for 8 amounts (`node backend/verify/bench.mjs --measure`) |
| Direct sBPF compiler and live machine-code view | Verified on a private local validator: 694 of 694 transactions matched the interpreter, 153 of 153 matched the Rust builds |
| Easel (one program for any picture) | Verified on a private local validator: 152 checks, 0 failures |
| Share vault (pictures that earn) | Verified on a private local validator: 48 of 48 checks, 24 attacks refused |
| AI paints programs and the Piet Index | Work in the browser and through the MCP server; Index badges verified on a private local validator |
| Outside audit | Planned, before real funds |
| Local validator, then mainnet | Next. There is no devnet stage: examples are proven on a private local validator, then deployed to mainnet |
| Mainnet deployment | Not deployed |
| Project token | Does not exist yet |

Nothing in this repository claims a live deployment. When a program is deployed, its address, deploy transaction and verification result will be listed here.

**Last full run (31 December 2026):** 174 of 174 local-validator transactions matched the interpreter, 130 of 130 backend tests with real sBPF builds, 694 of 694 direct-sBPF transactions, 152 easel checks, 48 of 48 share-vault checks, 36 of 36 Daily Paint Pay checks, 16 of 16 wallet checks and 105 of 105 browser checks. Parts of the code are still being published to this repository.

## Getting started

Requires Node.js 24.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
```

Compiling a picture to an sBPF executable also needs the pinned Solana toolchain (Linux or WSL), listed in [`backend/toolchain.env`](backend/toolchain.env):

| Tool | Version |
| --- | --- |
| solana-cli (Agave) | 4.1.2 |
| cargo-build-sbf | 4.1.0 |
| platform-tools | v1.57 |
| Target | sBPF v3 |

```sh
node backend/cli.mjs compile dist/art/piet.png --out out/   # crate, manifest and instruction listing
node backend/cli.mjs compile dist/art/piet.png --out out/ --backend sbpf   # executable straight from the pixels, no Rust
node backend/paint/index.mjs "70/30 split" split.png          # paint a working program from a plain request
npm run backend:verify       # build and run every example on a private local validator (WSL)
npm run backend:settlement   # the fee-split vault on a private local validator (WSL)
node backend/verify/shares-flow.mjs   # the share vault on a private local validator (WSL)
bash backend/easel/local-run.sh       # the easel on a private local validator (WSL)
```

## Repository layout

| Path | Contents |
| --- | --- |
| `backend/compiler/` | PNG decoder, tracer, straight-line lowering, state-machine compiler and Rust emitter |
| `backend/compiler/sbpf/` | The direct sBPF backend: assembler, ELF writer, code generator and a small VM for tests |
| `backend/program/` | The dependency-free calculator program template and loop runtime (Rust) |
| `backend/settlement/` | The fee-split vault program template (Rust) |
| `backend/shares/` | The share vault: program, client and review notes |
| `backend/easel/` | The one-program-for-any-picture machine: program, client and review notes |
| `backend/paypool/`, `backend/rewards/` | The Daily Paint Pay vault program and payout job |
| `backend/paint/` | Paints working programs from plain requests |
| `backend/index/` | The Piet Index scanner and API |
| `backend/mcp/`, `backend/service/` | The MCP server and the HTTP service |
| `backend/wall/` | The public wall: hangs a painting once, runs it, limits floods; the owner can hide paintings |
| `backend/deploy/` | Deploy, verify and operate programs; refuses mainnet without confirmation |
| `backend/verify/` | Local-validator checks and the deploy rehearsal |
| `backend/artifacts/` | Recorded builds and results from the last local run |
| `backend/tests/` | Tests, including randomised comparison with the reference interpreter |
| `dist/piet.js` | Reference Piet interpreter used by the browser studio and the tests |
| `dist/compiler/` | The same compiler front end, running in the browser |
| `tests/fixtures/` | Reference traces and expected outputs for the fee-split examples |

## Security model

- The compiler treats every PNG as hostile input and bounds every resource it uses.
- The build service never holds keys or signs. Users deploy and operate programs with their own wallets.
- Fee splits are permanent by default, and payout addresses that are programs are refused.
- Signing tools refuse mainnet without an explicit confirmation flag and print their plan first.
- Keys belong outside the repository. `.gitignore` excludes keypair files by default.

## Credits

Piet was designed by David Morgan-Mar and named after the painter Piet Mondrian. The language specification lives at [dangermouse.net](https://www.dangermouse.net/esoteric/piet.html).
