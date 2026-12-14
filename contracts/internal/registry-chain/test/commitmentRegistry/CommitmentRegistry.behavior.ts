import { expect } from "chai";
import hre from "hardhat";
const { ethers } = hre;
import { upgrades } from "hardhat";

function randomBytes32(): string {
  return ethers.hexlify(ethers.randomBytes(32));
}

const VersionStatus = {
  Unset: 0,
  Active: 1,
  Deprecated: 2,
  Revoked: 3,
};

export function shouldBehaveLikeCommitmentRegistry(): void {
  const VERSION_1 = ethers.keccak256(ethers.toUtf8Bytes("version-1"));
  const VERSION_2 = ethers.keccak256(ethers.toUtf8Bytes("version-2"));

  // ── Initialization ──────────────────────────────────────────────────

  describe("Initialization", function () {
    it("should set the correct default admin", async function () {
      expect(await this.registry.defaultAdmin()).to.equal(this.admin.address);
    });

    it("should grant every declared role to the admin", async function () {
      for (const roleName of ["UPGRADER_ROLE", "POSTER_MANAGER_ROLE", "VERSION_MANAGER_ROLE"]) {
        const role = await this.registry[roleName]();
        expect(await this.registry.hasRole(role, this.admin.address), roleName).to.equal(true);
      }
    });

    it("should not grant operational roles to anyone else", async function () {
      const role = await this.registry.POSTER_MANAGER_ROLE();
      expect(await this.registry.hasRole(role, this.poster.address)).to.equal(false);
      expect(await this.registry.hasRole(role, this.otherAccount.address)).to.equal(false);
    });

    it("should set the initial poster", async function () {
      expect(await this.registry.isPoster(this.poster.address)).to.equal(true);
    });

    it("should not mark non-poster as poster", async function () {
      expect(await this.registry.isPoster(this.otherAccount.address)).to.equal(false);
    });

    it("should not be re-initializable", async function () {
      await expect(
        this.registry.initialize(this.admin.address, 0, this.poster.address)
      ).to.be.reverted;
    });

    it("should revert when initializing the bare implementation directly", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      const impl = await CommitmentRegistry.deploy();
      await impl.waitForDeployment();

      await expect(
        impl.initialize(this.admin.address, 0, this.poster.address)
      ).to.be.reverted;
    });

    it("should revert when initializing with zero admin", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      await expect(
        upgrades.deployProxy(
          CommitmentRegistry,
          [ethers.ZeroAddress, 0, this.poster.address],
          { kind: "uups", initializer: "initialize" },
        )
      ).to.be.reverted;
    });

    it("should revert when initializing with zero poster", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      await expect(
        upgrades.deployProxy(
          CommitmentRegistry,
          [this.admin.address, 0, ethers.ZeroAddress],
          { kind: "uups", initializer: "initialize" },
        )
      ).to.be.reverted;
    });

    // A proxy deployed through `initialize` never ran an Ownable implementation, so its legacy
    // owner slot is zero and the migration path is closed to everyone.
    it("should not let anyone re-seed the admin through initializeV2", async function () {
      const registryAsOther = this.registry.connect(this.otherAccount);
      await expect(
        registryAsOther.initializeV2(this.otherAccount.address, 0)
      )
        .to.be.revertedWithCustomError(this.registry, "NotLegacyOwner")
        .withArgs(this.otherAccount.address, ethers.ZeroAddress);
    });

    // There is no upgrade script for this proxy, so a real migration off the Ownable
    // implementation would be hand-rolled and would not necessarily bundle the migration call
    // into `upgradeToAndCall`. Reproduce that gap and assert nobody but the legacy owner can
    // close it: `reinitializer(2)` passes (the Ownable implementation left `_initialized == 1`)
    // and the inherited `_grantRole` guard does not fire while `defaultAdmin()` is zero.
    describe("during a non-atomic migration from Ownable", function () {
      let migrating: any;
      let legacyOwner: any;

      beforeEach(async function () {
        legacyOwner = this.admin;

        const LegacyRegistry = await ethers.getContractFactory("OwnableCommitmentRegistryMock");
        const legacyImpl = await LegacyRegistry.deploy();
        await legacyImpl.waitForDeployment();

        const ERC1967Proxy = await ethers.getContractFactory("ERC1967ProxyMock");
        const proxy = await ERC1967Proxy.deploy(
          await legacyImpl.getAddress(),
          LegacyRegistry.interface.encodeFunctionData("initialize", [legacyOwner.address]),
        );
        await proxy.waitForDeployment();

        const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
        const newImpl = await CommitmentRegistry.deploy();
        await newImpl.waitForDeployment();

        // Deliberately no migration calldata - this is the gap being tested.
        const legacyProxy = LegacyRegistry.attach(await proxy.getAddress()) as any;
        await legacyProxy.connect(legacyOwner).upgradeToAndCall(await newImpl.getAddress(), "0x");

        migrating = CommitmentRegistry.attach(await proxy.getAddress());
      });

      it("leaves the proxy with no default admin", async function () {
        expect(await migrating.defaultAdmin()).to.equal(ethers.ZeroAddress);
      });

      it("rejects a stranger claiming DEFAULT_ADMIN_ROLE", async function () {
        await expect(migrating.connect(this.otherAccount).initializeV2(this.otherAccount.address, 0))
          .to.be.revertedWithCustomError(migrating, "NotLegacyOwner")
          .withArgs(this.otherAccount.address, legacyOwner.address);
        expect(await migrating.defaultAdmin()).to.equal(ethers.ZeroAddress);
      });

      it("lets the legacy owner complete the migration", async function () {
        await expect(migrating.connect(legacyOwner).initializeV2(legacyOwner.address, 0))
          .to.not.be.reverted;
        expect(await migrating.defaultAdmin()).to.equal(legacyOwner.address);
      });

      // This proxy has no upgrade script at all, so the migration will be hand-rolled with no
      // follow-up grant. Without the operational roles it would come out permanently bricked.
      it("grants the operational roles, so the proxy is not bricked", async function () {
        await migrating.connect(legacyOwner).initializeV2(legacyOwner.address, 0);
        for (const role of ["UPGRADER_ROLE", "POSTER_MANAGER_ROLE", "VERSION_MANAGER_ROLE"]) {
          expect(
            await migrating.hasRole(await migrating[role](), legacyOwner.address),
            role,
          ).to.equal(true);
        }
      });

      it("cannot be replayed once migrated", async function () {
        await migrating.connect(legacyOwner).initializeV2(legacyOwner.address, 0);
        await expect(migrating.connect(legacyOwner).initializeV2(this.otherAccount.address, 0))
          .to.be.revertedWithCustomError(migrating, "InvalidInitialization");
      });
    });
  });

  // ── Version Lifecycle ───────────────────────────────────────────────

  describe("Version Lifecycle", function () {
    it("should start with Unset status for unknown versions", async function () {
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Unset);
    });

    it("should allow Unset -> Active", async function () {
      await expect(this.registry.setVersionStatus(VERSION_1, VersionStatus.Active))
        .to.emit(this.registry, "VersionStatusChanged")
        .withArgs(VERSION_1, VersionStatus.Unset, VersionStatus.Active);
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Active);
    });

    it("should allow Active -> Deprecated", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await expect(this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated))
        .to.emit(this.registry, "VersionStatusChanged")
        .withArgs(VERSION_1, VersionStatus.Active, VersionStatus.Deprecated);
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Deprecated);
    });

    it("should allow Active -> Revoked", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await expect(this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked))
        .to.emit(this.registry, "VersionStatusChanged")
        .withArgs(VERSION_1, VersionStatus.Active, VersionStatus.Revoked);
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Revoked);
    });

    it("should allow Deprecated -> Revoked", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated);
      await expect(this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked))
        .to.emit(this.registry, "VersionStatusChanged")
        .withArgs(VERSION_1, VersionStatus.Deprecated, VersionStatus.Revoked);
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Revoked);
    });

    it("should revert on Unset -> Unset", async function () {
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Unset)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Unset, VersionStatus.Unset);
    });

    it("should revert on Unset -> Deprecated", async function () {
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Unset, VersionStatus.Deprecated);
    });

    it("should revert on Unset -> Revoked", async function () {
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Unset, VersionStatus.Revoked);
    });

    it("should revert on Deprecated -> Active (no resurrection)", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated);
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Deprecated, VersionStatus.Active);
    });

    it("should revert on Revoked -> Active (no resurrection)", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked);
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Revoked, VersionStatus.Active);
    });

    it("should revert on Revoked -> Deprecated", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked);
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Revoked, VersionStatus.Deprecated);
    });

    it("should revert on Active -> Active (no-op)", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await expect(
        this.registry.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.be.revertedWithCustomError(this.registry, "InvalidVersionTransition")
        .withArgs(VERSION_1, VersionStatus.Active, VersionStatus.Active);
    });

    it("should revert when a non-VERSION_MANAGER sets version status", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.poster.address, await this.registry.VERSION_MANAGER_ROLE());
    });
  });

  // ── Poster Management ──────────────────────────────────────────────

  describe("Poster Management", function () {
    it("should allow a POSTER_MANAGER to add a poster", async function () {
      await expect(this.registry.addPoster(this.otherAccount.address))
        .to.emit(this.registry, "PosterAdded")
        .withArgs(this.otherAccount.address);
      expect(await this.registry.isPoster(this.otherAccount.address)).to.equal(true);
    });

    it("should allow a POSTER_MANAGER to remove a poster", async function () {
      await expect(this.registry.removePoster(this.poster.address))
        .to.emit(this.registry, "PosterRemoved")
        .withArgs(this.poster.address);
      expect(await this.registry.isPoster(this.poster.address)).to.equal(false);
    });

    it("should revoke access after removing poster", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.removePoster(this.poster.address);

      const registryAsOldPoster = this.registry.connect(this.poster);
      await expect(
        registryAsOldPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "OnlyPosterAllowed");
    });

    it("should allow multiple posters to post concurrently", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      await this.registry.addPoster(this.otherAccount.address);

      const registryAsPoster1 = this.registry.connect(this.poster);
      const registryAsPoster2 = this.registry.connect(this.otherAccount);

      await expect(
        registryAsPoster1.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.not.be.reverted;

      await expect(
        registryAsPoster2.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.not.be.reverted;

      expect(await this.registry.getSize(VERSION_1)).to.equal(2);
    });

    it("should revert when adding a poster that already exists", async function () {
      await expect(
        this.registry.addPoster(this.poster.address)
      ).to.be.revertedWithCustomError(this.registry, "PosterAlreadyExists")
        .withArgs(this.poster.address);
    });

    it("should revert when removing a poster that is not registered", async function () {
      await expect(
        this.registry.removePoster(this.otherAccount.address)
      ).to.be.revertedWithCustomError(this.registry, "PosterNotFound")
        .withArgs(this.otherAccount.address);
    });

    it("should revert when adding zero address as poster", async function () {
      await expect(
        this.registry.addPoster(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(this.registry, "InvalidAddress");
    });

    it("should revert when removing zero address as poster", async function () {
      await expect(
        this.registry.removePoster(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(this.registry, "InvalidAddress");
    });

    it("should revert when a non-POSTER_MANAGER adds poster", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.addPoster(this.otherAccount.address)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.poster.address, await this.registry.POSTER_MANAGER_ROLE());
    });

    it("should revert when a non-POSTER_MANAGER removes poster", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.removePoster(this.poster.address)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.poster.address, await this.registry.POSTER_MANAGER_ROLE());
    });

    it("should allow re-adding a previously removed poster", async function () {
      await this.registry.removePoster(this.poster.address);
      expect(await this.registry.isPoster(this.poster.address)).to.equal(false);

      await expect(this.registry.addPoster(this.poster.address))
        .to.emit(this.registry, "PosterAdded")
        .withArgs(this.poster.address);
      expect(await this.registry.isPoster(this.poster.address)).to.equal(true);
    });

    it("should allow removing one poster without affecting others", async function () {
      await this.registry.addPoster(this.otherAccount.address);
      await this.registry.removePoster(this.poster.address);

      expect(await this.registry.isPoster(this.poster.address)).to.equal(false);
      expect(await this.registry.isPoster(this.otherAccount.address)).to.equal(true);
    });
  });

  // ── Default Admin Transfer (Two-Step) ──────────────────────────────

  describe("Default Admin Transfer", function () {
    it("should not change the default admin immediately on begin", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      expect(await this.registry.defaultAdmin()).to.equal(this.admin.address);
    });

    it("should change the default admin after accept", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      const registryAsOther = this.registry.connect(this.otherAccount);
      await registryAsOther.acceptDefaultAdminTransfer();
      expect(await this.registry.defaultAdmin()).to.equal(this.otherAccount.address);
    });

    it("should revert when someone other than the pending admin accepts", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.acceptDefaultAdminTransfer()
      ).to.be.revertedWithCustomError(this.registry, "AccessControlInvalidDefaultAdmin");
    });

    it("should revert when a non-admin begins a transfer", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.beginDefaultAdminTransfer(this.poster.address)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount");
    });

    // Operational roles are held independently of DEFAULT_ADMIN_ROLE, so handing over the
    // admin does not hand over the ability to operate the registry - the new admin has to
    // grant itself the roles it wants.
    it("should not carry operational roles over to the new default admin", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      const registryAsOther = this.registry.connect(this.otherAccount);
      await registryAsOther.acceptDefaultAdminTransfer();

      await expect(
        registryAsOther.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.otherAccount.address, await this.registry.VERSION_MANAGER_ROLE());
    });

    it("should let the new default admin grant itself the operational roles", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      const registryAsOther = this.registry.connect(this.otherAccount);
      await registryAsOther.acceptDefaultAdminTransfer();

      const versionManagerRole = await this.registry.VERSION_MANAGER_ROLE();
      await registryAsOther.grantRole(versionManagerRole, this.otherAccount.address);

      await expect(
        registryAsOther.setVersionStatus(VERSION_1, VersionStatus.Active)
      ).to.not.be.reverted;
    });

    it("should let the new default admin revoke the previous admin's roles", async function () {
      await this.registry.beginDefaultAdminTransfer(this.otherAccount.address);
      const registryAsOther = this.registry.connect(this.otherAccount);
      await registryAsOther.acceptDefaultAdminTransfer();

      const posterManagerRole = await this.registry.POSTER_MANAGER_ROLE();
      await registryAsOther.revokeRole(posterManagerRole, this.admin.address);

      await expect(
        this.registry.addPoster(this.otherAccount.address)
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.admin.address, posterManagerRole);
    });
  });

  // ── Post Commitments ───────────────────────────────────────────────

  describe("Post Commitments", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("should post a single commitment", async function () {
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash]))
        .to.emit(this.registry, "CommitmentsPosted")
        .withArgs(VERSION_1, 1);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should post a batch of 10 commitments", async function () {
      const handles = Array.from({ length: 10 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 10 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(registryAsPoster.postCommitments(VERSION_1, handles, commitHashes))
        .to.emit(this.registry, "CommitmentsPosted")
        .withArgs(VERSION_1, 10);

      for (let i = 0; i < 10; i++) {
        expect(await this.registry.getCommitment(VERSION_1, handles[i])).to.equal(commitHashes[i]);
      }
      expect(await this.registry.getSize(VERSION_1)).to.equal(10);
    });

    it("should post a batch of 50 commitments", async function () {
      const handles = Array.from({ length: 50 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 50 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(registryAsPoster.postCommitments(VERSION_1, handles, commitHashes))
        .to.emit(this.registry, "CommitmentsPosted")
        .withArgs(VERSION_1, 50);

      expect(await this.registry.getCommitment(VERSION_1, handles[0])).to.equal(commitHashes[0]);
      expect(await this.registry.getCommitment(VERSION_1, handles[49])).to.equal(commitHashes[49]);
      expect(await this.registry.getSize(VERSION_1)).to.equal(50);
    });

    it("should accumulate count across multiple batches", async function () {
      const registryAsPoster = this.registry.connect(this.poster);

      const handles1 = Array.from({ length: 5 }, () => randomBytes32());
      const commitHashes1 = Array.from({ length: 5 }, () => randomBytes32());
      await registryAsPoster.postCommitments(VERSION_1, handles1, commitHashes1);

      const handles2 = Array.from({ length: 3 }, () => randomBytes32());
      const commitHashes2 = Array.from({ length: 3 }, () => randomBytes32());
      await registryAsPoster.postCommitments(VERSION_1, handles2, commitHashes2);

      expect(await this.registry.getSize(VERSION_1)).to.equal(8);
    });

    it("should keep versions isolated", async function () {
      await this.registry.setVersionStatus(VERSION_2, VersionStatus.Active);
      const registryAsPoster = this.registry.connect(this.poster);

      const handle = randomBytes32();
      const commitHash1 = randomBytes32();
      const commitHash2 = randomBytes32();

      await registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash1]);
      await registryAsPoster.postCommitments(VERSION_2, [handle], [commitHash2]);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash1);
      expect(await this.registry.getCommitment(VERSION_2, handle)).to.equal(commitHash2);
    });
  });

  // ── Write-Once Enforcement ─────────────────────────────────────────

  describe("Write-Once Enforcement", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("should revert when overwriting an existing commitment", async function () {
      const handle = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitments(VERSION_1, [handle], [randomBytes32()]);

      await expect(
        registryAsPoster.postCommitments(VERSION_1, [handle], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "CommitmentAlreadyExists")
        .withArgs(VERSION_1, handle);
    });

    it("should revert entire batch if any handle is duplicate (existing)", async function () {
      const handle1 = randomBytes32();
      const handle2 = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitments(VERSION_1, [handle1], [randomBytes32()]);

      // Batch with handle1 (existing) and handle2 (new) should revert entirely
      await expect(
        registryAsPoster.postCommitments(
          VERSION_1,
          [handle1, handle2],
          [randomBytes32(), randomBytes32()]
        )
      ).to.be.revertedWithCustomError(this.registry, "CommitmentAlreadyExists")
        .withArgs(VERSION_1, handle1);

      // handle2 should NOT have been written since batch reverted
      expect(await this.registry.getCommitment(VERSION_1, handle2)).to.equal(ethers.ZeroHash);
    });

    it("should revert if duplicate handles within same batch", async function () {
      const handle = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(
        registryAsPoster.postCommitments(
          VERSION_1,
          [handle, handle],
          [randomBytes32(), randomBytes32()]
        )
      ).to.be.revertedWithCustomError(this.registry, "CommitmentAlreadyExists")
        .withArgs(VERSION_1, handle);
    });

    it("should prevent a second poster from overwriting commitments posted by the first", async function () {
      await this.registry.addPoster(this.otherAccount.address);
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster1 = this.registry.connect(this.poster);
      const registryAsPoster2 = this.registry.connect(this.otherAccount);

      await registryAsPoster1.postCommitments(VERSION_1, [handle], [commitHash]);

      await expect(
        registryAsPoster2.postCommitments(VERSION_1, [handle], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "CommitmentAlreadyExists")
        .withArgs(VERSION_1, handle);

      // Original commitment is preserved
      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
    });
  });

  // ── postCommitmentsSafe (idempotent) ────────────────────────────────

  describe("Post Commitments Safe", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("should write all handles and emit (newlyPosted=N, skipped=0) on first call", async function () {
      const handles = Array.from({ length: 3 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 3 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(registryAsPoster.postCommitmentsSafe(VERSION_1, handles, commitHashes))
        .to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 3, 0);

      for (let i = 0; i < 3; i++) {
        expect(await this.registry.getCommitment(VERSION_1, handles[i])).to.equal(commitHashes[i]);
      }
      expect(await this.registry.getSize(VERSION_1)).to.equal(3);
    });

    it("should silently skip already-committed handles", async function () {
      const handle = randomBytes32();
      const original = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [original]);

      // Re-post same handle with a different commit hash — should NOT revert
      // and should NOT overwrite the original.
      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [randomBytes32()])
      )
        .to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 0, 1);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(original);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should write only new handles in a mixed batch", async function () {
      const existingHandle = randomBytes32();
      const newHandle1 = randomBytes32();
      const newHandle2 = randomBytes32();
      const existingCommit = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitmentsSafe(VERSION_1, [existingHandle], [existingCommit]);

      const newCommit1 = randomBytes32();
      const newCommit2 = randomBytes32();
      await expect(
        registryAsPoster.postCommitmentsSafe(
          VERSION_1,
          [existingHandle, newHandle1, newHandle2],
          [randomBytes32(), newCommit1, newCommit2]
        )
      )
        .to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 2, 1);

      // existing one preserved
      expect(await this.registry.getCommitment(VERSION_1, existingHandle)).to.equal(existingCommit);
      // new ones written
      expect(await this.registry.getCommitment(VERSION_1, newHandle1)).to.equal(newCommit1);
      expect(await this.registry.getCommitment(VERSION_1, newHandle2)).to.equal(newCommit2);
      expect(await this.registry.getSize(VERSION_1)).to.equal(3);
    });

    it("should dedup duplicate handles within the same batch", async function () {
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      // Same handle three times in one call — should write once, skip twice.
      await expect(
        registryAsPoster.postCommitmentsSafe(
          VERSION_1,
          [handle, handle, handle],
          [commitHash, randomBytes32(), randomBytes32()]
        )
      )
        .to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 1, 2);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should still revert on zero commitHash", async function () {
      const handle = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [ethers.ZeroHash])
      )
        .to.be.revertedWithCustomError(this.registry, "ZeroCommitHash")
        .withArgs(handle);
    });

    it("should still revert on empty batch", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_1, [], [])
      ).to.be.revertedWithCustomError(this.registry, "EmptyBatch");
    });

    it("should still revert on length mismatch", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitmentsSafe(
          VERSION_1,
          [randomBytes32()],
          [randomBytes32(), randomBytes32()]
        )
      ).to.be.revertedWithCustomError(this.registry, "LengthMismatch");
    });

    it("should revert when version is not active", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_2, [randomBytes32()], [randomBytes32()])
      )
        .to.be.revertedWithCustomError(this.registry, "VersionNotActive")
        .withArgs(VERSION_2);
    });

    it("should revert when caller is not a poster", async function () {
      const registryAsOther = this.registry.connect(this.otherAccount);
      await expect(
        registryAsOther.postCommitmentsSafe(VERSION_1, [randomBytes32()], [randomBytes32()])
      )
        .to.be.revertedWithCustomError(this.registry, "OnlyPosterAllowed")
        .withArgs(this.otherAccount.address);
    });

    it("should silently skip identical redeliveries without emitting CommitmentConflict", async function () {
      const handle = randomBytes32();
      const original = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [original]);

      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [original])
      )
        .to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 0, 1)
        .and.to.not.emit(this.registry, "CommitmentConflict");

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(original);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should emit CommitmentConflict and preserve stored hash on conflicting re-post", async function () {
      const handle = randomBytes32();
      const original = randomBytes32();
      const conflicting = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [original]);

      // Re-post same handle with a different commit hash — should NOT revert,
      // should NOT overwrite the original, and should surface the conflict.
      await expect(
        registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [conflicting])
      )
        .to.emit(this.registry, "CommitmentConflict")
        .withArgs(VERSION_1, handle, original, conflicting)
        .and.to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 0, 1);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(original);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should emit CommitmentConflict for intra-batch conflicting duplicates only", async function () {
      const handle = randomBytes32();
      const original = randomBytes32();
      const conflicting = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      const tx = await registryAsPoster.postCommitmentsSafe(
        VERSION_1,
        [handle, handle, handle],
        [original, original, conflicting]
      );
      await expect(tx)
        .to.emit(this.registry, "CommitmentConflict")
        .withArgs(VERSION_1, handle, original, conflicting)
        .and.to.emit(this.registry, "CommitmentsPostedSafe")
        .withArgs(VERSION_1, 1, 2);

      const receipt = await tx.wait();
      const conflictLogs = receipt.logs.filter((log: any) => {
        try {
          return this.registry.interface.parseLog(log)?.name === "CommitmentConflict";
        } catch {
          return false;
        }
      });
      expect(conflictLogs.length).to.equal(1);
      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(original);
    });

    it("should not double-count handles in handlesByVersion when re-posted", async function () {
      const handle = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [randomBytes32()]);
      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [randomBytes32()]);
      await registryAsPoster.postCommitmentsSafe(VERSION_1, [handle], [randomBytes32()]);

      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });
  });

  // ── Access Control ─────────────────────────────────────────────────

  describe("Access Control", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("should revert when non-poster posts commitments", async function () {
      const registryAsOther = this.registry.connect(this.otherAccount);
      await expect(
        registryAsOther.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "OnlyPosterAllowed")
        .withArgs(this.otherAccount.address);
    });

    it("should revert when the admin (non-poster) posts commitments", async function () {
      await expect(
        this.registry.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "OnlyPosterAllowed");
    });

    it("should revert after poster is removed", async function () {
      await this.registry.removePoster(this.poster.address);
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "OnlyPosterAllowed")
        .withArgs(this.poster.address);
    });
  });

  // ── Input Validation ───────────────────────────────────────────────

  describe("Input Validation", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("should revert on empty batch", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [], [])
      ).to.be.revertedWithCustomError(this.registry, "EmptyBatch");
    });

    it("should revert on length mismatch", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32(), randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "LengthMismatch");
    });

    it("should revert on zero commitHash", async function () {
      const handle = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [handle], [ethers.ZeroHash])
      ).to.be.revertedWithCustomError(this.registry, "ZeroCommitHash")
        .withArgs(handle);
    });

    it("should revert on zero commitHash mid-batch and not persist earlier items", async function () {
      const handle1 = randomBytes32();
      const handle2 = randomBytes32();
      const handle3 = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);

      await expect(
        registryAsPoster.postCommitments(
          VERSION_1,
          [handle1, handle2, handle3],
          [randomBytes32(), ethers.ZeroHash, randomBytes32()]
        )
      ).to.be.revertedWithCustomError(this.registry, "ZeroCommitHash")
        .withArgs(handle2);

      // First item should not be persisted due to revert
      expect(await this.registry.getCommitment(VERSION_1, handle1)).to.equal(ethers.ZeroHash);
    });

    it("should revert when version is not Active (Unset)", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_2, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "VersionNotActive")
        .withArgs(VERSION_2);
    });

    it("should revert when version is Deprecated", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated);
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "VersionNotActive")
        .withArgs(VERSION_1);
    });

    it("should revert when version is Revoked", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked);
      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()])
      ).to.be.revertedWithCustomError(this.registry, "VersionNotActive")
        .withArgs(VERSION_1);
    });
  });

  // ── View Functions ─────────────────────────────────────────────────

  describe("View Functions", function () {
    it("should return zero hash for non-existent commitment", async function () {
      expect(await this.registry.getCommitment(VERSION_1, randomBytes32())).to.equal(ethers.ZeroHash);
    });

    it("should return zero size for unused version", async function () {
      expect(await this.registry.getSize(VERSION_1)).to.equal(0);
    });

    it("should still return commitments after version is Deprecated", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash]);

      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Deprecated);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });

    it("should return handles with getHandles pagination", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handles = Array.from({ length: 10 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 10 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);

      // First page
      const page1 = await this.registry.getHandles(VERSION_1, 0, 5);
      expect(page1.length).to.equal(5);
      for (let i = 0; i < 5; i++) {
        expect(page1[i]).to.equal(handles[i]);
      }

      // Second page
      const page2 = await this.registry.getHandles(VERSION_1, 5, 5);
      expect(page2.length).to.equal(5);
      for (let i = 0; i < 5; i++) {
        expect(page2[i]).to.equal(handles[5 + i]);
      }
    });

    it("should return empty array when offset exceeds total", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()]);

      const result = await this.registry.getHandles(VERSION_1, 100, 10);
      expect(result.length).to.equal(0);
    });

    it("should clamp limit when it exceeds remaining items", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handles = Array.from({ length: 3 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 3 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);

      const result = await this.registry.getHandles(VERSION_1, 1, 100);
      expect(result.length).to.equal(2);
      expect(result[0]).to.equal(handles[1]);
      expect(result[1]).to.equal(handles[2]);
    });

    it("should return handle by index", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handles = Array.from({ length: 5 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 5 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);

      for (let i = 0; i < 5; i++) {
        expect(await this.registry.getHandleByIndex(VERSION_1, i)).to.equal(handles[i]);
      }
    });

    it("should revert when getHandleByIndex is out of bounds", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()]);

      await expect(this.registry.getHandleByIndex(VERSION_1, 1)).to.be.reverted;
    });

    it("should still return commitments after version is Revoked", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash]);

      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Revoked);

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
    });
  });

  // ── Gas Measurement ────────────────────────────────────────────────

  describe("Gas Measurement", function () {
    beforeEach(async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
    });

    it("GAS: post 1 commitment", async function () {
      const registryAsPoster = this.registry.connect(this.poster);
      const tx = await registryAsPoster.postCommitments(VERSION_1, [randomBytes32()], [randomBytes32()]);
      const receipt = await tx.wait();
      console.log(`    Gas used (1 commitment): ${receipt.gasUsed.toString()}`);
    });

    it("GAS: post 10 commitments", async function () {
      const handles = Array.from({ length: 10 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 10 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      const tx = await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);
      const receipt = await tx.wait();
      console.log(`    Gas used (10 commitments): ${receipt.gasUsed.toString()}`);
      console.log(`    Gas per commitment: ${(Number(receipt.gasUsed) / 10).toFixed(0)}`);
    });

    it("GAS: post 25 commitments", async function () {
      const handles = Array.from({ length: 25 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 25 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      const tx = await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);
      const receipt = await tx.wait();
      console.log(`    Gas used (25 commitments): ${receipt.gasUsed.toString()}`);
      console.log(`    Gas per commitment: ${(Number(receipt.gasUsed) / 25).toFixed(0)}`);
    });

    it("GAS: post 50 commitments", async function () {
      const handles = Array.from({ length: 50 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 50 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      const tx = await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);
      const receipt = await tx.wait();
      console.log(`    Gas used (50 commitments): ${receipt.gasUsed.toString()}`);
      console.log(`    Gas per commitment: ${(Number(receipt.gasUsed) / 50).toFixed(0)}`);
    });

    it("GAS: post 100 commitments", async function () {
      const handles = Array.from({ length: 100 }, () => randomBytes32());
      const commitHashes = Array.from({ length: 100 }, () => randomBytes32());
      const registryAsPoster = this.registry.connect(this.poster);
      const tx = await registryAsPoster.postCommitments(VERSION_1, handles, commitHashes);
      const receipt = await tx.wait();
      console.log(`    Gas used (100 commitments): ${receipt.gasUsed.toString()}`);
      console.log(`    Gas per commitment: ${(Number(receipt.gasUsed) / 100).toFixed(0)}`);
    });

    // blockchain-poster sends gas_limit = 150k + 80k × commitments (relayer.gas in the
    // cofhe poster config) and never estimates. This budget is lower than that limit to
    // leave room for Arbitrum's L1 data gas, which Hardhat does not charge. If a contract
    // change breaks it, raise relayer.gas in cofhe before releasing the contract.
    const POSTER_L2_GAS_BUDGET_BASE = 100_000n;
    const POSTER_L2_GAS_BUDGET_PER_COMMITMENT = 60_000n;
    // Hardhat caps one tx at 16,777,216 gas, so this is the largest batch that fits here;
    // the poster's real maximum is larger.
    const LARGEST_BATCH_UNDER_HARDHAT_TX_CAP = 300;

    [1, 10, 100, LARGEST_BATCH_UNDER_HARDHAT_TX_CAP].forEach((batchSize) => {
      it(`GAS: postCommitmentsSafe of ${batchSize} stays within the blockchain-poster budget`, async function () {
        const handles = Array.from({ length: batchSize }, () => randomBytes32());
        const commitHashes = Array.from({ length: batchSize }, () => randomBytes32());
        const registryAsPoster = this.registry.connect(this.poster);

        const tx = await registryAsPoster.postCommitmentsSafe(VERSION_1, handles, commitHashes);
        const receipt = await tx.wait();

        console.log(`    Gas used (postCommitmentsSafe, ${batchSize}): ${receipt.gasUsed.toString()}`);
        expect(receipt.gasUsed).to.be.lessThanOrEqual(
          POSTER_L2_GAS_BUDGET_BASE + POSTER_L2_GAS_BUDGET_PER_COMMITMENT * BigInt(batchSize),
        );
      });
    });

    it("GAS: getCommitment read", async function () {
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash]);

      const gasEstimate = await this.registry.getCommitment.estimateGas(VERSION_1, handle);
      console.log(`    Gas estimate (getCommitment): ${gasEstimate.toString()}`);
    });

    it("GAS: getSize read", async function () {
      const gasEstimate = await this.registry.getSize.estimateGas(VERSION_1);
      console.log(`    Gas estimate (getSize): ${gasEstimate.toString()}`);
    });

    it("GAS: setVersionStatus", async function () {
      const version = randomBytes32();
      const tx = await this.registry.setVersionStatus(version, VersionStatus.Active);
      const receipt = await tx.wait();
      console.log(`    Gas used (setVersionStatus): ${receipt.gasUsed.toString()}`);
    });

    it("GAS: addPoster", async function () {
      const tx = await this.registry.addPoster(this.otherAccount.address);
      const receipt = await tx.wait();
      console.log(`    Gas used (addPoster): ${receipt.gasUsed.toString()}`);
    });

    it("GAS: removePoster", async function () {
      const tx = await this.registry.removePoster(this.poster.address);
      const receipt = await tx.wait();
      console.log(`    Gas used (removePoster): ${receipt.gasUsed.toString()}`);
    });

    it("GAS: isPoster read", async function () {
      const gasEstimate = await this.registry.isPoster.estimateGas(this.poster.address);
      console.log(`    Gas estimate (isPoster): ${gasEstimate.toString()}`);
    });
  });

  // ── Upgrade ────────────────────────────────────────────────────────

  describe("Upgrade", function () {
    it("should allow an UPGRADER to upgrade", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      const newImpl = await CommitmentRegistry.deploy();
      await newImpl.waitForDeployment();

      await expect(
        this.registry.upgradeToAndCall(await newImpl.getAddress(), "0x")
      ).to.not.be.reverted;
    });

    it("should revert when a non-UPGRADER upgrades", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      const newImpl = await CommitmentRegistry.deploy();
      await newImpl.waitForDeployment();

      const registryAsPoster = this.registry.connect(this.poster);
      await expect(
        registryAsPoster.upgradeToAndCall(await newImpl.getAddress(), "0x")
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.poster.address, await this.registry.UPGRADER_ROLE());
    });

    // DEFAULT_ADMIN_ROLE on its own does not authorize an upgrade; UPGRADER_ROLE does.
    it("should revert when the default admin upgrades without UPGRADER_ROLE", async function () {
      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      const newImpl = await CommitmentRegistry.deploy();
      await newImpl.waitForDeployment();

      const upgraderRole = await this.registry.UPGRADER_ROLE();
      await this.registry.revokeRole(upgraderRole, this.admin.address);

      await expect(
        this.registry.upgradeToAndCall(await newImpl.getAddress(), "0x")
      ).to.be.revertedWithCustomError(this.registry, "AccessControlUnauthorizedAccount")
        .withArgs(this.admin.address, upgraderRole);
    });

    it("should preserve state after upgrade", async function () {
      await this.registry.setVersionStatus(VERSION_1, VersionStatus.Active);
      const handle = randomBytes32();
      const commitHash = randomBytes32();
      const registryAsPoster = this.registry.connect(this.poster);
      await registryAsPoster.postCommitments(VERSION_1, [handle], [commitHash]);

      // Add a second poster before upgrade
      await this.registry.addPoster(this.otherAccount.address);

      const CommitmentRegistry = await ethers.getContractFactory("CommitmentRegistry");
      const newImpl = await CommitmentRegistry.deploy();
      await newImpl.waitForDeployment();
      await this.registry.upgradeToAndCall(await newImpl.getAddress(), "0x");

      expect(await this.registry.getCommitment(VERSION_1, handle)).to.equal(commitHash);
      expect(await this.registry.getSize(VERSION_1)).to.equal(1);
      expect(await this.registry.getVersionStatus(VERSION_1)).to.equal(VersionStatus.Active);
      expect(await this.registry.isPoster(this.poster.address)).to.equal(true);
      expect(await this.registry.isPoster(this.otherAccount.address)).to.equal(true);
    });
  });
}
