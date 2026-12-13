#!/usr/bin/env bash
# Deploy DuoSwapStaking only.
#
# This script intentionally does NOT deploy the core stack, DUO, or the
# DUO/GAS pair. Those must already exist:
#   - core:     pnpm anvil:setup / pnpm anvil:deploy
#   - DUO pair: pnpm anvil:setup:duo
#
# DUO / LP source (first match):
#   ANVIL_DUO / ANVIL_LP_TOKEN (or ANVIL_DUOGAS)
#   DUO / LP_TOKEN / DUOGAS env
#   deployed.anvil.json DUO / DUOGAS
#
# For the full fresh-anvil fixture (core + DUO + staking) use:
#   pnpm anvil:setup:all
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p /tmp/opencode

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

RPC_URL="${ANVIL_RPC_URL:-http://127.0.0.1:8545}"
CHAIN_ID_EXPECTED="0x539" # 1337

rpc_up() {
  curl -s -m 2 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    "$RPC_URL" >/dev/null 2>&1
}

if ! rpc_up; then
  echo "Anvil is not reachable at $RPC_URL." >&2
  echo "Start it first, e.g. pnpm anvil:setup:all (fresh fixture) or scripts/liveTest/anvil.sh." >&2
  exit 1
fi

CHAIN_ID_ACTUAL="$(
  curl -s -m 2 -X POST -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
    "$RPC_URL" | sed -E 's/.*"result":"(0x[0-9a-fA-F]+)".*/\1/'
)"
if [[ "$CHAIN_ID_ACTUAL" != "$CHAIN_ID_EXPECTED" ]]; then
  echo "Anvil chain id is $CHAIN_ID_ACTUAL, expected $CHAIN_ID_EXPECTED (1337)." >&2
  exit 1
fi

# Resolve DUO / LP from env first, then the anvil launch record.
RESOLVED="$(node - <<'NODE'
const fs = require('fs');
let record = {};
try { record = JSON.parse(fs.readFileSync('deployed.anvil.json', 'utf8')); } catch {}
const pick = (...values) => values.find((v) => typeof v === 'string' && v.trim() !== '')?.trim() ?? '';
const duo = pick(process.env.ANVIL_DUO, process.env.DUO, record.DUO);
const lp = pick(process.env.ANVIL_LP_TOKEN, process.env.ANVIL_DUOGAS, process.env.LP_TOKEN, process.env.DUOGAS, record.DUOGAS);
console.log(`DUO=${duo}`);
console.log(`DUOGAS=${lp}`);
NODE
)"
DUO="$(printf '%s\n' "$RESOLVED" | sed -n 's/^DUO=//p')"
DUOGAS="$(printf '%s\n' "$RESOLVED" | sed -n 's/^DUOGAS=//p')"

if [[ ! "$DUO" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "Missing DUO address. Run 'pnpm anvil:setup:duo' first or set ANVIL_DUO." >&2
  exit 1
fi
if [[ ! "$DUOGAS" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "Missing DUO/GAS pair address. Run 'pnpm anvil:setup:duo' first or set ANVIL_LP_TOKEN." >&2
  exit 1
fi

code_of() {
  curl -s -m 3 -X POST -H 'Content-Type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"method\":\"eth_getCode\",\"params\":[\"$1\",\"latest\"],\"id\":1}" \
    "$RPC_URL" | sed -E 's/.*"result":"([^"]*)".*/\1/'
}

for pair in "DUO:$DUO" "DUOGAS:$DUOGAS"; do
  label="${pair%%:*}"
  address="${pair#*:}"
  code="$(code_of "$address")"
  if [[ -z "$code" || "$code" == "0x" ]]; then
    echo "$label has no code at $address on anvil. Run 'pnpm anvil:setup:duo' first." >&2
    exit 1
  fi
done

export ANVIL_DUO="$DUO"
export ANVIL_LP_TOKEN="$DUOGAS"

echo
echo "── deployStaking.ts (DUOGAS / DUO, staking only) ──────────────"
echo "  DUO:    $DUO"
echo "  DUOGAS: $DUOGAS"
ANVIL_INIT_REWARDS=false \
  npx hardhat run scripts/deployStaking.ts --network anvil

echo
echo "── staking deployed ──────────────────────────────────────────"
node - <<'NODE'
const d = require('./deployed.anvil.json');
console.log(`STAKING=${d.STAKING || ''}`);
console.log(`DUO=${d.DUO || ''}`);
console.log(`DUOGAS=${d.DUOGAS || ''}`);
console.log('');
console.log('Next:');
console.log('  ./scripts/manageStaking2.sh status');
console.log('  ./scripts/manageStaking2.sh start --amount 1000000 --blocks 2592000');
NODE
