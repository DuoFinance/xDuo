import { expect } from "chai";
import { ethers } from "hardhat";
import type { DuoSwapStaking, TokenTemplate } from "../typechain-types";
import {
  DrainableToken__factory,
  DuoSwapStaking__factory,
  DuoSwapStakingFactory__factory,
  TokenTemplate__factory,
} from "../typechain-types";

describe("DuoSwapStaking — static functions", function () {
  let owner: NonNullable<Awaited<ReturnType<typeof ethers.getSigners>>[number]>;
  let user: NonNullable<Awaited<ReturnType<typeof ethers.getSigners>>[number]>;
  let staking: DuoSwapStaking;
  let lpToken: TokenTemplate;
  let rewardToken: TokenTemplate;

  async function initRewards(stakingAddr: string, amount: bigint) {
    await rewardToken.transfer(stakingAddr, amount);
  }

  async function fundUserLp(amount: bigint, target?: string) {
    await lpToken.transfer(user.address, amount);
    await lpToken
      .connect(user)
      .approve(target ?? (await staking.getAddress()), amount);
  }

  async function mineUntilAfter(blockNumber: bigint) {
    while (BigInt(await ethers.provider.getBlockNumber()) <= blockNumber) {
      await ethers.provider.send("evm_mine", []);
    }
  }

  beforeEach(async function () {
    [owner, , user] = await ethers.getSigners();

    lpToken = await new TokenTemplate__factory(owner).deploy(
      "LP Token",
      "LP",
      ethers.parseEther("1000000"),
      owner.address
    );
    await lpToken.waitForDeployment();

    rewardToken = await new TokenTemplate__factory(owner).deploy(
      "Reward Token",
      "DUO",
      ethers.parseEther("1000000"),
      owner.address
    );
    await rewardToken.waitForDeployment();

    staking = await new DuoSwapStaking__factory(owner).deploy(
      await lpToken.getAddress(),
      await rewardToken.getAddress(),
      owner.address
    );
    await staking.waitForDeployment();
  });

  describe("lpToken", function () {
    it("returns the LP token address from constructor", async function () {
      expect(await staking.lpToken()).to.equal(await lpToken.getAddress());
    });
  });

  describe("rewardToken", function () {
    it("returns the reward token address from constructor", async function () {
      expect(await staking.rewardToken()).to.equal(await rewardToken.getAddress());
    });
  });

  describe("owner", function () {
    it("returns the owner address from constructor", async function () {
      expect(await staking.owner()).to.equal(owner.address);
    });
  });

  describe("totalStaked", function () {
    it("returns 0 initially", async function () {
      expect(await staking.totalStaked()).to.equal(0n);
    });

    it("increases after deposit", async function () {
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));
      expect(await staking.totalStaked()).to.equal(ethers.parseEther("100"));
    });

    it("decreases after withdraw", async function () {
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));
      await staking.connect(user).withdraw(ethers.parseEther("60"));
      expect(await staking.totalStaked()).to.equal(ethers.parseEther("40"));
    });
  });

  describe("rewardsStarted", function () {
    it("returns false initially", async function () {
      expect(await staking.rewardsStarted()).to.equal(false);
    });

    it("returns true after startRewards", async function () {
      await initRewards(await staking.getAddress(), ethers.parseEther("1000"));
      await staking.startRewards(10n);
      expect(await staking.rewardsStarted()).to.equal(true);
    });
  });

  describe("rewardPerBlock", function () {
    it("returns 0 before rewards start", async function () {
      expect(await staking.rewardPerBlock()).to.equal(0n);
    });

    it("returns computed per-block reward", async function () {
      const totalReward = ethers.parseEther("1000");
      const blocks = 10n;
      await initRewards(await staking.getAddress(), totalReward);
      await staking.startRewards(blocks);
      expect(await staking.rewardPerBlock()).to.equal(totalReward / blocks);
    });
  });

  describe("rewardEndBlock", function () {
    it("returns 0 before rewards start", async function () {
      expect(await staking.rewardEndBlock()).to.equal(0n);
    });

    it("returns block.number + rewardBlocks after startRewards", async function () {
      const totalReward = ethers.parseEther("1000");
      const blocks = 10n;
      await initRewards(await staking.getAddress(), totalReward);
      await staking.startRewards(blocks);
      expect(await staking.rewardEndBlock()).to.equal(
        (await ethers.provider.getBlockNumber()) + Number(blocks)
      );
    });
  });

  describe("lastRewardBlock", function () {
    it("returns 0 before rewards start", async function () {
      expect(await staking.lastRewardBlock()).to.equal(0n);
    });
  });

  describe("accRewardPerShare", function () {
    it("returns 0 before rewards start", async function () {
      expect(await staking.accRewardPerShare()).to.equal(0n);
    });
  });

  describe("pendingReward", function () {
    it("returns 0 for users with no stake", async function () {
      expect(await staking.pendingReward(user.address)).to.equal(0n);
    });

    it("returns > 0 after staking and mining blocks", async function () {
      await initRewards(await staking.getAddress(), ethers.parseEther("1000"));
      await staking.startRewards(100n);

      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));

      await ethers.provider.send("evm_mine", []);

      const pending = await staking.pendingReward(user.address);
      expect(pending).to.be.gt(0n);
    });
  });

  describe("userInfo", function () {
    it("returns zero amount and rewardDebt for non-stakers", async function () {
      const info = await staking.userInfo(user.address);
      expect(info.amount).to.equal(0n);
      expect(info.rewardDebt).to.equal(0n);
    });

    it("returns correct amount after deposit", async function () {
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));

      const info = await staking.userInfo(user.address);
      expect(info.amount).to.equal(ethers.parseEther("100"));
    });
  });

  describe("guards", function () {
    it("rejects lpToken == rewardToken in the constructor", async function () {
      await expect(
        new DuoSwapStaking__factory(owner).deploy(
          await lpToken.getAddress(),
          await lpToken.getAddress(),
          owner.address
        )
      ).to.be.revertedWith("STAKING: SAME_TOKEN");
    });

    it("factory rejects zero and identical tokens", async function () {
      const factory = await new DuoSwapStakingFactory__factory(owner).deploy(
        owner.address
      );
      await factory.waitForDeployment();

      const lp = await lpToken.getAddress();
      const reward = await rewardToken.getAddress();

      await expect(
        factory.createPool(ethers.ZeroAddress, reward, owner.address)
      ).to.be.revertedWith("FACTORY: ZERO_LP");
      await expect(
        factory.createPool(lp, ethers.ZeroAddress, owner.address)
      ).to.be.revertedWith("FACTORY: ZERO_REWARD");
      await expect(
        factory.createPool(lp, lp, owner.address)
      ).to.be.revertedWith("FACTORY: SAME_TOKEN");
      await expect(
        factory.createPoolWithRewards(
          lp,
          lp,
          owner.address,
          ethers.parseEther("1"),
          10n
        )
      ).to.be.revertedWith("FACTORY: SAME_TOKEN");
    });
  });

  describe("accounting", function () {
    it("pays all pending rewards on a full withdrawal without underflow", async function () {
      await initRewards(await staking.getAddress(), ethers.parseEther("1000"));
      await staking.startRewards(10n);
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));

      // Stop the schedule so the quote and the mined withdraw tx accrue the
      // same amount (otherwise the tx mines one extra block).
      await mineUntilAfter(await staking.rewardEndBlock());

      const pending = await staking.pendingReward(user.address);
      const before = await rewardToken.balanceOf(user.address);
      expect(pending).to.be.gt(0n);

      await expect(staking.connect(user).withdraw(ethers.parseEther("100")))
        .to.emit(staking, "Withdraw")
        .withArgs(user.address, ethers.parseEther("100"));

      expect(await rewardToken.balanceOf(user.address)).to.equal(
        before + pending
      );
      expect(await staking.pendingRewards(user.address)).to.equal(0n);
      expect(await staking.totalStaked()).to.equal(0n);
      const info = await staking.userInfo(user.address);
      expect(info.amount).to.equal(0n);
      expect(info.rewardDebt).to.equal(0n);
    });

    it("carries a shortfall in pendingRewards and pays it on the next claim", async function () {
      const drainable = await new DrainableToken__factory(owner).deploy(
        ethers.parseEther("1000000")
      );
      await drainable.waitForDeployment();
      const drainableAddress = await drainable.getAddress();

      const staking2 = await new DuoSwapStaking__factory(owner).deploy(
        await lpToken.getAddress(),
        drainableAddress,
        owner.address
      );
      await staking2.waitForDeployment();
      const stakingAddress = await staking2.getAddress();

      await drainable.transfer(stakingAddress, ethers.parseEther("1000"));
      await staking2.startRewards(10n);
      await fundUserLp(ethers.parseEther("100"), stakingAddress);
      await staking2.connect(user).deposit(ethers.parseEther("100"));
      await mineUntilAfter(await staking2.rewardEndBlock());

      const pending = await staking2.pendingReward(user.address);
      expect(pending).to.be.gt(0n);

      // Simulate an under-funded pool: leave 1 wei of rewards.
      const balance = await drainable.balanceOf(stakingAddress);
      await drainable.drain(stakingAddress, balance - 1n);

      await staking2.connect(user).claim();
      const backlog = await staking2.pendingRewards(user.address);
      expect(backlog).to.equal(pending - 1n);
      // The view keeps reporting the carried backlog.
      expect(await staking2.pendingReward(user.address)).to.equal(backlog);

      // Refill and claim again: the backlog is retried, not lost.
      await drainable.transfer(stakingAddress, backlog);
      const before = await drainable.balanceOf(user.address);
      await staking2.connect(user).claim();
      expect(await drainable.balanceOf(user.address)).to.equal(before + backlog);
      expect(await staking2.pendingRewards(user.address)).to.equal(0n);
    });

    it("reverts recoverEndedRewards before the emission ends", async function () {
      await initRewards(await staking.getAddress(), ethers.parseEther("1000"));
      await staking.startRewards(100n);

      await expect(
        staking.recoverEndedRewards(owner.address, 1n)
      ).to.be.revertedWith("STAKING: NOT_ENDED");
    });

    it("cannot recover rewards still owed to stakers after the end", async function () {
      await initRewards(await staking.getAddress(), ethers.parseEther("1000"));
      await staking.startRewards(10n);
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));

      await mineUntilAfter(await staking.rewardEndBlock());

      const pending = await staking.pendingReward(user.address);
      expect(pending).to.be.gt(0n);
      const balance = await rewardToken.balanceOf(await staking.getAddress());

      // The whole balance includes unclaimed user rewards, so it is not
      // recoverable as surplus. This is the regression guard for the missing
      // `_updatePool()` checkpoint.
      await expect(
        staking.recoverEndedRewards(owner.address, balance)
      ).to.be.revertedWith("STAKING: EXCEEDS_RECOVERABLE");

      const before = await rewardToken.balanceOf(user.address);
      await staking.connect(user).claim();
      expect(await rewardToken.balanceOf(user.address)).to.equal(
        before + pending
      );
      expect(await staking.pendingRewards(user.address)).to.equal(0n);
    });

    it("recovers the true surplus when nobody staked", async function () {
      const amount = ethers.parseEther("1000");
      await initRewards(await staking.getAddress(), amount);
      await staking.startRewards(10n);
      await mineUntilAfter(await staking.rewardEndBlock());

      const before = await rewardToken.balanceOf(owner.address);
      await staking.recoverEndedRewards(owner.address, amount);

      expect(await rewardToken.balanceOf(owner.address)).to.equal(
        before + amount
      );
      expect(await staking.totalAccruedRewards()).to.equal(0n);
    });

    it("releases forfeited pending rewards on emergencyWithdraw for owner recovery", async function () {
      const amount = ethers.parseEther("1000");
      const stakingAddress = await staking.getAddress();
      await initRewards(stakingAddress, amount);
      await staking.startRewards(10n);
      await fundUserLp(ethers.parseEther("100"));
      await staking.connect(user).deposit(ethers.parseEther("100"));
      await mineUntilAfter(await staking.rewardEndBlock());

      await expect(staking.connect(user).emergencyWithdraw())
        .to.emit(staking, "EmergencyWithdraw")
        .withArgs(user.address, ethers.parseEther("100"));

      expect(await staking.totalStaked()).to.equal(0n);
      expect(await staking.totalAccruedRewards()).to.equal(0n);
      expect(await staking.totalPendingRewards()).to.equal(0n);
      expect(await rewardToken.balanceOf(user.address)).to.equal(0n);

      const before = await rewardToken.balanceOf(owner.address);
      const balance = await rewardToken.balanceOf(stakingAddress);
      expect(balance).to.equal(amount);
      await staking.recoverEndedRewards(owner.address, balance);

      expect(await rewardToken.balanceOf(owner.address)).to.equal(
        before + amount
      );
      expect(await rewardToken.balanceOf(stakingAddress)).to.equal(0n);
    });

    it("keeps pendingRewards backlog claimable after emergencyWithdraw", async function () {
      const drainable = await new DrainableToken__factory(owner).deploy(
        ethers.parseEther("1000000")
      );
      await drainable.waitForDeployment();
      const drainableAddress = await drainable.getAddress();

      const staking2 = await new DuoSwapStaking__factory(owner).deploy(
        await lpToken.getAddress(),
        drainableAddress,
        owner.address
      );
      await staking2.waitForDeployment();
      const stakingAddress = await staking2.getAddress();

      await drainable.transfer(stakingAddress, ethers.parseEther("1000"));
      await staking2.startRewards(10n);
      await fundUserLp(ethers.parseEther("100"), stakingAddress);
      await staking2.connect(user).deposit(ethers.parseEther("100"));
      await mineUntilAfter(await staking2.rewardEndBlock());

      const pending = await staking2.pendingReward(user.address);
      const balance = await drainable.balanceOf(stakingAddress);
      await drainable.drain(stakingAddress, balance - 1n);
      await staking2.connect(user).claim();
      const backlog = await staking2.pendingRewards(user.address);
      expect(backlog).to.equal(pending - 1n);

      await staking2.connect(user).emergencyWithdraw();
      expect(await staking2.totalStaked()).to.equal(0n);
      expect(await staking2.totalPendingRewards()).to.equal(backlog);

      // The owner cannot recover the user's carried backlog while staked == 0.
      await expect(
        staking2.recoverEndedRewards(owner.address, backlog)
      ).to.be.revertedWith("STAKING: EXCEEDS_RECOVERABLE");

      await drainable.transfer(stakingAddress, backlog);
      const before = await drainable.balanceOf(user.address);
      await staking2.connect(user).claim();
      expect(await drainable.balanceOf(user.address)).to.equal(before + backlog);
      expect(await staking2.totalPendingRewards()).to.equal(0n);
    });

    it("makes integer-division dust recoverable once all stakers exit", async function () {
      const amount = ethers.parseEther("1000");
      const stakingAddress = await staking.getAddress();
      await initRewards(stakingAddress, amount);
      await staking.startRewards(7n);
      await fundUserLp(ethers.parseEther("3"));
      await staking.connect(user).deposit(ethers.parseEther("3"));
      await mineUntilAfter(await staking.rewardEndBlock());

      await staking.connect(user).withdraw(ethers.parseEther("3"));
      expect(await staking.totalStaked()).to.equal(0n);

      const remaining = await rewardToken.balanceOf(stakingAddress);
      expect(remaining).to.be.gt(0n);
      expect(await staking.totalPendingRewards()).to.equal(0n);

      const before = await rewardToken.balanceOf(owner.address);
      await staking.recoverEndedRewards(owner.address, remaining);
      expect(await rewardToken.balanceOf(owner.address)).to.equal(
        before + remaining
      );
      expect(await rewardToken.balanceOf(stakingAddress)).to.equal(0n);
    });
  });
});
