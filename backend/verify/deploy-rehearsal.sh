#!/usr/bin/env bash
# Rehearses the full deploy/verify/operate path with `solana program deploy`
# against a private local validator. Throwaway keys live in a temp dir that is
# deleted at the end. Records land in backend/deployments/local/.
#   bash backend/verify/deploy-rehearsal.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
T="$(mktemp -d /tmp/piet-rehearsal.XXXXXX)"
URL=http://127.0.0.1:18899
solana-test-validator --ledger "$T/ledger" --reset --quiet --bind-address 127.0.0.1 --rpc-port 18899 \
  --faucet-port 19900 --gossip-port 18000 --dynamic-port-range 18100-18400 >/dev/null 2>&1 &
VPID=$!
trap 'status=$?; kill $VPID 2>/dev/null; wait $VPID 2>/dev/null || true; rm -rf "$T"; exit $status' EXIT
for i in $(seq 1 120); do solana cluster-version --url $URL >/dev/null 2>&1 && break; sleep 0.5; done
rm -rf backend/deployments/local
for k in deployer calc settle creator community; do solana-keygen new --no-bip39-passphrase --silent -o "$T/$k.json" >/dev/null; done
solana airdrop 20 "$(solana-keygen pubkey $T/deployer.json)" --url $URL >/dev/null
CREATOR=$(solana-keygen pubkey $T/creator.json); COMMUNITY=$(solana-keygen pubkey $T/community.json)
D="node backend/deploy/piet-deploy.mjs"

echo "== deploy calculator (logo)"
$D deploy --url $URL --keypair $T/deployer.json --png dist/art/piet.png --program-keypair $T/calc.json --name calculator-original
CALC=$(solana-keygen pubkey $T/calc.json)
echo "== verify: same PNG -> match, edited PNG -> mismatch, unknown address -> unavailable"
$D verify --url $URL --program $CALC --png dist/art/piet.png | grep '"status"'
$D verify --url $URL --program $CALC --png tests/fixtures/piet-edited.png | grep '"status"' || true
$D verify --url $URL --program $COMMUNITY --png dist/art/piet.png | grep -E '"status"|reason' || true

echo "== deploy settlement (logo, community then creator)"
$D deploy --url $URL --keypair $T/deployer.json --png dist/art/piet.png --recipients $COMMUNITY,$CREATOR --program-keypair $T/settle.json --name settlement-original
SETTLE=$(solana-keygen pubkey $T/settle.json)
echo "== verify settlement with the wrong recipients -> mismatch"
$D verify --url $URL --program $SETTLE --png dist/art/piet.png --recipients $CREATOR,$COMMUNITY | grep '"status"' || true

echo "== recipients exist; create vault; deposit 1.000000101 SOL; distribute"
solana transfer --allow-unfunded-recipient --keypair $T/deployer.json --url $URL $CREATOR 0.01 >/dev/null
solana transfer --allow-unfunded-recipient --keypair $T/deployer.json --url $URL $COMMUNITY 0.01 >/dev/null
VAULT=$($D create-vault --url $URL --keypair $T/deployer.json --program $SETTLE | sed -n 's/^Vault \([1-9A-HJ-NP-Za-km-z]*\): created.*/\1/p')
echo "vault $VAULT"
solana transfer --keypair $T/deployer.json --url $URL $VAULT 1.000000101 >/dev/null
$D distribute --url $URL --keypair $T/deployer.json --program $SETTLE --vault $VAULT --recipients $COMMUNITY,$CREATOR | grep -A4 balanceChanges
echo "creator   $(solana balance $CREATOR --url $URL --lamports)"
echo "community $(solana balance $COMMUNITY --url $URL --lamports)"
echo "vault     $(solana balance $VAULT --url $URL --lamports)"
echo "== mainnet guard: the tool must refuse without --confirm-mainnet (fake mainnet RPC, nothing sent)"
node --test backend/tests/mainnet-guard.test.mjs 2>&1 | grep -E "^(ok|not ok|# pass|# fail)"
echo "Rehearsal complete. Local validator only; nothing was deployed to any network."
