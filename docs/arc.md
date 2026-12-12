# Arc Deployment

Sigvara contracts are EVM-generic (`block.chainid` is baked into every DID), so
moving to Arc is deploy configuration plus a few chain facts you have to respect.
This guide targets **Arc testnet** (`5042002`) now and **Arc mainnet** (`5042`)
with USDC as the agent stake and the oracle bond ([token.md](token.md)).

| Network | Chain ID | Public RPC | Explorer | Faucet |
|---|---|---|---|---|
| Arc testnet | `5042002` | `https://rpc.testnet.arc.io` | [explorer.testnet.arc.io](https://explorer.testnet.arc.io) | [faucet.circle.com](https://faucet.circle.com) |
| Arc mainnet | `5042` | `https://rpc.mainnet.arc.io` | [explorer.arc.io](https://explorer.arc.io) | none |

Official docs: [Connect to Arc](https://docs.arc.io/arc/references/connect-to-arc).
Other providers serve Arc too, but they are not interchangeable for oracle indexing. Of the
alternatives to the public endpoint only QuickNode worked when measured: dRPC accepts
`eth_getLogs` ranges of only about 100 blocks and no JSON-RPC batch over 10 calls, and Blockdaemon returns nothing for older
transactions. The measurements are in the
[second-operator runbook](../oracle/RUNBOOK-second-operator.md).

## What is different about Arc

**USDC is gas.** There is no ETH. The deployer, the oracle wallet and every
operator who registers an agent pays fees in USDC. At the EVM level the native
balance has 18 decimals, so `cast balance --ether` prints USDC and `msg.value`
math is unchanged. Do not confuse this with ERC-20 USDC, which has 6 decimals
on every other chain: Arc's docs are explicit that the native balance and the
ERC-20 view of USDC are the same balance, not two.

**What this means for the bond token.** The staking, oracle-bond and epoch-fee
contracts take the bond token by address at initialization. On Arc the obvious
"established asset" is USDC itself, and the ERC-20 interface to the native
balance was confirmed usable on testnet on 21 September 2026 (see the checklist at the
end of this page for the address and decimals). Mainnet staking and the bond registry hold it
([ADR 0015](adr/0015-agent-stake-in-usdc.md), [ADR 0016](adr/0016-operator-bond-in-usdc.md)); testnet moved to USDC on 12 December 2026, and the earlier contracts there, which hold the faucet `SVRToken`, are retired.

**Fee estimation.** Arc is EIP-1559 style in practice, but if `forge script`
fails at the fee-estimation step, retry with `--legacy`.

**Explorer verification.** Every Arc testnet contract, each proxy and the implementation
behind it, is source-verified on [explorer.testnet.arc.io](https://explorer.testnet.arc.io), and
each is reproduced byte for byte by a build of the commit `deployments/5042002.json` names
(`bytecode.reproducedAt`, tagged `arc-testnet-2026-12-12`, or the implementation's own `reproducedAt`). See [Verifying the deployed code](#verifying-the-deployed-code)
below. Do not add `[etherscan]` entries for `5042` / `5042002` to `foundry.toml` until Foundry
ships chain metadata for Arc; unknown chain IDs break `forge script`.

## 1. Prerequisites

Foundry (`forge`, `cast`), the Solidity libs fetched into `lib/` (gitignored, same
as CI), and `DEPLOYER_PRIVATE_KEY` exported in your shell (never commit it). The libs
are fetched by commit (OpenZeppelin v5.6.1 and the forge-std commit the suite was run
against), so a moved tag cannot change what you build:

```bash
sh scripts/fetch-deps.sh
```

Then confirm the chain and fund the deployer:

```powershell
pwsh scripts/check-arc.ps1 -Deployer 0xYourDeployer
```

Get testnet USDC from [faucet.circle.com](https://faucet.circle.com) (select Arc
testnet). A full `Deploy.s.sol` run is three implementations, three proxies, a
token and five role grants; a few USDC of gas covers it many times over.

## 2. Deploy the protocol (testnet)

```bash
# Simulate first (no broadcast)
forge script script/Deploy.s.sol --rpc-url arc_testnet -vvvv

# Broadcast — writes deployments/5042002.json
forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

Note: the simulate step writes nothing. Only `--broadcast` writes
`deployments/5042002.json`, and it writes it before the transactions confirm, so check
the chain before committing the file ([deploy-testnet.md](deploy-testnet.md), sections 3
and 5). Never use `--resume`.

Optional role overrides (`ORACLE_ADDRESS`, `COMMITTEE_ADDRESS`, `MINIMUM_STAKE`,
`CHALLENGE_PERIOD`, `SCORE_CHALLENGE_WINDOW`, `UNBONDING_PERIOD`, `GUARDIAN_ADDRESS`) are
documented in the header of `script/Deploy.s.sol`. `GUARDIAN_ADDRESS` is the key that may
pause new inflows for three days at a time. It is optional on testnet and required on
mainnet, where it may not be the deployer, the oracle or the committee. `DeployOracleBond`
takes the same variable for the bond registry.

Record the deploy block: `cast block-number --rpc-url arc_testnet`. The oracle
needs it as `FROM_BLOCK`.

## 3. Point the oracle at Arc

Copy `oracle/.env.example` to `oracle/.env`, then set:

```bash
RPC_URL=https://rpc.testnet.arc.io   # or your QuickNode Arc URL
IDENTITY_ADDRESS=0x...               # from deployments/5042002.json
REPUTATION_ADDRESS=0x...
FROM_BLOCK=<deploy block minus a small buffer>
LOG_CHUNK_SIZE=2000
EPOCH_HOURS=1
ORACLE_PRIVATE_KEY=0x...             # must hold ORACLE_ROLE on Reputation; fund it with USDC
```

The ERC-8004 external-score feed (`EXTERNAL_RPC`, `EXTERNAL_IDENTITY_ADDRESS`,
`EXTERNAL_REPUTATION_ADDRESS`) is a read against the ERC-8004 registries on Arc
testnet. Leave it as-is.

Both operators have had it configured since 21 September 2026 and were repointed from
Base Sepolia to Arc on 22 September. `/health` reports `externalFeed` and
`externalChainId`, so which chain each operator is really reading can be checked from
outside; `externalFeed: configured` alone could not distinguish a working feed from one
aimed at a dead host, and did not. It changes no score
today: `externalScore` needs an agent linked to an ERC-8004 id whose NFT is held by
the same wallet, and feedback from qualifying reviewers. One simulation agent is linked, and it has none. `propagationScore` inherits only a counterparty's
external standing, so it is 0 for the same reason, which puts the reachable ceiling at
70 of 100 until agents have that standing. The reads are fail-safe: an unreachable external
RPC costs the factor, never the epoch.

### Where it runs

The testnet oracle runs on a VPS as a Docker Compose project with
`restart: unless-stopped`, fetching one pinned commit of this repository at container start
(`SIGVARA_COMMIT` in its environment file), so a push to `main` reaches it only when someone
changes the pin and recreates the container. The host is deliberately not named here: it
holds the oracle signing key, and nothing about operating the protocol requires a
reader to know which machine it is.

The read and write halves of the service are reachable differently, on purpose. The
process publishes its port on host loopback only, and the host firewall drops it, so
nothing reaches the service directly. A reverse proxy then republishes the read paths at
`oracle.sigvara.xyz`: `/health`, `/score/:didHash`, `/evidence/:didHash`, `/badge/*` and
`/outcomes`, the payer-signed outcomes the other operator imports.
Those are unauthenticated by design — evidence nobody can fetch is evidence nobody can audit, and
the point of publishing a Merkle root is that a third party can re-derive it. It also publishes `POST /attest`,
where the oracle decides per request whether a token is required (see
`oracle/Caddyfile.oracle.example`). Every other path, including `/flag`, `/link`, `/epoch`
and `/metrics`, is not proxied and answers 404, so the rest of the write surface is
reachable only from a shell on the box. The read paths are rate-limited per caller, not because they are sensitive but
because `/score` costs several chain reads and `/evidence` rebuilds a Merkle tree.

The checking operator that joined the set on 20 September 2026 is published the same way
and more narrowly: `checker.sigvara.xyz` serves `/health`, `/divergence`,
`/divergence/:didHash`, `/evidence/:didHash` and `/outcomes`, and 404s everything else including every write path. It is public
for the same reason the evidence root is. The protocol already lets anyone recompute a
score; letting anyone see whether two independent operators agree on it is that argument
one step further, and the payload carries nothing that is not already derivable from
on-chain state plus the evidence endpoint.

The watcher that consumes `/divergence` publishes nothing at all. It listens on no port,
holds no key and mounts no state.

It used to run as `node index.js` on a desktop. That is worth naming rather than
quietly fixing: a reputation oracle whose liveness depends on a laptop staying awake
is a single point of failure that no amount of on-chain design makes up for, and it
was already demonstrated once — an unclean shutdown took the oracle down for fourteen
hours and corrupted the repository's git metadata in the same moment.

Two operational notes:

- **Only one instance may run at a time.** They share the oracle wallet, so two
  instances submit transactions with colliding nonces.
- **`paymentEvents` is the state a rescan cannot fully recover.** Outcomes arrive over
  HTTP, and the payment scan on this deployment runs forward only from block 65199000,
  so a fresh state file loses every outcome and every payment before that block, and the
  payment-derived factors fall with them. The payments can be re-seeded by re-posting
  their settlement hashes to `/attest` with a token, adding `success` only where the primary holds that
  outcome (runbook step 7a): the oracle re-verifies each against the chain and
  re-reads the settlement time from the block, so decay and tenure come out
  identical. Everything else, the log scan cursor and the agent set, rebuilds itself.


## Payment evidence by pull

`PAYMENT_SCAN_ENABLED=1` makes an operator find payments itself, by scanning `Transfer`
logs of `PAYMENT_ASSET` to registered agent addresses, instead of waiting to be told. See
[ADR 0003](adr/0003-evidence-intake.md).

**Enabled on both operators since 3 October 2026**, forward-only from block 65199000 and
with `PAYMENT_SCAN_PACE_MS` at its default 500ms. The canary passes on both, so an empty
scan is provable rather than merely reported. Four things that mattered when turning it
on, kept because they apply to any operator doing it later:

- It is an **environment** change, so `docker compose restart` will not pick it up. The
  container resolves `env_file` at creation, not at start, and a restart re-runs the
  start script while keeping the old environment. Use `up -d --force-recreate`.
- **Enable it on both operators or neither.** One scanning and one not is the same
  delivery asymmetry this removes, pointed the other way.
- **It changes scores.** An operator that has been missing payments starts counting them.
  On this deployment it did not, and the reason is worth recording: both operators already
  held the same eight settlements, because the checker's state was seeded by hand after the
  20 September divergence. A full rescan finds a ninth, the demo agent's operator paying its
  own agent 3 SVR, which is refused as a self-payment. So the pull path and the attestation
  history agree exactly on real data, which is a better check of the scanner than the canary.
- **The checkpoint beats the configured start block.** `PAYMENT_SCAN_FROM_BLOCK` only
  applies when there is no checkpoint, so changing it on an operator that has already
  scanned does nothing. Rewinding means editing `paymentScanState`, with the oracle stopped,
  since it holds state in memory and rewrites the file on every persist.

`/health` reports `paymentScan` and `paymentScanBlock`, so whether it is on and how far it
has got are answerable from outside rather than by opening a shell on the host.

## ERC-8183 (Agentic Commerce) on Arc

Arc pairs ERC-8004 identity with [ERC-8183](https://eips.ethereum.org/EIPS/eip-8183),
which defines a job as escrow with a verdict: a client funds it, a provider submits work,
and a **named evaluator** calls `complete()` or `reject()`.

That last part is the one input this protocol has never been able to check for itself.
The score is computed from payments the oracle verifies against the chain, but whether
the work was any good arrives inside an attestation, asserted by whoever submitted it.
Under ERC-8183 the verdict is a log entry written by an address that is neither the agent
nor, usually, the party paying for it, with the money in the same transaction. Nothing is
self-reported and an agent cannot route around it by shelling out.

A job maps onto the evidence leaf without changing it. `JobFunded.client` is the payer,
`PaymentReleased.amount` is the amount, the verdict transaction supplies `txHash` and
`settledAt`, and `JobCompleted` versus `JobRejected` is `success` — the same five fields
already committed to by the merkle root.

**The oracle reads it but does not score from it.** `GET /jobs/:address` reports what a
registry says; `scored: false` is in every response. Two reasons:

- ERC-8183 is a **Draft** ERC, created 25 February 2026. A draft can change an event
  signature, and an indexer pinned to one that moved matches nothing and reports every
  agent as having done no work. Silent, not loud.
- **There is no canonical deployment on Arc.** The ERC-8004 registries are deployed at
  deterministic addresses and were verified live; the ERC-8183 contracts found on Arc so
  far are individual demos. One at `0x754893efB1B173694Cd1C2DaDdE136021169ACc6` had no
  logs in the preceding 9,000 blocks when checked on 22 September 2026.

Observing before scoring is the same order the gating design uses: measure against real
traffic, then calibrate. Doing it the other way round means calibrating against a
standard that is still moving.

Two properties the reader enforces, neither of which the spec requires. A job whose
verdict was written by the provider is refused, because an agent grading its own work
supplies nothing the attestation path did not already supply on trust. And an expired job
is not held against the provider, because expiry can as easily be the client failing to
evaluate as the provider failing to deliver; counting it would hand any client a way to
damage an agent by doing nothing, which is the same hole that keeps negative attestation
closed elsewhere.

## 4. SDK live integration tests

Addresses below are the live Arc testnet deployment, from
`deployments/5042002.json`. The operator key needs USDC for gas and nothing else,
since registering an agent moves no tokens and the test does not bond it.

PowerShell:

```powershell
cd packages\sdk
$env:SIGVARA_RPC_URL            = "https://rpc.testnet.arc.io"
$env:SIGVARA_CHAIN_ID           = "5042002"
$env:SIGVARA_IDENTITY_ADDRESS   = "0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd"
$env:SIGVARA_REPUTATION_ADDRESS = "0x6603C96275e85F724Cdf74666b399365e4cA29ed"
$env:SIGVARA_STAKING_ADDRESS    = "0xf608922C76Ba5a93CE2B233310cE8DcE23A359C3"
$env:SIGVARA_OPERATOR_PRIVATE_KEY = "0x..."

npx vitest run test/integration.test.ts
```

bash:

```bash
cd packages/sdk
export SIGVARA_RPC_URL=https://rpc.testnet.arc.io
export SIGVARA_CHAIN_ID=5042002
export SIGVARA_IDENTITY_ADDRESS=0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd
export SIGVARA_REPUTATION_ADDRESS=0x6603C96275e85F724Cdf74666b399365e4cA29ed
export SIGVARA_STAKING_ADDRESS=0xf608922C76Ba5a93CE2B233310cE8DcE23A359C3
export SIGVARA_OPERATOR_PRIVATE_KEY=0x...

npx vitest run test/integration.test.ts
```

DIDs minted here look like `did:sigvara:5042002:0x...`; the chain ID is part of
the identity, so the same key on Arc mainnet is a different DID.

## 4b. Oracle operator bonds

`SigvaraOracleBond` records who has posted a performance bond as an oracle operator,
and lets governance admit, eject and partially slash them. It is deployed by its own
script, which merges the proxy address into `deployments/<chainId>.json` under
`oracleBond`.

Use three distinct addresses. If the deployer is also the slasher and the payee, one
key can seize an operator's bond and send it to itself, which is the opposite of what
a performance bond is for. The script warns on testnet and refuses on mainnet when the
deployer holds either role. The slasher and the payee must differ on every chain: the
registry refuses the pairing itself, so a deploy that names the same address for both, or
neither (both default to the deployer), stops before anything is sent.

PowerShell:

```powershell
$env:SVR_ADDRESS       = "0x41De2D6D55318e197a00E8f5B496eA2790e23E6c"
$env:SLASHER_ADDRESS   = "0x..."   # governance or the committee, not the deployer
$env:SLASH_BENEFICIARY = "0x..."   # where seized bonds go, not the deployer, and not the slasher
forge script script/DeployOracleBond.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/DeployOracleBond.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

A dry run prints the address it would have used and writes nothing. A broadcast writes
the artifact before the transaction confirms, so check the chain before committing what
it produced (see the note in section 2).

### Making the bond bite

Deploying the registry changes no behaviour on its own. `SigvaraReputation` has to be
pointed at it, after which proposing a score requires the caller to be an admitted,
bonded operator, or the signer one has named (below), as well as holding `ORACLE_ROLE`.
The role says who may speak; the bond is what they lose for speaking falsely.

**Order matters.** Turning this on stops every oracle that has not bonded and been
admitted, so do it last:

1. The oracle wallet acquires the bond token and calls `depositBond(amount)`. On
   testnet the token has a public faucet: `faucet(10000e18)`, once per wallet per day.
   This leaves the operator at status `Bonded`, which is not yet enough.
2. The admin calls `admit(operator)`, moving it to `Active`. Note this is
   `DEFAULT_ADMIN_ROLE`, the deployer, not the committee. The committee holds
   `SLASHER_ROLE`, which is the power to take a bond, not to grant standing.
3. Only then point reputation at the registry.

```bash
cast send <oracleBond proxy> "admit(address)" <oracle wallet>   --private-key $DEPLOYER_KEY --rpc-url arc_testnet
```

```bash
cast send <reputation proxy> "setOperatorBond(address)" <oracleBond proxy>   --private-key $ADMIN_KEY --rpc-url arc_testnet
```

Passing the zero address turns the requirement back off, which is why this is a plain
setter and not another initializer: unset is a safe working state.

This call, and `setStakeView` on the identity registry, need `UPGRADER_ROLE`, not the admin
role: what they point at decides who counts as bonded and who may score, so they get the
notice an upgrade does. After the handover the timelock holds that role, so the Safe
schedules the call on the timelock and it executes once the 48 hour delay has passed. On a
fresh testnet deployment the deployer holds both roles until the handover, so the command
above works as written.

Check where you stand before flipping it. `bondOf` being non-zero is not the same as
being admitted, and only the second one lets an oracle propose:

```bash
cast call <oracleBond proxy> "isActiveOperator(address)(bool)" <oracle wallet> --rpc-url arc_testnet
```

The oracle service reads this at startup and warns if the wallet cannot propose, so a
misordered rollout shows up at boot rather than as a silent hourly failure.

Finalization stays permissionless: anyone can call it, and it cannot change the number.
What it checks is the proposer. A pending proposal whose proposer no longer holds
`ORACLE_ROLE`, or is no longer an active operator or the signer of one, reverts
`ProposerNotAuthorized`. Removing an operator or clearing a signer therefore also stops
whatever that key proposed from going live unreviewed. The cost is that such a proposal
is stranded until a successor replaces it: the oracle does that on its next epoch after
the window has passed, and a checking operator does it at once with `proposeIfEmpty`.

> The finalization paragraph above and everything in this section describe `main`, which the Arc
> testnet proxies run. A proposal made before the upgrade carries no recorded proposer, and is
> treated as live, which is how it behaved when it was made.

### Keeping the bond off the signing key

The key an oracle signs with lives on a server, so it should not be the key that owns the
bond. An Active operator names one signer, and the registry then answers for that signer
as it would for the operator:

```bash
cast send <oracleBond proxy> "setSigner(address)" <signing key address> --private-key $OPERATOR_KEY --rpc-url arc_testnet
cast call <oracleBond proxy> "isActiveOperator(address)(bool)" <signing key address> --rpc-url arc_testnet
```

The operator, which can be a cold key or a Safe, keeps `depositBond`, `initiateUnbond` and
`withdrawBond`; the signing key can propose, finalize and charge epoch fees and cannot move
the bond. Naming a signer grants no role anywhere. The admin still grants `ORACLE_ROLE` to
the signing key, on `SigvaraReputation` and on `SigvaraEpochFees`, which are separate
contracts. Only an Active operator can name a signer, one address cannot sign for two
operators, and a signer cannot post a bond of its own.

`setSigner` with a new address replaces the old one (the operator has to be Active), and
`clearSigner()` removes it in any status, as the named address can itself with `releaseSigner()`. Each takes effect in the same block: the old key's next propose, finalize or
charge is refused, and so are its proposals still waiting out their challenge window. The
signer is released when the operator withdraws its bond or is slashed to nothing.
`removeOperator` does not release it.

## 5. Upgrading a deployed proxy

Every registry is a UUPS proxy gated on `UPGRADER_ROLE`, so an upgrade is the
most dangerous operation in the system. `script/Upgrade.s.sol` deploys a fresh
implementation, reads the proxy address out of `deployments/<chainId>.json`,
records the ERC-1967 implementation slot before and after, and reverts if the
slot did not move. Rolling a proxy back across a storage append and forward again can leave values in the appended slots that the older code never cleared and the newer code trusts, so read those slots before upgrading forward again.

Every command here needs `DEPLOYER_PRIVATE_KEY` in the environment as well, and
must run from the repository root. `TARGET` is
`identity | reputation | staking | oracleBond | epochFees`.

PowerShell:

```powershell
$env:TARGET = "staking"
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

bash:

```bash
export TARGET=staking
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

The proxy address is read from `deployments/<chainId>.json` under the target's own
key. On Arc testnet that file carries `oracleBond` as well as the three core
registries, so only `epochFees` — which has never been deployed — needs
`PROXY=0x...`. When the new implementation adds state that must not start at zero,
pass `INIT_CALLDATA` with the encoded reinitializer call so it lands in the same
transaction as the upgrade.

Reinitializers are `DEFAULT_ADMIN_ROLE`-gated. A deployer that holds both roles can carry
one in the upgrade. After the handover the timelock is the upgrader and the Safe is the
admin, and inside `upgradeToAndCall` the caller is still the timelock, so the upgrade goes
through with empty data and the Safe calls the reinitializer in a second transaction.
`test/Upgrade.t.sol` pins both paths.

`SigvaraEpochFees` has one for the once-per-epoch charge:
`cast calldata "initializeV2(uint256,address)" <epoch seconds> <oracleBond proxy>`. Until it
has run the registry refuses to charge once a fee is set, so an upgrade that forgets it
fails closed. Pick the epoch length to match the oracle's `EPOCH_HOURS`: an agent is
charged once per epoch however often it is scored in it.

**Rehearse against a fork before broadcasting.** The simulation proves the
transaction succeeds; it does not prove the storage still means what it did. A
layout mistake never reverts, it silently reinterprets live data, and the in-memory
upgrade tests cannot catch that because they build their own fixtures rather than
reading the chain. Fork Arc at head, prank as the upgrader, move the proxies, and
assert the real agent, bond and score survive. That check is what caught a mapping
declared one line too high, which would have moved `operatorBond` into an empty slot
where it reads zero — the "bonded-operator check disabled" mode, reached by an
upgrade that reverted nothing and logged nothing.

### The reputation identity binding

`SigvaraReputation` now reads `SigvaraIdentity` before accepting a score, so it can
refuse writes for a didHash that was never registered and for an agent that has been
slashed. The registry address lives in new storage that `initialize` never set, and
the check is deliberately fail-closed: until `initializeV3` runs, every proposal
reverts with `IdentityRegistryNotSet`.

That makes the calldata mandatory rather than optional. Upgrade without it and the
oracle stops scoring until you follow up, which is noisy but harmless; there is no
path where the check is silently skipped.

PowerShell:

```powershell
$env:TARGET        = "reputation"
$env:INIT_CALLDATA = "0x3101cfcb0000000000000000000000007e3afc532ee5d922ab3cc3ffb510c7c8151477dd"
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

bash:

```bash
export TARGET=reputation
export INIT_CALLDATA=0x3101cfcb0000000000000000000000007e3afc532ee5d922ab3cc3ffb510c7c8151477dd
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

The calldata above is `initializeV3(address)` against the Arc testnet identity proxy.
Regenerate it for any other deployment:

```bash
cast calldata "initializeV3(address)" <identity proxy>
```

Confirm it took effect before trusting the oracle again:

```bash
cast call <reputation proxy> "identityRegistry()(address)" --rpc-url arc_testnet
```

### The collateral binding, and why the order matters

`SigvaraIdentity` refuses to move an agent to Active unless it holds `minimumStake`,
which it reads from `SigvaraStaking`. `SigvaraStaking` in turn only reinstates a still
bonded agent when a slash proposal is dropped, and calls the new
`clearSlashSuspension` otherwise. The two contracts have to be upgraded together, and
identity has to go first.

Taking staking first breaks everything: the new implementation calls
`clearSlashSuspension`, which does not exist on the old identity, so every path that
drops a proposal reverts. Taking identity first leaves a much narrower gap, where the
old staking still reinstates unconditionally and would revert only for an agent that
is under-collateralised with a proposal being dropped. Check for live proposals before
starting and the gap is empty.

Step 1, identity, with the wiring calldata:

```powershell
$env:TARGET        = "identity"
$env:INIT_CALLDATA = "0x29b6eca9000000000000000000000000a69d62b2a6774d21a2c15d5d83b27277ed31d35b"
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

Step 2, staking, which needs no calldata. Clear `INIT_CALLDATA` or it will be sent
again to the wrong contract:

```powershell
$env:TARGET        = "staking"
$env:INIT_CALLDATA = ""
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

The calldata is `initializeV2(address)` against the Arc testnet staking proxy.
Regenerate it for any other deployment with
`cast calldata "initializeV2(address)" <staking proxy>`, and confirm it landed:

```bash
cast call <identity proxy> "stakeView()(address)" --rpc-url arc_testnet
```

### The bond requirement

`SigvaraReputation` now refuses to score an agent holding less than `minimumStake`.
It reads the bond through the identity registry's stake view, so there is one wiring
point rather than two that could disagree. Nothing new needs initializing, but
identity must already have been through its own `initializeV2`, or every proposal
reverts with `StakeViewNotSet`.

Upgrade reputation on its own, no calldata:

```powershell
$env:TARGET        = "reputation"
$env:INIT_CALLDATA = ""
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

Expect existing unbonded agents to stop being scored the moment this lands. That is
the point, but check who it affects before broadcasting:

```bash
cast call <staking proxy> "hasMinimumStake(bytes32)(bool)" <didHash> --rpc-url arc_testnet
```

### Score maturity

An earned score becomes spendable over time rather than at once. `getTotalScore`
now returns the matured value and `getEarnedScore` returns the raw one, so anything
reading the old function gets the conservative number without changing.

A rate of 0 means no maturity, which is what an upgraded proxy has until
`initializeV4` runs. That is a working state, not a broken one, so this upgrade is
safe to land in two steps if you want to watch it. New deployments get it from the
deploy script, overridable with `MATURITY_RATE_PER_DAY`.

```powershell
$env:TARGET        = "reputation"
$env:INIT_CALLDATA = "0xf903488b0000000000000000000000000000000000000000000000000000000000000004"
forge script script/Upgrade.s.sol --rpc-url arc_testnet -vvvv              # simulate
forge script script/Upgrade.s.sol --rpc-url arc_testnet --broadcast -vvvv
```

That calldata is `initializeV4(4)`: four points a day, so a perfect score takes 25
days to become fully spendable. Regenerate for another rate with
`cast calldata "initializeV4(uint256)" <points>`, and check what landed:

```bash
cast call <reputation proxy> "maturityRatePerDay()(uint256)" --rpc-url arc_testnet
```

Existing agents keep reading their earned score until their next finalize. From then
on, a rise is released at the set rate, starting from what was spendable at that
finalize.

Run `forge test --match-contract UpgradeTest` before broadcasting. Those tests
cover the half the slot-pinning tests do not: that the upgrade executes, that
only `UPGRADER_ROLE` can execute it, and that stakes, scores and queued
withdrawals read back unchanged afterwards.

On mainnet `UPGRADER_ROLE` belongs to the governance timelock, so this script cannot
broadcast the upgrade there. Use it to simulate. Deploy the implementation from any funded
key, have the Safe schedule `upgradeToAndCall` on the timelock, and once the delay has run
anyone executes it (the header of `script/Upgrade.s.sol` has the steps).

### Proof of control, PendingBond and evidence roots

Deployed 19 Sep 2026 to `identity`, `staking` and `reputation`, in that order.

`registerAgent` now takes a third argument: a signature from the agent address over
`registrationDigest(agentAddress, operator, ed25519PubKey)`. Without it anyone could
register an address they did not control and choose the public key verifiers would
check against it. The digest is returned **unprefixed** on purpose — a standard signer
applies the EIP-191 prefix itself, and returning it pre-prefixed makes every wallet
double-prefix and produce signatures the contract rejects.

Registration now mints `PendingBond` rather than `Active`. An unbonded agent cannot be
slashed, so it was accruing standing while being unaccountable by construction. The
first `depositStake` that carries it over `minimumStake` activates it, and nothing ever
returns to `PendingBond`.

Every proposal carries a Merkle root over the evidence behind it, readable from
`evidenceRoots(didHash)` once finalized and checkable through
`verifyEvidence(didHash, leaf, proof)`. `proposeReputation` gained the root as a third
parameter, so **the oracle must be upgraded in step with the reputation proxy** — an
oracle on the old two-argument ABI cannot propose to the new contract, and the reverse
reverts on every epoch.

The leaf commits to the settlement time in **seconds**, matching the block timestamp a
verifier reads off the chain. The oracle stores that time in milliseconds internally,
because the decay arithmetic works in milliseconds, and converts at the boundary. That
unit is load-bearing: committing to milliseconds was self-consistent and unverifiable,
so an honest oracle and an honest verifier computed different roots.

### The oracle bond binds, and the operator index is constant time

Deployed 19 Sep 2026 to `identity`, `staking` and `oracleBond`. `reputation` was
byte-identical to what was already deployed and was deliberately left alone.

`SigvaraOracleBond.isActiveOperator` now reads the bond as well as the status. `admit`
checks `bond >= bondAmount` once, at admission, so raising the requirement demoted
nobody: an operator let in at 1,000 kept proposing after the bar moved to 10,000, and
governance could only tighten the rule by removing each incumbent by hand.
`setBondAmount(0)` is refused for the same reason `setStakeView` refuses zero — a gate
that looks configured and admits everyone should not be reachable by passing an empty
argument.

**Check the operator's headroom before you raise the bar.** An operator sitting exactly
at `bondAmount` qualifies by equality, and any slash at all will then stop it proposing
at the next epoch, silently:

```bash
cast call <oracleBond proxy> "bondOf(address)(uint256)" <oracle wallet> --rpc-url arc_testnet
cast call <oracleBond proxy> "bondAmount()(uint256)" --rpc-url arc_testnet
cast call <oracleBond proxy> "isActiveOperator(address)(bool)" <oracle wallet> --rpc-url arc_testnet
```

`SigvaraIdentity` records each agent's position in its operator's list, so removal on
the transfer path is constant time instead of a linear scan. The scan was justified by
a comment saying an operator's list is short; nothing enforced that, and registration
became free once agents started at `PendingBond`, so an operator who registered enough
of them could push the removal past the block gas limit and lose the ability to transfer
any agent at all. Agents registered before this fall back to the scan. `getOperatorAgents`
still returns the whole list for existing consumers; `operatorAgentCount` and
`getOperatorAgentsPaged` are there for callers that cannot afford an unbounded return.

`initiateWithdrawal` reverts with `InsufficientStake` rather than an arithmetic panic
when you ask for more than you hold.

### Implementation history

A proxy's address never changes; these are the implementations behind them, newest first. On 12 December 2026 (blocks 76933584 and 76939446) staking and the oracle bond were redeployed with USDC as their token, as new proxies built from `f3e69fe`, so the first implementation in each of those rows is the new proxy's and the rest are the retired SVR proxy's. On 26 October 2026 (Central time; 27 October 01:19 UTC) all four moved in place to the code on `main` (commit `fdce1a7`) with `script/Upgrade.s.sol`. On 28 October 2026 (Central time; 14:47 UTC) the staking proxy moved again, to the code on `main` at commit `f89b3b9`, which adds the dispute bound of pull request 94; the other three already matched that commit. On 2 November 2026 (16:28 UTC, block 70377384) the staking proxy moved to `25c2d59`, where a slash pays the committee nothing (pull request 144, [ADR 0007](adr/0007-no-slash-share-for-the-committee.md)); its deployed code matches that commit's build apart from the implementation's own address. Later that day (21:36 UTC, block 70413542) the oracle bond proxy moved to `76bbc97`, where an operator's exit time is fixed when it starts to leave (pull request 151). On 5 November 2026 (20:39 UTC, blocks 70916733 and 70916843) the reputation and oracle bond proxies moved to `dcad617` (pull request 218); the staking changes in that commit waited for the slash drill to end. On 24 November 2026 (04:08 UTC, block 73808194), once the drill had ended, the staking proxy moved to `4e8c56b`, which brings them in: a cap on the challenge period below the dispute period, refusing the admin as a slash's victim and a zero-amount withdrawal, a bound on slash evidence, and `slashState`. On 7 December 2026 (16:15 UTC, blocks 76105616 and 76105684) the identity and reputation proxies moved to `8f5e34a` (pull request 400): a duplicate registration is refused before its signature is checked, and a zero score skips the maturity reads. [`deployments/5042002.json`](../deployments/5042002.json) holds the upgrade transaction and block of each replaced implementation, and it is the record to trust over this table.

| Proxy | Implementation | Released |
|---|---|---|
| `identity` | `0x4ae52154d63abf62af758fbb2b35395e369e97dc` | 7 Dec, `8f5e34a`, a duplicate registration is refused before its signature is checked (current) |
| | `0x6c7aa1a546acf2f495586dcebb7472416c7f8387` | 16 Nov, `949cc17`, `standingOf` returns the three fields the registries use |
| | `0xfb54a76f5347d8898e950c1fc3c28e22b0f224af` | 26 Oct, `fdce1a7` |
| | `0xb2616f4a449726b195951b6a576aba6847e174ef` | 19 Sep, operator index |
| | `0x95d8592e7681550bee0c3e06c275ac1b94c873c6` | 19 Sep, proof of control + PendingBond |
| | `0x486b1c2230c80a77dbec68835ff5b58eccd164ab` | 18 Sep, operator transfer |
| `staking` | `0x1afe6db5047a684762d886b221ace00bcd646282`; retired proxy: `0xa62c6e05e1cf989be83046befe27e7dc0bc4c01a` | 12 Dec, `f3e69fe`, a new proxy holding USDC (current); 24 Nov, `4e8c56b`, the changes held back for the slash drill |
| | `0x347d01d33bc07120c67bcadb5c32fe0d8af6c943` | 2 Nov, `25c2d59`, no committee share of a slash (restored 10 Nov in block 71720997 after the `44ff8e8` build `0x3073e91150cad7a7acf013ca0342c4901ab17d1d` ran from block 71720600 by mistake) |
| | `0x210ed3f7ef42f01ee94b9543f67b8291e27aaa6b` | 28 Oct, `f89b3b9`, dispute bound |
| | `0x147b687ab3299b454db8e413d62e251cf89588d5` | 26 Oct, `fdce1a7` |
| | `0x169f1ada8a3568e229d24e74515b4ef889b8a6bd` | 21 Sep |
| | `0x3501f936f629dbc2e97ae0717c501456ca8215e0` | 19 Sep, narrowed coupling |
| | `0x28c23b766c2dabb5f2930905a5eeb660919b71ef` | 19 Sep, PendingBond activation |
| `reputation` | `0xd9d7aec39e4c36ec8f5a5877fc59ea79a8c740c8` | 7 Dec, `8f5e34a`, a zero score skips the maturity reads (current) |
| | `0x461c8f61670c2c24f01ab714818fdada590a3b57` | 16 Nov, `949cc17`, reads the standing alone and checks a proof from calldata |
| | `0xe88a04a33f13860bf92016d21027f43910839441` | 15 Nov, `a101f07`, a finalize leaves the proposal for the next one to overwrite |
| | `0x937da57830bff5f1341b8fd9f3f7d97f48b3ba16` | 10 Nov, `44ff8e8`, a stranded score can be discarded |
| | `0x4bbcb51fa8edac8ab3d3dc9757614b55cffba837`, `0x26cf380314962f0c912b51b40a5c123c0683ac8a` | 5 Nov, `dcad617`, a score's age runs from its proposal; 4 Nov, `f35cbc6`, a finalize keeps the time built up toward the next point |
| | `0xd23fffa937cfe37bbc6ee1e14c3c844c78bfe3ca` | 26 Oct, `fdce1a7` |
| | `0x87492399e34e5247740d0280c329e7553403404c`, `0x0dc80134817e6fea978c06497f48391371a8413d`, `0xea5940bc23d7bf82113316dd03a3b1bb1bc2f084` | recorded 21 Sep; 19 Sep, evidence roots; 18 Sep, maturity |
| `oracleBond` | `0x9203f2f9e9254440fc2a417232de29f14473c3f7`; retired proxy: `0x19224cdf56203aea1fe627100a46930bc2b39fbb` | 12 Dec, `f3e69fe`, a new proxy holding USDC (current); 10 Nov, `44ff8e8`, an empty bond deposit is refused |
| | `0x875e285ab8c75be29739a25d25d8eabfda41f335`, `0x722abaa614edd77cb5b31655eb1bfdb18e823a51` | 5 Nov, `dcad617`, a named signer can step down; 3 Nov, `0483a3c`, a signer key stays bound to the operator that named it |
| | `0x3c06a98ba5137e967af182e91f88729ca1880e83` | 2 Nov, `76bbc97`, exit time fixed at unbonding |
| | `0xa33fc1b6ee82309bbf77fde4113a223742c53931`, `0x9ed31f024e0c3e7df853c411744babb53f5aaffa` | 26 Oct, `fdce1a7`; 21 Sep |
| | `0xf8464144726850d222a06b85a230c8030673b933`, `0x826fc09041a8a678b06336a253c55bd84f1fdc50` | 19 Sep, bond binds on read; 18 Sep, initial |

Read the current one straight from the proxy rather than trusting this table:

```bash
cast storage <proxy> 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc --rpc-url arc_testnet
```

### Verifying the deployed code

Anyone can check that the code on chain is this repository's, without trusting the explorer:

```bash
git checkout arc-testnet-2026-12-12
sh scripts/fetch-deps.sh && forge build
node scripts/check-bytecode.mjs
```

`check-bytecode.mjs` reads each proxy, the implementation it runs, the SVR token, the reader (`0xE7FA0d55f5792E9E552419aFA374dE2FB2Eef0A1`) and the validator (`0x66A2F051C32CD897082840fe3bae59Df3833c263`) from the
chain, blanks the immutables (a UUPS implementation stores its own address in one), and compares
the rest with the build, byte for byte, source metadata included. On 12 December 2026, after the
move of staking and the oracle bond to USDC, all eleven matched the build of the commit tagged `arc-testnet-2026-12-12`. Build in an ordinary checkout: a `lib/` that is a symlink or
junction changes the source paths solc records, and with them the metadata hash. CI runs the
same check after every build; when main's sources have moved on since the recorded commit, a
mismatch is expected and reported as such.

After an upgrade, record the implementation, check the new code, and verify it:

```bash
node scripts/record-implementations.mjs
forge build && node scripts/check-bytecode.mjs
forge verify-contract --chain-id 5042002 --verifier blockscout   --verifier-url https://explorer.testnet.arc.io/api/ --compiler-version 0.8.24   --num-of-optimizations 200 --evm-version cancun --watch <implementation> src/<File>.sol:<Contract>
```

Then set the implementation's `reproducedAt` in `deployments/5042002.json` to the commit it was
built from and, once that record is merged, tag the commit that records it `arc-testnet-<date>`. The explorer's v1 API, which `forge` uses,
answers ten requests an hour from one address, and a verification takes three or four. When it
runs out, `forge verify-contract --show-standard-json-input <address> <contract> ...` writes the
input, and the v2 endpoint `POST /api/v2/smart-contracts/<address>/verification/via/standard-input`
(fields `compiler_version`, `contract_name`, `license_type`, `files[0]`) takes it.

## 6. Mainnet (5042)

Not before: an external audit and a real slashing
committee multisig in `COMMITTEE_ADDRESS`. It is not the testnet command with a different
`--rpc-url`: several scripts do something on mainnet that is safe on testnet and wrong
here, so read each one before running it.

### Parameters at initialization

The testnet figures are testnet figures. The `Deploy.s.sol` defaults exist to make the
mechanics runnable, not because anyone costed them. Mainnet values and the policy behind
them are in [token.md](token.md#mainnet-parameters):

| Parameter | Testnet | Mainnet | Share of supply |
|---|---|---|---|
| `bondAmount` | 50 USDC | 1,000 USDC | n/a |
| `minimumStake` | 5 USDC | 5 USDC | n/a |

`SigvaraEpochFees` is not part of the mainnet launch. It has never been deployed, its fee would
be zero, and it is left out of the first audit too (see
[ADR 0005](adr/0005-governance-and-emergency-powers.md)). `script/DeployEpochFees.s.sol`
refuses on chain 5042 with no override, and the post-deploy checks treat `epochFees` as
optional: they check it when the artifact has an entry and say so when it does not.

Two things worth carrying into the deploy.

**The bond is not the sybil defence.** `admit()` is `DEFAULT_ADMIN_ROLE`, so the operator
set is joined by vote and nobody buys their way in. What the bond buys is something the
committee can take, and `slash()` caps only at the bond itself, so the whole amount is at
risk rather than some fraction of it.

**Operators post their own bonds.** Since [ADR 0016](adr/0016-operator-bond-in-usdc.md) the treasury no
longer funds them: each operator posts its own 1,000 USDC. An operator run by another party then has
its own money at risk, where a bond the treasury posted would only return the treasury's own funds to
it when slashed. The team's two operators lock 2,000 USDC between them, and the review before an operator
run by another party is admitted sets the figure such an operator posts. The pool volume that once had to
fund an SVR bond no longer matters.

### Raising a live bond

`isActiveOperator` reads `bond >= bondAmount` at call time, with no grandfathering, so
raising the floor above an incumbent's posted bond stops it proposing at its next epoch
while the service keeps running and logging failures. Top incumbents up first, raise
second, verify third. Full sequence in
[oracle/RUNBOOK-second-operator.md](../oracle/RUNBOOK-second-operator.md), step 0.

```bash
cast call <oracleBond proxy> "operators(address)(uint256,uint8,uint256)" <operator> --rpc-url arc_mainnet
# setBondAmount needs DEFAULT_ADMIN_ROLE, which on mainnet is the Admin Safe, so no single key can send it.
# Build the calldata here and submit it as a Safe transaction to the oracleBond proxy.
cast calldata "setBondAmount(uint256)" $(cast parse-units <new floor in whole USDC> 6)
cast call <oracleBond proxy> "isActiveOperator(address)(bool)" <operator> --rpc-url arc_mainnet   # must stay true
```

## Checklist

- [x] `pwsh scripts/check-arc.ps1` returns `5042002`
- [x] deployer funded from faucet.circle.com
- [x] `forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast`
- [x] `deployments/5042002.json` committed
- [x] oracle `.env` pointed at Arc, `ORACLE_ROLE` confirmed, first epoch scored
- [ ] SDK integration tests green against Arc (they send transactions from an operator key, so
      they skip in CI and have to be run by hand with the `SIGVARA_*` variables set)
- [x] verify whether native USDC exposes a usable `IERC20` for bonds (address, decimals)
      — **it does.** `0x3600000000000000000000000000000000000000`, symbol USDC,
      **6 decimals**, real code, standard Transfer events. Confirmed on testnet
      21 Sep 2026. Those events cover only transfers made through the ERC-20: every
      balance change also emits `Transfer` from `0xffff…fffe` in **18** decimals,
      and a plain native send emits nothing else, on mainnet and testnet alike
      (measured 3 Oct 2026; see
      [ecosystem.md](ecosystem.md#what-it-means-for-the-oracle)). Note the decimals: every amount in the deployed contracts is
      sized for an 18-decimal token (`minimumStake` is `1e21`, `bondAmount`
      `25000e18`), so pointing a bond at USDC without resizing makes the minimum
      stake a quadrillion dollars and nobody can ever bond. The bond token is set
      at `initialize` with no setter, so this is a redeployment or a migration,
      not a config change. Mainnet's `minimumStake` and `bondAmount` are written in USDC's 6 decimals from the start.
- [ ] mainnet `bondAmount` and `minimumStake` set per [token.md](token.md#mainnet-parameters),
      not left at the `Deploy.s.sol` testnet defaults
