<p align="center">
  <img src=".github/assets/hero.webp" alt="Piet: a letter P built from coloured voxels" width="420">
</p>

<h1 align="center">Piet</h1>

<p align="center"><strong>Pictures that run.</strong><br>
Paint a program in pixels, run it in the browser, and compile the exact same picture into a Solana program anyone can verify.</p>

---

## What it is

[Piet](https://www.dangermouse.net/esoteric/piet.html) is a programming language in which the source code is a picture. Blocks of colour hold values; the change in hue and lightness from one block to the next is the instruction. A pointer travels across the image, turning at edges, and the program is whatever path it takes.

This project makes that practical:

- **A studio** for painting, stepping through and running Piet programs in the browser, with PNG import and export.
- **A compiler** that reads the actual pixels of a PNG and emits a Solana (sBPF) program with the same behaviour.
- **On-chain programs** compiled from pictures: pure calculators, and fee splitters that pay out to recipients fixed in the executable.
- **Verification**: rebuild any deployed program from its PNG with a pinned toolchain and compare it byte for byte.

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

## How the compiler works

```mermaid
flowchart LR
    A[PNG] --> B[Decode<br/>20-colour palette]
    B --> C[Trace<br/>blocks, edges, turns]
    C --> D[Lower<br/>straight-line SSA,<br/>checked i128]
    D --> E[Emit<br/>Rust]
    E --> F[cargo-build-sbf<br/>pinned toolchain]
    F --> G[sBPF v3<br/>executable]
```

| Stage | What it guarantees |
| --- | --- |
| **Decode** (`png.mjs`) | The PNG is untrusted input. Size, dimensions and bit depth are checked before any pixels are allocated. Colour-managed, animated and off-palette images are rejected. |
| **Trace** (`trace.mjs`) | Follows the Piet specification for block selection, codel choosers, white slides and blocked exits. It is checked against the browser interpreter on thousands of random programs. |
| **Lower** (`lower.mjs`) | Resolves the stack at compile time into straight-line SSA. Arithmetic is i128 with overflow checks, and division is floor division. This fast path handles pictures whose path never depends on data. |
| **Machine** (`machine.mjs`) | For everything else (loops, Pointer, Switch, Roll, several reads), lists every reachable block-direction-chooser state and compiles them into a Rust `loop { match state }` over a fixed 64-value stack (`program/src/vm.rs`). It follows the browser's rules, including which instructions are skipped and the 10,000-step limit. It is checked against the browser interpreter on thousands of random looping programs. |
| **Emit** (`emit.mjs`) | Writes `generated.rs`, which contains only value ids, integer literals and calls to fixed helpers, into a dependency-free program template. |

The program identity is a pure function of the pixels. File names, timestamps and the input amount have no effect, and two lossless encodings of the same pixels compile to the same executable.

**Supported today (developer preview, local validator only, not deployed):** all 17 Piet operations: push, pop, add, subtract, multiply, divide, modulo, not, greater, pointer, switch, duplicate, roll, read number, read character, write number and write character. Loops are supported. Pictures that were already supported compile to the same executables as before.
**On-chain rules for looping pictures:** up to 16 u64 input words, read in order by Read number and Read character (one word is one character code); at most 10,000 steps; at most 64 stack values; numbers are checked i128; up to 32 numbers are returned. Characters are checked but not returned. A full 10,000-step run costs about 554,000 compute units (about 55 per step), so long loops need a higher compute-unit limit in the transaction.
**Rejected with a diagnostic:** pictures that can never finish, never write a number, have more than 2,048 reachable states, or start on black. A settlement also needs a number of outputs the compiler can prove is fixed (see `backend/README.md`).

## Programs

**Calculator.** Takes 8 bytes of instruction data (a u64 amount) and returns one u64 per printed number. It is 720 bytes and uses 124 compute units.

**Settlement.** Fees accumulate in a program-owned vault. Anyone can trigger *distribute*, which runs the compiled rule on the vault balance and pays recipients whose addresses are compiled into the executable. It refuses to move funds unless the outputs add up to exactly the amount available. No key, including the deployer's, can redirect the money.

## Status

| Component | State |
| --- | --- |
| Browser studio and interpreter | Works |
| Compiler (PNG → Rust → sBPF) | Works, with reproducible builds |
| Calculator and settlement programs | Verified on a local validator |
| Deploy and verify from a user's wallet | Verified on a local validator |
| Mainnet deployment | Not yet deployed |

Nothing in this repository claims a live deployment. When a program is deployed, its address, deploy transaction and verification result will be listed here.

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

## Repository layout

| Path | Contents |
| --- | --- |
| `backend/compiler/` | PNG decoder, tracer, lowering and Rust emitter |
| `backend/program/` | The dependency-free calculator program template (Rust) |
| `backend/tests/` | Compiler tests, including randomised comparison with the reference interpreter |
| `dist/piet.js` | Reference Piet interpreter used by the browser studio and the tests |
| `tests/fixtures/` | Reference traces and expected outputs for the fee-split examples |

## Security model

- The compiler treats every PNG as hostile input and bounds every resource it uses.
- The build service never holds keys or signs. Users deploy and operate programs with their own wallets.
- Signing tools refuse to touch mainnet without an explicit confirmation flag and print their plan first.
- Keys belong outside the repository. `.gitignore` excludes keypair files by default.

## Credits

Piet was designed by David Morgan-Mar and named after the painter Piet Mondrian. The language specification lives at [dangermouse.net](https://www.dangermouse.net/esoteric/piet.html).
