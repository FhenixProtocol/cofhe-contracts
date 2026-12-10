import { config as dotenvConfig } from "dotenv";
import fs from "fs";
import { resolve } from "path";
import { task, types } from "hardhat/config";
import chalk from "chalk";
import { HardhatRuntimeEnvironment } from "hardhat/types";

import { execTransactionThroughSafe, writeSafeBatch } from "../utils/safe";
import { resolveTaskManager } from "../utils/addressBook";

const dotenvConfigPath: string = process.env.DOTENV_CONFIG_PATH || "../.env";
dotenvConfig({ path: resolve(__dirname, dotenvConfigPath) });

const DEFAULT_CHUNK = 100;

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be set`);
  }
  return value;
}

/**
 * Reads handles from a file: one per line, decimal or 0x-hex, in the first comma-separated column.
 * Blank lines, `#` comments and a first line whose first column is exactly `handle` are skipped.
 * Any other non-numeric line fails: a handle that is skipped stays usable, so a typo, even on the
 * first line, must stop the task rather than revoke the rest without it.
 */
function readHandles(path: string): bigint[] {
  const handles = new Set<bigint>();
  const lines = fs.readFileSync(path, "utf8").replace(/^﻿/, "").split(/\r?\n/);
  lines.forEach((line, index) => {
    const field = line.split(",")[0].trim();
    if (field === "" || field.startsWith("#")) return;
    if (index === 0 && field.toLowerCase() === "handle") return;
    if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(field)) {
      throw new Error(`${path}:${index + 1}: "${field}" is not a handle`);
    }
    const handle = BigInt(field);
    if (handle === 0n || handle >= 2n ** 256n) {
      throw new Error(`${path}:${index + 1}: ${field} is out of range`);
    }
    handles.add(handle);
  });
  if (handles.size === 0) {
    throw new Error(`${path} holds no handles`);
  }
  return [...handles];
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Revokes (or with `undo` un-revokes) the handles listed in `file` on the ACL the TaskManager uses.
 *
 * Idempotent: handles already in the requested state are skipped, so a re-run after a Safe batch
 * executes verifies it. revoke() needs HANDLE_REVOKER_ROLE and unrevoke() needs DEFAULT_ADMIN_ROLE.
 * With `viaSafe`, a revoke from a Safe that does not hold HANDLE_REVOKER_ROLE yet puts the grant in
 * the same batch: the Safe holds DEFAULT_ADMIN_ROLE, which administers that role.
 */
async function updateRevoked(
  hre: HardhatRuntimeEnvironment,
  file: string,
  undo: boolean,
  viaSafe: boolean,
  chunkSize: number,
  out?: string,
) {
  const { ethers } = hre;
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunk must be a positive integer, got ${chunkSize}`);
  }
  const handles = readHandles(file);

  const tmAddress = await resolveTaskManager(hre);
  const taskManager: any = await ethers.getContractAt("TaskManager", tmAddress);
  const aclAddress: string = await taskManager.acl();
  const acl: any = await ethers.getContractAt("ACL", aclAddress);
  console.log(chalk.dim(`ACL: ${aclAddress} (TaskManager ${tmAddress}) on ${hre.network.name}`));
  console.log(chalk.dim(`ACL version: ${await acl.getVersion()}`));

  const pending: bigint[] = [];
  for (const handle of handles) {
    if ((await acl.isRevoked(handle)) === undo) pending.push(handle);
  }
  console.log(`${handles.length} handles read, ${handles.length - pending.length} already ${undo ? "not revoked" : "revoked"}.`);
  if (pending.length === 0) {
    return;
  }

  const fn = undo ? "unrevoke" : "revoke";
  const role: string = undo ? await acl.DEFAULT_ADMIN_ROLE() : await acl.HANDLE_REVOKER_ROLE();
  const roleName = undo ? "DEFAULT_ADMIN_ROLE" : "HANDLE_REVOKER_ROLE";
  const taskName = undo ? "unrevokeHandles" : "revokeHandles";
  const calls = chunks(pending, chunkSize).map((batch) => acl.interface.encodeFunctionData(fn, [batch]) as string);

  if (!viaSafe) {
    const [signer] = await ethers.getSigners();
    if (!(await acl.hasRole(role, signer.address))) {
      throw new Error(`The signer (${signer.address}) does not hold ${roleName} on the ACL. Use task:${taskName}AsSafe.`);
    }
    for (const data of calls) {
      await (await signer.sendTransaction({ to: aclAddress, data })).wait();
    }
  } else {
    const safeAddress = ethers.getAddress(requireEnv("SAFE_ADMIN_ADDRESS"));
    const transactions: { to: string; data: string }[] = [];
    if (!(await acl.hasRole(role, safeAddress))) {
      const adminRole: string = await acl.DEFAULT_ADMIN_ROLE();
      if (undo || !(await acl.hasRole(adminRole, safeAddress))) {
        throw new Error(`Safe ${safeAddress} does not hold ${roleName} on the ACL, and cannot grant it.`);
      }
      console.log(chalk.yellow(`Safe ${safeAddress} lacks HANDLE_REVOKER_ROLE: the grant goes first in the batch.`));
      transactions.push({ to: aclAddress, data: acl.interface.encodeFunctionData("grantRole", [role, safeAddress]) });
    }
    transactions.push(...calls.map((data) => ({ to: aclAddress, data })));

    const ownerKey = process.env.SAFE_OWNER_KEY?.trim();
    if (ownerKey) {
      const ownerSigner = new ethers.Wallet(ownerKey, ethers.provider);
      console.log(chalk.green(`Executing through Safe ${safeAddress} as owner ${ownerSigner.address}`));
      for (const tx of transactions) {
        if (ownerSigner.address.toLowerCase() === safeAddress.toLowerCase()) {
          await (await ownerSigner.sendTransaction(tx)).wait();
        } else {
          await execTransactionThroughSafe(hre, safeAddress, ownerSigner, tx.to, tx.data);
        }
      }
    } else {
      const path = writeSafeBatch(hre, {
        safeAddress,
        slug: undo ? "unrevoke-handles" : "revoke-handles",
        name: `CoFHE - ${fn} ${pending.length} handles on the ACL`,
        description: `${fn}() of ${pending.length} handles in ${calls.length} call(s) on ACL ${aclAddress}. Generated by task:${taskName}AsSafe.`,
        transactions,
        outPath: out,
      });
      console.log(chalk.bold.blue("\nSAFE_OWNER_KEY not set - wrote a Safe Transaction Builder batch:"));
      console.log(`  ${path}`);
      console.log(`  ${transactions.length} transaction(s) to ${aclAddress}`);
      console.log(
        chalk.yellow(
          "Import it in the Safe app under Apps -> Transaction Builder, review, sign and execute. " +
            "Re-run this task afterwards to verify.",
        ),
      );
      return;
    }
  }

  for (const handle of pending) {
    if ((await acl.isRevoked(handle)) === undo) {
      throw new Error(`${handle}: the transaction executed but isRevoked is still ${undo}.`);
    }
  }
  console.log(chalk.green(`${pending.length} handles ${undo ? "un-revoked" : "revoked"}.`));
}

task("task:revokeHandles", "Revoke the handles listed in a file on the ACL")
  .addParam("file", "File with one handle per line (decimal or 0x-hex, first CSV column)")
  .addOptionalParam("chunk", "Handles per transaction", DEFAULT_CHUNK, types.int)
  .setAction(async function (taskArguments, hre) {
    await updateRevoked(hre, taskArguments.file, false, false, taskArguments.chunk);
  });

task("task:unrevokeHandles", "Undo a revoke of the handles listed in a file on the ACL")
  .addParam("file", "File with one handle per line (decimal or 0x-hex, first CSV column)")
  .addOptionalParam("chunk", "Handles per transaction", DEFAULT_CHUNK, types.int)
  .setAction(async function (taskArguments, hre) {
    await updateRevoked(hre, taskArguments.file, true, false, taskArguments.chunk);
  });

task("task:revokeHandlesAsSafe", "Revoke the handles listed in a file on the ACL through the Safe")
  .addParam("file", "File with one handle per line (decimal or 0x-hex, first CSV column)")
  .addOptionalParam("chunk", "Handles per transaction", DEFAULT_CHUNK, types.int)
  .addOptionalParam("out", "Path for the Safe batch file, when one is written")
  .setAction(async function (taskArguments, hre) {
    await updateRevoked(hre, taskArguments.file, false, true, taskArguments.chunk, taskArguments.out);
  });

task("task:unrevokeHandlesAsSafe", "Undo a revoke of the handles listed in a file on the ACL through the Safe")
  .addParam("file", "File with one handle per line (decimal or 0x-hex, first CSV column)")
  .addOptionalParam("chunk", "Handles per transaction", DEFAULT_CHUNK, types.int)
  .addOptionalParam("out", "Path for the Safe batch file, when one is written")
  .setAction(async function (taskArguments, hre) {
    await updateRevoked(hre, taskArguments.file, true, true, taskArguments.chunk, taskArguments.out);
  });
