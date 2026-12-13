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

   If the addresses are empty, step 3 falls back to `DUO` / `DUOGAS` in
   `deployed.<network>.json` (the `setupAnvilDuoLaunch.ts` record on anvil).

3. **DuoSwapStaking**

   ```sh
   npm run testnet:deploy:staking   # or mainnet:deploy:staking
   ```

   `scripts/deployStaking.ts` deploys `DuoSwapStaking(lpToken=LP_TOKEN/DUOGAS,
   rewardToken=DUO, owner=STAKING_OWNER or TREASURY or deployer)` and writes
   only `STAKING` back to `deployed.<network>.json`; token and pair addresses
   are never written to the protocol/UI config.

## Management

`manageStaking2` resolves `DUO2/DUO` and `LP_TOKEN2/LP_TOKEN/DUOGAS` from CLI
flags or the network-scoped `.env` first, then falls back to the local anvil
launch record. On public networks set the env keys; no token deploy is needed.

```sh
DUO_TESTNET_DUO=0x... DUO_TESTNET_LP_TOKEN=0x... \
  npm run testnet:manage:staking2 -- status
npm run testnet:manage:staking2 -- start --amount 1000000 --blocks 2592000
npm run testnet:manage:staking2 -- add   --amount 1000000 --blocks 2592000
npm run testnet:manage:staking2 -- recover --max --to 0x...
```

The first quarter uses `fundAndStartRewards`; later quarters use `addRewards`.
Amounts are human-readable DUO by default.

## Anvil

The reward token (`DUO`) and the `DUO/GAS` LP pair must exist **before**
staking. On a fresh anvil, run the full setup:

```sh
npm run anvil:setup:staking2
./scripts/manageStaking2.sh status
./scripts/manageStaking2.sh start --amount 1000000 --blocks 2592000
```

Or run the same steps manually:

```sh
npm run anvil:setup          # core stack
npm run anvil:setup:duo      # create DUO, graduate, write DUO/DUOGAS
npm run anvil:deploy:staking # deploy DuoSwapStaking for DUO/GAS
```

`anvil:deploy:staking` on its own fails with `Missing reward token` when
`deployed.anvil.json` has no `DUO`/`DUOGAS`; that is expected. The setup script
does the full local deployment (core, DUO at 99%, burned LP, staking) and writes
`deployed.anvil.json`; `.env` is not required.

## Legacy

`scripts/manageStaking.ts` remains for reference. New deployments use
`deployStaking.ts` and `manageStaking2`; DUO itself is created by the
Launchpad, never by the staking deployment.
