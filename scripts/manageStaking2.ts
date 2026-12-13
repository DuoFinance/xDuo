/**
 * manageStaking2.ts — operational script for the DuoLaunch-token staking flow.
 *
 * Prefer `npm run <anvil|testnet|mainnet>:manage:staking -- <action>` for
 * day-to-day use: it routes through scripts/manageStaking2.sh, sources .env,
 * and exposes friendly flags. This file can also be run directly with env vars.
 *
 * Addresses resolve CLI/env first, then deployed.<network>.json. Staking
 * address env keys are optional; start/add amount and blocks are CLI flags.
 *
 * Unlike the legacy manageStaking.ts this script:
 *   - does not assume a legacy DuoToken allocation;
 *   - supports the first quarter via fundAndStartRewards();
 *   - supports quarterly addRewards() top-ups;
 *   - resolves DUO / LP explicitly (or derives the launch pair);
 *   - works when the staking owner is a treasury / multisig (--encode).
 *
 * Actions:
 *   status        read-only snapshot + warnings (default)
 *   verify        strict owner / token / LP / accounting checks
 *   create-pool   factory.createPool(lp, DUO, treasury)
 *   approve       approve DUO for the staking contract
 *   start         first quarter: fundAndStartRewards(amount, blocks)
 *   add           later quarters: addRewards(amount, blocks)
 *   recover       after rewardEndBlock: recoverEndedRewards(to, max)
 *
 * Examples (anvil / testnet):
 *   STAKING_ACTION=status npx hardhat run scripts/manageStaking2.ts --network anvil
 *   STAKING_ACTION=start STAKING_REWARD_AMOUNT=1000000 STAKING_REWARD_BLOCKS=2592000 \
 *     npx hardhat run scripts/manageStaking2.ts --network neoxTestnet
 *   STAKING_ACTION=add STAKING_REWARD_AMOUNT=1000000 STAKING_REWARD_DAYS=90 \
 *     BLOCK_TIME_SECONDS=1 npx hardhat run scripts/manageStaking2.ts --network neoxTestnet
 *   STAKING_ACTION=recover STAKING_RECOVER_TO=0x... STAKING_RECOVER_MAX=1 \
 *     npx hardhat run scripts/manageStaking2.ts --network neoxTestnet
 *   STAKING_ACTION=add STAKING_REWARD_AMOUNT=1000000 STAKING_REWARD_BLOCKS=... STAKING_ENCODE=1
 *
 * Address resolution (env keys are read through networkEnv, so ANVIL_/DUO_TESTNET_/
 * DUO_ prefixes work as usual):
 *   STAKING2 or --staking       new staking contract
 *   DUO2 or --duo               reward token (DuoLaunch TokenTemplate)
 *   LP_TOKEN2 / --lp            staked LP; falls back to DUOGAS, then
 *                               DUOLAUNCH_FACTORY.getPair(DUO, WGAS)
 *   STAKING_OWNER2 / --owner    expected owner (optional; verified)
 *   STAKING_FACTORY / --factory DuoSwapStakingFactory (create-pool)
 *   DUOLAUNCH_FACTORY           used to derive the launch pair
 *   WGAS                        paired token (defaults to chain config)
 *
 * Amounts are human-readable DUO by default (decimals from the token).
 * Use --raw or STAKING_REWARD_AMOUNT_RAW=1 for base units.
 */
import fs from "fs";
import hre, { ethers } from "hardhat";
import { getRpcUrl, resolveChainByNetwork } from "../config/chains";
import { getEnvByNetwork } from "./networkEnv";
import { buildTxOverrides } from "./tx";
import { deployedPathForNetwork } from "./deployedAddresses";

type Action =
  | "status"
  | "verify"
  | "create-pool"
  | "approve"
  | "start"
  | "add"
  | "recover";

const STAKING_ABI = [
  "function owner() view returns (address)",
  "function lpToken() view returns (address)",
  "function rewardToken() view returns (address)",
  "function rewardsStarted() view returns (bool)",
  "function rewardPerBlock() view returns (uint256)",
  "function lastRewardBlock() view returns (uint256)",
  "function rewardEndBlock() view returns (uint256)",
  "function accRewardPerShare() view returns (uint256)",
  "function totalStaked() view returns (uint256)",
  "function totalAccruedRewards() view returns (uint256)",
  "function totalPaidOut() view returns (uint256)",
  "function pendingRewards(address) view returns (uint256)",
  "function pendingReward(address) view returns (uint256)",
  "function userInfo(address) view returns (uint256 amount, uint256 rewardDebt)",
  "function fundAndStartRewards(uint256,uint256)",
  "function addRewards(uint256,uint256)",
  "function recoverEndedRewards(address,uint256)",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

const STAKING_FACTORY_ABI = [
  "function owner() view returns (address)",
  "function createPool(address,address,address) returns (address)",
  "event PoolCreated(address indexed staking, address indexed lpToken, address indexed rewardToken, address stakingOwner, uint256 rewardAmount, uint256 rewardBlocks)",
];

const DUOLAUNCH_FACTORY_ABI = [
  "function getPair(address,address) view returns (address)",
];

const argv = process.argv.slice(2);

function flag(name: string): boolean {
  return argv.includes(`--${name}`);
}

function opt(name: string): string | undefined {
  const prefix = `--${name}=`;
  const withEquals = argv.find((value) => value.startsWith(prefix));
  if (withEquals) return withEquals.slice(prefix.length);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith("--")) {
    return argv[index + 1];
  }
  return undefined;
}

function env(key: string): string | undefined {
  // Accept a plain env var first (easy CLI usage), then the repo's
  // network-scoped prefixes (ANVIL_/DUO_TESTNET_/DUO_/OS_...).
  const direct = process.env[key]?.trim();
  if (direct) return direct;
  return getEnvByNetwork(hre.network.name, key);
}

function pick(...values: Array<string | undefined>): string | undefined {
  return values.find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  )?.trim();
}

function isAddress(value: string | undefined, label: string): string {
  if (!value || !ethers.isAddress(value)) {
    throw new Error(`Invalid or missing ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

function short(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

let deployedCache: Record<string, unknown> | undefined;

function readDeployed(): Record<string, unknown> {
  if (deployedCache) return deployedCache;
  try {
    const file = deployedPathForNetwork(hre.network.name);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    deployedCache =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    deployedCache = {};
  }
  return deployedCache;
}

function deployedAddress(key: string): string | undefined {
  const value = readDeployed()[key];
  return typeof value === "string" && ethers.isAddress(value)
    ? value
    : undefined;
}

async function tokenInfo(address: string): Promise<{
  address: string;
  symbol: string;
  decimals: number;
  contract: any;
}> {
  const contract: any = await ethers.getContractAt(ERC20_ABI, address);
  const [symbol, decimals] = await Promise.all([
    contract.symbol().catch(() => "?"),
    contract.decimals().catch(() => 18),
  ]);
  return {
    address,
    symbol: String(symbol),
    decimals: Number(decimals),
    contract,
  };
}

function formatAmount(value: bigint, decimals: number): string {
  return ethers.formatUnits(value, decimals);
}

function simulatedAccrued(
  started: boolean,
  lastRewardBlock: bigint,
  rewardEndBlock: bigint,
  rewardPerBlock: bigint,
  totalStaked: bigint,
  totalAccruedRewards: bigint,
  blockNumber: bigint,
): bigint {
  if (!started || totalStaked === 0n) return totalAccruedRewards;
  const toBlock =
    blockNumber < rewardEndBlock ? blockNumber : rewardEndBlock;
  if (toBlock <= lastRewardBlock) return totalAccruedRewards;
  return (
    totalAccruedRewards +
    (toBlock - lastRewardBlock) * rewardPerBlock
  );
}

function parseBlocks(): bigint {
  const explicit = pick(opt("blocks"), env("STAKING_REWARD_BLOCKS"));
  if (explicit) {
    const value = BigInt(explicit);
    if (value <= 0n) throw new Error("STAKING_REWARD_BLOCKS must be > 0");
    return value;
  }

  const days = pick(opt("days"), env("STAKING_REWARD_DAYS"));
  const blockTime = pick(opt("block-time"), env("BLOCK_TIME_SECONDS"));
  if (!days || !blockTime) {
    throw new Error(
      "Set STAKING_REWARD_BLOCKS (or --blocks), or STAKING_REWARD_DAYS + BLOCK_TIME_SECONDS.",
    );
  }
  const blocks = Math.floor((Number(days) * 86_400) / Number(blockTime));
  if (!Number.isFinite(blocks) || blocks <= 0) {
    throw new Error(`Invalid quarter length: days=${days} blockTime=${blockTime}`);
  }
  return BigInt(blocks);
}

async function parseAmount(tokenAddress: string): Promise<bigint> {
  const raw = pick(opt("amount"), env("STAKING_REWARD_AMOUNT"));
  if (!raw) {
    throw new Error("Set STAKING_REWARD_AMOUNT (or --amount).");
  }
  const info = await tokenInfo(tokenAddress);
  const rawMode = flag("raw") || env("STAKING_REWARD_AMOUNT_RAW") === "1";
  const amount = rawMode ? BigInt(raw) : ethers.parseUnits(raw, info.decimals);
  if (amount <= 0n) throw new Error("Reward amount must be > 0");
  return amount;
}

type StakingState = {
  owner: string;
  lpToken: string;
  rewardToken: string;
  rewardsStarted: boolean;
  rewardPerBlock: bigint;
  lastRewardBlock: bigint;
  rewardEndBlock: bigint;
  accRewardPerShare: bigint;
  totalStaked: bigint;
  totalAccruedRewards: bigint;
  totalPaidOut: bigint;
  rewardBalance: bigint;
  obligation: bigint;
  recoverable: bigint;
  blockNumber: bigint;
};

async function readStakingState(
  staking: any,
  stakingAddress: string,
): Promise<StakingState> {
  const [
    owner,
    lpToken,
    rewardToken,
    rewardsStarted,
    rewardPerBlock,
    lastRewardBlock,
    rewardEndBlock,
    accRewardPerShare,
    totalStaked,
    totalAccruedRewards,
    totalPaidOut,
  ] = await Promise.all([
    staking.owner(),
    staking.lpToken(),
    staking.rewardToken(),
    staking.rewardsStarted(),
    staking.rewardPerBlock(),
    staking.lastRewardBlock(),
    staking.rewardEndBlock(),
    staking.accRewardPerShare(),
    staking.totalStaked(),
    staking.totalAccruedRewards(),
    staking.totalPaidOut(),
  ]);

  const block = await ethers.provider.getBlockNumber();
  const blockNumber = BigInt(block);
  const reward = await tokenInfo(rewardToken);
  const rewardBalance: bigint = await reward.contract.balanceOf(stakingAddress);

  const accrued = simulatedAccrued(
    Boolean(rewardsStarted),
    lastRewardBlock,
    rewardEndBlock,
    rewardPerBlock,
    totalStaked,
    totalAccruedRewards,
    blockNumber,
  );
  const obligation = accrued > totalPaidOut ? accrued - totalPaidOut : 0n;
  const recoverable =
    rewardBalance > obligation ? rewardBalance - obligation : 0n;

  return {
    owner,
    lpToken,
    rewardToken,
    rewardsStarted: Boolean(rewardsStarted),
    rewardPerBlock,
    lastRewardBlock,
    rewardEndBlock,
    accRewardPerShare,
    totalStaked,
    totalAccruedRewards,
    totalPaidOut,
    rewardBalance,
    obligation,
    recoverable,
    blockNumber,
  };
}

async function printState(
  staking: any,
  stakingAddress: string,
  expected: {
    duo?: string;
    lp?: string;
    owner?: string;
  },
): Promise<void> {
  const state = await readStakingState(staking, stakingAddress);
  const [duo, lp] = await Promise.all([
    tokenInfo(state.rewardToken),
    tokenInfo(state.lpToken),
  ]);
  const blockTime = Number(
    pick(opt("block-time"), env("BLOCK_TIME_SECONDS")) ?? 0,
  );
  const remainingBlocks =
    state.rewardEndBlock > state.blockNumber
      ? state.rewardEndBlock - state.blockNumber
      : 0n;
  const remainingDays =
    blockTime > 0 && remainingBlocks > 0n
      ? (Number(remainingBlocks) * blockTime) / 86_400
      : null;

  console.log("── staking ───────────────────────────────────────────");
  console.log("address:", stakingAddress);
  console.log("owner:", state.owner);
  console.log(
    "rewardToken:",
    `${duo.symbol} (${duo.address}) · ${duo.decimals} decimals`,
  );
  console.log(
    "lpToken:",
    `${lp.symbol} (${lp.address}) · ${lp.decimals} decimals`,
  );
  console.log("rewardsStarted:", state.rewardsStarted);
  console.log("totalStaked:", formatAmount(state.totalStaked, lp.decimals));
  console.log(
    "rewardPerBlock:",
    formatAmount(state.rewardPerBlock, duo.decimals),
  );
  console.log("lastRewardBlock:", state.lastRewardBlock.toString());
  console.log("rewardEndBlock:", state.rewardEndBlock.toString());
  console.log(
    "accRewardPerShare:",
    state.accRewardPerShare.toString(),
  );
  console.log(
    "totalAccruedRewards:",
    formatAmount(state.totalAccruedRewards, duo.decimals),
  );
  console.log(
    "totalPaidOut:",
    formatAmount(state.totalPaidOut, duo.decimals),
  );
  console.log(
    "reward balance:",
    formatAmount(state.rewardBalance, duo.decimals),
  );
  console.log(
    "unclaimed obligation:",
    formatAmount(state.obligation, duo.decimals),
  );
  console.log(
    "recoverable surplus:",
    formatAmount(state.recoverable, duo.decimals),
  );
  console.log("current block:", state.blockNumber.toString());
  console.log("remaining blocks:", remainingBlocks.toString());
  if (remainingDays !== null) {
    console.log("remaining ~days:", remainingDays.toFixed(2));
  }

  const warnings: string[] = [];
  if (expected.owner && state.owner.toLowerCase() !== expected.owner.toLowerCase()) {
    warnings.push(
      `owner mismatch: expected ${expected.owner}, got ${state.owner}`,
    );
  }
  if (expected.duo && state.rewardToken.toLowerCase() !== expected.duo.toLowerCase()) {
    warnings.push(
      `rewardToken mismatch: expected ${expected.duo}, got ${state.rewardToken}`,
    );
  }
  if (expected.lp && state.lpToken.toLowerCase() !== expected.lp.toLowerCase()) {
    warnings.push(
      `lpToken mismatch: expected ${expected.lp}, got ${state.lpToken}`,
    );
  }
  if (state.lpToken.toLowerCase() === state.rewardToken.toLowerCase()) {
    warnings.push("lpToken == rewardToken (invalid for this staking contract)");
  }
  if (!state.rewardsStarted) {
    warnings.push("rewards have not started; use action=start");
  }
  if (state.rewardsStarted && state.rewardBalance < state.obligation) {
    warnings.push(
      `underfunded: balance ${formatAmount(state.rewardBalance, duo.decimals)} < obligation ${formatAmount(state.obligation, duo.decimals)}`,
    );
  }
  if (state.rewardsStarted && state.blockNumber > state.rewardEndBlock) {
    warnings.push("emission has ended; add the next quarter or recover surplus");
  }
  if (warnings.length > 0) {
    console.log("warnings:");
    for (const warning of warnings) console.log(" -", warning);
  } else {
    console.log("warnings: none");
  }
}

async function resolveStaking(): Promise<{
  staking: any;
  stakingAddress: string;
  state: StakingState;
}> {
  const stakingAddress = isAddress(
    pick(opt("staking"), env("STAKING2"), env("STAKING")) ??
      deployedAddress("STAKING"),
    "STAKING2 (or --staking)",
  );
  const staking: any = await ethers.getContractAt(STAKING_ABI, stakingAddress);
  const state = await readStakingState(staking, stakingAddress);
  return { staking, stakingAddress, state };
}

async function resolveExpectedDuo(): Promise<string | undefined> {
  return (
    pick(opt("duo"), env("DUO2"), env("DUO")) ??
    deployedAddress("DUO")
  );
}

async function resolveExpectedLp(duoAddress: string): Promise<string | undefined> {
  const explicit =
    pick(opt("lp"), env("LP_TOKEN2"), env("LP_TOKEN"), env("DUOGAS")) ??
    deployedAddress("DUOGAS");
  if (explicit) return explicit;

  const duoLaunchFactory = pick(
    opt("duolaunch-factory"),
    env("DUOLAUNCH_FACTORY"),
    deployedAddress("DUOLAUNCH_FACTORY"),
  );
  const chain = resolveChainByNetwork(hre.network.name);
  const wgas = pick(opt("wgas"), env("WGAS"), deployedAddress("WGAS"), chain.wgasAddress);
  if (!duoLaunchFactory || !wgas) return undefined;

  const factory: any = await ethers.getContractAt(
    DUOLAUNCH_FACTORY_ABI,
    duoLaunchFactory,
  );
  const pair: string = await factory.getPair(duoAddress, wgas);
  return pair && pair !== ethers.ZeroAddress ? pair : undefined;
}

async function ensureApproval(
  duo: Awaited<ReturnType<typeof tokenInfo>>,
  owner: string,
  spender: string,
  amount: bigint,
  overrides: Awaited<ReturnType<typeof buildTxOverrides>>,
): Promise<void> {
  const allowance: bigint = await duo.contract.allowance(owner, spender);
  if (allowance >= amount) {
    console.log("allowance already sufficient:", formatAmount(allowance, duo.decimals));
    return;
  }
  const tx = await duo.contract.approve(spender, amount, overrides);
  await tx.wait();
  console.log("approve tx:", tx.hash);
}

function printEncoded(label: string, to: string, data: string): void {
  console.log(
    JSON.stringify({ label, to, data, value: "0" }, null, 2),
  );
}

async function requireOwner(
  staking: any,
  signerAddress: string,
  allowEncode: boolean,
): Promise<string> {
  const owner: string = await staking.owner();
  const expectedOwner = pick(
    opt("owner"),
    env("STAKING_OWNER2"),
    env("STAKING_OWNER"),
    env("TREASURY"),
  );
  if (expectedOwner && owner.toLowerCase() !== expectedOwner.toLowerCase()) {
    throw new Error(
      `Staking owner ${owner} does not match STAKING_OWNER2 (${expectedOwner}).`,
    );
  }
  if (owner.toLowerCase() !== signerAddress.toLowerCase() && !allowEncode) {
    throw new Error(
      `Signer ${signerAddress} is not the staking owner (${owner}). ` +
        `Run from the treasury/multisig signer or use STAKING_ENCODE=1 to build the transaction.`,
    );
  }
  return owner;
}

async function main(): Promise<void> {
  const [signer] = await ethers.getSigners();
  const chain = resolveChainByNetwork(hre.network.name);

  if (hre.network.name !== "hardhat" && hre.network.name !== "anvil") {
    if (!getRpcUrl(chain) || !chain.chainId || !chain.deployerPrivateKey) {
      throw new Error(
        `Missing chain config for network "${hre.network.name}". Check .env network values.`,
      );
    }
  }

  const action = (pick(opt("action"), env("STAKING_ACTION")) ?? "status") as Action;
  const encode = flag("encode") || env("STAKING_ENCODE") === "1";
  const dryRun = flag("dry-run") || env("STAKING_DRY_RUN") === "1";
  const overrides = await buildTxOverrides(
    ethers.provider,
    chain,
    6_000_000n,
  );

  console.log("Network:", hre.network.name);
  console.log("Signer:", signer.address);
  console.log(
    "RPC mode:",
    chain.antiMevRpcUrl ? "anti-mev/private RPC" : "standard RPC",
  );
  console.log("Action:", action);

  if (action === "create-pool") {
    const factoryAddress = isAddress(
      pick(opt("factory"), env("STAKING_FACTORY"), deployedAddress("STAKING_FACTORY")),
      "STAKING_FACTORY",
    );
    const duoAddress = isAddress(
      pick(opt("duo"), env("DUO2"), env("DUO")) ??
        deployedAddress("DUO"),
      "DUO2 (or --duo)",
    );
    const lpAddress = isAddress(
      pick(
        opt("lp"),
        env("LP_TOKEN2"),
        env("LP_TOKEN"),
        env("DUOGAS"),
      ) ??
        deployedAddress("DUOGAS") ??
        (await resolveExpectedLp(duoAddress)),
      "LP_TOKEN2 (or --lp)",
    );
    const stakingOwner = isAddress(
      pick(
        opt("owner"),
        env("STAKING_OWNER2"),
        env("STAKING_OWNER"),
        env("TREASURY"),
      ) ?? signer.address,
      "STAKING_OWNER2 (or --owner)",
    );
    if (lpAddress.toLowerCase() === duoAddress.toLowerCase()) {
      throw new Error("lpToken and rewardToken must differ");
    }

    const factory: any = await ethers.getContractAt(
      STAKING_FACTORY_ABI,
      factoryAddress,
    );
    const factoryOwner: string = await factory.owner();
    if (factoryOwner.toLowerCase() !== signer.address.toLowerCase() && !encode) {
      throw new Error(
        `Signer ${signer.address} is not the factory owner (${factoryOwner}). Use --encode.`,
      );
    }

    console.log("factory:", factoryAddress);
    console.log("factory owner:", factoryOwner);
    console.log("lpToken:", lpAddress);
    console.log("rewardToken:", duoAddress);
    console.log("stakingOwner:", stakingOwner);

    if (encode) {
      printEncoded(
        "createPool",
        factoryAddress,
        factory.interface.encodeFunctionData("createPool", [
          lpAddress,
          duoAddress,
          stakingOwner,
        ]),
      );
      return;
    }
    if (dryRun) {
      console.log("dry-run: createPool not sent");
      return;
    }

    const tx = await factory
      .connect(signer)
      .createPool(lpAddress, duoAddress, stakingOwner, overrides);
    const receipt = await tx.wait();
    console.log("createPool tx:", tx.hash);
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((parsed: any) => parsed?.name === "PoolCreated");
    if (!created) {
      console.log("PoolCreated event not found in receipt");
      return;
    }
    console.log("STAKING2=" + created.args.staking);
    console.log("lpToken=" + created.args.lpToken);
    console.log("rewardToken=" + created.args.rewardToken);
    return;
  }

  if (action === "status" || action === "verify") {
    const { staking, stakingAddress, state } = await resolveStaking();
    const duo = await resolveExpectedDuo();
    const expectedDuo = duo ?? state.rewardToken;
    const lp = await resolveExpectedLp(expectedDuo);
    const expectedOwner = pick(
      opt("owner"),
      env("STAKING_OWNER2"),
      env("STAKING_OWNER"),
      env("TREASURY"),
    );

    await printState(staking, stakingAddress, {
      duo: expectedDuo,
      lp,
      owner: expectedOwner,
    });

    if (action === "verify") {
      if (expectedOwner && state.owner.toLowerCase() !== expectedOwner.toLowerCase()) {
        throw new Error(
          `owner mismatch: expected ${expectedOwner}, got ${state.owner}`,
        );
      }
      if (state.rewardToken.toLowerCase() !== expectedDuo.toLowerCase()) {
        throw new Error(
          `rewardToken mismatch: expected ${expectedDuo}, got ${state.rewardToken}`,
        );
      }
      if (lp && state.lpToken.toLowerCase() !== lp.toLowerCase()) {
        throw new Error(
          `lpToken mismatch: expected ${lp}, got ${state.lpToken}`,
        );
      }
      if (state.lpToken.toLowerCase() === state.rewardToken.toLowerCase()) {
        throw new Error("lpToken == rewardToken");
      }
      if (state.totalAccruedRewards < state.totalPaidOut) {
        throw new Error("totalPaidOut exceeds totalAccruedRewards");
      }
      console.log("verify: OK");
    }
    return;
  }

  const { staking, stakingAddress, state } = await resolveStaking();
  const duo = await tokenInfo(state.rewardToken);
  const expectedDuo = pick(opt("duo"), env("DUO2"), env("DUO"));
  if (
    expectedDuo &&
    state.rewardToken.toLowerCase() !== expectedDuo.toLowerCase()
  ) {
    throw new Error(
      `rewardToken mismatch: expected ${expectedDuo}, got ${state.rewardToken}`,
    );
  }
  const owner = await requireOwner(staking, signer.address, encode);

  if (action === "approve") {
    const amount =
      flag("max") || env("STAKING_APPROVE_MAX") === "1"
        ? ethers.MaxUint256
        : await parseAmount(state.rewardToken);
    console.log("owner:", owner);
    console.log("approve amount:", formatAmount(amount, duo.decimals));
    if (encode) {
      printEncoded(
        "approve",
        state.rewardToken,
        duo.contract.interface.encodeFunctionData("approve", [
          stakingAddress,
          amount,
        ]),
      );
      return;
    }
    if (dryRun) {
      console.log("dry-run: approve not sent");
      return;
    }
    await ensureApproval(duo, signer.address, stakingAddress, amount, overrides);
    return;
  }

  if (action === "start") {
    if (state.rewardsStarted) {
      throw new Error(
        "rewards already started; use action=add for the next quarter",
      );
    }
    const amount = await parseAmount(state.rewardToken);
    const blocks = parseBlocks();
    console.log("owner:", owner);
    console.log("amount:", formatAmount(amount, duo.decimals));
    console.log("blocks:", blocks.toString());

    const payer = encode ? owner : signer.address;
    const balance: bigint = await duo.contract.balanceOf(payer);
    if (balance < amount) {
      throw new Error(
        `insufficient DUO balance for ${payer}: ${formatAmount(balance, duo.decimals)} < ${formatAmount(amount, duo.decimals)}`,
      );
    }

    if (encode) {
      const allowance: bigint = await duo.contract.allowance(
        payer,
        stakingAddress,
      );
      if (allowance < amount) {
        printEncoded(
          "approve",
          state.rewardToken,
          duo.contract.interface.encodeFunctionData("approve", [
            stakingAddress,
            amount,
          ]),
        );
      }
      printEncoded(
        "fundAndStartRewards",
        stakingAddress,
        staking.interface.encodeFunctionData("fundAndStartRewards", [
          amount,
          blocks,
        ]),
      );
      return;
    }
    if (dryRun) {
      console.log("dry-run: fundAndStartRewards not sent");
      return;
    }

    await ensureApproval(duo, signer.address, stakingAddress, amount, overrides);
    const tx = await staking
      .connect(signer)
      .fundAndStartRewards(amount, blocks, overrides);
    await tx.wait();
    console.log("fundAndStartRewards tx:", tx.hash);
    await printState(staking, stakingAddress, {
      duo: state.rewardToken,
      owner,
    });
    return;
  }

  if (action === "add") {
    if (!state.rewardsStarted) {
      throw new Error("rewards not started; use action=start first");
    }
    const amount = await parseAmount(state.rewardToken);
    const blocks = parseBlocks();
    console.log("owner:", owner);
    console.log("amount:", formatAmount(amount, duo.decimals));
    console.log("blocks:", blocks.toString());

    const payer = encode ? owner : signer.address;
    const balance: bigint = await duo.contract.balanceOf(payer);
    if (balance < amount) {
      throw new Error(
        `insufficient DUO balance for ${payer}: ${formatAmount(balance, duo.decimals)} < ${formatAmount(amount, duo.decimals)}`,
      );
    }

    if (encode) {
      const allowance: bigint = await duo.contract.allowance(
        payer,
        stakingAddress,
      );
      if (allowance < amount) {
        printEncoded(
          "approve",
          state.rewardToken,
          duo.contract.interface.encodeFunctionData("approve", [
            stakingAddress,
            amount,
          ]),
        );
      }
      printEncoded(
        "addRewards",
        stakingAddress,
        staking.interface.encodeFunctionData("addRewards", [amount, blocks]),
      );
      return;
    }
    if (dryRun) {
      console.log("dry-run: addRewards not sent");
      return;
    }

    await ensureApproval(duo, signer.address, stakingAddress, amount, overrides);
    const tx = await staking
      .connect(signer)
      .addRewards(amount, blocks, overrides);
    await tx.wait();
    console.log("addRewards tx:", tx.hash);
    await printState(staking, stakingAddress, {
      duo: state.rewardToken,
      owner,
    });
    return;
  }

  if (action === "recover") {
    if (!state.rewardsStarted) {
      throw new Error("rewards not started");
    }
    if (state.blockNumber <= state.rewardEndBlock) {
      throw new Error(
        `emission has not ended (block ${state.blockNumber} <= ${state.rewardEndBlock})`,
      );
    }
    const to = isAddress(
      pick(opt("to"), env("STAKING_RECOVER_TO")) ??
        (encode ? owner : signer.address),
      "STAKING_RECOVER_TO (or --to)",
    );
    const amount =
      flag("max") || env("STAKING_RECOVER_MAX") === "1"
        ? state.recoverable
        : await parseAmount(state.rewardToken);
    console.log("owner:", owner);
    console.log("recover to:", to);
    console.log("recoverable:", formatAmount(state.recoverable, duo.decimals));
    console.log("recover amount:", formatAmount(amount, duo.decimals));

    if (amount === 0n) {
      console.log("nothing to recover");
      return;
    }
    if (amount > state.recoverable) {
      throw new Error(
        `amount ${formatAmount(amount, duo.decimals)} exceeds recoverable ${formatAmount(state.recoverable, duo.decimals)}`,
      );
    }

    if (encode) {
      printEncoded(
        "recoverEndedRewards",
        stakingAddress,
        staking.interface.encodeFunctionData("recoverEndedRewards", [
          to,
          amount,
        ]),
      );
      return;
    }
    if (dryRun) {
      console.log("dry-run: recoverEndedRewards not sent");
      return;
    }

    const tx = await staking
      .connect(signer)
      .recoverEndedRewards(to, amount, overrides);
    await tx.wait();
    console.log("recoverEndedRewards tx:", tx.hash);
    await printState(staking, stakingAddress, {
      duo: state.rewardToken,
      owner,
    });
    return;
  }

  throw new Error(`Unsupported action: ${action}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
