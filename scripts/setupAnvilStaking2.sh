#!/usr/bin/env bash
# Deploy DuoSwapStaking only (anvil / testnet / mainnet).
#
# The core stack, DUO, and the DUO/GAS pair must already exist. DUO + LP are
# read from .env by scripts/deployStaking.ts; missing/invalid values abort.
# The LP must be the DUO/WGAS pair registered by DUOLAUNCH_FACTORY.
#
# npm entrypoints:
#   npm run anvil:deploy:staking
#   npm run testnet:deploy:staking
#   npm run mainnet:deploy:staking
#
# Direct:
#   NETWORK=anvil bash scripts/setupAnvilStaking2.sh
#   NETWORK=neoxTestnet bash scripts/setupAnvilStaking2.sh
#   NETWORK=neoxMainnet bash scripts/setupAnvilStaking2.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# The npm script's NETWORK must win over a NETWORK value in .env.
NETWORK_OVERRIDE="${NETWORK:-}"
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi
NETWORK="${NETWORK_OVERRIDE:-${NETWORK:-anvil}}"

case "$NETWORK" in
  anvil)
    RPC_URL="${ANVIL_RPC_URL:-http://127.0.0.1:8545}"
    ANTI_MEV_RPC_URL="${ANVIL_ANTI_MEV_RPC_URL:-}"
    CHAIN_ID="${ANVIL_CHAIN_ID:-1337}"
    ;;
  neoxTestnet)
    RPC_URL="${NEOX_TESTNET_RPC_URL:-${NEOX_RPC_URL:-}}"
    ANTI_MEV_RPC_URL="${NEOX_TESTNET_ANTI_MEV_RPC_URL:-${NEOX_ANTI_MEV_RPC_URL:-}}"
    CHAIN_ID="${NEOX_TESTNET_CHAIN_ID:-${NEOX_CHAIN_ID:-}}"
    ;;
  neoxMainnet)
    RPC_URL="${NEOX_MAINNET_RPC_URL:-${NEOX_RPC_URL:-}}"
    ANTI_MEV_RPC_URL="${NEOX_MAINNET_ANTI_MEV_RPC_URL:-${NEOX_ANTI_MEV_RPC_URL:-}}"
    CHAIN_ID="${NEOX_MAINNET_CHAIN_ID:-${NEOX_CHAIN_ID:-}}"
    ;;
  *)
    echo "Unsupported NETWORK: $NETWORK (expected anvil | neoxTestnet | neoxMainnet)." >&2
    exit 1
    ;;
esac

# Match deployStaking.ts / config/chains: prefer the anti-MEV RPC when set.
if [[ -n "$ANTI_MEV_RPC_URL" ]]; then
  RPC_URL="$ANTI_MEV_RPC_URL"
fi

if [[ -z "$RPC_URL" ]]; then
  echo "Missing RPC URL for $NETWORK. Check .env." >&2
  exit 1
fi
if [[ -z "$CHAIN_ID" ]]; then
  echo "Missing chain id for $NETWORK. Check .env." >&2
  exit 1
fi

rpc_up() {
  curl -s -m 3 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    "$RPC_URL" >/dev/null 2>&1
}

if ! rpc_up; then
  echo "RPC is not reachable at $RPC_URL for $NETWORK." >&2
  exit 1
fi

CHAIN_ID_EXPECTED="0x$(printf '%x' "$((CHAIN_ID))")"
CHAIN_ID_ACTUAL="$(
  curl -s -m 3 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    "$RPC_URL" | sed -E 's/.*"result":"(0x[0-9a-fA-F]+)".*/\1/'
)"
if [[ -z "$CHAIN_ID_ACTUAL" ]]; then
  echo "Could not read chain id from $RPC_URL." >&2
  exit 1
fi
if [[ "${CHAIN_ID_ACTUAL,,}" != "${CHAIN_ID_EXPECTED,,}" ]]; then
  echo "RPC chain id is $CHAIN_ID_ACTUAL, expected $CHAIN_ID_EXPECTED for $NETWORK." >&2
  exit 1
fi

echo
echo "── deployStaking.ts ($NETWORK) ──────────────────────────────"
npx hardhat run scripts/deployStaking.ts --network "$NETWORK"

echo
echo "── staking deployed on $NETWORK ─────────────────────────────"
NETWORK="$NETWORK" node - <<'NODE'
const files = {
  anvil: 'deployed.anvil.json',
  neoxTestnet: 'deployed.testnet.json',
  neoxMainnet: 'deployed.mainnet.json',
};
const prefixes = {
  anvil: 'anvil',
  neoxTestnet: 'testnet',
  neoxMainnet: 'mainnet',
};
const network = process.env.NETWORK;
const file = files[network];
const prefix = prefixes[network];
let record = {};
try {
  record = JSON.parse(require('fs').readFileSync(file, 'utf8'));
} catch {}
console.log(`STAKING=${record.STAKING || ''}`);
console.log('');
console.log('Next:');
console.log(`  npm run ${prefix}:manage:staking2 -- status`);
console.log(`  npm run ${prefix}:manage:staking2 -- start --amount 1000000 --blocks 2592000`);
NODE
