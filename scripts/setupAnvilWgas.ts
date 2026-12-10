import hre, { ethers } from "hardhat";
import { resolveChainByNetwork } from "../config/chains";
import { saveDeployedAddresses } from "./xContracts";

/**
 * Ensure the anvil test environment has a WGAS/WETH token.
 *
 * - If ANVIL_WGAS_ADDRESS (or the chain config fallback) already has code,
 *   reuse it (e.g. a NeoX mainnet fork).
 * - Otherwise deploy WETH9 and save it as WGAS.
 *
 * Prints the final address as WGAS_ADDRESS=0x... so the setup shell can
 * export it before running scripts/deploy.ts.
 */
async function main() {
  if (hre.network.name !== "anvil") {
    throw new Error(`This script is for anvil; got "${hre.network.name}"`);
  }

  const chain = resolveChainByNetwork("anvil");
  let wgas = chain.wgasAddress;

  if (!wgas || !ethers.isAddress(wgas)) {
    wgas = "";
  }

  if (wgas) {
    const code = await ethers.provider.getCode(wgas);
    if (code !== "0x") {
      console.log("Reusing existing WGAS:", wgas);
      saveDeployedAddresses({ WGAS: wgas }, "anvil");
      console.log(`WGAS_ADDRESS=${wgas}`);
      return;
    }
    console.log("Configured WGAS has no code on this anvil:", wgas);
  }

  console.log("Deploying WETH9 as WGAS...");
  const WETH = await ethers.getContractFactory("WETH9");
  const weth = await WETH.deploy();
  await weth.waitForDeployment();
  wgas = await weth.getAddress();
  console.log("WGAS:", wgas);
  console.log("Deploy tx:", weth.deploymentTransaction()?.hash ?? "unknown");

  saveDeployedAddresses({ WGAS: wgas }, "anvil");
  console.log(`WGAS_ADDRESS=${wgas}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
