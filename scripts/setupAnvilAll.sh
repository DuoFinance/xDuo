#!/usr/bin/env bash
# Full fresh-anvil fixture: core stack + DUO launch + staking.
#
# For staking-only, use `pnpm anvil:setup:staking2` after DUO/DUOGAS exist.
#
#  1. ensure anvil + WGAS on anvil
#  2. scripts/deploy.ts            (canonical Factory/Router + DuoLaunch stack)
#  3. scripts/setupAnvilDuoLaunch.ts (create DUO, buy 99%, graduate, burn LP)
#  4. scripts/deployStaking.ts     (staking for DUOGAS/DUO, owner = anvil #0)
#
# The UI/app is not started. Re-running against a dirty anvil will be refused
# by deploy.ts (it protects the existing launch stack); restart anvil first.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p /tmp/opencode

# Load the repo .env (same values Hardhat would read) so RPC_URL matches.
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
  if ! command -v anvil >/dev/null 2>&1; then
    echo "anvil not found. Install Foundry first." >&2
    exit 1
  fi
  echo "Anvil not running; starting a fresh anvil on $RPC_URL (chain-id 1337)..."
  nohup anvil --chain-id 1337 --port 8545 --silent \
    > /tmp/opencode/anvil-setup-all.log 2>&1 &
  for _ in $(seq 1 40); do
    rpc_up && break
    sleep 0.25
  done
fi

if ! rpc_up; then
  echo "Anvil is not reachable at $RPC_URL." >&2
  echo "Start a NeoX fork yourself (scripts/liveTest/anvil.sh) or a fresh anvil, then re-run." >&2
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

# Start from a clean deployment record so stale deterministic addresses from a
# previous anvil run cannot collide with the new deployment sequence.
if [[ -f deployed.anvil.json ]]; then
  BACKUP="/tmp/opencode/deployed.anvil.json.bak.$(date +%s)"
  mv deployed.anvil.json "$BACKUP"
  echo "Backed up deployed.anvil.json -> $BACKUP"
fi

WGAS_LOG="$(mktemp)"
echo
echo "── 0. ensure WGAS ─────────────────────────────────────────────"
npx hardhat run scripts/setupAnvilWgas.ts --network anvil | tee "$WGAS_LOG"
WGAS="$(grep '^WGAS_ADDRESS=' "$WGAS_LOG" | tail -1 | cut -d= -f2 || true)"
rm -f "$WGAS_LOG"
if [[ ! "$WGAS" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "Failed to resolve WGAS address." >&2
  exit 1
fi
export ANVIL_WGAS_ADDRESS="$WGAS"

echo
echo "── 1. deploy.ts (Factory/Router/DuoLaunch/DuoLaunchFactory) ───"
npx hardhat run scripts/deploy.ts --network anvil

DUO_LOG="$(mktemp)"
echo
echo "── 2. create DUO via DuoLaunch (99%, 1000 GAS) ────────────────"
npx hardhat run scripts/setupAnvilDuoLaunch.ts --network anvil | tee "$DUO_LOG"
OWNER="$(grep '^OWNER=' "$DUO_LOG" | tail -1 | cut -d= -f2 || true)"
rm -f "$DUO_LOG"
if [[ ! "$OWNER" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
  echo "Failed to resolve the buyer/owner address." >&2
  exit 1
fi
export ANVIL_STAKING_OWNER="$OWNER"

echo
echo "── 3. deployStaking.ts (DUOGAS / DUO, full fixture) ───────────"
ANVIL_INIT_REWARDS=false \
  npx hardhat run scripts/deployStaking.ts --network anvil

echo
echo "── test environment ready ─────────────────────────────────────"
node - <<'NODE'
const d = require('./deployed.anvil.json');
const owner = process.env.ANVIL_STAKING_OWNER || '';
const keys = ['FACTORY','ROUTER','BONDING','DUOLAUNCH_FACTORY','DUOLAUNCH_ROUTER','WGAS','DUO','DUOGAS','STAKING'];
for (const key of keys) {
  if (d[key]) console.log(`${key}=${d[key]}`);
}
console.log(`OWNER=${owner}`);
console.log('');
console.log('manageStaking2 reads these from deployed.anvil.json (no env needed):');
console.log(`  STAKING=${d.STAKING || ''}`);
console.log(`  DUO=${d.DUO || ''}`);
console.log(`  DUOGAS=${d.DUOGAS || ''}`);
console.log('');
console.log('Next:');
console.log('  ./scripts/manageStaking2.sh status');
console.log('  ./scripts/manageStaking2.sh start --amount 1000000 --blocks 2592000');
NODE
