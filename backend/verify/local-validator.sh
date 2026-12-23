#!/usr/bin/env bash
# Runs a private, throwaway solana-test-validator for local wallet and browser
# tests (RPC http://127.0.0.1:18899, faucet 19900). Stops on Ctrl-C.
#   bash backend/verify/local-validator.sh
set -euo pipefail
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
T="$(mktemp -d /tmp/piet-validator.XXXXXX)"
trap 'rm -rf "$T"' EXIT
exec solana-test-validator --ledger "$T/ledger" --reset --quiet --bind-address 127.0.0.1 --rpc-port 18899 \
  --faucet-port 19900 --gossip-port 18000 --dynamic-port-range 18100-18400
