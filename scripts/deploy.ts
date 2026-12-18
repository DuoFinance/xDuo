import hre, { ethers } from "hardhat";
import { getRpcUrl, resolveChainByNetwork } from "../config/chains";
import { buildTxOverrides } from "./tx";
import {
  clearDeployedAddresses,
  saveDeployedAddresses,
  loadDeployedAddresses,
} from "./xContracts";

const FACTORY_FQN = "contracts/UniswapV2Factory.sol:UniswapV2Factory";
const ROUTER_FQN = "contracts/UniswapV2Router02.sol:UniswapV2Router02";
const DUOLAUNCH_FQN = "contracts/duoLaunch/DuoLaunch.sol:DuoLaunch";
const DUOLAUNCH_FACTORY_FQN =
  "contracts/uniFactory/DuoLaunchFactory.sol:DuoLaunchFactory";

async function main() {
  const [deployer] = await ethers.getSigners();
  const chain = resolveChainByNetwork(hre.network.name);

  if (hre.network.name !== "hardhat" && hre.network.name !== "anvil") {
    if (
      !getRpcUrl(chain) ||
      !chain.chainId ||
      !chain.deployerPrivateKey ||
      !chain.wgasAddress
    ) {
      throw new Error(
        `Missing chain config for network "${hre.network.name}". Check .env network values.`,
      );
    }
  }

  if (!chain.wgasAddress) {
    throw new Error("Missing WGAS address for router deployment.");
  }

  const existing = loadDeployedAddresses(hre.network.name);
  const allowFullRedeploy = process.env.ALLOW_REDEPLOY === "1";
  const allowLaunchRedeploy =
    process.env.ALLOW_LAUNCH_REDEPLOY === "1" || allowFullRedeploy;
  const hasCode = async (address: string | undefined): Promise<boolean> => {
    if (!address) return false;
    const code = await ethers.provider.getCode(address);
    return Boolean(code && code !== "0x");
  };

  // Guard the launch stack separately: re-running the upgrade would deploy a
  // new DuoLaunchFactory/DuoLaunch and orphan every existing sale. Use
  // `ALLOW_LAUNCH_REDEPLOY=1` for an intentional sale-stack reset.
  // Check this before clearing deployment history so a refused redeploy does
  // not wipe the existing records.
  if (!allowLaunchRedeploy && (await hasCode(existing.DUOLAUNCH_FACTORY))) {
    throw new Error(
      `Refusing to replace the DuoLaunch stack on ${hre.network.name}: ` +
        `DUOLAUNCH_FACTORY=${existing.DUOLAUNCH_FACTORY} already has code.\n` +
        `Existing sales would be orphaned. Set ALLOW_LAUNCH_REDEPLOY=1 to override.`,
    );
  }

  // Fresh redeploy: wipe previous per-network deployment history first so
  // stale STAKING / DUO / DUOGAS / old stack addresses cannot survive the
  // merge in saveDeployedAddresses / saveXContracts.
  clearDeployedAddresses(hre.network.name);

  console.log("Network:", hre.network.name);
  console.log("Deployer:", deployer.address);
  console.log(
    "RPC mode:",
    chain.antiMevRpcUrl ? "anti-mev/private RPC" : "standard RPC",
  );
  console.log("WGAS:", chain.wgasAddress);

  const factoryOverrides = await buildTxOverrides(
    ethers.provider,
    chain,
    6_000_000n,
  );
  const routerOverrides = await buildTxOverrides(
    ethers.provider,
    chain,
    8_000_000n,
  );

  // Canonical Factory/Router: reuse an existing on-chain deployment by default.
  // Adding the DuoLaunch migration factory must NOT orphan existing pairs.
  // `ALLOW_REDEPLOY=1` is the explicit full reset (new canonical core).
  let factoryAddress = existing.FACTORY;
  if (!allowFullRedeploy && (await hasCode(factoryAddress))) {
    console.log("Reusing canonical Factory:", factoryAddress);
  } else {
    if (allowFullRedeploy && factoryAddress) {
      console.warn(
        `[deploy] WARNING: ALLOW_REDEPLOY=1 — replacing canonical Factory ${factoryAddress}; old pairs will be orphaned.`,
      );
    }
    const Factory = await ethers.getContractFactory(FACTORY_FQN);
    const factory = await Factory.deploy(deployer.address, factoryOverrides);
    await factory.waitForDeployment();
    factoryAddress = await factory.getAddress();
    console.log("Factory:", factoryAddress);
    console.log(
      "Factory tx:",
      factory.deploymentTransaction()?.hash ?? "unknown",
    );
  }

  let routerAddress = existing.ROUTER;
  let reuseRouter = !allowFullRedeploy && (await hasCode(routerAddress));
  if (reuseRouter && routerAddress) {
    const routerCheck = new ethers.Contract(
      routerAddress,
      [
        "function factory() view returns (address)",
        "function WETH() view returns (address)",
      ],
      ethers.provider,
    );
    const [routerFactory, routerWeth] = await Promise.all([
      routerCheck.factory(),
      routerCheck.WETH(),
    ]);
    if (
      routerFactory.toLowerCase() !== factoryAddress!.toLowerCase() ||
      routerWeth.toLowerCase() !== chain.wgasAddress.toLowerCase()
    ) {
      console.warn(
        "[deploy] existing Router does not point at the canonical Factory/WGAS; deploying a new canonical Router",
      );
      reuseRouter = false;
    }
  }
  if (reuseRouter && routerAddress) {
    console.log("Reusing canonical Router:", routerAddress);
  } else {
    const Router = await ethers.getContractFactory(ROUTER_FQN);
    const router = await Router.deploy(
      factoryAddress,
      chain.wgasAddress,
      routerOverrides,
    );
    await router.waitForDeployment();
    routerAddress = await router.getAddress();
    console.log("Router:", routerAddress);
    console.log(
      "Router tx:",
      router.deploymentTransaction()?.hash ?? "unknown",
    );
  }

  // Restricted factory for DuoLaunch sale pairs. Pair code, salt and init code
  // hash are identical to the canonical factory, but only DuoLaunch can create
  // a pair. The canonical Factory/Router stay untouched.
  const DuoLaunchFactory = await ethers.getContractFactory(
    DUOLAUNCH_FACTORY_FQN,
  );
  const duoLaunchFactory = await DuoLaunchFactory.deploy(
    deployer.address,
    factoryAddress,
    factoryOverrides,
  );
  await duoLaunchFactory.waitForDeployment();
  const duoLaunchFactoryAddress = await duoLaunchFactory.getAddress();
  console.log("DuoLaunchFactory:", duoLaunchFactoryAddress);
  console.log(
    "DuoLaunchFactory tx:",
    duoLaunchFactory.deploymentTransaction()?.hash ?? "unknown",
  );

  // Canonical Router02, pointing at the restricted factory. No router code
  // changes; pairFor uses the new factory address + canonical init code hash.
  const LaunchRouter = await ethers.getContractFactory(ROUTER_FQN);
  const launchRouter = await LaunchRouter.deploy(
    duoLaunchFactoryAddress,
    chain.wgasAddress,
    routerOverrides,
  );
  await launchRouter.waitForDeployment();
  const launchRouterAddress = await launchRouter.getAddress();
  console.log("DuoLaunchRouter:", launchRouterAddress);
  console.log(
    "DuoLaunchRouter tx:",
    launchRouter.deploymentTransaction()?.hash ?? "unknown",
  );

  // deploy duoLaunch.cs
  const LaunchOverrides = await buildTxOverrides(
    ethers.provider,
    chain,
    3_000_000n,
  );
  const Launch = await ethers.getContractFactory(DUOLAUNCH_FQN);
  const LaunchRes = await Launch.deploy(
    duoLaunchFactoryAddress,
    chain.wgasAddress,
    LaunchOverrides,
  );
  await LaunchRes.waitForDeployment();
  const DuoLaunchAddress = await LaunchRes.getAddress();
  console.log("DuoLaunch:", DuoLaunchAddress);
  console.log("tx:", LaunchRes.deploymentTransaction()?.hash ?? "unknown");

  // Wire the one-time DuoLaunch address. DuoLaunchFactory was constructed
  // against the canonical swap factory, so both canonical and launch pairs
  // follow canonical `feeTo` directly with no mirroring step or drift.
  const wireOverrides = await buildTxOverrides(
    ethers.provider,
    chain,
    150_000n,
  );
  await duoLaunchFactory.setDuoLaunch(DuoLaunchAddress, wireOverrides);
  console.log("DuoLaunchFactory.duoLaunch:", await duoLaunchFactory.duoLaunch());
  console.log(
    "DuoLaunchFactory.canonicalFactory:",
    await duoLaunchFactory.canonicalFactory(),
  );
  console.log("DuoLaunchFactory.feeTo:", await duoLaunchFactory.feeTo());

  const saved = saveDeployedAddresses(
    {
      FACTORY: factoryAddress,
      ROUTER: routerAddress,
      BONDING: DuoLaunchAddress,
      DUOLAUNCH_FACTORY: duoLaunchFactoryAddress,
      DUOLAUNCH_ROUTER: launchRouterAddress,
      WGAS: chain.wgasAddress,
    },
    hre.network.name,
    { replace: true },
  );
  console.log("\nSaved deployed contract addresses:");
  console.log(JSON.stringify(saved, null, 2));
  console.log(
    `\nNext: npm run ${hre.network.name === "anvil" ? "anvil" : hre.network.name === "neoxTestnet" ? "testnet" : "mainnet"}:verify, then rebuild/redeploy web and restart the indexer.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
