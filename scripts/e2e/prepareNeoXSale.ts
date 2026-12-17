/**
 * E2E fixture (NeoX/Anvil): create + graduate a DuoLaunch sale, then create an
 * attacker pair on the canonical factory so the dual-factory isolation can be
 * exercised from the UI.
 *
 * Prints: FIXTURE_JSON:{...}
 * Usage: npx hardhat run scripts/e2e/prepareNeoXSale.ts --network anvil
 */
import hre from "hardhat";
const { ethers } = hre;
import * as fs from "fs";
import * as path from "path";
import { loadDeployed } from "../liveTest/addresses";

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const ROUTER = [
  "function addLiquidityETH(address token,uint256 amountTokenDesired,uint256 amountTokenMin,uint256 amountETHMin,address to,uint256 deadline) payable returns (uint256 amountToken,uint256 amountETH,uint256 liquidity)",
];

async function main() {
  const deployed = loadDeployed();
  const [deployer] = await ethers.getSigners();

  const launchFactory = await ethers.getContractAt(
    "DuoLaunchFactory",
    deployed.DUOLAUNCH_FACTORY as string,
  );
  const pump = await ethers.getContractAt("DuoLaunch", deployed.BONDING as string);
  const canonicalFactory = await ethers.getContractAt(
    "UniswapV2Factory",
    deployed.FACTORY as string,
  );
  const canonicalRouter = new ethers.Contract(
    deployed.ROUTER as string,
    ROUTER,
    deployer,
  );

  const targetRaise = ethers.parseEther("1");
  const name = `E2E${Date.now().toString(36).toUpperCase().slice(-5)}`;
  const tx = await pump.createSale(
    name,
    name.slice(0, 8),
    8000,
    targetRaise,
    "",
    "",
    "",
    "",
  );
  const receipt = await tx.wait();
  const created = receipt!.logs
    .map((log: any) => {
      try {
        return pump.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((parsed: any) => parsed?.name === "SaleCreated");
  if (!created) throw new Error("SaleCreated event missing");
  const token = created.args.token as string;

  const sale = await pump.getSale(token);
  const remaining = BigInt(sale.targetRaise) - BigInt(sale.GASRaised);
  const gradTx = await pump.buy(token, 0n, { value: remaining + ethers.parseEther("0.01") });
  await gradTx.wait();

  const officialPair = await launchFactory.getPair(token, deployed.WGAS as string);
  if (officialPair === ethers.ZeroAddress) {
    throw new Error("official pair missing after graduation");
  }

  // Attacker / unrelated pair on the canonical factory.
  await (await canonicalFactory.createPair(token, deployed.WGAS as string)).wait();
  const canonicalPair = await canonicalFactory.getPair(
    token,
    deployed.WGAS as string,
  );

  const tokenContract = new ethers.Contract(token, ERC20, deployer);
  const decimals = Number(await tokenContract.decimals());
  const balance = await tokenContract.balanceOf(deployer.address);
  const tokenAmount = balance / 10n;
  if (tokenAmount > 0n) {
    await (await tokenContract.approve(deployed.ROUTER as string, tokenAmount)).wait();
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    await (
      await canonicalRouter.addLiquidityETH(
        token,
        tokenAmount,
        0,
        0,
        deployer.address,
        deadline,
        { value: ethers.parseEther("0.01") },
      )
    ).wait();
  }

  const fixture = {
    chain: "neox",
    token,
    name,
    symbol: await tokenContract.symbol(),
    decimals,
    officialPair,
    canonicalPair,
    wgas: deployed.WGAS,
    router: deployed.DUOLAUNCH_ROUTER,
    canonicalRouter: deployed.ROUTER,
    creator: deployer.address,
    createdAt: Math.floor(Date.now() / 1000),
  };

  const outDir = process.env.E2E_STATE_DIR || "/tmp/opencode/duo-e2e";
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "neox-fixture.json"),
    JSON.stringify(fixture, null, 2) + "\n",
  );
  process.stdout.write(`FIXTURE_JSON:${JSON.stringify(fixture)}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
