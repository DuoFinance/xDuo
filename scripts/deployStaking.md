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

   Launch DUO through the chosen mechanism, then set the reward token and the
   DUO/GAS pair in `.env` (network-scoped):

   ```dotenv
   DUO_TESTNET_DUO=0x...
   DUO_TESTNET_LP_TOKEN=0x...
   # or DUO_MAINNET_DUO / DUO_MAINNET_LP_TOKEN
   ```

   If these are empty, step 3 falls back to `DUO` / `DUOGAS` in
   `deployed.<network>.json`.

3. **DuoSwapStaking**

   ```sh
   npm run testnet:deploy:staking   # or mainnet:deploy:staking
   ```

   `scripts/deployStaking.ts` deploys `DuoSwapStaking(lpToken=LP_TOKEN,
   rewardToken=DUO, owner=STAKING_OWNER or deployer)` and writes `DUO`,
   `DUOGAS` and `STAKING` back to `deployed.<network>.json`.

## Management

`manageStaking2` reads `STAKING` / `DUO` / `DUOGAS` from the deployment record;
no staking address env is required.

```sh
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

`scripts/deployDuoStaking.ts`, `scripts/deployDuoPair.ts` and
`scripts/manageStaking.ts` remain for reference, but their npm scripts have
been removed. They belong to the old DuoToken-based flow.
