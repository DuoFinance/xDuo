import { expect } from "chai";
import hre, { ethers } from "hardhat";
import {
  DuoLaunch__factory,
  DuoLaunchFactory__factory,
  TokenTemplate__factory,
  UniswapV2Factory__factory,
  UniswapV2Pair__factory,
  UniswapV2Router02__factory,
} from "../typechain-types";

describe("DuoLaunchFactory — migration pair isolation", function () {
  type Signer = Awaited<ReturnType<typeof ethers.getSigners>>[number];

  let owner: Signer;
  let attacker: Signer;
  let user: Signer;

  let weth: any;
  let canonicalFactory: ReturnType<typeof UniswapV2Factory__factory.connect>;
  let launchFactory: ReturnType<typeof DuoLaunchFactory__factory.connect>;
  let duoLaunchRouter: ReturnType<typeof UniswapV2Router02__factory.connect>;
  let duoLaunch: ReturnType<typeof DuoLaunch__factory.connect>;

  let tokenAddr: string;
  let token: ReturnType<typeof TokenTemplate__factory.connect>;
  let pairInitCodeHash: string;

  const GRADUATION_BPS = 8000;
  const TARGET_RAISE = ethers.parseEther("1000");

  async function deploy() {
    [owner, attacker, user] = await ethers.getSigners();
    for (const signer of [owner, attacker, user]) {
      await ethers.provider.send("hardhat_setBalance", [
        signer.address,
        "0x152D02C7E14AF6800000",
      ]);
    }

    const WETH = await ethers.getContractFactory("WETH9");
    weth = await WETH.deploy();
    await weth.waitForDeployment();

    canonicalFactory = await new UniswapV2Factory__factory(owner).deploy(
      owner.address,
    );
    await canonicalFactory.waitForDeployment();

    launchFactory = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
    );
    await launchFactory.waitForDeployment();

    duoLaunchRouter = await new UniswapV2Router02__factory(owner).deploy(
      await launchFactory.getAddress(),
      await weth.getAddress(),
    );
    await duoLaunchRouter.waitForDeployment();

    duoLaunch = await new DuoLaunch__factory(owner).deploy(
      await launchFactory.getAddress(),
      await weth.getAddress(),
    );
    await duoLaunch.waitForDeployment();
    await launchFactory.setDuoLaunch(await duoLaunch.getAddress());

    const tx = await duoLaunch.createSale(
      "Migration Token",
      "MIG",
      GRADUATION_BPS,
      TARGET_RAISE,
      "",
      "",
      "",
      "",
    );
    const receipt = await tx.wait();
    const log = receipt!.logs
      .map((l: any) => {
        try {
          return duoLaunch.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p: any) => p?.name === "SaleCreated");
    tokenAddr = log!.args.token as string;
    token = TokenTemplate__factory.connect(tokenAddr, owner);

    const artifact = await hre.artifacts.readArtifact(
      "contracts/UniswapV2Pair.sol:UniswapV2Pair",
    );
    pairInitCodeHash = ethers.keccak256(artifact.bytecode);
  }

  async function graduate(signer: Signer) {
    const sale = await duoLaunch.getSale(tokenAddr);
    const remaining = sale.targetRaise - sale.GASRaised;
    const tx = await duoLaunch
      .connect(signer)
      .buy(tokenAddr, 0n, { value: remaining });
    const receipt = await tx.wait();
    const log = receipt!.logs
      .map((l: any) => {
        try {
          return duoLaunch.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p: any) => p?.name === "SaleGraduated");
    expect(log).to.not.be.undefined;
    return log!.args.pair as string;
  }

  function predictedPair(): string {
    const [token0, token1] =
      tokenAddr.toLowerCase() < (weth.target as string).toLowerCase()
        ? [tokenAddr, weth.target as string]
        : [weth.target as string, tokenAddr];
    const salt = ethers.keccak256(
      ethers.solidityPacked(["address", "address"], [token0, token1]),
    );
    return ethers.getCreate2Address(
      launchFactory.target as string,
      salt,
      pairInitCodeHash,
    );
  }

  beforeEach(async function () {
    await deploy();
  });

  it("only DuoLaunch can create a pair", async function () {
    const wethAddr = await weth.getAddress();

    await expect(
      launchFactory.connect(attacker).createPair(tokenAddr, wethAddr),
    ).to.be.revertedWith("UniswapV2: ONLY_DUOLAUNCH");

    expect(await launchFactory.getPair(tokenAddr, wethAddr)).to.equal(
      ethers.ZeroAddress,
    );
  });

  it("rejects router liquidity before graduation", async function () {
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    await expect(
      duoLaunchRouter.addLiquidityETH(
        tokenAddr,
        ethers.parseEther("1"),
        0,
        0,
        owner.address,
        deadline,
        { value: ethers.parseEther("1") },
      ),
    ).to.be.revertedWith("UniswapV2: ONLY_DUOLAUNCH");
  });

  it("one-time wiring cannot be replaced and gates sale creation", async function () {
    await expect(
      launchFactory.connect(attacker).setDuoLaunch(attacker.address),
    ).to.be.revertedWith("UniswapV2: FORBIDDEN");
    await expect(
      launchFactory.setDuoLaunch(user.address),
    ).to.be.revertedWith("UniswapV2: ALREADY_SET");

    // A DuoLaunch wired to an unwired factory cannot open a sale.
    const unwired = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
    );
    await unwired.waitForDeployment();
    const strandedLaunch = await new DuoLaunch__factory(owner).deploy(
      await unwired.getAddress(),
      await weth.getAddress(),
    );
    await strandedLaunch.waitForDeployment();

    await expect(
      strandedLaunch.createSale(
        "Stranded",
        "STR",
        GRADUATION_BPS,
        TARGET_RAISE,
        "",
        "",
        "",
        "",
      ),
    ).to.be.reverted;
  });

  it("ignores a pre-seeded canonical-factory pair", async function () {
    const wethAddr = await weth.getAddress();

    // Attacker sees the sale token and pre-creates + seeds the canonical pair.
    await duoLaunch.connect(user).buy(tokenAddr, 0n, {
      value: ethers.parseEther("10"),
    });
    const userTokens = await token.balanceOf(user.address);
    await canonicalFactory
      .connect(attacker)
      .createPair(tokenAddr, wethAddr);
    const canonicalPairAddr = await canonicalFactory.getPair(
      tokenAddr,
      wethAddr,
    );
    const canonicalPair = UniswapV2Pair__factory.connect(
      canonicalPairAddr,
      attacker,
    );

    await token.connect(user).transfer(canonicalPairAddr, userTokens / 2n);
    await weth.connect(attacker).deposit({ value: ethers.parseEther("1") });
    await weth
      .connect(attacker)
      .transfer(canonicalPairAddr, ethers.parseEther("1"));
    await canonicalPair.connect(attacker).mint(attacker.address);

    const [r0Before, r1Before] = await canonicalPair.getReserves();
    expect(r0Before).to.be.gt(0n);
    expect(r1Before).to.be.gt(0n);
    expect(await canonicalPair.balanceOf(attacker.address)).to.be.gt(0n);

    // Graduation must use the restricted factory's fresh pair, not this one.
    const migrationPairAddr = await graduate(owner);
    expect(migrationPairAddr).to.not.equal(canonicalPairAddr);
    expect(await launchFactory.getPair(tokenAddr, wethAddr)).to.equal(
      migrationPairAddr,
    );
    expect(
      await canonicalFactory.getPair(tokenAddr, wethAddr),
    ).to.equal(canonicalPairAddr);

    // The attacker's canonical LP position is untouched and earns nothing.
    const [r0After, r1After] = await canonicalPair.getReserves();
    expect(r0After).to.equal(r0Before);
    expect(r1After).to.equal(r1Before);

    const migrationPair = UniswapV2Pair__factory.connect(
      migrationPairAddr,
      owner,
    );
    const supply = await migrationPair.totalSupply();
    expect(supply).to.be.gt(0n);
    expect(await migrationPair.balanceOf(ethers.ZeroAddress)).to.equal(supply);
  });

  it("locks pre-sent donations into the burned first mint", async function () {
    const wethAddr = await weth.getAddress();
    const predicted = predictedPair();

    // Donations sent before the pair exists are included in the first mint.
    await duoLaunch.connect(user).buy(tokenAddr, 0n, {
      value: ethers.parseEther("5"),
    });
    const donation = (await token.balanceOf(user.address)) / 4n;
    await token.connect(user).transfer(predicted, donation);
    await weth.connect(attacker).deposit({ value: ethers.parseEther("2") });
    await weth.connect(attacker).transfer(predicted, ethers.parseEther("2"));

    const migrationPairAddr = await graduate(owner);
    expect(migrationPairAddr).to.equal(predicted);

    const migrationPair = UniswapV2Pair__factory.connect(
      migrationPairAddr,
      owner,
    );
    const supply = await migrationPair.totalSupply();
    const burned = await migrationPair.balanceOf(ethers.ZeroAddress);

    expect(burned).to.equal(supply);
    expect(await migrationPair.balanceOf(attacker.address)).to.equal(0n);
    expect(await migrationPair.balanceOf(await duoLaunch.getAddress())).to.equal(
      0n,
    );
  });

  it("deploys the pair at the canonical CREATE2 address and the router can use it", async function () {
    const wethAddr = await weth.getAddress();
    const predicted = predictedPair();

    const pairAddr = await graduate(owner);
    expect(pairAddr).to.equal(predicted);

    const pair = UniswapV2Pair__factory.connect(pairAddr, owner);
    const [reserve0, reserve1] = await pair.getReserves();
    expect(reserve0).to.be.gt(0n);
    expect(reserve1).to.be.gt(0n);

    // The canonical Router02 deployed against the restricted factory resolves
    // the pair, so the UI needs no custom router code.
    const amounts = await duoLaunchRouter.getAmountsOut(
      ethers.parseEther("1"),
      [wethAddr, tokenAddr],
    );
    expect(amounts[1]).to.be.gt(0n);
  });

  it("delegates feeTo to the canonical factory once wired", async function () {
    const canonicalAddr = await canonicalFactory.getAddress();

    await expect(
      launchFactory.connect(attacker).setCanonicalFactory(canonicalAddr),
    ).to.be.revertedWith("UniswapV2: FORBIDDEN");

    await launchFactory.setCanonicalFactory(canonicalAddr);
    expect(await launchFactory.canonicalFactory()).to.equal(canonicalAddr);
    expect(await launchFactory.feeTo()).to.equal(
      await canonicalFactory.feeTo(),
    );

    // Canonical governance is now the single control point: changing feeTo on
    // the canonical factory immediately changes it here.
    await canonicalFactory.setFeeTo(user.address);
    expect(await launchFactory.feeTo()).to.equal(user.address);
    await canonicalFactory.setFeeTo(attacker.address);
    expect(await launchFactory.feeTo()).to.equal(attacker.address);

    // One-time wiring; the local fallback setter is disabled afterwards.
    await expect(
      launchFactory.setCanonicalFactory(canonicalAddr),
    ).to.be.revertedWith("UniswapV2: ALREADY_SET");
    await expect(launchFactory.setFeeTo(user.address)).to.be.revertedWith(
      "UniswapV2: CANONICAL_FEE_TO",
    );
  });

  it("rejects a zero canonical factory", async function () {
    await expect(
      launchFactory.setCanonicalFactory(ethers.ZeroAddress),
    ).to.be.revertedWith("UniswapV2: ZERO_ADDRESS");
  });
});
