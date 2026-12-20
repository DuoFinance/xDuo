import { expect } from "chai";
import { ethers } from "hardhat";
import {
  DuoLaunch__factory,
  DuoLaunchFactory__factory,
  GasHeavyWallet__factory,
  GraduationRefundObserver__factory,
  RefundRejector__factory,
  TokenTemplate__factory,
  UniswapV2Factory__factory,
} from "../typechain-types";

/**
 * Refund behaviour at the graduation boundary.
 *
 * A contract buyer that rejects ETH must not silently lose its overpayment.
 * The refund revert only rolls back that buyer's own transaction; because the
 * buyer is the caller, it cannot block graduation for anyone else.
 */
describe("DuoLaunch refund callback", function () {
  const TARGET = ethers.parseEther("100");

  let owner: any;
  let user: any;
  let duoLaunch: ReturnType<typeof DuoLaunch__factory.connect>;
  let refundRejector: ReturnType<typeof RefundRejector__factory.connect>;
  let tokenAddr: string;

  beforeEach(async function () {
    [owner, user] = await ethers.getSigners();

    const WETH = await ethers.getContractFactory("WETH9");
    const weth = await WETH.deploy();
    await weth.waitForDeployment();

    const canonicalFactory = await new UniswapV2Factory__factory(owner).deploy(
      owner.address,
    );
    await canonicalFactory.waitForDeployment();
    const factory = await new DuoLaunchFactory__factory(owner).deploy(
      owner.address,
      await canonicalFactory.getAddress(),
    );
    await factory.waitForDeployment();

    duoLaunch = await new DuoLaunch__factory(owner).deploy(
      await factory.getAddress(),
      await weth.getAddress(),
    );
    await duoLaunch.waitForDeployment();
    await factory.setDuoLaunch(await duoLaunch.getAddress());

    const tx = await duoLaunch.createSale(
      "Refund Token",
      "REF",
      8000,
      TARGET,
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
      .find((parsed: any) => parsed?.name === "SaleCreated");
    tokenAddr = log!.args.token as string;

    refundRejector = await new RefundRejector__factory(owner).deploy();
    await refundRejector.waitForDeployment();
  });

  it("reverts when the buyer rejects the overpayment refund", async function () {
    await expect(
      refundRejector.attack(await duoLaunch.getAddress(), tokenAddr, {
        value: TARGET * 2n,
      }),
    ).to.be.revertedWith("REFUND_FAILED");
  });

  it("does not block another buyer from graduating after a rejected refund", async function () {
    await expect(
      refundRejector.attack(await duoLaunch.getAddress(), tokenAddr, {
        value: TARGET * 2n,
      }),
    ).to.be.revertedWith("REFUND_FAILED");

    // The failed tx rolled back, so a normal EOA can still finish the sale.
    await duoLaunch.connect(user).buy(tokenAddr, 0n, { value: TARGET });

    const sale = await duoLaunch.getSale(tokenAddr);
    expect(sale.graduated).to.equal(true);
    expect(
      await ethers.provider.getBalance(await duoLaunch.getAddress()),
    ).to.equal(0n);
  });

  it("exposes the graduated state before the buyer refund callback runs", async function () {
    const observer = await new GraduationRefundObserver__factory(owner).deploy();
    await observer.waitForDeployment();

    await observer.observe(await duoLaunch.getAddress(), tokenAddr, {
      value: TARGET * 2n,
    });

    expect(await observer.callbackTriggered()).to.equal(true);
    expect(await observer.sawGraduated()).to.equal(true);
    expect(await observer.currentPriceReverted()).to.equal(true);
    expect(await observer.gasRaisedAtCallback()).to.be.gte(TARGET);
  });

  it("delivers a graduation refund to a contract wallet whose receive burns >300k gas", async function () {
    const wallet = await new GasHeavyWallet__factory(owner).deploy();
    await wallet.waitForDeployment();
    const token = TokenTemplate__factory.connect(tokenAddr, owner);

    await wallet.buy(await duoLaunch.getAddress(), tokenAddr, {
      value: TARGET * 2n,
    });

    const sale = await duoLaunch.getSale(tokenAddr);
    expect(sale.graduated).to.equal(true);
    expect(await token.balanceOf(await wallet.getAddress())).to.equal(
      ethers.parseEther("800000000"),
    );
    expect(await wallet.sink()).to.equal(100);
  });

  it("delivers sell proceeds to a contract wallet whose receive burns >300k gas", async function () {
    const wallet = await new GasHeavyWallet__factory(owner).deploy();
    await wallet.waitForDeployment();
    const walletAddr = await wallet.getAddress();
    const token = TokenTemplate__factory.connect(tokenAddr, owner);

    await wallet.buy(await duoLaunch.getAddress(), tokenAddr, {
      value: ethers.parseEther("10"),
    });
    const bal = await token.balanceOf(walletAddr);
    expect(bal).to.be.gt(0n);

    await wallet.sell(await duoLaunch.getAddress(), tokenAddr, bal);

    expect(await token.balanceOf(walletAddr)).to.equal(0n);
    expect(await ethers.provider.getBalance(walletAddr)).to.be.gt(0n);
    expect(await wallet.sink()).to.equal(100);
  });
});
