# Piet MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI assistants and agents inspect, run, compile and verify Piet pictures.

- **Transport:** stdio, newline-delimited JSON-RPC 2.0.
- **Dependencies:** none added. It uses Node.js 24 and code already in this repository (the reference interpreter `dist/piet.js`, the compiler, and the vendored `pngjs` the compiler already uses).
- **Status:** available for local use. It reads; it does not deploy anything.

## Read-only guarantee

- No tool signs anything, sends a transaction or requests an airdrop. The RPC client (`rpc.mjs`) allows only read methods (`getAccountInfo`, `getGenesisHash`, `getTransaction`, `getSlot`, ...) and refuses everything else before a request is made.
- No tool reads key files. A `png` path must end in `.png`, be at most 1 MiB and start with the PNG signature. Anything else is refused.
- No tool asks for a seed phrase, private key or wallet.
- `is_new` reads the Daily Paint Pay records. It never submits or stores anything.
- `backend/tests/mcp.test.mjs` runs every tool against a fake RPC. The test fails if any tool calls `sendTransaction`, `requestAirdrop` or `simulateTransaction`.

## Setup

Claude Code, from the repository root:

```sh
claude mcp add piet -- node backend/mcp/server.mjs
```

Other MCP clients (Claude Desktop, Cursor, VS Code and others) use a JSON config. Give the absolute path to this repository:

```json
{
  "mcpServers": {
    "piet": {
      "command": "node",
      "args": ["/absolute/path/to/Piet/backend/mcp/server.mjs"],
      "env": {"PIET_REWARDS_CONFIG": "/optional/path/to/rewards.json"}
    }
  }
}
```

Run it by hand with `npm run mcp`. It writes protocol messages to stdout and a single "ready" line to stderr.

Supported protocol versions are `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. If the client asks for one of these, the server uses it. Otherwise it answers with `2025-06-18`. Methods: `initialize`, `ping`, `tools/list`, `tools/call`, `prompts/list`, `prompts/get`, `resources/list` and `resources/read`.

## Tools

Every `png` argument takes base64 PNG bytes (a `data:image/png;base64,` prefix is fine) or a path to a `.png` file. Relative paths are resolved from the server's working directory.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `inspect_png` | `png` | Size, codel size (1 pixel = 1 codel, with a warning if the art looks scaled up), colour blocks (count and largest), colour counts, palette check with the first off-palette pixels, and whether the compiler accepts it. |
| `run_png` | `png`, `input?` (number or string), `maxSteps?` (1-10000) | Runs `dist/piet.js`, the same interpreter the studio uses. Returns text output, each written number in order, step count, the actions taken, and any stop reason. The logo with `100` gives `20`, `80`. |
| `compile_png` | `png`, `recipients?`, `amount?`, `build?` | Manifest, readable instruction listing, generated Rust, program key, and the evaluation for `amount`. A compile error gives its code and codel position (`isError: true`). `build: true` builds the sBPF executable with the pinned toolchain (Linux, or WSL on Windows). If the toolchain is missing, the result says `unavailable`. `recipients` compiles a settlement program instead. Nothing is deployed. |
| `is_new` | `png` | The program key (the calculation, not colours or pixel positions). It also says whether the key has been submitted to Daily Paint Pay before: `true`, `false`, or `"unknown"` if there is no rewards data folder (set `PIET_REWARDS_CONFIG`, see `backend/rewards/config.mjs`). |
| `verify_program` | `address`, `rpc`, `png?`, `recipients?` | Reads the program account. Returns the loader, the upgrade authority or `permanent: true`, the size, and the SHA-256 (raw and with trailing zero padding removed). With `png`, it builds the picture with the pinned toolchain and reports `match` or `mismatch` (the logic in `backend/deploy/piet-deploy.mjs verify`). `rpc` is an http(s) URL or `mainnet-beta`, `devnet`, `testnet` or `localnet`. |
| `explain_error` | `log` (text or error JSON), or `signature` + `rpc` | Maps custom error codes to fault names for the calculator, settlement and Daily Paint Pay vault programs. The codes overlap, so it lists every program a code could belong to. It also recognises common Solana errors (blockhash, funds, compute budget, signatures, ...). With a signature, it fetches the transaction with `getTransaction`. |
| `paint_program` | `spec` (sentence or `{kind, ...}`), `recipients?`, `start?` | Paints a Piet PNG from a plain request (splits of 2-8 shares, text, countdowns, sums with `x` as the input) and proves it: the reference interpreter must print the expected output on every proof input, and the compiler must compile the PNG and agree. Returns the PNG as base64 and the proof. With `recipients`, a split is compiled as a settlement program. Shared painter: `dist/paintcore.js`. |
| `explain_failure` | `png`, `input?`, `log?` or `signature` + `rpc`, `recipients?` | Replays the picture with the on-chain rules (128-bit checked values, 64-value stack, u64 outputs, shares that add up) and names the colour block behind the failure: colour, size, position, step and what to repaint. Reads the amount from the transaction when it can. Transaction-only faults (wrong accounts, empty vault) are reported as such. |

Fault names are read from `backend/program/src/lib.rs`, `backend/settlement/src/lib.rs` and `backend/rewards/paypool.mjs`, so they stay in step with the programs.

## Prompts

- `explain_picture` (`png`, `input?`): inspect, run and compile a picture, then explain it in plain English.
- `check_deployment` (`address`, `rpc`, `png?`): check who can change a program and whether it matches its picture.
- `write_program` (`request`, `recipients?`): paint, prove and explain a program.
- `verify_deployment` (`address`, `rpc`, `png`, `recipients?`): match, authority, rule and a one-line verdict.
- `review_program` (`png`): outputs, rounding, edge amounts and every guilty block.

## Resources

`piet://guide/language`, `piet://guide/solana`, `piet://prompts/agents` (ready-to-paste prompts for Claude, ChatGPT and other MCP clients) and `piet://examples/logo` (PNG).

## Tests

```sh
node --test backend/tests/mcp.test.mjs
```

The test starts the server as a child process. It performs the handshake and lists the tools. It then calls each tool on `dist/art/piet.png` and `tests/fixtures/piet-edited.png` and checks the error cases. A fake RPC confirms that only read methods are used. sBPF builds are not run in this test.
