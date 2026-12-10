import { expect } from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import hre from "hardhat";

import { installAddressBook } from "../helpers/addressBook";
import { resolveTaskManager } from "../../utils/addressBook";

const { ethers } = hre;

const ENV_KEYS = [
  "AGGREGATOR_KEY",
  "VERIFIER_ADDRESS",
  "DECRYPT_RESULT_SIGNER",
  "TM_ADMIN_ADDRESS",
  "TM_ADMIN_DELAY",
  "SAFE_ADMIN_ADDRESS",
  "SAFE_OWNER_KEY",
  "SAFE_BATCH_OUT",
  "MAINTENANCE_ADDRESS",
  "REGISTER_TASK_MANAGER",
  "FULL_REDEPLOY",
] as const;

// deploy.ts loads ../.env with dotenv, which never overrides a variable that is already set,
// so set every one it reads rather than deleting it.
function setDeployEnv(deployer: string, safe: string, safeOwnerKey: string) {
  process.env.AGGREGATOR_KEY = ethers.Wallet.createRandom().privateKey;
  process.env.VERIFIER_ADDRESS = ethers.ZeroAddress;
  process.env.DECRYPT_RESULT_SIGNER = ethers.ZeroAddress;
  process.env.TM_ADMIN_ADDRESS = deployer;
  process.env.TM_ADMIN_DELAY = "";
  process.env.SAFE_ADMIN_ADDRESS = safe;
  process.env.SAFE_OWNER_KEY = safeOwnerKey;
  process.env.SAFE_BATCH_OUT = "";
  process.env.MAINTENANCE_ADDRESS = "";
  process.env.REGISTER_TASK_MANAGER = "";
  process.env.FULL_REDEPLOY = "";
}

async function expectRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let message = "";
  try {
    await promise;
  } catch (error: any) {
    message = String(error?.message ?? error);
  }
  expect(message).to.match(pattern);
}

function writeList(lines: string[]): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "revoke-")), "handles.csv");
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

describe("task:revokeHandles / task:unrevokeHandles (and *AsSafe)", function () {
  const saved: Record<string, string | undefined> = {};
  let acl: any;
  let finalAdmin: any;
  let nextHandle = 0x1000n;
  const fresh = () => nextHandle++;

  before(async function () {
    this.timeout(300_000);
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
    }
    await ethers.provider.send("hardhat_reset", []);
    const [deployer] = await ethers.getSigners();
    // An EOA stands in for the Safe: SAFE_OWNER_KEY is then its own key and the task sends directly.
    finalAdmin = ethers.Wallet.createRandom().connect(ethers.provider);
    setDeployEnv(deployer.address, finalAdmin.address, finalAdmin.privateKey);

    await installAddressBook(deployer);
    await hre.run("deploy", { reset: true });
    const taskManager = await ethers.getContractAt("TaskManager", await resolveTaskManager(hre));
    acl = await ethers.getContractAt("ACL", await taskManager.acl());
  });

  after(function () {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  it("revokes and unrevokes from a file, skipping the header, comments and duplicates", async function () {
    const a = fresh();
    const b = fresh();
    const file = writeList(["handle,reason", `${a},x`, "# note", "", `0x${b.toString(16)},y`, `${a},dup`]);

    await hre.run("task:revokeHandles", { file, chunk: 1 });
    expect(await acl.isRevoked(a)).to.equal(true);
    expect(await acl.isRevoked(b)).to.equal(true);

    await hre.run("task:revokeHandles", { file });

    await hre.run("task:unrevokeHandles", { file });
    expect(await acl.isRevoked(a)).to.equal(false);
    expect(await acl.isRevoked(b)).to.equal(false);
  });

  it("refuses a malformed line rather than skipping it", async function () {
    await expectRejection(
      hre.run("task:revokeHandles", { file: writeList([String(fresh()), "12ab"]) }),
      /handles\.csv:2: "12ab" is not a handle/,
    );
  });

  it("refuses a malformed first line instead of taking it for a header", async function () {
    const kept = fresh();
    await expectRejection(
      hre.run("task:revokeHandles", { file: writeList(["12ab", String(kept)]) }),
      /handles\.csv:1: "12ab" is not a handle/,
    );
    expect(await acl.isRevoked(kept)).to.equal(false);
  });

  it("reads a file that starts with a UTF-8 byte order mark", async function () {
    const a = fresh();
    const b = fresh();
    await hre.run("task:revokeHandles", { file: writeList([`﻿handle,reason`, `${a},x`]) });
    await hre.run("task:revokeHandles", { file: writeList([`﻿${b}`]) });
    expect(await acl.isRevoked(a)).to.equal(true);
    expect(await acl.isRevoked(b)).to.equal(true);
  });

  describe("after the handover", function () {
    before(async function () {
      this.timeout(300_000);
      const [deployer] = await ethers.getSigners();
      await (await deployer.sendTransaction({ to: finalAdmin.address, value: ethers.parseEther("1") })).wait();
      await hre.run("task:acceptAdminAsSafe");
      await hre.run("task:renounceDeployerRoles");
    });

    it("refuses the signer-only tasks and points at *AsSafe", async function () {
      await expectRejection(
        hre.run("task:revokeHandles", { file: writeList([String(fresh())]) }),
        /task:revokeHandlesAsSafe/,
      );
    });

    // A fresh deploy hands every role to the Safe. A proxy upgraded to this ACL does not have the
    // role holder yet, so the batch must grant it first.
    it("writes a batch that grants HANDLE_REVOKER_ROLE first, changing nothing on chain", async function () {
      const role = await acl.HANDLE_REVOKER_ROLE();
      await (await acl.connect(finalAdmin).revokeRole(role, finalAdmin.address)).wait();
      const a = fresh();
      const outPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "revoke-")), "batch.json");
      process.env.SAFE_OWNER_KEY = "";
      try {
        await hre.run("task:revokeHandlesAsSafe", { file: writeList([String(a)]), out: outPath });
      } finally {
        process.env.SAFE_OWNER_KEY = finalAdmin.privateKey;
      }

      const { transactions } = JSON.parse(fs.readFileSync(outPath, "utf8"));
      expect(transactions.map((t: any) => t.data)).to.deep.equal([
        acl.interface.encodeFunctionData("grantRole", [role, finalAdmin.address]),
        acl.interface.encodeFunctionData("revoke", [[a]]),
      ]);
      expect(await acl.isRevoked(a)).to.equal(false);
    });

    it("revokes and unrevokes as the final admin", async function () {
      const a = fresh();
      const file = writeList([String(a)]);
      await hre.run("task:revokeHandlesAsSafe", { file });
      expect(await acl.isRevoked(a)).to.equal(true);
      expect(await acl.hasRole(await acl.HANDLE_REVOKER_ROLE(), finalAdmin.address)).to.equal(true);

      await hre.run("task:unrevokeHandlesAsSafe", { file });
      expect(await acl.isRevoked(a)).to.equal(false);
    });

    it("refuses when SAFE_ADMIN_ADDRESS can neither revoke nor grant the role", async function () {
      process.env.SAFE_ADMIN_ADDRESS = ethers.Wallet.createRandom().address;
      try {
        await expectRejection(
          hre.run("task:revokeHandlesAsSafe", { file: writeList([String(fresh())]) }),
          /cannot grant it/,
        );
      } finally {
        process.env.SAFE_ADMIN_ADDRESS = finalAdmin.address;
      }
    });
  });
});
