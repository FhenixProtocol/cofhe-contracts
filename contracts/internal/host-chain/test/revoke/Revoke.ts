/**
 * Handle revocation: once a handle is revoked, no path may compute on it, grant it, decrypt-verify
 * it or submit it again as an input. Every grant the handle had stays stored, so unrevoke() brings
 * the handle back exactly as it was.
 */

import { expect } from "chai";
import hre from "hardhat";
import type { Contract, Wallet } from "ethers";
import type { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

import { deployDecryptResultFixture } from "../decryptResult/DecryptResult.fixture";

const { ethers } = hre;

const EUINT64_TFHE = 5;
const SECURITY_ZONE = 0;

type Input = { ctHash: bigint; securityZone: number; utype: number };

function signBatch(signer: Wallet, inputs: Input[], sender: string, chainId: bigint, contractAddress: string): string {
  const hashes = inputs.map((input) =>
    ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint8", "address", "uint256", "address"],
      [input.ctHash, input.utype, input.securityZone, sender, chainId, contractAddress],
    ),
  );
  return signer.signingKey.sign(ethers.keccak256(ethers.concat(hashes))).serialized;
}

function signDecryptResult(signer: Wallet, ctHash: bigint, result: bigint, chainId: bigint): string {
  const encryptionType = Number((ctHash >> 8n) & 0x7fn);
  const digest = ethers.solidityPackedKeccak256(
    ["uint256", "uint32", "uint64", "uint256"],
    [result, encryptionType, chainId, ctHash],
  );
  return signer.signingKey.sign(digest).serialized;
}

describe("Handle revocation", function () {
  let taskManager: Contract;
  let acl: Contract;
  let owner: HardhatEthersSigner;
  let testSigner: Wallet;
  let chainId: bigint;

  let holder: HardhatEthersSigner;
  let receiver: HardhatEthersSigner;
  let revoker: HardhatEthersSigner;
  let stranger: HardhatEthersSigner;

  let caller: Contract;
  let seed = 1n;

  // Mints a fresh handle and gives `account` a persistent grant on it.
  async function mintHandleFor(account: string): Promise<bigint> {
    await (await caller.connect(holder).createThenAllowReturned(EUINT64_TFHE, seed++, SECURITY_ZONE, account)).wait();
    return await caller.lastHandle();
  }

  beforeEach(async function () {
    const fixture = await deployDecryptResultFixture();
    taskManager = fixture.taskManager as unknown as Contract;
    acl = fixture.acl as unknown as Contract;
    owner = fixture.owner;
    testSigner = fixture.testSigner;
    chainId = (await ethers.provider.getNetwork()).chainId;

    [, , holder, receiver, revoker, stranger] = await ethers.getSigners();

    await (await acl.connect(owner).grantRole(await acl.HANDLE_REVOKER_ROLE(), revoker.address)).wait();
    await (await taskManager.connect(owner).setVerifierSigner(testSigner.address)).wait();

    const Caller = await ethers.getContractFactory("RandomTaskCaller");
    caller = (await Caller.connect(holder).deploy(await taskManager.getAddress())) as unknown as Contract;
    await caller.waitForDeployment();
  });

  describe("revoke and unrevoke", function () {
    it("lets only HANDLE_REVOKER_ROLE revoke", async function () {
      const handle = await mintHandleFor(holder.address);

      await expect(acl.connect(stranger).revoke([handle]))
        .to.be.revertedWithCustomError(acl, "AccessControlUnauthorizedAccount")
        .withArgs(stranger.address, await acl.HANDLE_REVOKER_ROLE());

      await expect(acl.connect(revoker).revoke([handle])).to.emit(acl, "HandlesRevoked").withArgs([handle]);
      expect(await acl.isRevoked(handle)).to.equal(true);
    });

    it("is idempotent", async function () {
      const handle = await mintHandleFor(holder.address);
      await (await acl.connect(revoker).revoke([handle])).wait();

      await expect(acl.connect(revoker).revoke([handle, handle])).to.emit(acl, "HandlesRevoked");
      expect(await acl.isRevoked(handle)).to.equal(true);
    });

    it("lets only DEFAULT_ADMIN_ROLE unrevoke, not the revoker", async function () {
      const handle = await mintHandleFor(holder.address);
      await (await acl.connect(revoker).revoke([handle])).wait();

      await expect(acl.connect(revoker).unrevoke([handle]))
        .to.be.revertedWithCustomError(acl, "AccessControlUnauthorizedAccount")
        .withArgs(revoker.address, ethers.ZeroHash);

      await expect(acl.connect(owner).unrevoke([handle])).to.emit(acl, "HandlesUnrevoked").withArgs([handle]);
      expect(await acl.isRevoked(handle)).to.equal(false);
    });

    it("restores every grant on unrevoke", async function () {
      const handle = await mintHandleFor(holder.address);
      await (await taskManager.connect(holder).allowGlobal(handle)).wait();
      await (await taskManager.connect(holder).allowForDecryption(handle)).wait();

      await (await acl.connect(revoker).revoke([handle])).wait();
      await (await acl.connect(owner).unrevoke([handle])).wait();

      expect(await acl.persistAllowed(handle, holder.address)).to.equal(true);
      expect(await acl.globalAllowed(handle)).to.equal(true);
      expect(await acl.isAllowedForDecryption(handle)).to.equal(true);
      expect(await acl.isAllowed(handle, stranger.address)).to.equal(true);
    });
  });

  describe("read paths", function () {
    it("report no access of any kind for a revoked handle", async function () {
      const handle = await mintHandleFor(holder.address);
      await (await taskManager.connect(holder).allowGlobal(handle)).wait();
      await (await taskManager.connect(holder).allowForDecryption(handle)).wait();

      await (await acl.connect(revoker).revoke([handle])).wait();

      expect(await acl.isAllowed(handle, holder.address)).to.equal(false);
      expect(await acl.isAllowed(handle, stranger.address)).to.equal(false);
      expect(await acl.persistAllowed(handle, holder.address)).to.equal(false);
      expect(await acl.globalAllowed(handle)).to.equal(false);
      expect(await acl.isAllowedForDecryption(handle)).to.equal(false);
      expect(await acl.allowedTransient(handle, holder.address)).to.equal(false);
      expect(await acl.allowedOnBehalf(stranger.address, handle, holder.address, holder.address)).to.equal(false);
      expect(await taskManager.isAllowed(handle, holder.address)).to.equal(false);
      expect(await taskManager.isPubliclyAllowed(handle)).to.equal(false);
    });

    it("leave other handles untouched", async function () {
      const revoked = await mintHandleFor(holder.address);
      const kept = await mintHandleFor(holder.address);

      await (await acl.connect(revoker).revoke([revoked])).wait();

      expect(await acl.isRevoked(kept)).to.equal(false);
      expect(await acl.isAllowed(kept, holder.address)).to.equal(true);
    });
  });

  describe("write paths revert with HandleRevoked", function () {
    let handle: bigint;

    beforeEach(async function () {
      handle = await mintHandleFor(holder.address);
      await (await acl.connect(revoker).revoke([handle])).wait();
    });

    it("allow", async function () {
      await expect(taskManager.connect(holder).allow(handle, receiver.address))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("allowGlobal", async function () {
      await expect(taskManager.connect(holder).allowGlobal(handle))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("allowForDecryption", async function () {
      await expect(taskManager.connect(holder).allowForDecryption(handle))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("allowTransient", async function () {
      await expect(taskManager.connect(holder).allowTransient(handle, receiver.address))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("shareCtHash", async function () {
      await expect(taskManager.connect(holder).shareCtHash(handle, receiver.address))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("receiveCtHash", async function () {
      await expect(taskManager.connect(receiver).receiveCtHash(handle, holder.address))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(handle);
    });

    it("allowTransient on the TaskManager's own behalf, as createRandomTask uses it", async function () {
      // The TaskManager waiver must not let a revoked handle back in.
      const next = await taskManager.connect(holder).createRandomTask.staticCall(EUINT64_TFHE, 777n, SECURITY_ZONE);
      await (await acl.connect(revoker).revoke([next])).wait();

      await expect(taskManager.connect(holder).createRandomTask(EUINT64_TFHE, 777n, SECURITY_ZONE))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(next);
    });

    it("createTask with a revoked input fails the existing ACL check", async function () {
      await expect(taskManager.connect(holder).createTask(EUINT64_TFHE, 12, [handle], []))
        .to.be.revertedWithCustomError(taskManager, "ACLNotAllowed")
        .withArgs(handle, holder.address);
    });
  });

  describe("batchVerifyInputs", function () {
    const inputs: Input[] = [
      { ctHash: 0x1111n << 16n, securityZone: 0, utype: EUINT64_TFHE },
      { ctHash: 0x2222n << 16n, securityZone: 0, utype: EUINT64_TFHE },
    ];

    it("rejects a batch that holds a revoked input, even with a valid signature", async function () {
      const signature = signBatch(testSigner, inputs, holder.address, chainId, holder.address);
      const appended = await taskManager.connect(holder).batchVerifyInputs.staticCall(inputs, holder.address, signature);

      await (await acl.connect(revoker).revoke([appended[1]])).wait();

      await expect(taskManager.connect(holder).batchVerifyInputs(inputs, holder.address, signature))
        .to.be.revertedWithCustomError(acl, "HandleRevoked")
        .withArgs(appended[1]);
    });

    it("still accepts a clean batch", async function () {
      const signature = signBatch(testSigner, inputs, holder.address, chainId, holder.address);
      await expect(taskManager.connect(holder).batchVerifyInputs(inputs, holder.address, signature)).to.emit(
        taskManager,
        "InputVerified",
      );
    });

    it("reverts while the TaskManager is disabled", async function () {
      const signature = signBatch(testSigner, inputs, holder.address, chainId, holder.address);
      await (await taskManager.connect(owner).disable()).wait();

      await expect(
        taskManager.connect(holder).batchVerifyInputs(inputs, holder.address, signature),
      ).to.be.revertedWithCustomError(taskManager, "CofheIsUnavailable");
    });
  });

  describe("decrypt results", function () {
    let handle: bigint;
    let signature: string;
    const RESULT = 42n;

    beforeEach(async function () {
      handle = await mintHandleFor(holder.address);
      signature = signDecryptResult(testSigner, handle, RESULT, chainId);
    });

    it("accepts a valid signature before the revoke", async function () {
      expect(await taskManager.verifyDecryptResultSafe(handle, RESULT, signature)).to.equal(true);
    });

    it("refuses a signature issued before the revoke", async function () {
      await (await acl.connect(revoker).revoke([handle])).wait();

      expect(await taskManager.verifyDecryptResultSafe(handle, RESULT, signature)).to.equal(false);
      await expect(taskManager.verifyDecryptResult(handle, RESULT, signature))
        .to.be.revertedWithCustomError(taskManager, "HandleRevoked")
        .withArgs(handle);
      expect(await taskManager.verifyDecryptResultBatchSafe([handle], [RESULT], [signature])).to.deep.equal([false]);
      await expect(taskManager.verifyDecryptResultBatch([handle], [RESULT], [signature]))
        .to.be.revertedWithCustomError(taskManager, "HandleRevoked")
        .withArgs(handle);
    });

    it("refuses to publish a result for a revoked handle", async function () {
      await (await acl.connect(revoker).revoke([handle])).wait();

      await expect(taskManager.publishDecryptResult(handle, RESULT, signature))
        .to.be.revertedWithCustomError(taskManager, "HandleRevoked")
        .withArgs(handle);
      await expect(taskManager.publishDecryptResultBatch([handle], [RESULT], [signature]))
        .to.be.revertedWithCustomError(taskManager, "HandleRevoked")
        .withArgs(handle);
    });

    it("refuses even with signature verification off (decryptResultSigner == 0)", async function () {
      await (await taskManager.connect(owner).setDecryptResultSigner(ethers.ZeroAddress)).wait();
      await (await acl.connect(revoker).revoke([handle])).wait();

      expect(await taskManager.verifyDecryptResultSafe(handle, RESULT, "0x")).to.equal(false);
    });

    it("hides a result stored before the revoke, and shows it again after unrevoke", async function () {
      await (await taskManager.publishDecryptResult(handle, RESULT, signature)).wait();
      await (await acl.connect(revoker).revoke([handle])).wait();

      expect(await taskManager.getDecryptResultSafe(handle)).to.deep.equal([0n, false]);
      await expect(taskManager.getDecryptResult(handle))
        .to.be.revertedWithCustomError(taskManager, "HandleRevoked")
        .withArgs(handle);

      await (await acl.connect(owner).unrevoke([handle])).wait();
      expect(await taskManager.getDecryptResultSafe(handle)).to.deep.equal([RESULT, true]);
    });
  });
});
