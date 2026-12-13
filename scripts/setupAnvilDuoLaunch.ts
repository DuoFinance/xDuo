import hre, { ethers } from "hardhat";
import { loadDeployed } from "./liveTest/addresses";
import { saveDeployedAddresses } from "./xContracts";

/**
 * Anvil test fixture:
 *   - create DUO via DuoLaunch with targetRaise = 1000 GAS and P = 99%;
 *   - atomically buy the whole sale allocation (createAndBuy) so graduation
 *     happens in the same tx and the initial LP is burned;
 *   - print DUO + DUOGAS and the ANVIL_DUO / ANVIL_LP_TOKEN env names for the
 *     staking deployment.
 *
 * The buyer is the anvil default signer (account 0).
 */
async function main() {
  if (hre.network.name !== "anvil") {
    throw new Error(`This script is for anvil; got "${hre.network.name}"`);
  }

  const [buyer] = await ethers.getSigners();
  const deployed = loadDeployed("anvil");
  const bonding = deployed.BONDING;
  const launchFactory = deployed.DUOLAUNCH_FACTORY;
  const wgas = deployed.WGAS;

  for (const [label, address] of [
    ["DuoLaunch/BONDING", bonding],
    ["DuoLaunchFactory", launchFactory],
    ["WGAS", wgas],
  ] as const) {
    if (!address || !ethers.isAddress(address)) {
      throw new Error(`Missing/invalid ${label} in deployed.anvil.json`);
    }
    const code = await ethers.provider.getCode(address);
    if (code === "0x") {
      throw new Error(`${label} has no code at ${address} on anvil`);
    }
  }

  const graduationBps = 9900n;
  const targetRaise = ethers.parseEther("1000");
  const totalSupply = ethers.parseEther("1000000000");
  const maxTokens = (totalSupply * graduationBps) / 10000n;
  // A small buffer covers rounding / a non-zero canonical fee; the excess is
  // refunded to the EOA buyer.
  const value = targetRaise + ethers.parseEther("10");

  const duoLaunch: any = await ethers.getContractAt("DuoLaunch", bonding);

  console.log("Network:", hre.network.name);
  console.log("Buyer:", buyer.address);
  console.log("DuoLaunch:", bonding);
  console.log("WGAS:", wgas);
  console.log("graduationBps:", graduationBps.toString());
  console.log("targetRaise:", ethers.formatEther(targetRaise));
  console.log("maxTokens:", ethers.formatUnits(maxTokens, 18));

  const tx = await duoLaunch
    .connect(buyer)
    .createAndBuy(
      "DuoSwap",
      "DUO",
      graduationBps,
      targetRaise,
      maxTokens,
      "",
      "",
      "",
      "",
      { value },
    );
  const receipt = await tx.wait();
  console.log("createAndBuy tx:", tx.hash);

  const parsed = receipt!.logs
    .map((log: any) => {
      try {
        return duoLaunch.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .filter(Boolean) as any[];

  const created = parsed.find((event) => event.name === "SaleCreated");
  const graduated = parsed.find((event) => event.name === "SaleGraduated");
  if (!created) {
    throw new Error("SaleCreated event not found");
  }
  const token: string = created.args.token;
  if (!graduated) {
    throw new Error(
      "SaleGraduated event not found — buy did not reach the 99% cap",
    );
  }
  const pair: string = graduated.args.pair;

  const sale: any = await duoLaunch.getSale(token);
  const isGraduated = Boolean(sale.graduated ?? sale[7]);
  if (!isGraduated) {
    throw new Error("Sale is not graduated after createAndBuy");
  }

  const tokenContract: any = await ethers.getContractAt("TokenTemplate", token);
  const pairContract: any = await ethers.getContractAt("UniswapV2Pair", pair);
  const [duoBalance, lpBurned, pairSupply] = await Promise.all([
    tokenContract.balanceOf(buyer.address),
    pairContract.balanceOf(ethers.ZeroAddress),
    pairContract.totalSupply(),
  ]);

  if (duoBalance < maxTokens) {
    throw new Error(
      `buyer DUO balance ${ethers.formatUnits(duoBalance, 18)} < expected ${ethers.formatUnits(maxTokens, 18)}`,
    );
  }
  if (lpBurned === 0n) {
    throw new Error("initial LP was not burned");
  }

  saveDeployedAddresses({ DUO: token, DUOGAS: pair }, "anvil");

  console.log("SaleCreated token:", token);
  console.log("DuoLaunch pair:", pair);
  console.log("buyer DUO balance:", ethers.formatUnits(duoBalance, 18));
  console.log("LP burned:", ethers.formatUnits(lpBurned, 18));
  console.log("pair LP totalSupply:", ethers.formatUnits(pairSupply, 18));
  console.log(`OWNER=${buyer.address}`);
  console.log(`DUO=${token}`);
  console.log(`DUOGAS=${pair}`);
  console.log(`ANVIL_DUO=${token}`);
  console.log(`ANVIL_LP_TOKEN=${pair}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
