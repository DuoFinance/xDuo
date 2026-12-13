import hre, { ethers } from "hardhat";
import { getRpcUrl, resolveChainByNetwork } from "../config/chains";
import { getEnvByNetwork } from "./networkEnv";
import { buildTxOverrides } from "./tx";
import {
  loadDeployedAddresses,
  saveDeployedAddresses,
} from "./xContracts";
import { requireContractCode } from "./contractCode";

function parseBool(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "y";
}

function networkEnvPrefix(networkName: string): string {
  switch (networkName) {
    case "anvil":
      return "ANVIL_";
    case "neoxTestnet":
      return "DUO_TESTNET_";
    case "neoxMainnet":
      return "DUO_MAINNET_";
    default:
      return "";
  }
}

/** Staking always takes DUO + LP from .env; never from a deployment record. */
function readEnv(networkName: string, key: string): string | undefined {
  const scoped = getEnvByNetwork(networkName, key);
  if (scoped) return scoped;
  const plain = process.env[key]?.trim();
  return plain ? plain : undefined;
}

/**
 * Resolve the reward token and LP token for step 3.
 *
 * Public deployment is staged:
 *   1) deploy.ts deploys the core stack;
 *   2) the DUO sale/token is launched separately (market-dependent);
 *   3) this script deploys DuoSwapStaking.
 *
 * Step 3 requires both addresses in .env (network-scoped DUO / LP_TOKEN, or
 * DUOGAS for the pair). Missing values are a hard error: token/pair addresses
 * in a deployment record are never used as a fallback.
 */
function resolveTokenAddresses(networkName: string): {
  duoTokenAddress: string;
  duoGasPairAddress: string;
} {
  const prefix = networkEnvPrefix(networkName);
  const duoTokenAddress = readEnv(networkName, "DUO");
  const duoGasPairAddress =
    readEnv(networkName, "LP_TOKEN") ?? readEnv(networkName, "DUOGAS");

  if (!duoTokenAddress) {
    throw new Error(
      `Missing DUO reward token in .env. Set ${prefix}DUO` +
        (prefix ? " (or DUO)" : "") +
        ".",
    );
  }
  if (!ethers.isAddress(duoTokenAddress)) {
    throw new Error(`Invalid DUO reward token in .env: ${duoTokenAddress}`);
  }
  if (!duoGasPairAddress) {
    throw new Error(
      `Missing LP token in .env. Set ${prefix}LP_TOKEN` +
        (prefix ? ` (or ${prefix}DUOGAS, or LP_TOKEN)` : " (or DUOGAS)") +
        ".",
    );
  }
  if (!ethers.isAddress(duoGasPairAddress)) {
    throw new Error(`Invalid LP token in .env: ${duoGasPairAddress}`);
  }

  return { duoTokenAddress, duoGasPairAddress };
}

function resolveDuoLaunchFactory(networkName: string): string {
  const deployed = loadDeployedAddresses(networkName);
  const factory =
    readEnv(networkName, "DUOLAUNCH_FACTORY") ??
    (typeof deployed.DUOLAUNCH_FACTORY === "string"
      ? deployed.DUOLAUNCH_FACTORY
      : undefined);
  if (!factory || !ethers.isAddress(factory)) {
    throw new Error(
      `Missing DUOLAUNCH_FACTORY for ${networkName}. Deploy the core stack first or set DUOLAUNCH_FACTORY in .env.`,
    );
  }
  return factory;
}

const PAIR_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];

const LAUNCH_FACTORY_ABI = [
  "function duoLaunch() view returns (address)",
  "function getPair(address tokenA, address tokenB) view returns (address)",
];

/**
 * The staking LP token must be the DUO/WGAS pair created by DuoLaunchFactory.
 * A pair from any other factory (or a hand-created pair) is rejected.
 */
async function validateDuoGasPair(
  duoLaunchFactory: string,
  lpToken: string,
  duoToken: string,
  wgas: string,
): Promise<void> {
  const factory = new ethers.Contract(
    duoLaunchFactory,
    LAUNCH_FACTORY_ABI,
    ethers.provider,
  );
  let duoLaunch: string;
  try {
    duoLaunch = await factory.duoLaunch();
  } catch {
    throw new Error(
      `Invalid DUOLAUNCH_FACTORY ${duoLaunchFactory}: not a DuoLaunchFactory contract.`,
    );
  }
  if (!duoLaunch || duoLaunch === ethers.ZeroAddress) {
    throw new Error(
      `Invalid DUOLAUNCH_FACTORY ${duoLaunchFactory}: duoLaunch is not wired.`,
    );
  }

  const pair = new ethers.Contract(lpToken, PAIR_ABI, ethers.provider);
  let token0: string;
  let token1: string;
  try {
    [token0, token1] = await Promise.all([pair.token0(), pair.token1()]);
  } catch {
    throw new Error(`Invalid LP token ${lpToken}: not a Uniswap V2 pair.`);
  }

  const duo = duoToken.toLowerCase();
  const wgasToken = wgas.toLowerCase();
  const pairTokens = new Set([token0.toLowerCase(), token1.toLowerCase()]);
  if (!pairTokens.has(duo) || !pairTokens.has(wgasToken) || pairTokens.size !== 2) {
    throw new Error(
      `Invalid LP token ${lpToken}: expected the DUO/WGAS pair, got token0=${token0}, token1=${token1}.`,
    );
  }

  const registered = await factory.getPair(duoToken, wgas);
  if (registered.toLowerCase() !== lpToken.toLowerCase()) {
    throw new Error(
      `Invalid LP token ${lpToken}: not the pair created by DuoLaunchFactory ` +
        `${duoLaunchFactory} (factory.getPair(DUO, WGAS) = ${registered}).`,
    );
  }

  console.log("LP pair validated:", lpToken, "(DuoLaunchFactory DUO/WGAS)");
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

  const { duoTokenAddress, duoGasPairAddress } = resolveTokenAddresses(
    hre.network.name,
  );
  const deployed = loadDeployedAddresses(hre.network.name);
  const duoLaunchFactory = resolveDuoLaunchFactory(hre.network.name);
  const wgasAddress =
    chain.wgasAddress ||
    (typeof deployed.WGAS === "string" ? deployed.WGAS : "");
  if (!wgasAddress || !ethers.isAddress(wgasAddress)) {
    throw new Error(
      "Missing WGAS address. Set the network WGAS address in .env (for anvil: ANVIL_WGAS_ADDRESS).",
    );
  }
  const stakingOwner =
    getEnvByNetwork(hre.network.name, "STAKING_OWNER") ??
    getEnvByNetwork(hre.network.name, "TREASURY") ??
    getEnvByNetwork(hre.network.name, "TREASURY_ADDRESS") ??
    deployer.address;
  if (!ethers.isAddress(stakingOwner)) {
    throw new Error(
      `Invalid STAKING_OWNER/TREASURY address: ${JSON.stringify(stakingOwner)}`,
    );
  }
  const rewardBlocks = BigInt(getEnvByNetwork(hre.network.name, "STAKING_REWARD_BLOCKS") ?? "0");
  const shouldStartRewards = parseBool(getEnvByNetwork(hre.network.name, "INIT_REWARDS"));
  if (shouldStartRewards && rewardBlocks <= 0n) {
    throw new Error("STAKING_REWARD_BLOCKS must be set when INIT_REWARDS=true.");
  }

  await Promise.all([
    requireContractCode(ethers.provider, duoTokenAddress, "reward token"),
    requireContractCode(ethers.provider, duoGasPairAddress, "DUO-GAS pair"),
    requireContractCode(ethers.provider, duoLaunchFactory, "DuoLaunchFactory"),
    requireContractCode(ethers.provider, wgasAddress, "WGAS"),
  ]);
  await validateDuoGasPair(
    duoLaunchFactory,
    duoGasPairAddress,
    duoTokenAddress,
    wgasAddress,
  );

  console.log("Network:", hre.network.name);
  console.log("Deployer:", deployer.address);
  console.log("RPC mode:", chain.antiMevRpcUrl ? "anti-mev/private RPC" : "standard RPC");
  console.log("Reward token:", duoTokenAddress, "(env DUO)");
  console.log("LP token:", duoGasPairAddress, "(env LP_TOKEN/DUOGAS)");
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

  if (shouldStartRewards) {
    const rewardTx = await staking.startRewards(rewardBlocks, overrides);
    await rewardTx.wait();
    console.log("startRewards tx:", rewardTx.hash);
  }

  // Persist the protocol address; token/pair addresses stay in .env and are
  // never written to the deployment record or the ui-v2 contract config.
  saveDeployedAddresses({ STAKING: stakingAddress }, hre.network.name);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
