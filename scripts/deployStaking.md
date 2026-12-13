# Staking Deployment Guide

## Staged public deployment (testnet / mainnet)

Public rollout is split so the DUO launch can happen when market conditions are
right:

1. **Core stack**

   ```sh
   npm run testnet:deploy   # or mainnet:deploy
   ```

   `scripts/deploy.ts` deploys the canonical Factory/Router, DuoLaunchFactory,
   DuoLaunchRouter and DuoLaunch, and records them in `deployed.<network>.json`.

2. **DUO launch (market-dependent)**

   Launch DUO through DuoLaunch, then set the reward token and the DUO/GAS
   pair in `.env` (network-scoped). Staking never deploys DUO itself:

   ```dotenv
   DUO_TESTNET_DUO=0x...
   DUO_TESTNET_LP_TOKEN=0x...
   # DUO_TESTNET_DUOGAS=0x... is accepted as an alias for LP_TOKEN
   DUO_TESTNET_STAKING_OWNER=0x...   # optional; defaults to TREASURY then deployer
   DUO_TESTNET_TREASURY=0x...
   # or DUO_MAINNET_* equivalents
   ```

   Both values are **required in `.env`**. Network-scoped keys are preferred;
   unscoped `DUO` / `LP_TOKEN` / `DUOGAS` are accepted as fallbacks.
   `deployStaking.ts` never falls back to `deployed.<network>.json`; a missing
   or invalid address aborts before deployment.

3. **DuoSwapStaking**

   ```sh
   npm run testnet:deploy:staking   # or mainnet:deploy:staking
   ```

   All three `*:deploy:staking` commands run the same shell wrapper
   (`scripts/setupAnvilStaking2.sh`) and only differ by `NETWORK`.
   `scripts/deployStaking.ts` deploys `DuoSwapStaking(lpToken=LP_TOKEN/DUOGAS,
   rewardToken=DUO, owner=STAKING_OWNER or TREASURY or deployer)` and writes
   only `STAKING` back to `deployed.<network>.json`; token and pair addresses
   are never written to the protocol/UI config.

   Before deploying, the script verifies that `LP_TOKEN` is the `DUO/WGAS`
   pair registered by `DUOLAUNCH_FACTORY` (`factory.getPair(DUO, WGAS)`).
   A pair from another factory, a non-pair address, or a pair with different
   tokens aborts the deployment.

## Management

`manageStaking2` resolves `DUO2/DUO` and `LP_TOKEN2/LP_TOKEN/DUOGAS` from CLI
flags or the network-scoped `.env` first, then falls back to the local anvil
launch record. On public networks set the env keys; no token deploy is needed.

The npm entrypoint is `npm run <network>:manage:staking`. The `--` is required
so npm forwards the action and its flags to the wrapper:

```sh
# Read-only
npm run anvil:manage:staking -- status
npm run anvil:manage:staking -- verify

# First quarter: approve + fundAndStartRewards
npm run anvil:manage:staking -- start --amount 1000000 --blocks 2592000

# Later quarters: addRewards
npm run anvil:manage:staking -- add --amount 1000000 --blocks 2592000

# Recover after rewardEndBlock
npm run anvil:manage:staking -- recover --max --to 0x...

# Public networks use the matching prefix
DUO_TESTNET_DUO=0x... DUO_TESTNET_LP_TOKEN=0x... \
  npm run testnet:manage:staking -- status
npm run mainnet:manage:staking -- status
```

The first quarter uses `fundAndStartRewards`; later quarters use `addRewards`.
Amounts are human-readable DUO by default.

## Multiple pools / optional factory

EVM `DuoSwapStaking` is **single-pool**: one staking contract serves one LP
token. The optional `DuoSwapStakingFactory` does not turn one contract into a
multi-pool contract; it deploys a separate single-pool staking contract for
each additional LP.

Deploy the factory with the existing commands:

```sh
npm run anvil:deploy:staking-factory
npm run testnet:deploy:staking-factory
npm run mainnet:deploy:staking-factory
```

This records `STAKING_FACTORY` in `deployed.<network>.json`. The factory owner
defaults to the deployer; override it with
`DUO_TESTNET_STAKING_FACTORY_OWNER` or `DUO_MAINNET_STAKING_FACTORY_OWNER`.
For each extra pool, the factory owner calls:

```solidity
createPool(lpToken, rewardToken, stakingOwner)
// or
createPoolWithRewards(lpToken, rewardToken, stakingOwner, rewardAmount, rewardBlocks)
```

Each call returns a new `DuoSwapStaking` address. That address is managed with
`--staking <address>` (or its own deployment record). `manage:staking` only
manages an existing staking contract; it does not create factory pools.

## Anvil

The reward token (`DUO`) and the `DUO/GAS` LP pair must exist **before**
staking. On a fresh anvil, start the fork and run the existing setup steps:

```sh
npm run anvil                 # NeoX mainnet fork; skip if already running
npm run anvil:setup           # core stack (Factory/Router/DuoLaunch)
npm run anvil:setup:duo       # create DUO, graduate, print DUO/DUOGAS
# put the printed values in .env:
# ANVIL_DUO=0x...
# ANVIL_LP_TOKEN=0x...
npm run anvil:deploy:staking  # deploy DuoSwapStaking only
npm run anvil:manage:staking -- status
npm run anvil:manage:staking -- start --amount 1000000 --blocks 2592000
```

`anvil:deploy:staking` **only** deploys staking. It runs the shell preflight
(RPC + chain id) and then `scripts/deployStaking.ts`. DUO + LP come from `.env`
(`ANVIL_DUO` / `ANVIL_LP_TOKEN`, or `DUO` / `LP_TOKEN`); it never falls back to
`deployed.anvil.json`, never deploys the core stack, and never creates a token.
Missing or invalid values abort. The LP must be the `DUO/WGAS` pair from
`DUOLAUNCH_FACTORY`; any other pair is rejected.

## Legacy

`scripts/manageStaking.ts` remains for reference. New deployments use
`deployStaking.ts` and `manageStaking2`; DUO itself is created by the
Launchpad, never by the staking deployment.
