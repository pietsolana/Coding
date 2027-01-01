#!/usr/bin/env bash
# Builds the easel with the pinned toolchain, starts a PRIVATE throwaway
# solana-test-validator, deploys the easel to it with `solana program deploy`
# (keys generated for this run, in a temp dir, deleted afterwards), and runs
# verify-local.mjs. Linux or WSL only. Never touches a public network.
#   bash backend/easel/local-run.sh
# Ports: EASEL_RPC_PORT (default 18899), EASEL_FAUCET_PORT (19900),
#        EASEL_GOSSIP_PORT (18000), EASEL_DYN_PORTS (18100-18400).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
RPC_PORT="${EASEL_RPC_PORT:-18899}"; FAUCET="${EASEL_FAUCET_PORT:-19900}"; GOSSIP="${EASEL_GOSSIP_PORT:-18000}"; DYN="${EASEL_DYN_PORTS:-18100-18400}"
URL="http://127.0.0.1:$RPC_PORT"
T="$(mktemp -d /tmp/piet-easel.XXXXXX)"
cleanup() { [ -n "${VPID:-}" ] && kill "$VPID" 2>/dev/null; wait 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT

echo "== Build (pinned toolchain)"
bash "$here/../scripts/build-sbf.sh" "$here" "$T/out"
mkdir -p "$here/artifacts"
cp "$T/out/piet_program.so" "$here/artifacts/piet_easel.so"
grep -v generatedRsSha256 "$T/out/build-info.json" > "$here/artifacts/build-info.json"

echo "== Private validator on $URL"
solana-test-validator --ledger "$T/ledger" --reset --quiet --bind-address 127.0.0.1 --rpc-port "$RPC_PORT" \
  --faucet-port "$FAUCET" --gossip-port "$GOSSIP" --dynamic-port-range "$DYN" > "$T/validator.log" 2>&1 &
VPID=$!
for i in $(seq 90); do curl -s -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "$URL" | grep -q ok && break; sleep 1; done

echo "== Deploy"
solana-keygen new --no-bip39-passphrase --silent -o "$T/payer.json" >/dev/null
solana-keygen new --no-bip39-passphrase --silent -o "$T/program.json" >/dev/null
solana airdrop 100 "$(solana-keygen pubkey "$T/payer.json")" --url "$URL" >/dev/null
solana program deploy --url "$URL" --keypair "$T/payer.json" --program-id "$T/program.json" "$here/artifacts/piet_easel.so" | tee "$T/deploy.txt"
PROGRAM="$(solana-keygen pubkey "$T/program.json")"
solana program show "$PROGRAM" --url "$URL" | tee "$here/artifacts/program-show.txt"
solana program dump "$PROGRAM" "$T/dumped.so" --url "$URL" >/dev/null
echo "deployed bytes sha256 $(sha256sum "$T/dumped.so" | cut -d' ' -f1) (build $(sha256sum "$here/artifacts/piet_easel.so" | cut -d' ' -f1))" | tee -a "$here/artifacts/program-show.txt"

echo "== Verify"
node "$here/verify-local.mjs" --rpc "$URL" --program "$PROGRAM"
