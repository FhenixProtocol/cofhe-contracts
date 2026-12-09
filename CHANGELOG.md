# Changelog

## [Unreleased]

### Added
- **The npm package ships the TaskManager, ACL and PlaintextsStorage sources** — `TaskManager.sol`, `TaskManagerLib.sol`, `TaskManagerTypes.sol`, `ACL.sol`, `PlaintextsStorage.sol` and `LegacyOwnable.sol`, under `internal/host-chain/contracts/`, so the SDK mocks can inherit the real contracts instead of re-implementing them.

### Changed
- **TaskManager's functions are `public virtual`** (they were `external` or `public`), so a contract that inherits it can override an entry point and call `super`. `TaskManagerLib.createTask` now compiles without `viaIR`. The ABI, storage layout and compiled bytecode of TaskManager and TaskManagerLib do not change, so nothing is redeployed or upgraded.
- **FactoryRegistry tasks take the registry address as `--registry`.** `factory-registry.json` is gone: deployed addresses are kept with the other contracts of each chain, outside the repo. `task:deployFactoryRegistry` prints the new address and no longer refuses a second deploy. `task:revokeAccess` takes `--registry` as optional; without it, it removes each account from the TaskManager list by hand. An address with no code stops the task.

## v1.0.4 - 2026-12-08

### Added
- **`FactoryRegistry`** lets an approved factory put the contracts it deploys on the TaskManager access list, with no TaskManager code change. A factory calls `register(children)` and `unregister(target)` from the new `IFactoryRegistry` interface in the package; a registered contract can register its own contracts. Each approved factory allows 8 levels and a limit of live contracts that Fhenix sets at approval: `approveFactory(factory, treeLimit)`, where 0 means the default of 500 and the most is 65,535 (the size of its `uint16` count). `setTreeLimit(factory, treeLimit)` (`FACTORY_APPROVER_ROLE`) changes it later, and `treeLimitOf(root)` reads it. A tree of about 500 unregisters in one Ethereum transaction (about 11.4M gas in the worst shape); a larger one is cut off with `suspend(factory, accounts)` (`REVOKER_ROLE`): the first call stops the whole tree from registering (`FactoryIsSuspended`), and each call takes a batch of its contracts off the TaskManager list and skips addresses outside its tree, so a partner cannot make a batch revert; their registry entries stay. The mirror restores it: `relist(factory, accounts)` (`FACTORY_APPROVER_ROLE`) puts a batch of its contracts back on the list (about 28k gas each in a flat tree, up to about 44.5k at depth 8, so 300 fit any shape), and `resume(factory)` puts the factory back on the list and lets the tree register again. A batch costs about 11k gas per contract in a flat tree and up to about 27.5k at depth 8, so about 1,300 or 550 fit in one Ethereum transaction. `isSuspended` reads the flag; `childCount` and the paged `childrenOf(node, start, count)` let tooling walk a tree of any size; `treeLimitOf` is 0 for an address that is not an approved factory. The registry is a UUPS proxy with the TaskManager's access model: `DEFAULT_ADMIN_ROLE` with a delay, `UPGRADER_ROLE`, `FACTORY_APPROVER_ROLE` and `REVOKER_ROLE`. To migrate entries added to the access list by hand, `adoptFactories(factories, treeLimit)` makes them roots and `adopt(parent, accounts)` puts them below a node (`FACTORY_APPROVER_ROLE` only), without taking them off the list. It needs `ACCESS_LIST_MANAGER_ROLE` on the TaskManager (see the FactoryRegistry tasks). Gas tests: `forge test -vv` in `contracts/internal/host-chain/test/foundry`.
- **FactoryRegistry tasks.** `task:deployFactoryRegistry` deploys the proxy once per chain (admin `SAFE_ADMIN_ADDRESS`, or the signer; the TaskManager's admin delay) and records it in `factory-registry.json`; commit that file. `task:grantRegistryRole` gives the registry `ACCESS_LIST_MANAGER_ROLE` on the TaskManager, after it checks that the recorded address is the deployed proxy, that it runs this build, points to this TaskManager, keeps at least the TaskManager's admin delay, and is controlled by the expected admin. `task:approveFactory --factory` and `task:setRegistryRevoker --account [--revoke true]` manage factories and the ops revoker; `task:approveFactory` also takes back a factory address that another tree registered first, as one atomic Safe batch. `task:adoptIntoRegistry --accounts [--parent]` moves entries ops listed by hand into a tree without a gap in access. `task:revokeAccess --accounts` takes access away: it unregisters an account that a live registry tracks, with everything below it, and removes any other account from the TaskManager list by hand. `task:suspendFactory --factory [--batch 500]` cuts off a factory of any size: it walks the tree off-chain, sends the factory alone first (which closes registration), then the rest of the now-frozen tree, and a re-run checks that nothing is left on the list; every read of the walk is pinned to one block and retried, since a public RPC node may not have that block yet; with a Safe batch file it writes batch 1 alone, then all the remaining batches in one run after it executes. `task:resumeFactory --factory [--batch 300]` restores it the same way in reverse: it re-lists the tree with `relist` in batches, then calls `resume` last, which puts the factory back on the list. `task:approveFactory` and `task:adoptIntoRegistry` (without `--parent`) take `--limit`, the factory's tree limit, and `task:setTreeLimit --factory --limit` changes it. `task:upgradeFactoryRegistry` upgrades in place after the storage-layout check, and `task:inspectFactoryRegistry` prints the state. Each task sends as the signer when it holds the role, otherwise through the Safe with `SAFE_OWNER_KEY` or as a Safe batch; re-run to verify. After each transaction a task re-checks the result for up to 30 s, because a public RPC can answer from a node that has not seen the new block yet. A recorded address with no code stops the tasks, so a lagging node never leads to a second deploy; after a chain reset, delete its entry first.
- **`task:storage-layout --contract <Contract>`** writes the snapshot entry of one contract and keeps the others as committed, so adding a newly deployed contract does not move the baselines of the rest. `FactoryRegistry` is now in the snapshot and in the size check.

### Fixed
- **`createTask` rejects a `select` whose condition is in a different security zone than its branches** (`InvalidTypeOrSecurityZone`). **Deployment Requirement:** UUPS upgrade of TaskManager with `task:upgradeTM`.
- **`createTask` rejects reserved and legacy function ids** (`_0`, `_1`, `sealoutput`, `_5`, `_31`) with the new error `UnsupportedFunction(funcId)`. **Deployment Requirement:** UUPS upgrade of TaskManager with `task:upgradeTM`.
- **`createTask` rejects a `returnType` that is not the type the operation yields** (`ReturnTypeMismatch`; comparisons exempt), and a `cast` or `trivialEncrypt` with the wrong number of plaintext inputs. **Deployment Requirement:** UUPS upgrade of TaskManager with `task:upgradeTM`.

## v1.0.3 - 2026-11-19 - deployed to staging and testnet-v2 2026-11-19

### Changed
- **TaskManager links a new `TaskManagerLib` library** to stay under the 24 KB contract size limit (24,343 → 18,092 bytes). Its ABI, events and storage layout do not change. `hardhat deploy` and `task:upgradeTM` deploy the library through CreateX at a CREATE2 address and reuse it while its code is unchanged; on a local chain they deploy CreateX first, and a live chain without CreateX is refused. Task creation costs about 4–5% more gas. **Deployment Requirement:** UUPS upgrade of TaskManager with `task:upgradeTM`.
- **Every upgrade path checks the storage layout against the committed `storage-layout-snapshot.json`.** This covers `task:upgradeTM`, `task:upgradeACL`, `task:upgradePlaintextsStorage`, `task:upgradeShareRegistry` and the in-place TaskManager upgrade in `hardhat deploy`. Before, the tasks compared the new build with itself, so the check always passed, and `hardhat deploy` ran no layout check. Each path now refuses an upgrade whose layout is not compatible with the snapshot, before it sends anything, and still runs the OpenZeppelin implementation-safety checks. A share registry still on its first version is checked against `ACPShareRegistryV1`, as before. Keep the snapshot equal to the deployed layout. `storage-layout:check` and the task now read the build each artifact points to, not whichever build-info file comes first.

## v1.0.2 - 2026-10-19

### Added
- **`FHE.addToAccessList` / `FHE.removeFromAccessList(accounts)`** let a contract holding the TaskManager's `ACCESS_LIST_MANAGER_ROLE` manage the access list. `ITaskManager` gains both, so contracts that implement it (e.g. SDK mocks) must add them.
- **`task:goLiveAsSafe --accounts <a,b>`** checks the go-live preconditions, then access-lists the callers and calls `enable()` through the Safe (batch without `SAFE_OWNER_KEY`). **`task:disableTaskManager`** is the maintenance wallet's emergency `disable()`; optional new `MAINTENANCE_KEY`.
- **`task:addToAccessList --accounts <addr>[,<addr>...]`** adds one or more contracts to the TaskManager's access list: directly when the signer holds `ACCESS_LIST_MANAGER_ROLE`, otherwise through the Safe with `SAFE_OWNER_KEY` or as a Transaction Builder batch. Re-run to verify.

## v1.0.1 - 2026-10-13

### Added
- **`task:upgradeShareRegistry`** upgrades the ACL's ACPShareRegistry in place (same address) as a signer holding `UPGRADER_ROLE`; **`task:upgradeShareRegistryAsSafe`** goes through the Safe at `SAFE_ADMIN_ADDRESS` with `SAFE_OWNER_KEY`, otherwise writes a Safe batch. Re-run to verify.
- **TaskManager deny list** — `setDenyList(accounts, denied)` (`ACCESS_LIST_MANAGER_ROLE`) blocks callers from task intake while the access list is disabled; ignored when it is enabled. Ships with a TaskManager upgrade (`task:upgradeTM`); no migration.
- **`task:addToDenyList` / `task:removeFromDenyList --accounts <a,b>`** manage the deny list as a signer holding `ACCESS_LIST_MANAGER_ROLE`; the `…AsSafe` variants go through the Safe at `SAFE_ADMIN_ADDRESS` with `SAFE_OWNER_KEY`, otherwise write a Safe batch. Re-run to verify.
- **The npm package ships the ACP contracts** — `ACPShareRegistry.sol`, `ACPTimestampRevoker.sol` and `Permissioned.sol`, under `internal/host-chain/contracts/`, so the SDK mocks can use them instead of copies. `@openzeppelin/contracts-upgradeable` becomes a dependency (they import it).

### Changed
- **`task:upgradeShareRegistry(AsSafe)` asks "Upgrade …?" before deploying or sending** (not with `--onlyvalidate true`). Pass `--yes` in scripts; without a terminal it refuses rather than hang.
- **BREAKING — the `CommitmentRegistry` deploy reads the version to activate from `COMMITMENT_VERSION`**, with no default on any network, the in-process hardhat network included. Set it to the environment's value in canonical form: `0x` + 64 *lowercase* hex digits (today `0x…02`).
- **BREAKING — pointer-based `ACPShareRegistry`, upgraded in place.** `share(acp, metadata)` emits the full ACP and an opaque metadata blob in `Shared` (now `shareId` indexed) and stores only the share header: issuer, expiration, recipient, revoker and the block of that event. `sharesFor` returns `(shareIds, headers)` and `getShare` a header; `removeShare` and `isShareValid` are unchanged. A share costs 186k–265k gas for 1–100 ctHashes, against 317k–2,564k (Arbitrum Sepolia). Storage moves to a new ERC-7201 namespace; the first version's stays reserved, and its shares are abandoned (not migrated). Upgrade with `task:upgradeShareRegistryAsSafe`, then release the SDK that reads the new ABI, then update the apps that share.

### Fixed
- **`task:upgradeShareRegistry` no longer fails with "nonce too low" on load-balanced RPCs**: it waits until the RPC reports the implementation deploy's nonce, then sends the upgrade with the next one. No action needed.
- **`task:upgradeShareRegistry(AsSafe)` upgrades a pointer-based registry to a newer build** instead of stopping at "already runs the pointer-based implementation"; only a proxy on exactly this build is a no-op. Re-run the upgrade.
- **Local `task:deployAddressBook` makes the book owner the admin `hardhat deploy` picks** (`TM_ADMIN_ADDRESS`, else the `AGGREGATOR_KEY` wallet), so the local deploy no longer refuses the book. The local book address changes. No action needed.

## v1.0.0 - 2026-10-05

### Added
- **`task:setVerifierSignerAsSafe`, `task:setDecryptResultSignerAsSafe` and `task:setSignersAsSafe`** set the TaskManager's signers once the Safe holds the signer-manager roles: through the Safe with `SAFE_OWNER_KEY`, otherwise as a Transaction Builder batch. Refuse address(0) and the Safe itself; re-run to verify. Use them at go-live when the deploy ran with placeholder signers.
- **`task:upgradeTM` works after the handover.** When the signer lacks `UPGRADER_ROLE` it deploys the implementation and hands `upgradeToAndCall` + `incVersion` to the Safe at `SAFE_ADMIN_ADDRESS`: executed through it with `SAFE_OWNER_KEY`, otherwise written as a Safe-app batch under `safe-batches/`.
- **`task:upgradeACL` and `task:upgradePlaintextsStorage`** upgrade the satellites in place, running `setTaskManager` inside `upgradeToAndCall`. After the handover the Safe at `SAFE_ADMIN_ADDRESS` sends the upgrade, as in `task:upgradeTM`; `--onlyvalidate true` checks the layout only.
- **`task:registerTaskManager --address <tm>`** points the address book's id at an already deployed TaskManager and, with `SAFE_ADMIN_ADDRESS` set, nominates that address as book owner. Run it after `task:deployAddressBook` instead of `hardhat deploy`, then `task:acceptAdminAsSafe`.
- **Mainnet deployment support (Ethereum, Arbitrum One)** — `ethereum` and `arbitrumOne` networks in both hardhat projects (env-driven keyed RPCs with public defaults, Etherscan API v2 verification via `ETHERSCAN_API_KEY`) and a Safe-first flow: `task:deployAddressBook` → `REGISTER_TASK_MANAGER=1 hardhat deploy` → `task:acceptAdminAsSafe` → `task:renounceDeployerRoles`. The TaskManager is a plain UUPS proxy registered as id 1 in the book. On chain IDs 1/42161 the deploy refuses to run without `SAFE_ADMIN_ADDRESS`, `TM_ADMIN_ADDRESS`, `TM_ADMIN_DELAY`, `VERIFIER_ADDRESS`, `DECRYPT_RESULT_SIGNER` and `MAINTENANCE_ADDRESS`, leaves the TaskManager disabled with the access list on, and ends with the Safe holding every role and the two-step default-admin transfer begun on each contract. `task:acceptAdminAsSafe` accepts as the Safe — through it with `SAFE_OWNER_KEY` (threshold 1) or by printing the Safe-app transactions — and `task:renounceDeployerRoles` strips the deployer once the Safe is admin; the registry chain gets script equivalents. Runbook: `docs/mainnet-deployment.md`.

### Changed
- **`hardhat deploy` on a chain with a registered TaskManager now upgrades it**, keeps its ACL, PlaintextsStorage and signers, and finishes an interrupted maintenance grant or handover. `FULL_REDEPLOY=1` restores the old flow: fresh satellites and setup, dropping permissions and stored plaintexts.
- **`SAFE_ADMIN_ADDRESS` must have code on mainnet**: on chain IDs 1/42161 both deploys abort when the address is empty, so a Safe not yet deployed there (or a typo) cannot be handed an admin transfer nobody can accept. Deploy the Safe first.
- **Mainnet deploys refuse the public example key**: on chain IDs 1/42161 both deploys abort when `DEPLOYER_PRIVATE_KEY` is the `.env.example` key (`0x4e6206fC…`). Set a real deployer key before running.
- **`task:acceptAdminAsSafe` accepts directly when `SAFE_OWNER_KEY` is the final admin's own key**, so a testnet handover can target an EOA. Mainnet flow unchanged.
- **`KEY` is renamed `DEPLOYER_PRIVATE_KEY`** in the host-chain and registry-chain `.env` files and CI. Rename it in your `.env` before running any deploy or task.
- **FHE.sol resolves the TaskManager through `CoFHEAddressBook`**, an upgradeable book at one canonical address, replacing the deterministic TaskManager proxy. Run `task:deployAddressBook` before `hardhat deploy`; replace the removed `TASK_MANAGER_ADDRESS` with `ICoFHEAddressBook.getTm(1)`.

### Fixed
- **The Safe FHE variants no longer revert when no TaskManager is registered.** `FHE.getDecryptResultSafe`, `verifyDecryptResultSafe` and `verifyDecryptResultBatchSafe` return their defaults (`0`/`false`) when the book has no code or no TaskManager is set (`Common.tryTm`); the non-Safe functions still revert.
- **An empty `SAFE_BATCH_OUT` means the default `safe-batches/` path** instead of being taken as the output file name; `.env.example` ships it empty. No action needed.
- **Signer addresses are validated before anything deploys**: `VERIFIER_ADDRESS` and `DECRYPT_RESULT_SIGNER` must be set, valid and (off a local network) non-zero, or the deploy fails while it is still a no-op instead of after the proxies exist.
- **`task:deployAddressBook` compares the computed addresses with `deterministic/addresses.json` before sending any transaction**, so a drifted freeze deploys nothing instead of failing after the implementation landed. No action needed.
- **The deploy waits for proxy code before granting roles**, polling `eth_getCode` for up to 30 s, so a lagging load-balanced RPC no longer kills the run midway with a decode error. No action needed.
- **CreateX deploys no longer misreport a lagging RPC as a wrong address.** The deploy reads the created address from CreateX's `ContractCreation` log and waits for `eth_getCode` to catch up; re-run `task:deployAddressBook` after an old failure, it is idempotent.
- **A fresh mainnet TaskManager now starts disabled with the access list enabled.** `initialize` opens intake to everyone, so on chain IDs 1 and 42161 the deploy closes it and turns the access list on; go-live is `addToAccessList` then `enable()`.
- **ACP share-registry deploy fixed for real this time** — the previous fix (below) forwarded `(admin, adminDelay)` to `getProxyContract`, but `ACPShareRegistry` is plain `AccessControl` and its `initialize` takes only `(admin)`; encoding the call threw `too many arguments`, and the surrounding catch still *returned* the error instead of rethrowing, so every deploy since kept silently skipping `setShareRegistry`. `ACPInfrastructureSetup` now deploys the registry with the one-argument initializer and rethrows on any failure, so a broken ACP setup fails the deploy instead of shipping without a share registry.

## v0.3.0 - 2026-09-08

> Live on testnet-v2 since 2026-08-24, except the admin change events and the `setSecurityZones` fix.

### Added
- **Admin change events on `TaskManager`** — `ACLContractChanged`, `PlaintextsStorageChanged`, `SecurityZonesChanged`, `EnabledSet` and `VersionIncremented`, covering the privileged setters that previously changed config silently. Needs a TaskManager upgrade.

### Changed
- **BREAKING — role-based access control.** `TaskManager`, `ACL`, `PlaintextsStorage` and `CommitmentRegistry` move from `Ownable` to `AccessControlDefaultAdminRules`. `initialize` signatures changed and deploys must grant the operational roles explicitly; migrate live proxies with `initializeV2`.
- **Aggregator allowlist removed** — `addAggregator`, `removeAggregator`, `handleDecryptResult` and `handleError` are gone; decrypt results publish only through the signature-checked path. The mapping stays as reserved storage, renamed `_aggregators`.

### Fixed
- `initializeV2` seeds `verifierSigner` and `decryptResultSigner` to `address(1)` when it reads zero, so a bootstrap migration can't land with verification silently disabled.
- `task:upgradeTM` no longer aborts on the `DeterministicTM` → `TaskManager` migration, which is knowingly layout-incompatible.
- Deploy scripts reject blank admin delays — `TM_ADMIN_DELAY=""` previously became `0`.
- `grantAllRoles` throws when it finds no roles, instead of granting nothing and reporting success.
- `TaskManager.setSecurityZones` rejects an inverted range — `setSecurityZones(10, 5)` used to store cleanly, then revert every task intake.
- ACP infrastructure setup no longer skips the share registry, which left ACL without one and failed every `withACP()` decrypt.

## v0.2.0 - 2026-08-20 - on testnet-v2 since 2026-08-24

### Added
- **`sharedEuint*` — typed, single-use, transaction-scoped hand-off of an encrypted handle between contracts.** Seven new value types (`sharedEbool`, `sharedEuint8`–`sharedEuint128`, `sharedEaddress`) plus `FHE.shareX(handle, receiver)` and two claim functions per type: `receiveXParam(shared)` when the handle arrived as a function argument (sharer must be `msg.sender`) and `receiveXFromCall(shared, callee)` when it arrived as the return value of a call this contract made (`callee` MUST be the address called in the same expression). This replaces the hand-rolled `allowTransient` + bare `bytes32` pattern with something that carries the type distinction and proves *who* handed the value over. Backed by a directed share slot `(handle, receiver) -> sharer` built entirely from EIP-1153 transient storage: `ACL.shareCtHash` grants the receiver a transient allowance and records the sharer; `ACL.receiveCtHash` reads the slot, clears it, and requires the recorded sharer to match the one the receiver named (a closing custody re-check on the sharer is kept as defense-in-depth, though it is unreachable today). Share slots ride the same tracked-write path as transient allowances, so `cleanTransientStorage()` clears both together — which is what lets `receiveCtHash` skip re-checking the receiver's own grant. Directed (nobody else can claim), single-use (cleared on claim; a reverting claim rolls the clear back), and transaction-scoped (no cross-transaction replay). `TaskManager.shareCtHash` / `receiveCtHash` are thin passthroughs that inject `msg.sender` as sharer and receiver respectively, and — like `allow`/`allowGlobal`/`allowTransient` — are deliberately not gated by the task-intake access list. **No persistent storage changes in either contract**, so the ACL/TaskManager upgrade needs no storage gap; deploying requires upgrading both, since `TaskManager` calls the new ACL functions.
- **`InputVerified` event** — `TaskManager.batchVerifyInputs` emits `InputVerified(uint256 indexed ctHash, bytes32 commitment)` once per verified input, in input order: the appended handle plus the raw verifier-signature-checked `ctHash` (`keccak256` of the ciphertext bytes) as the commitment; the security zone is bound by the handle's last byte, not the value. Off-chain services relay the commitment verbatim to the CommitmentRegistry so the TEE decryptor can verify user inputs before decrypting. Emitted in debug mode (`verifierSigner == address(0)`) too, so local stacks exercise the flow. Adds ~1.5k gas per input (event emission only). The event's shape is deliberately unchanged from the single-input flow rather than becoming an array-valued batch event, so consumers that hard-code `InputVerified(uint256,bytes32)` read a batch as N independent verified inputs and need no batch-aware decoding.
- **Batch input verification** — `FHE.asEbools`, `asEuint8s`/`16s`/`32s`/`64s`/`128s`, and `asEaddresses` verify a batch of encrypted inputs with a single verifier signature (over the concatenated per-input hashes) and return the verified encrypted values in input order. Each takes an array of `external*` ciphertext handles (e.g. `externalEuint8[]`) plus one `signature`; a `bytes[]` overload accepts ABI-encoded `(ctHash, securityZone, utype)` inputs. `securityZone` is `0` and the per-input type is implied by the function, matching the single-input `external*` overloads. `verifyInput`'s ABI is unchanged, so existing integrations keep working. Deploying this requires upgrading **both** TaskManager and ACL, since `TaskManager.batchVerifyInputs` calls the new `ACL.batchAllowTransient` (batch form of `allowTransient`, one call per batch instead of one per handle); no new storage in either contract.
- **ACP (Permit V3)** — scoped, revocable permissions: new `ACP` struct, `PermissionedUpgradeable` base, and `ACL.isAllowedWithPermission`. Requires an ACL upgrade.
- **`ACPShareRegistry`** — new UUPS contract for sharing an ACP with a recipient on-chain. Needs a deploy, plus its address set on the ACL.
- **`div`, `rem`, `mul` and `square` bindings for `euint64`/`euint128`** — `a.div(b)` now compiles, not just `FHE.div(a, b)`.

### Changed
- **BREAKING — `TaskManager.verifyInput` is removed; `batchVerifyInputs` is the only input-verification entry point.** The verifier no longer issues per-input signatures (its `POST /verify` endpoint is gone), so the single-input endpoint had no way to be satisfied. The `bytes` and `external*` overloads of `FHE.asEbool`/`asEuint*`/`asEaddress` still exist and keep their signatures — internally each now submits a batch of one, so the proof they take must be the batch digest `keccak256(h_0)` rather than `h_0` itself. `EncryptedInput` and the `Utils.inputFromBytes` / `inputFromHashAndProof` helpers are unchanged. `verifyInput` is also dropped from the `ITaskManager` interface, so any contract calling `TaskManager.verifyInput` directly must move to `batchVerifyInputs`. `DeterministicTM` still exposes only the old `verifyInput` and has no `batchVerifyInputs`, so it can no longer back input verification through `FHE.sol`.
- **BREAKING — the `InEbool` / `InEuint8`–`InEuint128` / `InEaddress` structs are removed**, along with the `FHE.asEbool(InEbool)`, `asEuint*(InEuint*)` and `asEaddress(InEaddress)` overloads and the `Utils.inputFromEbool` / `inputFromEuint*` / `inputFromEaddress` helpers that only existed to convert them. They were a third spelling of the same `(ctHash, securityZone, utype, signature)` tuple already covered by the `bytes` overload (`Utils.inputFromBytes`) and the `external*` handle + proof overload. Contracts taking an `InEuint64 memory` parameter must switch to `externalEuint64` + a `bytes` proof (preferred) or to the ABI-encoded `bytes` overload; note that `external*` overloads pin `securityZone` to `0`, so a non-zero zone needs the `bytes` form or `Utils.inputFromHashAndProof(hash, proof, utype, securityZone)`. `EncryptedInput` and `UnsignedEncryptedInput` are unaffected.
- **BREAKING — input verification now binds the consuming contract.** `TaskManager.extractBatchSigner` folds the calling contract (`msg.sender`) into the verifier-signed message, so an encrypted input is only accepted by the contract it was signed for. Previously the signature covered only `(ctHash, utype, securityZone, sender, chainId)`, so a signed input observed on-chain could be replayed into any other contract, which then obtained an ACL allowance over the ciphertext. The signed message is now `keccak256(abi.encodePacked(ctHash, utype, securityZone, sender, chainId, contractAddress))`. Requires a lock-step verifier upgrade that appends the contract address to the signed message in the same byte order; inputs signed by an old verifier will no longer verify. Debug mode (`verifierSigner == address(0)`) is unaffected.

### Fixed
- **`ITaskManager.isAllowed` is now declared `view`**, along with the 14 `FHE.sol` `isAllowed` wrappers. Every implementation was already a pure read (`TaskManager.isAllowed` → `ACL.isAllowed`, both `view`), but the interface declared it state-mutating, so neither `FHE.isAllowed(...)` nor a direct `ITaskManager(...).isAllowed(...)` could be called from a `view` function — solc rejected both with `Function cannot be declared as view because this expression (potentially) modifies the state`. The adjacent ACL read `isPubliclyAllowed` was already `view`, so the two behaved differently for no reason, and contracts were forced to mark read-only ACL getters as state-mutating. `TaskManager`/`ACL` bytecode is unchanged; consumers calling `FHE.isAllowed` now emit `STATICCALL` instead of `CALL`.
- **`FHE.sol` pragma floor is now `>=0.8.25`** to match the `ICofhe.sol` it imports; nothing below 0.8.25 could compile before.

## v0.1.5 - 2026-08-16 - deployed to testnet-v2 2026-08-16

### Added
- **`InputVerified` event** — `TaskManager.verifyInput` now emits `InputVerified(uint256 indexed ctHash, bytes32 commitment)`: the appended handle plus the raw verifier-signature-checked `ctHash` (`keccak256` of the ciphertext bytes) as the commitment; the security zone is bound by the handle's last byte, not the value. Off-chain services relay the commitment verbatim to the CommitmentRegistry so the TEE decryptor can verify user inputs before decrypting. Emitted in debug mode (`verifierSigner == address(0)`) too, so local stacks exercise the flow. Adds ~1.5k gas to `verifyInput` (event emission only).
- **TaskManager access list** — optional, owner-controlled allowlist that gates task intake (`createTask`, `createRandomTask`, `verifyInput`) to approved callers. Off by default, so behavior is unchanged on upgrade; the owner turns it on with `enableAccessList()` / off with `disableAccessList()`, and manages members via batch `addToAccessList` / `removeFromAccessList`. Intended for controlled early-mainnet rollout. ACL `allow*` and decrypt-result publishing are intentionally not gated (ACL is reachable only through gated intake, and decrypt publishing is signature-gated). New storage is appended (the toggle packs into an existing slot, the mapping takes the next), keeping UUPS upgrades storage-layout-compatible.

### Fixed
- **`createRandomTask` now derives the handle with `TMCommon.calcPlaceholderKey`** instead of using the caller-supplied seed directly, so random matches every other task path. The preimage is `[seed, msg.sender]`; the sender is included so the same seed from different callers yields different handles, while a repeated `(seed, caller)` pair still yields the same handle. `TaskCreated.input3`, previously always `0` for random, now carries the caller. `seed == 0` is unchanged and still routes through `_generateSeed`, so `FHE.randomEuintNN()` behaves as before. No storage layout change. **Breaking:** the handle no longer equals the emitted seed, so fheos must be deployed in the same window and there is no partial rollback. **Deployment Requirement:** UUPS upgrade of TaskManager in every environment.
- `createRandomTask` now respects the `isEnabled` kill-switch (`onlyIfEnabled`). Previously it emitted `TaskCreated` and granted ACL access even while the TaskManager was disabled, so the coprocessor still received random-generation intake during a halt. It now reverts with `CofheIsUnavailable` when disabled, consistent with `createTask` and decrypt-result publishing. Also corrected the `isEnabled` comment, which claimed all operations revert when disabled.
- `Utils.inputFromHashAndProof` no longer hardcodes `securityZone: 0`. A new 4-argument overload accepts an explicit `securityZone`, bringing it in line with the other `inputFrom*` helpers. The original 3-argument signature is kept as a backward-compatible wrapper defaulting to zone `0`. Fixes `verifyInput` failures when building an `EncryptedInput` from a hash and proof for a ciphertext on a non-zero security zone.
- **TaskManager** — `createTask` now rejects `FunctionId.decrypt` with `DecryptFunctionNotSupported`. On-chain decrypt was removed (#63), but the generic `createTask` still accepted `funcId == decrypt` and emitted decrypt tasks with a derived (never-stored) ctHash that the coprocessor could not resolve, stranding them. Decryption is off-chain; the signed result is published via `publishDecryptResult`.

## v0.1.4 - 2026-06-01

### Added
- **CommitmentRegistry** — UUPS-upgradeable contract for on-chain FHE computation commitments (`handle → commitHash`) grouped by state version. Threshold Network uses these to verify ciphertext integrity before decrypting. Includes version lifecycle state machine, write-once enforcement, batch posting, array-based enumeration with paginated cursor, and Arbitrum gas estimation script.

### Changed
- **External Inputs API** - External inputs are represented with named types

## v0.1.3 - 2026-03-25

### Changed
- Rename `FHE.asEbool(bytes32)`, `FHE.asEuint*(bytes32)`, `FHE.asEaddress(bytes32)` to `FHE.wrapEbool(bytes32)`, `FHE.wrapEuint*(bytes32)`, `FHE.wrapEaddress(bytes32)` to avoid overload ambiguity with `asEuintX(0)` calls and clarify intent

### Fixed
- CI now compiles against local `cofhe-contracts` source instead of stale npm version, closing a gap where FHE.sol compilation errors were not caught
- Update internal test contracts to match current FHE.sol API (remove `euint256`, `FHE.decrypt`, fix `bytes32` return types)

## v0.1.2 - 2026-03-25 - DEPRECATED

### Added
- `FHE.isInitialized()` overloads for all encrypted types (`ebool`, `euint8`, `euint16`, `euint32`, `euint64`, `euint128`, `eaddress`) to check whether a ciphertext handle is initialized
- `FHE.unwrap()` overloads for all encrypted types to extract the underlying `bytes32` handle
- `FHE.asEbool(bytes32)`, `FHE.asEuint*(bytes32)`, `FHE.asEaddress(bytes32)` to wrap a raw `bytes32` handle into the corresponding encrypted type
- Bindings for `isInitialized()` and `unwrap()` on all encrypted types, enabling instance-style calls (e.g. `myEuint32.isInitialized()`, `myEuint32.unwrap()`)
- Add `verifyDecryptResultBatch` and `verifyDecryptResultBatchSafe` to TaskManager (view functions for batch signature verification)
- Add typed overloads for `publishDecryptResultBatch`, `verifyDecryptResultBatch`, and `verifyDecryptResultBatchSafe` in FHE.sol (per encrypted type: ebool, euint8-128, eaddress)
- Update ITaskManager interface with new batch verify functions

## v0.1.1 - 2026-03-16

- Remove decryption endpoints 

## v0.1.0 - 2026-02-25

### Breaking Changes
- **Ciphertext handle type change (`uint256` → `bytes32`)**: All encrypted types (`ebool`, `euint8`, `euint16`, `euint32`, `euint64`, `euint128`, `eaddress`) now use `bytes32` as their underlying type instead of `uint256`. This changes the ABI encoding of any function that accepts or returns encrypted types.

### Migration Guide

The `uint256` → `bytes32` type change affects the **compiled ABI** of any contract that exposes encrypted types in its public/external interface. Even if your Solidity code compiles without errors (because the wrapped `euintX` types hide the change), **any off-chain code that interacts with these contracts will break** if it uses stale ABIs or generated types.

#### What breaks

| Scenario | Symptom | Fix |
|----------|---------|-----|
| Contract returns `euint64` (e.g. a getter) | ABI now encodes the return as `bytes32` instead of `uint256`. Off-chain calls decode the wrong type and return garbage or revert. | Regenerate ABIs and types (see below) |
| Contract uses `.unwrap()` on encrypted types | `euint64.unwrap(x)` now returns `bytes32` instead of `uint256`. Solidity compilation fails. | Change `uint256 raw = euint64.unwrap(x)` → `bytes32 raw = euint64.unwrap(x)`. Cast explicitly if you need a `uint256`: `uint256(euint64.unwrap(x))`. |
| Stored/cached ABI JSON files | Stale ABIs still list `uint256` for encrypted type parameters and return values. Calls will silently encode/decode incorrectly. | Re-compile contracts and re-export ABIs. |

### Added
- Support for converting a byte array into a ciphertext. The byte array must be formatted as follows:

  ```solidity
  uint256 ctHash = 123456;
  uint8 securityZone = 0;
  uint8 utype = 4; // euint32
  bytes memory signature = hex"deadbeefcafebabe";

  // --- encode into bytes ---
  bytes memory encoded_lhs = abi.encode(
      ctHash,
      securityZone,
      utype,
      signature
  );
  ```
- `isPubliclyAllowed(uint256 ctHash)` view function on `TaskManager` to query whether a ciphertext handle has been publicly allowed (via `allowGlobal` / `allowPublic`). Delegates to `acl.globalAllowed()`.
- `FHE.isPubliclyAllowed()` typed overloads for all encrypted types (`ebool`, `euint8`, ..., `eaddress`) so contracts can query public-allow status directly via the FHE library.
- `publishDecryptResult()` and `publishDecryptResultBatch()` on TaskManager for publishing signed decrypt results on-chain
- `verifyDecryptResult()` (reverts on invalid) and `verifyDecryptResultSafe()` (returns false) for signature verification without publishing
- `decryptResultSigner` state variable and `setDecryptResultSigner()` admin function
- Typed overloads in `FHE.sol` for all encrypted types (`ebool`, `euint8`, ..., `eaddress`)
- `onlyIfEnabled` modifier on publish functions
- `LengthMismatch` custom error replacing require string in batch publish
