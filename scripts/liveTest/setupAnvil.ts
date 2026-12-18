import hre from "hardhat";
const { ethers } = hre;
import * as fs from "fs";
import { ANVIL_DEPLOYED_PATH, MAINNET_DEPLOYED_PATH } from "./addresses";
import { clearDeployedAddresses, saveXContracts } from "../xContracts";

function readJson(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function pickAddress(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (
      typeof candidate === "string" &&
      candidate.trim() !== "" &&
      ethers.isAddress(candidate.trim())
    ) {
      return candidate.trim();
    }
  }
  return null;
}

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "\n");

  // 1. Resolve WGAS: previous Anvil run -> mainnet deployment -> env.
  //    Anvil forks NeoX mainnet, so the mainnet WGAS address is the one that
  //    exists on-chain. deployed.json itself never carries a WGAS entry.
  const previousAnvil = readJson(ANVIL_DEPLOYED_PATH);
  const frontendDeployed = readJson(MAINNET_DEPLOYED_PATH);

  // A previous local anvil run may have written a WETH9 address that does not
  // exist on a fresh NeoX fork, so pick the first candidate that actually has
  // code on the connected chain.
  const wgasCandidates = [
    previousAnvil.WGAS,
    frontendDeployed.WGAS,
    frontendDeployed.WGAS_ADDRESS,
    process.env.ANVIL_WGAS_ADDRESS,
    process.env.NEOX_MAINNET_WGAS_ADDRESS,
  ]
    .map((candidate) => pickAddress(candidate))
    .filter((candidate): candidate is string => Boolean(candidate));

  let wgasAddr: string | null = null;
  for (const candidate of [...new Set(wgasCandidates)]) {
    const code = await ethers.provider.getCode(candidate);
    if (code !== "0x") {
      wgasAddr = candidate;
      break;
    }
  }
  if (!wgasAddr) {
    throw new Error(
      "WGAS address not found on this chain: set ANVIL_WGAS_ADDRESS or " +
        "NEOX_MAINNET_WGAS_ADDRESS in .env",
    );
  }
  console.log("1. Using WGAS from fork:", wgasAddr, "(code: OK)");

  // Fresh redeploy: clear old anvil deployment history (including stale
  // STAKING / token keys) before deploying this chain's contracts.
  clearDeployedAddresses(hre.network.name);

  // 2. Deploy Factory
  console.log("2. Deploying UniswapV2Factory...");
  const Factory = await ethers.getContractFactory("contracts/UniswapV2Factory.sol:UniswapV2Factory");
  const factory = await Factory.deploy(deployer.address);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  console.log("   Factory:", factoryAddr);

  // 3. Deploy Router
  console.log("3. Deploying UniswapV2Router02...");
  const Router = await ethers.getContractFactory("contracts/UniswapV2Router02.sol:UniswapV2Router02");
  const router = await Router.deploy(factoryAddr, wgasAddr);
  await router.waitForDeployment();
  const routerAddr = await router.getAddress();
  console.log("   Router:", routerAddr);

  // 4. Deploy the restricted factory used for sale pairs.
  console.log("4. Deploying DuoLaunchFactory...");
  const LaunchFactory = await ethers.getContractFactory(
    "contracts/uniFactory/DuoLaunchFactory.sol:DuoLaunchFactory",
  );
  const launchFactory = await LaunchFactory.deploy(deployer.address, factoryAddr);
  await launchFactory.waitForDeployment();
  const launchFactoryAddr = await launchFactory.getAddress();
  console.log("   DuoLaunchFactory:", launchFactoryAddr);
  const launchCanonicalFactory = await launchFactory.canonicalFactory();
  if (launchCanonicalFactory.toLowerCase() !== factoryAddr.toLowerCase()) {
    throw new Error(
      `DuoLaunchFactory.canonicalFactory() = ${launchCanonicalFactory}, expected ${factoryAddr}`,
    );
  }
  console.log("   DuoLaunchFactory.canonicalFactory:", launchCanonicalFactory);

  // 5. Deploy the canonical Router02 against the restricted factory.
  console.log("5. Deploying DuoLaunchRouter...");
  const LaunchRouter = await ethers.getContractFactory(
    "contracts/UniswapV2Router02.sol:UniswapV2Router02",
  );
  const launchRouter = await LaunchRouter.deploy(launchFactoryAddr, wgasAddr);
  await launchRouter.waitForDeployment();
  const launchRouterAddr = await launchRouter.getAddress();
  console.log("   DuoLaunchRouter:", launchRouterAddr);

  // 6. Deploy Pump (DuoLaunch)
  console.log("6. Deploying DuoLaunch...");
  const Pump = await ethers.getContractFactory("contracts/duoLaunch/DuoLaunch.sol:DuoLaunch");
  const pump = await Pump.deploy(launchFactoryAddr, wgasAddr);
  await pump.waitForDeployment();
  const pumpAddr = await pump.getAddress();
  console.log("   Pump:", pumpAddr);

  // 7. Wire the one-time DuoLaunch address on the restricted factory.
  await (await launchFactory.setDuoLaunch(pumpAddr)).wait();
  console.log("   DuoLaunchFactory.duoLaunch:", await launchFactory.duoLaunch());

  // 8. Save local-only addresses (same uppercase schema as deployed.json).
  //    deployed.json stays untouched: it is the frontend/deploy-scripts file
  //    and must not absorb Anvil addresses.
  const saved = {
    FACTORY: factoryAddr,
    ROUTER: routerAddr,
    BONDING: pumpAddr,
    DUOLAUNCH_FACTORY: launchFactoryAddr,
    DUOLAUNCH_ROUTER: launchRouterAddr,
    WGAS: wgasAddr,
  };
  fs.writeFileSync(ANVIL_DEPLOYED_PATH, JSON.stringify(saved, null, 2) + "\n");
  console.log(`\n8. Saved ${ANVIL_DEPLOYED_PATH}`);
  console.log(JSON.stringify(saved, null, 2));
  const frontendAddresses: Record<string, string> = {
    FACTORY: factoryAddr,
    ROUTER: routerAddr,
    BONDING: pumpAddr,
    DUOLAUNCH_FACTORY: launchFactoryAddr,
    DUOLAUNCH_ROUTER: launchRouterAddr,
    WGAS: wgasAddr,
  };
  saveXContracts(frontendAddresses, hre.network.name, { replace: true });

  console.log("\n✅ Anvil setup complete!");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Setup failed:", err.message ?? err);
    process.exit(1);
  });
