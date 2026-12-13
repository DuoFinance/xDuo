#!/usr/bin/env bash
# Thin CLI wrapper around scripts/manageStaking2.ts.
#
# Hardhat's `run` task rejects unknown flags, so this script turns friendly
# flags into the env vars the TypeScript tool reads.
#
# Usage (the -- forwards flags through npm):
#   npm run anvil:manage:staking -- status
#   npm run anvil:manage:staking -- verify
#   npm run anvil:manage:staking -- approve --amount 1000000
#   npm run anvil:manage:staking -- start   --amount 1000000 --days 90 --block-time 1
#   npm run anvil:manage:staking -- add     --amount 1000000 --blocks 2592000
#   npm run anvil:manage:staking -- recover --max --to 0x...
#   npm run anvil:manage:staking -- create-pool --duo 0x... --lp 0x... --owner 0x...
#
# Testnet/mainnet use the matching prefix:
#   npm run testnet:manage:staking -- status
#   npm run mainnet:manage:staking -- status
#
# Direct:
#   scripts/manageStaking2.sh status [--network anvil]
#   scripts/manageStaking2.sh start --amount 1000000 --blocks 2592000
#
# It sources .env automatically (Hardhat also loads .env for the script).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

NETWORK_OVERRIDE="${NETWORK:-}"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

# An explicit NETWORK from the invoking shell (e.g. npm script) wins over .env.
NETWORK="${NETWORK_OVERRIDE:-${NETWORK:-anvil}}"

usage() {
  cat <<'EOF'
Usage: scripts/manageStaking2.sh <action> [options]
       npm run <anvil|testnet|mainnet>:manage:staking -- <action> [options]

Actions:
  status        read-only snapshot + warnings (default)
  verify        strict owner / token / LP / accounting checks
  create-pool   factory.createPool(lp, DUO, treasury)
  approve       approve DUO for the staking contract
  start         first quarter: fundAndStartRewards(amount, blocks)
  add           later quarters: addRewards(amount, blocks)
  recover       after rewardEndBlock: recoverEndedRewards(to, max)

Options:
  --network <name>            anvil | neoxTestnet | neoxMainnet (default: $NETWORK or anvil)
  --staking <addr>            new staking contract (STAKING2)
  --duo <addr>                DUO reward token (DUO2)
  --lp <addr>                 staked LP (LP_TOKEN2); derived from launch pair if omitted
  --owner <addr>              expected staking owner (STAKING_OWNER2)
  --factory <addr>            DuoSwapStakingFactory (STAKING_FACTORY)
  --duolaunch-factory <addr>  used to derive the launch pair
  --wgas <addr>               paired token (WGAS)
  --amount <duo>              human-readable DUO amount (or base units with --raw)
  --raw                       treat --amount as base units
  --blocks <n>                reward length in blocks
  --days <n>                  reward length in days (needs --block-time)
  --block-time <seconds>      seconds per block
  --max                       approve: unlimited allowance; recover: recoverable surplus
  --to <addr>                 recover recipient
  --encode                    print safe/multisig calldata, do not send
  --dry-run                   validate and print, do not send
  -h, --help                  show this help

Examples (npm):
  npm run anvil:manage:staking -- status
  npm run anvil:manage:staking -- start --amount 1000000 --blocks 2592000
  npm run anvil:manage:staking -- add --amount 1000000 --blocks 2592000
  npm run anvil:manage:staking -- recover --max --to 0x...
  npm run testnet:manage:staking -- status

Examples (direct):
  ./scripts/manageStaking2.sh status --network neoxTestnet
  ./scripts/manageStaking2.sh start --amount 1000000 --days 90 --block-time 1
  ./scripts/manageStaking2.sh add --amount 1000000 --blocks 2592000
  ./scripts/manageStaking2.sh recover --max --to 0x...
  ./scripts/manageStaking2.sh add --amount 1000000 --blocks 2592000 --encode
EOF
}

ACTION_ARG=""
if [[ $# -gt 0 && "${1}" != --* ]]; then
  ACTION_ARG="$1"
  shift
fi
ACTION="${ACTION_ARG:-${STAKING_ACTION:-status}}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --network)
      NETWORK="${2:?missing value for --network}"
      shift 2
      ;;
    --network=*)
      NETWORK="${1#*=}"
      shift
      ;;
    --staking)
      STAKING2="${2:?missing value for --staking}"
      shift 2
      ;;
    --duo)
      DUO2="${2:?missing value for --duo}"
      shift 2
      ;;
    --lp)
      LP_TOKEN2="${2:?missing value for --lp}"
      shift 2
      ;;
    --owner)
      STAKING_OWNER2="${2:?missing value for --owner}"
      shift 2
      ;;
    --factory)
      STAKING_FACTORY="${2:?missing value for --factory}"
      shift 2
      ;;
    --duolaunch-factory)
      DUOLAUNCH_FACTORY="${2:?missing value for --duolaunch-factory}"
      shift 2
      ;;
    --wgas)
      WGAS="${2:?missing value for --wgas}"
      shift 2
      ;;
    --amount)
      STAKING_REWARD_AMOUNT="${2:?missing value for --amount}"
      shift 2
      ;;
    --raw)
      STAKING_REWARD_AMOUNT_RAW=1
      shift
      ;;
    --blocks)
      STAKING_REWARD_BLOCKS="${2:?missing value for --blocks}"
      shift 2
      ;;
    --days)
      STAKING_REWARD_DAYS="${2:?missing value for --days}"
      shift 2
      ;;
    --block-time)
      BLOCK_TIME_SECONDS="${2:?missing value for --block-time}"
      shift 2
      ;;
    --to)
      STAKING_RECOVER_TO="${2:?missing value for --to}"
      shift 2
      ;;
    --max)
      if [[ "$ACTION" == "recover" ]]; then
        STAKING_RECOVER_MAX=1
      else
        STAKING_APPROVE_MAX=1
      fi
      shift
      ;;
    --encode)
      STAKING_ENCODE=1
      shift
      ;;
    --dry-run)
      STAKING_DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Only export an action when the user supplied one (or .env set the
# unprefixed key); otherwise let manageStaking2.ts resolve the network-scoped
# ANVIL_STAKING_ACTION / DUO_TESTNET_STAKING_ACTION key from .env.
if [[ -n "$ACTION_ARG" || -n "${STAKING_ACTION:-}" ]]; then
  export STAKING_ACTION="$ACTION"
fi
export STAKING2 DUO2 LP_TOKEN2 STAKING_OWNER2 STAKING_FACTORY
export DUOLAUNCH_FACTORY WGAS
export STAKING_REWARD_AMOUNT STAKING_REWARD_AMOUNT_RAW
export STAKING_REWARD_BLOCKS STAKING_REWARD_DAYS BLOCK_TIME_SECONDS
export STAKING_APPROVE_MAX STAKING_RECOVER_MAX STAKING_RECOVER_TO
export STAKING_ENCODE STAKING_DRY_RUN

echo "manageStaking2: action=$ACTION network=$NETWORK"
exec npx hardhat run scripts/manageStaking2.ts --network "$NETWORK"
