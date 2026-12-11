import { expect } from "chai";
import hre from "hardhat";
import { mine, time } from "@nomicfoundation/hardhat-network-helpers";

const { ethers } = hre;

/**
 * The SDK sets a new ACP's `revokerData` to the latest block's timestamp
 * (cofhesdk packages/sdk/core/acps.ts, applyACPDefaultsFromChain).
 * Mirrors that: read the latest block, use its timestamp as the id.
 */
async function sdkRevokerData(): Promise<bigint> {
  const block = await ethers.provider.getBlock("latest");
  return BigInt(block!.timestamp);
}

describe("ACPTimestampRevoker", function () {
  it("an ACP created right after revokeAllExisting is born permanently revoked", async function () {
    const [issuer] = await ethers.getSigners();
    const revoker = await (await ethers.getContractFactory("ACPTimestampRevoker")).deploy();

    // User revokes everything (e.g. a leaked permit) and waits for the receipt.
    await (await revoker.connect(issuer).revokeAllExisting()).wait();

    // User immediately creates a fresh ACP the way the SDK does.
    // The latest block is still the revoke block, so the id equals revokeAllAt.
    const id = await sdkRevokerData();
    expect(id).to.equal(await revoker.revokeAllAt(issuer.address));

    // SDK docs promise "ACPs created after this transaction remain valid".
    // Instead the fresh ACP is disabled...
    expect(await revoker.disabled(issuer.address, id)).to.equal(true);

    // ...and it never recovers: the id is signed into the ACP and can't change.
    await time.increase(3600);
    await mine(10);
    expect(await revoker.disabled(issuer.address, id)).to.equal(true);
  });

  it("an id one second after revokeAllAt is valid once the chain reaches it (proposed SDK fix)", async function () {
    const [issuer] = await ethers.getSigners();
    const revoker = await (await ethers.getContractFactory("ACPTimestampRevoker")).deploy();

    await (await revoker.connect(issuer).revokeAllExisting()).wait();
    const revokeAllAt = await revoker.revokeAllAt(issuer.address);

    const latest = await sdkRevokerData();
    const id = latest > revokeAllAt ? latest : revokeAllAt + 1n;

    await mine(1);
    expect(await revoker.disabled(issuer.address, id)).to.equal(false);
  });
});
