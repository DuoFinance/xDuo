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
      await canonicalFactory.getAddress(),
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

  it("rejects EOA and wrong-factory duoLaunch wiring", async function () {
    const fresh = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
      await canonicalFactory.getAddress(),
    );
    await fresh.waitForDeployment();

    await expect(
      fresh.setDuoLaunch(ethers.ZeroAddress),
    ).to.be.revertedWith("UniswapV2: ZERO_ADDRESS");
    await expect(
      fresh.setDuoLaunch(user.address),
    ).to.be.revertedWith("UniswapV2: NOT_CONTRACT");
    // duoLaunch is a real contract but was constructed for launchFactory.
    await expect(
      fresh.setDuoLaunch(await duoLaunch.getAddress()),
    ).to.be.revertedWith("UniswapV2: WRONG_FACTORY");

    const freshLaunch = await new DuoLaunch__factory(owner).deploy(
      await fresh.getAddress(),
      await weth.getAddress(),
    );
    await freshLaunch.waitForDeployment();
    await fresh.setDuoLaunch(await freshLaunch.getAddress());
    expect(await fresh.duoLaunch()).to.equal(await freshLaunch.getAddress());
  });

  it("allows correcting duoLaunch before the first pair, then locks it", async function () {
    await expect(
      launchFactory.connect(attacker).setDuoLaunch(attacker.address),
    ).to.be.revertedWith("UniswapV2: FORBIDDEN");

    const altLaunch = await new DuoLaunch__factory(owner).deploy(
      await launchFactory.getAddress(),
      await weth.getAddress(),
    );
    await altLaunch.waitForDeployment();

    // A wrong-but-valid DuoLaunch contract for this factory can be corrected
    // while no pair exists yet.
    await launchFactory.setDuoLaunch(await altLaunch.getAddress());
    expect(await launchFactory.duoLaunch()).to.equal(await altLaunch.getAddress());
    await launchFactory.setDuoLaunch(await duoLaunch.getAddress());
    expect(await launchFactory.duoLaunch()).to.equal(await duoLaunch.getAddress());

    // After the first pair is created the wiring is immutable.
    await graduate(owner);
    await expect(
      launchFactory.setDuoLaunch(await altLaunch.getAddress()),
    ).to.be.revertedWith("UniswapV2: ALREADY_SET");
  });

  it("rejects zero feeToSetter so wiring cannot be bricked", async function () {
    const fresh = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
      await canonicalFactory.getAddress(),
    );
    await fresh.waitForDeployment();
    const freshLaunch = await new DuoLaunch__factory(owner).deploy(
      await fresh.getAddress(),
      await weth.getAddress(),
    );
    await freshLaunch.waitForDeployment();

    await expect(
      fresh.setFeeToSetter(ethers.ZeroAddress),
    ).to.be.revertedWith("UniswapV2: ZERO_ADDRESS");

    // Rotating to a non-zero setter still lets the new setter wire DuoLaunch.
    await fresh.setFeeToSetter(user.address);
    expect(await fresh.feeToSetter()).to.equal(user.address);
    await expect(
      fresh.connect(owner).setDuoLaunch(await freshLaunch.getAddress()),
    ).to.be.revertedWith("UniswapV2: FORBIDDEN");
    await fresh.connect(user).setDuoLaunch(await freshLaunch.getAddress());
    expect(await fresh.duoLaunch()).to.equal(await freshLaunch.getAddress());
  });

  it("gates sale creation before duoLaunch is wired", async function () {
    // A DuoLaunch wired to a factory without its DuoLaunch address cannot open
    // a sale; correcting the factory wiring restores createSale.
    const unwired = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
      await canonicalFactory.getAddress(),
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
    ).to.be.revertedWith("FACTORY_NOT_WIRED");

    await unwired.setDuoLaunch(await strandedLaunch.getAddress());
    await expect(
      strandedLaunch.createSale(
        "Recovered",
        "REC",
        GRADUATION_BPS,
        TARGET_RAISE,
        "",
        "",
        "",
        "",
      ),
    ).to.emit(strandedLaunch, "SaleCreated");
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

  it("delegates feeTo to the canonical factory from construction", async function () {
    const canonicalAddr = await canonicalFactory.getAddress();

    expect(await launchFactory.canonicalFactory()).to.equal(canonicalAddr);
    expect(await launchFactory.feeTo()).to.equal(
      await canonicalFactory.feeTo(),
    );

    // Canonical governance is the single control point: changing feeTo on
    // the canonical factory immediately changes it here.
    await canonicalFactory.setFeeTo(user.address);
    expect(await launchFactory.feeTo()).to.equal(user.address);
    await canonicalFactory.setFeeTo(attacker.address);
    expect(await launchFactory.feeTo()).to.equal(attacker.address);

    // Direct feeTo mutation on the launch factory is disabled.
    await expect(launchFactory.setFeeTo(user.address)).to.be.revertedWith(
      "UniswapV2: CANONICAL_FEE_TO",
    );
    await expect(
      launchFactory.connect(attacker).setFeeTo(user.address),
    ).to.be.revertedWith("UniswapV2: FORBIDDEN");
  });

  it("rejects zero constructor wiring", async function () {
    const canonicalAddr = await canonicalFactory.getAddress();
    await expect(
      new DuoLaunchFactory__factory(owner).deploy(
        owner.address,
        ethers.ZeroAddress,
      ),
    ).to.be.revertedWith("UniswapV2: ZERO_ADDRESS");
    await expect(
      new DuoLaunchFactory__factory(owner).deploy(
        ethers.ZeroAddress,
        canonicalAddr,
      ),
    ).to.be.revertedWith("UniswapV2: ZERO_ADDRESS");
  });

  it("sends protocol fees to canonical feeTo for canonical and launch pairs", async function () {
    const wethAddr = await weth.getAddress();
    const feeRecipient = user.address;

    async function swapExactIn(
      pair: ReturnType<typeof UniswapV2Pair__factory.connect>,
      tokenIn: string,
      amountIn: bigint,
      to: string,
    ) {
      const [r0, r1] = await pair.getReserves();
      const token0 = (await pair.token0()).toLowerCase();
      const amountInWithFee = amountIn * 997n;
      const reserveIn = token0 === tokenIn.toLowerCase() ? r0 : r1;
      const reserveOut = token0 === tokenIn.toLowerCase() ? r1 : r0;
      const amountOut =
        (amountInWithFee * reserveOut) / (reserveIn * 1000n + amountInWithFee);
      const isToken0 = token0 === tokenIn.toLowerCase();
      await pair.swap(
        isToken0 ? 0n : amountOut,
        isToken0 ? amountOut : 0n,
        to,
        "0x",
      );
    }

    async function seedAndTriggerProtocolFee(
      pair: ReturnType<typeof UniswapV2Pair__factory.connect>,
      tokenContract: ReturnType<typeof TokenTemplate__factory.connect>,
      tokenAddress: string,
    ) {
      const mintToken = ethers.parseEther("10");
      const mintWeth = ethers.parseEther("10");

      // First liquidity event after enabling feeTo initializes kLast.
      await tokenContract.transfer(await pair.getAddress(), mintToken);
      await weth.deposit({ value: mintWeth });
      await weth.transfer(await pair.getAddress(), mintWeth);
      await pair.mint(owner.address);

      // Grow k via swap.
      await tokenContract.transfer(await pair.getAddress(), mintToken);
      await swapExactIn(pair, tokenAddress, mintToken, owner.address);

      // Next liquidity event mints protocol LP to feeTo.
      await tokenContract.transfer(await pair.getAddress(), mintToken);
      await weth.deposit({ value: mintWeth });
      await weth.transfer(await pair.getAddress(), mintWeth);
      await pair.mint(owner.address);
    }

    // Canonical swapFactory pair path.
    const canonicalToken = await new TokenTemplate__factory(owner).deploy(
      "Canonical Token",
      "CAN",
      ethers.parseEther("1000000"),
      owner.address,
    );
    await canonicalToken.waitForDeployment();
    const canonicalTokenAddr = await canonicalToken.getAddress();
    await canonicalFactory.createPair(canonicalTokenAddr, wethAddr);
    const canonicalPairAddr = await canonicalFactory.getPair(
      canonicalTokenAddr,
      wethAddr,
    );
    const canonicalPair = UniswapV2Pair__factory.connect(
      canonicalPairAddr,
      owner,
    );
    const initialLiquidity = ethers.parseEther("100");
    await canonicalToken.transfer(canonicalPairAddr, initialLiquidity);
    await weth.deposit({ value: initialLiquidity });
    await weth.transfer(canonicalPairAddr, initialLiquidity);
    await canonicalPair.mint(owner.address);

    // Enable canonical feeTo; launch factory must follow immediately.
    await canonicalFactory.setFeeTo(feeRecipient);
    expect(await launchFactory.feeTo()).to.equal(feeRecipient);
    await seedAndTriggerProtocolFee(
      canonicalPair,
      canonicalToken,
      canonicalTokenAddr,
    );
    expect(await canonicalPair.balanceOf(feeRecipient)).to.be.gt(0n);

    // DuoLaunchFactory pair path (graded while feeTo is off, then enabled).
    await canonicalFactory.setFeeTo(ethers.ZeroAddress);
    const launchPairAddr = await graduate(owner);
    const launchPair = UniswapV2Pair__factory.connect(launchPairAddr, owner);
    await canonicalFactory.setFeeTo(feeRecipient);
    expect(await launchFactory.feeTo()).to.equal(feeRecipient);
    await seedAndTriggerProtocolFee(launchPair, token, tokenAddr);
    expect(await launchPair.balanceOf(feeRecipient)).to.be.gt(0n);
  });
});
