import hre, { ethers } from "hardhat";
import { getRpcUrl, resolveChainByNetwork } from "../config/chains";
import { getEnvByNetwork } from "./networkEnv";
import { buildTxOverrides } from "./tx";
import { saveDeployedAddresses } from "./xContracts";
import { requireContractCode } from "./contractCode";
import { deployedPathForNetwork } from "./deployedAddresses";
import fs from "fs";
import path from "path";

function parseBool(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "y";
}

function readDeployed(networkName: string): Record<string, unknown> {
  const file = deployedPathForNetwork(networkName);
  if (!fs.existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `Failed to read ${path.basename(file)} at ${file}: ${(error as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${path.basename(file)} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Resolve the reward token and LP token for step 3.
 *
 * Public deployment is staged:
 *   1) deploy.ts deploys the core stack;
 *   2) the DUO sale/token is launched separately (market-dependent);
 *   3) this script deploys DuoSwapStaking.
 *
 * Step 3 can read the two addresses from .env (DUO / LP_TOKEN, network-scoped)
 * or fall back to deployed.<network>.json (DUO / DUOGAS).
 */
function resolveTokenAddresses(networkName: string): {
  duoTokenAddress: string;
  duoGasPairAddress: string;
  duoFromEnv: boolean;
  lpFromEnv: boolean;
} {
  const file = deployedPathForNetwork(networkName);
  const deployed = readDeployed(networkName);
  const envDuo = getEnvByNetwork(networkName, "DUO");
  const envLp = getEnvByNetwork(networkName, "LP_TOKEN");

  const duoTokenAddress =
    envDuo ?? (typeof deployed.DUO === "string" ? deployed.DUO : undefined);
  const duoGasPairAddress =
    envLp ?? (typeof deployed.DUOGAS === "string" ? deployed.DUOGAS : undefined);

  if (!duoTokenAddress || !ethers.isAddress(duoTokenAddress)) {
    throw new Error(
      `Missing reward token. Set DUO (network-scoped) or DUO in ${path.basename(file)}.` +
        (networkName === "anvil"
          ? " Run `pnpm anvil:setup:duo` first (or `pnpm anvil:setup:staking2` for the full local stack)."
          : ""),
    );
  }
  if (!duoGasPairAddress || !ethers.isAddress(duoGasPairAddress)) {
    throw new Error(
      `Missing LP token. Set LP_TOKEN (network-scoped) or DUOGAS in ${path.basename(file)}.` +
        (networkName === "anvil"
          ? " Run `pnpm anvil:setup:duo` first (or `pnpm anvil:setup:staking2` for the full local stack)."
          : ""),
    );
  }

  return {
    duoTokenAddress,
    duoGasPairAddress,
    duoFromEnv: Boolean(envDuo),
    lpFromEnv: Boolean(envLp),
  };
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const chain = resolveChainByNetwork(hre.network.name);

  if (hre.network.name !== "hardhat" && hre.network.name !== "anvil") {
    if (!getRpcUrl(chain) || !chain.chainId || !chain.deployerPrivateKey) {
      throw new Error(
        `Missing chain config for network "${hre.network.name}". Check .env network values.`
      );
    }
  }

  const { duoTokenAddress, duoGasPairAddress, duoFromEnv, lpFromEnv } =
    resolveTokenAddresses(hre.network.name);
  const stakingOwner = getEnvByNetwork(hre.network.name, "STAKING_OWNER") ?? deployer.address;
  const rewardBlocks = BigInt(getEnvByNetwork(hre.network.name, "STAKING_REWARD_BLOCKS") ?? "0");
  const shouldInitAllocation = parseBool(getEnvByNetwork(hre.network.name, "INIT_ALLOCATION"));
  const shouldStartRewards = parseBool(getEnvByNetwork(hre.network.name, "INIT_REWARDS"));
  if (shouldStartRewards && rewardBlocks <= 0n) {
    throw new Error("STAKING_REWARD_BLOCKS must be set when INIT_REWARDS=true.");
  }

  await Promise.all([
    requireContractCode(ethers.provider, duoTokenAddress, "reward token"),
    requireContractCode(ethers.provider, duoGasPairAddress, "DUO-GAS pair"),
  ]);

  console.log("Network:", hre.network.name);
  console.log("Deployer:", deployer.address);
  console.log("RPC mode:", chain.antiMevRpcUrl ? "anti-mev/private RPC" : "standard RPC");
  console.log(
    "Reward token:",
    duoTokenAddress,
    duoFromEnv ? "(env DUO)" : "(deployed DUO)",
  );
  console.log(
    "LP token:",
    duoGasPairAddress,
    lpFromEnv ? "(env LP_TOKEN)" : "(deployed DUOGAS)",
  );
  console.log("Staking owner:", stakingOwner);

  const overrides = await buildTxOverrides(ethers.provider, chain, 5_000_000n);
  const Staking = await ethers.getContractFactory("DuoSwapStaking");
  const lpToken = duoGasPairAddress;
  const staking = await Staking.deploy(
    lpToken,
    duoTokenAddress,
    stakingOwner,
    overrides,
  );
  await staking.waitForDeployment();
  const stakingAddress = await staking.getAddress();

  console.log("DuoSwapStaking for %s:", lpToken, stakingAddress);
  console.log("Deploy tx:", staking.deploymentTransaction()?.hash ?? "unknown");

  if (shouldInitAllocation) {
    const duoToken = await ethers.getContractAt("DuoToken", duoTokenAddress);
    const allocationTx = await duoToken.initializeAllocation(
      stakingAddress,
      overrides,
    );
    await allocationTx.wait();
    console.log("initializeAllocation tx:", allocationTx.hash);
  }

  if (shouldStartRewards) {
    const rewardTx = await staking.startRewards(rewardBlocks, overrides);
    await rewardTx.wait();
    console.log("startRewards tx:", rewardTx.hash);
  }

  // Persist all three so manageStaking2 can resolve them from deployment
  // records without any staking address env.
  saveDeployedAddresses(
    {
      DUO: duoTokenAddress,
      DUOGAS: duoGasPairAddress,
      STAKING: stakingAddress,
    },
    hre.network.name,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
