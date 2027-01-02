'use strict';

const { ethers } = require('ethers');

const IDENTITY_ABI = [
  'event AgentRegistered(bytes32 indexed didHash, address indexed operator, address indexed agentAddress, bytes32 ed25519PubKey)',
  'event OperatorTransferred(bytes32 indexed didHash, address indexed from, address indexed to)',
  'event AgentStatusUpdated(bytes32 indexed didHash, uint8 newStatus)',
  'function getIdentity(bytes32 didHash) view returns (tuple(address operator, address agentAddress, bytes32 ed25519PubKey, uint8 status, uint256 registeredAt))',
  'function stakeView() view returns (address)',
  'function computeDidHash(address agentAddress) view returns (bytes32)',
];

const STAKE_VIEW_ABI = ['function hasMinimumStake(bytes32 didHash) view returns (bool)'];

const { SCORE_FACTORS } = require('./epoch-policy');
const { readSplitting, spanRefused } = require('./log-spans');
const { isTransientReadError, readWithBackoff, isRateLimited } = require('./read-retry');
const { rpcProvider } = require('./rpc-provider');
const reviewers = require('./reviewers');
const { createFunderReader } = require('./funder-scan');

const OPERATOR_SET_ABI = ['function isActiveOperator(address) view returns (bool)'];

const AGENT_REGISTERED_TOPIC = ethers.id('AgentRegistered(bytes32,address,address,bytes32)');
const OPERATOR_TRANSFERRED_TOPIC = ethers.id('OperatorTransferred(bytes32,address,address)');

const REPUTATION_ABI = [
  'function operatorBond() view returns (address)',
  'function getTotalScore(bytes32 didHash) view returns (uint8)',
  'function getReputation(bytes32 didHash) view returns (tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated))',
  'function proposeReputation(bytes32 didHash, tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated) data, bytes32 evidenceRoot)',
  'function proposeIfEmpty(bytes32 didHash, tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated) data, bytes32 evidenceRoot)',
  // Declared so ethers decodes the revert into a named error instead of raw bytes. A
  // checker that loses the race needs to tell that apart from a real failure.
  'error ScoreAlreadyPending(bytes32 didHash, uint256 proposedAt)',
  // Same reason. A pending proposal whose proposer has lost its authority (the operator was
  // removed, its signer cleared, or its role revoked) can never be finalized, and the epoch has
  // to tell that from a real failure.
  'error ProposerNotAuthorized(bytes32 didHash, address proposer)',
  // What a dry run says when the wallet is neither an active operator nor the signer of one: a
  // signer that was cleared, or an operator that was removed. Named so the log says so.
  'error OracleNotBonded(address oracle)',
  'function finalizeReputation(bytes32 didHash)',
  // evidenceRoot is decoded now, not dropped. A divergence without it says two operators
  // disagree; with it, a stranger can see they were scoring different evidence and go and
  // diff the two evidence sets themselves.
  'function getPendingScore(bytes32 didHash) view returns (tuple(tuple(uint8 feeScore, uint8 successScore, uint8 ageScore, uint8 externalScore, uint8 communityScore, uint8 propagationScore, uint256 lastUpdated) data, uint256 proposedAt, bool exists, bytes32 evidenceRoot, address proposer, uint256 finalizableAt))',
  'function challengeWindow() view returns (uint256)',
];
// Note: lastUpdated in the tuple above is required by the contract's function selector
// (ABI shape), but the contract always overwrites it with block.timestamp on finalize —
// see finalizeReputation() in SigvaraReputation.sol. The client-side value is discarded.

const FEE_ABI = [
  'function epochFee() view returns (uint256)',
  'function isCovered(bytes32 didHash) view returns (bool)',
  'function chargeEpoch(bytes32 didHash) returns (bool)',
  // An agent is charged once per epoch. Declared so that being told it was already charged
  // is not mistaken for a failure to pay.
  'error AlreadyCharged(bytes32 didHash, uint256 epoch)',
];

// Every custom error declared above, to name a revert from its data. See namedError.
const REVERT_NAMES = new ethers.Interface(
  [...REPUTATION_ABI, ...FEE_ABI].filter((fragment) => fragment.startsWith('error ')),
);

// AgentStatus enum — must match SigvaraIdentity.sol
const STATUS_ACTIVE = 0;
const STATUS_SLASHED = 2;
const STATUS_PENDING_BOND = 3;

// Identity registries that made a registration Active, before they started agents at PendingBond, and the block that
// change took effect in. Arc testnet's proxy moved to the PendingBond implementation (0x95d8592e) in block 62914014 on
// 19 September 2026, with one registration before it. Such an agent was bonded, by the contract of the time, from
// its registration, with no status log to say so (ADR 0013). A registry not named here started every agent at
// PendingBond.
const ACTIVE_AT_REGISTRATION_BEFORE = { '0x7e3afc532ee5d922ab3cc3ffb510c7c8151477dd': 62914014 };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- Safety around the RPC -------------------------------------------------
//
// The oracle trusts its RPC endpoint for three things it can check cheaply: which chain it
// is on, what a transaction costs, and whether a transaction landed. Each of them used to be
// taken on trust.

/** The RPC reports a different chain from the one this oracle was configured for. */
class ChainMismatchError extends Error {
  constructor(expected, actual, what = 'EXPECTED_CHAIN_ID') {
    super(
      what === 'state'
        ? `the state file belongs to chain ${expected} but the RPC reports chain ${actual}. Using it would ` +
          'mix one chain\'s records into another\'s. Point RPC_URL at the right chain, or move the state file aside.'
        : `${what} is ${expected} but the RPC reports chain ${actual}. Nothing will be signed until they agree.`,
    );
    this.code = 'CHAIN_MISMATCH';
    this.expected = expected;
    this.actual = actual;
  }
}

/** A transaction was refused before signing because its fee or total cost is above the cap. */
class FeeCapError extends Error {
  constructor(message) {
    super(message);
    this.code = 'FEE_CAP';
  }
}

/** A transaction was sent and has not been seen mined within the wait. It may still land. */
class TxUnconfirmedError extends Error {
  constructor(txHash, waitedMs, replacementHash = null) {
    super(
      `transaction ${txHash} was not mined within ${Math.round(waitedMs / 1000)}s` +
      (replacementHash ? ` (nor was its fee-bumped replacement ${replacementHash})` : '') +
      '; it may still land, and the next epoch will read the chain as it is',
    );
    this.code = 'TX_UNCONFIRMED';
    this.txHash = txHash;
    this.replacementHash = replacementHash;
  }
}

const DEFAULT_MAX_FEE_GWEI = 1000;
const DEFAULT_MAX_TX_COST = '1'; // native token units, which is USDC on Arc
const DEFAULT_TX_WAIT_MS = 60_000;
const DEFAULT_TX_POLL_MS = 1_500;

/**
 * A wallet that will not sign a transaction whose fee or worst-case cost is above a cap.
 *
 * The fee comes from the RPC. With no limit, an endpoint that reports a priority fee of a
 * few million gwei made one finalize spend nearly the whole float, and an endpoint that
 * is merely wrong does the same without meaning to. The check runs after ethers has filled
 * in the transaction and before anything is signed, so a refused transaction costs nothing.
 *
 * Two bounds, because they fail differently: a ceiling on the price of gas, and a ceiling
 * on price times the gas limit, which also catches an inflated gas estimate.
 */
class CappedWallet extends ethers.Wallet {
  constructor(privateKey, provider, caps) {
    super(privateKey, provider);
    this.caps = caps;
  }

  async populateTransaction(tx) {
    const populated = await super.populateTransaction(tx);
    assertWithinCaps(populated, this.caps);
    return populated;
  }
}

const gwei = (wei) => `${Number(ethers.formatUnits(wei, 'gwei')).toLocaleString('en-US', { maximumFractionDigits: 3 })} gwei`;

function assertWithinCaps(tx, { maxFeePerGas, maxTxCost }) {
  const perGas = tx.maxFeePerGas ?? tx.gasPrice;
  if (perGas == null) return;
  const price = BigInt(perGas);
  if (maxFeePerGas != null && price > maxFeePerGas) {
    throw new FeeCapError(
      `refusing to sign: the RPC set a fee of ${gwei(price)} per gas, above MAX_FEE_GWEI (${gwei(maxFeePerGas)})`,
    );
  }
  if (maxTxCost != null && tx.gasLimit != null) {
    const worst = price * BigInt(tx.gasLimit);
    if (worst > maxTxCost) {
      throw new FeeCapError(
        `refusing to sign: this transaction could cost ${ethers.formatEther(worst)} (gas limit ${tx.gasLimit} at ` +
        `${gwei(price)}), above MAX_TX_COST (${ethers.formatEther(maxTxCost)})`,
      );
    }
  }
}

function capsFromConfig(cfg) {
  return {
    maxFeePerGas: ethers.parseUnits(String(cfg.maxFeeGwei ?? DEFAULT_MAX_FEE_GWEI), 'gwei'),
    maxTxCost: ethers.parseEther(String(cfg.maxTxCost ?? DEFAULT_MAX_TX_COST)),
  };
}

let provider, wallet, identityContract, reputationContract, feeContract, cfg_;
let txWaitMs = DEFAULT_TX_WAIT_MS;
let txPollMs = DEFAULT_TX_POLL_MS;
let lastScannedBlock = null;
// How far status logs have been read for first bonds (ADR 0013). Level with lastScannedBlock except after a state
// saved before they were read, which getRegisteredAgents catches up first.
let bondsReadTo = null;
// didHash => { didHash, agentAddress, operator, blockNumber, bondedBlock, operators? }: the agents that have bonded, each
// held from its first bond (ADR 0013), so `blockNumber` is that block. A registration costs only gas, so one that has
// not bonded is not held at all.
let knownAgents = new Map();

// deps lets tests inject fake provider/wallet/contracts instead of connecting
// to a real RPC. Production usage (index.js) calls init(cfg) with no deps.
function init(cfg, deps = {}) {
  cfg_ = cfg;
  txWaitMs = cfg.txWaitMs ?? DEFAULT_TX_WAIT_MS;
  txPollMs = cfg.txPollMs ?? DEFAULT_TX_POLL_MS;
  provider = deps.provider ?? rpcProvider(cfg.rpcUrl, cfg.expectedChainId);
  wallet = deps.wallet ?? new CappedWallet(cfg.privateKey, provider, capsFromConfig(cfg));
  identityContract = deps.identityContract ?? new ethers.Contract(cfg.identityAddress, IDENTITY_ABI, provider);
  reputationContract = deps.reputationContract ?? new ethers.Contract(cfg.reputationAddress, REPUTATION_ABI, wallet);

  // Epoch-fee gating is opt-in: only wired when FEE_REGISTRY_ADDRESS is set. When
  // absent, the oracle scores every agent as before (testnet default).
  feeContract = deps.feeContract ??
    (cfg.feeRegistryAddress ? new ethers.Contract(cfg.feeRegistryAddress, FEE_ABI, wallet) : null);
  makeStakeView = deps.makeStakeView ?? ((address) => new ethers.Contract(address, STAKE_VIEW_ABI, provider));
  resetStakeViewCache();
}

// Forgets the stake views read so far. init calls it, and tests call it between cases.
function resetStakeViewCache() {
  stakeViewContract = undefined;
  stakeViews.clear();
  stakeViewBlock = null;
  stakeViewAtBlock = null;
}

function reset() {
  lastScannedBlock = null;
  bondsReadTo = null;
  knownAgents = new Map();
  // Cleared too: a test that swaps in a different registry must not inherit the
  // previous one's verdict on whether local derivation is safe.
  localDidHash = null;
}

/**
 * queryFilter with backoff on a rate-limited node.
 *
 * A public RPC will refuse a burst, and an epoch that gives up on the first refusal
 * loses the whole scan and retries the same burst an hour later. Backing off and
 * retrying the one chunk costs seconds and keeps the epoch.
 */
async function queryWithBackoff(filter, start, end, attempts = 4) {
  let delay = 1000;
  for (let i = 0; ; i++) {
    try {
      return await identityContract.queryFilter(filter, start, end);
    } catch (err) {
      const msg = String(err && err.message || err);
      const rateLimited = /rate limit|429|too many requests/i.test(msg);
      if (!rateLimited || i >= attempts - 1) throw err;
      console.log(`[oracle] rate limited scanning ${start}-${end}, retrying in ${delay}ms`);
      await sleep(delay);
      delay *= 2;
    }
  }
}

/// Scan progress, for the caller to persist. Without this a restart rescans the whole
/// chain from FROM_BLOCK, which grows without bound and is what tripped the public
/// RPC's rate limit after a day of blocks had accumulated.
function getScanState() {
  return { lastScannedBlock, bondsReadTo, agents: Array.from(knownAgents.values()) };
}

function restoreScanState(state) {
  if (!state || typeof state.lastScannedBlock !== 'number') return false;
  lastScannedBlock = state.lastScannedBlock;
  knownAgents = new Map((state.agents || []).map(a => [a.didHash, a]));
  // A state saved before status logs were read holds no first bonds. They are read once, from its oldest registration
  // on, before anything else (getRegisteredAgents). An earlier build drops this field when it saves, and the next start
  // reads them again; a bond already held is kept.
  if (Number.isInteger(state.bondsReadTo)) {
    bondsReadTo = Math.min(state.bondsReadTo, lastScannedBlock);
  } else {
    let oldest = Infinity;
    for (const a of knownAgents.values()) if (Number.isInteger(a.blockNumber)) oldest = Math.min(oldest, a.blockNumber);
    bondsReadTo = Number.isFinite(oldest) ? Math.min(oldest - 1, lastScannedBlock) : lastScannedBlock;
  }
  return true;
}

// An agent that has changed operator, as the payment scans need it: who the operator was from which
// block (paymentScan.operatorAt), and from what time, that block's (paymentScan.operatorsNamedAt). The
// list starts at the block the agent is held from, its first bond's, so an agent that never changed
// since has none.
function noteOperatorChange(e, atMs) {
  const agent = knownAgents.get(e.args.didHash);
  if (!agent) return; // not bonded yet, or slashed and forgotten
  // The agent was read as the registry had it at the end of the block it is held from, so a change in that block or
  // before is in it already. One the list holds comes from a scan read again over the same blocks.
  if (!(e.blockNumber > agent.blockNumber)) return;
  const operators = agent.operators ?? [{ fromBlock: agent.blockNumber, operator: agent.operator }];
  if (operators.some((o) => o.fromBlock > e.blockNumber || (o.fromBlock === e.blockNumber && o.operator === e.args.to))) return;
  agent.operators = [...operators, { fromBlock: e.blockNumber, operator: e.args.to, atMs }];
  agent.operator = e.args.to;
}

// An agent's first bond (ADR 0013): the block of its first AgentStatusUpdated to Active. The identity registry allows
// Active only with the minimum stake, whoever asks, and nothing returns to PendingBond, so this is the block the
// first bond landed in. A later Active, after a suspension, changes nothing. The scan holds the agent from here on,
// as the registry had it at the end of that block (`atBond`). A registration a state saved before bonds were read
// still holds is given its bond (getRegisteredAgents' catch-up).
function noteBond(e, atBond) {
  if (Number(e.args.newStatus) !== STATUS_ACTIVE) return;
  const agent = knownAgents.get(e.args.didHash);
  if (agent) {
    if (!hasBonded(agent)) agent.bondedBlock = e.blockNumber;
    return;
  }
  if (!atBond) return;
  knownAgents.set(e.args.didHash, {
    didHash: e.args.didHash,
    agentAddress: atBond.agentAddress,
    // The payment scanner needs it to refuse an operator paying its own agent, which is the attested path's rule and
    // must not become cheaper to dodge because the evidence arrives by a different door. noteOperatorChange keeps it
    // current.
    operator: atBond.operator,
    blockNumber: e.blockNumber,
    bondedBlock: e.blockNumber,
  });
}

/** Whether the registry scan has seen this agent's first bond, which is when its evidence starts (ADR 0013). */
function hasBonded(agent) {
  return Number.isInteger(agent?.bondedBlock);
}

/**
 * Whether the agent had bonded by `block`, as far as the registry scan has read. A link made on chain counts only from
 * the agent's first bond, as its evidence does (link-scan.js), and the bond is a block on the chain, so every reader
 * that has read that far decides the same.
 */
function bondedBy(didHash, block) {
  const agent = knownAgents.get(String(didHash).toLowerCase());
  return hasBonded(agent) && agent.bondedBlock <= block;
}

/** How many agents the registry scan holds, all of them bonded (ADR 0013), for /health. */
function agentCounts() {
  let bonded = 0;
  for (const agent of knownAgents.values()) if (hasBonded(agent)) bonded += 1;
  return { bonded };
}

// A state saved before the scan held agents from their first bond holds every registration, each with its history from
// the registration. What has not bonded goes, and what has is held as if first read at its bond: from that block, with
// the operator it had then and the changes after. That is what an operator starting today reads, so both decide alike.
// No read is needed: the history held says who the operator was at the bond.
function holdFromFirstBonds() {
  for (const [didHash, agent] of knownAgents) {
    if (!hasBonded(agent)) { knownAgents.delete(didHash); continue; }
    if (!(agent.blockNumber < agent.bondedBlock)) continue;
    const history = agent.operators ?? [{ fromBlock: agent.blockNumber, operator: agent.operator }];
    let atBond = history[0].operator;
    for (const o of history) if (o.fromBlock <= agent.bondedBlock) atBond = o.operator;
    const later = history.filter((o) => o.fromBlock > agent.bondedBlock);
    agent.blockNumber = agent.bondedBlock;
    if (later.length) agent.operators = [{ fromBlock: agent.bondedBlock, operator: atBond }, ...later];
    else delete agent.operators;
  }
}

/** The last block whose status logs the registry scan has read, or null before it has read any. */
function bondsRead() {
  return bondsReadTo;
}

async function blockMs(n) {
  const block = await readWithBackoff('registry getBlock', () => provider.getBlock(n));
  if (!block) throw new Error(`the scored chain did not return block ${n}`);
  return Number(block.timestamp) * 1000;
}

/**
 * The agents that have bonded, each held from its first bond (ADR 0013). Reads only the blocks since the last call,
 * in windows of logChunkSize to stay within what a node serves, so repeated epochs don't rescan history, and every
 * agent held before is still in the list.
 *
 * A registration is not held: it costs only gas, and holding each one let a flood of them fill the oracle's memory
 * (security review, 29 November 2026). The status and operator logs are read, and at an agent's first Active the agent
 * is read from the registry as of that block: one read a bond, and a bond costs the minimum stake.
 */
async function getRegisteredAgents() {
  const chunkSize = cfg_.logChunkSize;
  const latest = await provider.getBlockNumber();
  const fromBlock = lastScannedBlock !== null ? lastScannedBlock + 1 : cfg_.fromBlock;
  // A registration a registry made Active, before it started agents at PendingBond, is bonded from that block.
  const activeUntil = ACTIVE_AT_REGISTRATION_BEFORE[String(cfg_.identityAddress).toLowerCase()];
  const activeAtRegistration = (block) => Number.isInteger(activeUntil) && block < activeUntil;
  for (const agent of knownAgents.values()) {
    if (!hasBonded(agent) && activeAtRegistration(agent.blockNumber)) agent.bondedBlock = agent.blockNumber;
  }
  // And the first bonds a state saved before they were read lacks (restoreScanState), from status logs alone, before
  // anything else. No agent bonds before it registers, so each read starts at the oldest registration still without a
  // bond, or right after the last read when one of those came before it, and the blocks between are left: on Arc
  // testnet a read or so an agent rather than one per 10,000 blocks since the first. Checkpointed as below. A bond is
  // applied once, so a chunk read again changes nothing.
  while (Number.isInteger(bondsReadTo) && Number.isInteger(lastScannedBlock) && bondsReadTo < lastScannedBlock) {
    let start = Infinity;
    for (const a of knownAgents.values()) {
      if (!hasBonded(a) && Number.isInteger(a.blockNumber)) start = Math.min(start, Math.max(a.blockNumber, bondsReadTo + 1));
    }
    if (start > lastScannedBlock) { bondsReadTo = lastScannedBlock; break; }
    const end = Math.min(start + chunkSize - 1, lastScannedBlock);
    const chunk = await readSplitting((a, b) => queryWithBackoff([[STATUS_TOPIC]], a, b), start, end, { pause: () => sleep(400) });
    for (const e of chunk) noteBond(e);
    bondsReadTo = end;
    if (end < lastScannedBlock) await sleep(400);
  }
  // Once those are read, what a state saved before held is held as today's scan would hold it.
  holdFromFirstBonds();
  // A change held without its time, from a state an earlier build saved, is given it.
  for (const agent of knownAgents.values()) {
    for (const o of (agent.operators ?? []).slice(1)) if (!Number.isFinite(o.atMs)) o.atMs = await blockMs(o.fromBlock);
  }

  if (fromBlock <= latest) {
    for (let start = fromBlock; start <= latest; start += chunkSize) {
      const end = Math.min(start + chunkSize - 1, latest);
      // Status and operator logs in one read, in chain order, so a change is applied after the bond it follows.
      // Registrations only where a registry made them Active: everywhere else an agent is held from its first bond.
      const topics = activeAtRegistration(start)
        ? [AGENT_REGISTERED_TOPIC, OPERATOR_TRANSFERRED_TOPIC, STATUS_TOPIC]
        : [OPERATOR_TRANSFERRED_TOPIC, STATUS_TOPIC];
      const chunk = await readSplitting((a, b) => queryWithBackoff([topics], a, b), start, end, { pause: () => sleep(400) });
      // What the chunk needs read, in chain order, before any of it is applied, so a read that fails leaves it to be
      // read again whole: each first bond's agent as of its block, and the time of each change after the block an
      // agent is held from (noteOperatorChange). Logs about agents that have not bonded cost nothing more.
      const atBond = new Map();
      const changedAt = new Map();
      const heldFrom = new Map();
      const heldSince = (did) => knownAgents.get(did)?.blockNumber ?? heldFrom.get(did);
      for (const e of chunk) {
        const did = e.args.didHash;
        if (e.eventName === 'AgentRegistered') {
          if (activeAtRegistration(e.blockNumber)) heldFrom.set(did, e.blockNumber);
        } else if (e.eventName === 'AgentStatusUpdated') {
          if (Number(e.args.newStatus) === STATUS_ACTIVE && heldSince(did) === undefined) {
            const agent = await getAgentInfo(did, e.blockNumber);
            if (agent.registeredAt === 0) throw new Error(`the registry holds no agent ${did} at block ${e.blockNumber}, where it bonded`);
            atBond.set(did, agent);
            heldFrom.set(did, e.blockNumber);
          }
        } else if (e.blockNumber > heldSince(did) && !changedAt.has(e.blockNumber)) {
          changedAt.set(e.blockNumber, await blockMs(e.blockNumber));
        }
      }
      for (const e of chunk) {
        if (e.eventName === 'OperatorTransferred') { noteOperatorChange(e, changedAt.get(e.blockNumber)); continue; }
        if (e.eventName === 'AgentStatusUpdated') { noteBond(e, atBond.get(e.args.didHash)); continue; }
        if (!activeAtRegistration(e.blockNumber)) continue;
        knownAgents.set(e.args.didHash, {
          didHash: e.args.didHash,
          agentAddress: e.args.agentAddress,
          operator: e.args.operator,
          blockNumber: e.blockNumber,
          bondedBlock: e.blockNumber,
        });
      }
      // Checkpoint every chunk, not once at the end. A rate-limited node can stop a
      // long backfill part way through, and recording progress only on completion
      // threw away everything already scanned: the next attempt restarted from
      // FROM_BLOCK, hit the same limit at the same place, and never finished. Chunks
      // are processed in order, so the last completed one is a sound resume point.
      lastScannedBlock = end;
      bondsReadTo = end;
      if (end < latest) await sleep(400);
    }
  }

  return Array.from(knownAgents.values());
}

// What the registry scan holds for one agent, or null for one it has not seen: registered since the
// last scan, or slashed and forgotten.
function knownAgent(didHash) {
  return knownAgents.get(didHash) ?? null;
}

// Removes a slashed agent from the known set. Safe because Slashed is terminal in
// SigvaraIdentity and didHash is deterministic — the same address can never
// re-register, so there's no risk of losing track of an agent that could return.
function pruneAgent(didHash) {
  knownAgents.delete(didHash);
}

// As of `blockTag` when given, else the latest block.
async function getAgentInfo(didHash, blockTag) {
  const at = blockTag === undefined ? [] : [{ blockTag }];
  const id = await readWithBackoff('getIdentity', () => identityContract.getIdentity(didHash, ...at));
  return {
    operator: id.operator,
    // The address payments must be made to for an attestation to count. It is
    // part of the DID, so it cannot be repointed after registration.
    agentAddress: id.agentAddress,
    registeredAt: Number(id.registeredAt),
    status: Number(id.status),
  };
}

/**
 * Whether this oracle may still propose scores.
 *
 * SigvaraReputation can require the proposer to be an admitted, bonded operator. When
 * it does and this wallet is not one, every propose reverts. Checking at startup turns
 * a silent hourly failure into one line at boot.
 *
 * Returns {enforced, allowed, operatorBond}. Unknown on an RPC failure is reported as
 * allowed, because refusing to start over a flaky node would be worse than trying.
 */
async function operatorStanding() {
  try {
    const addr = await reputationContract.operatorBond();
    if (!addr || addr === ethers.ZeroAddress) {
      return { enforced: false, allowed: true, operatorBond: null };
    }
    const set = new ethers.Contract(addr, OPERATOR_SET_ABI, provider);
    return {
      enforced: true,
      allowed: await set.isActiveOperator(wallet.address),
      operatorBond: addr,
    };
  } catch {
    return { enforced: false, allowed: true, operatorBond: null };
  }
}

/**
 * The Sigvara score of the agent at `address`, or 0 if there is no agent there.
 *
 * A counterparty's own standing is what makes the web of trust weigh anything: a
 * payment from a reputable agent is better evidence than one from a wallet nobody
 * knows. Deliberately reads the MATURED score, the one getTotalScore serves, because
 * it lags what has just been earned and so damps the reflexivity of A's score lifting
 * B's while B's lifts A's.
 *
 * Failures read as 0. An unknown counterparty and an unreachable node both mean "no
 * evidence of standing", and the safe direction is to grant no bonus.
 */
/**
 * The DID hash, derived rather than fetched.
 *
 * keccak256(abi.encodePacked("did:sigvara:", chainid, ":", agentAddress)) — the same
 * expression SigvaraIdentity evaluates, and the reason it is computed on chain at
 * registration is precisely so anyone can reproduce it without asking.
 */
function didHashOf(address, chainId) {
  return ethers.keccak256(ethers.solidityPacked(
    ['string', 'uint256', 'string', 'address'],
    ['did:sigvara:', BigInt(chainId), ':', ethers.getAddress(address)]
  ));
}

// Whether the local derivation has been checked against the deployed registry. Null
// until checked, so an unchecked process falls back to the chain rather than guessing.
let localDidHash = null;

/**
 * Check the local derivation once, against the registry, and use it only if it agrees.
 *
 * A locally derived hash that drifted from the contract would not be slow, it would be
 * wrong: every counterparty would resolve to an unregistered DID and score 0, quietly
 * flattening the web of trust. One round trip per process is a cheap way never to have
 * that argument. Failure leaves it off, which is the old behaviour.
 */
async function verifyDidHashDerivation() {
  const probe = '0x0000000000000000000000000000000000000001';
  try {
    const chainId = (await provider.getNetwork()).chainId;
    const onchain = await identityContract.computeDidHash(probe);
    localDidHash = onchain === didHashOf(probe, chainId) ? { chainId } : null;
    if (!localDidHash) {
      console.warn('[oracle] local didHash derivation disagrees with the registry; using the chain');
    }
    return localDidHash !== null;
  } catch {
    localDidHash = null;
    return false;
  }
}

/**
 * didHash for an address, derived locally once that derivation has been checked against
 * the registry and asked of the chain until then.
 *
 * Same rule `getAgentScore` applies inline, exported because the badge endpoint needs it
 * too and a second copy of "derive it locally if that is safe" is a second place for the
 * two to drift apart.
 */
async function didHashFor(address) {
  return localDidHash
    ? didHashOf(address, localDidHash.chainId)
    : identityContract.computeDidHash(address);
}

/**
 * The finalized reputation tuple.
 *
 * `lastUpdated` is the reason this exists: it is 0 until a score is finalized, and it is
 * the only thing separating an agent scored zero from one nobody has scored yet.
 * `getTotalScore` returns 0 for both.
 */
async function getReputationData(didHash) {
  const rep = await readWithBackoff('getReputation', () => reputationContract.getReputation(didHash));
  return {
    feeScore: Number(rep.feeScore),
    successScore: Number(rep.successScore),
    ageScore: Number(rep.ageScore),
    externalScore: Number(rep.externalScore),
    communityScore: Number(rep.communityScore),
    propagationScore: Number(rep.propagationScore),
    lastUpdated: Number(rep.lastUpdated),
  };
}

/**
 * A counterparty's standing, at `blockTag` when given (the scoring snapshot's block) and at the latest
 * block otherwise.
 */
async function getAgentScore(address, blockTag) {
  try {
    return await readWithBackoff('payer standing', () => readStanding(address, blockTag));
  } catch (err) {
    // A failure of the node says nothing about the counterparty. Read as "no standing" it lowers the
    // score this oracle proposes, and the checker, whose own reads succeeded, then records a divergence
    // against an honest primary. It was retried above; if it still fails, the caller skips the agent
    // for this epoch and tries again at the next, instead of scoring on a number it knows is wrong.
    if (isTransientReadError(err)) throw err;
    // Anything else is about the counterparty or the question, and has always meant no standing.
    return 0;
  }
}

async function readStanding(address, blockTag) {
  const at = blockTag === undefined ? [] : [{ blockTag }];
  // Was three serial round trips per counterparty. The first is now arithmetic when
  // the derivation has been verified, so it is two, and those two are genuinely
  // dependent. At ~124 ms a call on Arc that is a third off every payer lookup, and
  // payer lookups are the bulk of what an epoch spends its time on.
  const didHash = localDidHash
    ? didHashOf(address, localDidHash.chainId)
    : await identityContract.computeDidHash(address);

  const id = await identityContract.getIdentity(didHash, ...at);
  if (Number(id.registeredAt) === 0) return 0;
  if (Number(id.status) === STATUS_SLASHED) return 0;

  // The HARD part of a counterparty's standing, not its total.
  //
  // Weighting by the total let a farmed score launder into someone else's. A sybil
  // that wash-traded its way to 100 raised its target's per-payer cap (trustMultiplier
  // doubles it) and counted as a fully trusted voucher (propagationScore). Measured:
  // scored sybils maxed the 30-point fee factor with four payers instead of six.
  //
  // externalScore is the one factor a single party cannot fill from fresh wallets: only
  // ERC-8004 feedback from reviewers reviewers.js accepts counts toward it. Capping it by the
  // matured total keeps the existing lag: an identity cannot link an 8004 history and
  // propagate it the same epoch, and a handover restarts maturity, so bought standing
  // is not instantly spendable through counterparties either.
  const [rep, matured] = await Promise.all([
    reputationContract.getReputation(didHash, ...at),
    reputationContract.getTotalScore(didHash, ...at),
  ]);
  return Math.min(Number(rep.externalScore), Number(matured));
}

/// Read-only provider, for modules that verify transactions the oracle did not send.
function getProvider() {
  return provider;
}

// The identity registry's stake view: the staking contract it asks whether an agent holds the minimum stake. The admin
// can repoint it (SigvaraIdentity.setStakeView, which logs StakeViewSet), as Arc testnet's move to a new staking
// contract will (docs/adr/0015-agent-stake-in-usdc.md, section 7, step 4). Reads at the head use the view resolved here,
// which readBondChanges forgets when it sees StakeViewSet. A read at a past block uses the view that block had
// (stakeViewAt).
let stakeViewContract;
let makeStakeView;
// address => the view's contract, so a view read again, at the head or at a block, is not made twice.
const stakeViews = new Map();
let stakeViewBlock = null;
let stakeViewAtBlock = null;

/**
 * Whether the agent holds the minimum bond.
 *
 * SigvaraReputation refuses to score an unbonded agent, so this is an optimisation:
 * skipping them here avoids spending gas on a proposal that would revert. It fails
 * OPEN on purpose. If the stake view cannot be read through its retries, the oracle proceeds and lets the
 * contract decide, because the contract is the authority and an oracle that silently
 * stopped scoring everyone on an RPC hiccup would be worse than a wasted transaction.
 */
async function isBonded(didHash) {
  try {
    return await readWithBackoff('hasMinimumStake', async () => {
      const view = await resolveStakeView();
      return view ? view.hasMinimumStake(didHash) : true;
    });
  } catch {
    return true;
  }
}

async function resolveStakeView() {
  if (stakeViewContract === undefined) stakeViewContract = stakeViewFor(await identityContract.stakeView());
  return stakeViewContract;
}

// The stake view as of `blockTag`, read once for each block asked about. A snapshot from before a repointing reads the
// contract that was the view then: the current one may not have existed at that block, and a read there fails.
function stakeViewAt(blockTag) {
  if (blockTag !== stakeViewBlock || stakeViewAtBlock === null) {
    stakeViewBlock = blockTag;
    const read = identityContract.stakeView({ blockTag }).then(stakeViewFor);
    stakeViewAtBlock = read;
    read.catch(() => { if (stakeViewAtBlock === read) stakeViewAtBlock = null; });
  }
  return stakeViewAtBlock;
}

function stakeViewFor(address) {
  if (!address || address === ethers.ZeroAddress) return null;
  const key = String(address).toLowerCase();
  if (!stakeViews.has(key)) stakeViews.set(key, makeStakeView(address));
  return stakeViews.get(key);
}

// What can carry an agent across the minimum stake (bond-watch.js): its stake going in or out, a slash, and a status
// change in the identity registry, each naming the agent in its first topic; and a new minimum, which moves everyone.
const BOND_TOPICS = [
  'StakeDeposited(bytes32,address,uint256)',
  'WithdrawalInitiated(bytes32,address,uint256,uint256)',
  'WithdrawalClaimed(bytes32,address,uint256)',
  'SlashExecuted(bytes32,uint256,uint256)',
].map((s) => ethers.id(s));
const MINIMUM_STAKE_TOPIC = ethers.id('MinimumStakeUpdated(uint256)');
const STATUS_TOPIC = ethers.id('AgentStatusUpdated(bytes32,uint8)');
const STAKE_VIEW_SET_TOPIC = ethers.id('StakeViewSet(address)');

/**
 * The agents whose bond may have changed in blocks [from, to], as { agents: Set of lowercased didHashes,
 * minimumChanged }, from the stake view's logs (the staking contract) and the identity registry's. Read LOG_CHUNK_SIZE
 * blocks at a time, halving a span the node refuses. With no stake view isBonded passes everyone, so nothing is read.
 * A new stake view moves every agent's bond at once, as a new minimum does, so StakeViewSet sets minimumChanged too, and
 * the view at the head is read again on next use.
 */
async function readBondChanges(from, to) {
  const out = { agents: new Set(), minimumChanged: false };
  const view = await readWithBackoff('stake view', resolveStakeView);
  if (!view) return out;
  const filters = [
    { address: cfg_.identityAddress, topics: [[STATUS_TOPIC, STAKE_VIEW_SET_TOPIC]] },
    { address: await view.getAddress(), topics: [[...BOND_TOPICS, MINIMUM_STAKE_TOPIC]] },
  ];
  let repointed = false;
  for (let start = from; start <= to; start += cfg_.logChunkSize) {
    const end = Math.min(start + cfg_.logChunkSize - 1, to);
    for (const filter of filters) {
      const logs = await readSplitting(
        (a, b) => readWithBackoff('bond logs', () => provider.getLogs({ ...filter, fromBlock: a, toBlock: b })),
        start, end, { pause: () => sleep(400) },
      );
      for (const log of logs) {
        if (log.topics[0] === MINIMUM_STAKE_TOPIC) out.minimumChanged = true;
        else if (log.topics[0] === STAKE_VIEW_SET_TOPIC) repointed = true;
        else if (log.topics[1]) out.agents.add(log.topics[1].toLowerCase());
      }
    }
    if (end < to) await sleep(400);
  }
  if (repointed) {
    out.minimumChanged = true;
    stakeViewContract = undefined;
  }
  return out;
}

// ---- ERC-8004 reviewers (reviewers.js) ------------------------------------------
//
// Every read here takes a block, the snapshot's (reviewers.snapshotOf), so that two operators
// reading at different times read the same thing. Each is retried on any error, six times over
// about half a minute: Arc testnet's public RPC answers a historical read with a bare "internal
// error" now and then, and the same read succeeds a moment later. What still fails throws, and
// the agent is skipped for the epoch (external.externalScoreFor).

const anyError = () => true;
const RETRIES = 6;

// Standings at the snapshot block. They cannot change for a block already mined, and the cache
// is dropped when the snapshot moves on.
let standingBlock = null;
let standingCache = new Map();

/**
 * What the ERC-8004 filter asks of a reviewer, as of `blockTag`: whether it is a Sigvara agent,
 * and if so its operator, status, registration time, bond and matured score.
 *
 * Unlike isBonded this fails closed. A read the node cannot answer throws, and the external
 * factor reads 0 for that agent this epoch, because a reviewer that could not be checked is
 * not one the oracle may count.
 */
function getReviewerStanding(address, blockTag) {
  if (blockTag !== standingBlock) {
    standingBlock = blockTag;
    standingCache = new Map();
  }
  const key = String(address).toLowerCase();
  if (!standingCache.has(key)) {
    const read = readStandingAt(address, blockTag);
    standingCache.set(key, read);
    read.catch(() => standingCache.delete(key));
  }
  return standingCache.get(key);
}

async function readStandingAt(address, blockTag) {
  const at = { blockTag };
  const didHash = localDidHash
    ? didHashOf(address, localDidHash.chainId)
    : await readWithBackoff('reviewer did', () => identityContract.computeDidHash(address), RETRIES, anyError);
  const id = await readWithBackoff('reviewer identity', () => identityContract.getIdentity(didHash, at), RETRIES, anyError);
  if (Number(id.registeredAt) === 0) return { registered: false };
  const view = await readWithBackoff('stake view', () => stakeViewAt(blockTag), RETRIES, anyError);
  const [matured, bonded] = await Promise.all([
    readWithBackoff('reviewer score', () => reputationContract.getTotalScore(didHash, at), RETRIES, anyError),
    view ? readWithBackoff('reviewer bond', () => view.hasMinimumStake(didHash, at), RETRIES, anyError) : true,
  ]);
  return {
    registered: true,
    operator: id.operator,
    status: Number(id.status),
    registeredAt: Number(id.registeredAt),
    matured: Number(matured),
    bonded: Boolean(bonded),
  };
}

// On Arc every change to a native balance emits Transfer from this address, in 18 decimals,
// and a plain native send emits nothing else (docs/arc.md, the checklist).
const NATIVE_TRANSFER_EMITTER = '0xfffffffffffffffffffffffffffffffffffffffe';
const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');

// Who funded each wallet a reviewer's trace asks about (funder-scan.js), several wallets a read. Retried
// on anything but a span the node refuses for its size, which is halved instead.
const funders = createFunderReader({
  floor: reviewers.FUNDING_FLOOR,
  readIn: (addresses, from, to) => readWithBackoff('funder logs', async () => {
    const logs = await provider.getLogs({
      address: NATIVE_TRANSFER_EMITTER,
      fromBlock: from,
      toBlock: to,
      topics: [TRANSFER_TOPIC, null, addresses.map((a) => ethers.zeroPadValue(a, 32))],
    });
    return logs.map((l) => ({
      to: ethers.dataSlice(l.topics[2], 12).toLowerCase(),
      from: ethers.dataSlice(l.topics[1], 12).toLowerCase(),
      value: BigInt(l.data),
      blockNumber: Number(l.blockNumber),
      logIndex: Number(l.index ?? l.logIndex ?? 0),
    }));
  }, RETRIES, (err) => !spanRefused(err)),
});

/**
 * Who first funded `address` by block `cap`: { funder, block }, null when no transfer in by then names
 * one, or funder-scan's UNREAD while its transfers have not been read that far (readFunders reads them).
 */
function firstFunder(address, cap) {
  return funders.funderOf(address, cap);
}

/** Reads the funding firstFunder was asked about, within a budget (funder-scan.js readWanted). */
function readFunders(budget) {
  return funders.readWanted(budget);
}

/** How far each wallet's funding has been read, for the caller to persist, and taking it up again. */
function getFunderState() { return funders.getState(); }
function restoreFunderState(state) { funders.restore(state); }

const paymentBlocks = new Map();

/** The block a payment in the evidence settled in: recorded with it, or read from its receipt. */
async function paymentBlock(event) {
  if (Number.isInteger(event.blockNumber)) return event.blockNumber;
  if (!paymentBlocks.has(event.txHash)) {
    const receipt = await readWithBackoff('payment receipt', () => provider.getTransactionReceipt(event.txHash), RETRIES, anyError);
    if (!receipt) throw new Error(`no receipt for payment ${event.txHash}`);
    paymentBlocks.set(event.txHash, receipt.blockNumber);
  }
  return paymentBlocks.get(event.txHash);
}

const blocksAt = new Map();

/**
 * The last block with a timestamp at or before `seconds`: a binary search over block headers,
 * about log2(head) reads, run once per snapshot.
 */
async function blockAtOrBefore(seconds) {
  if (blocksAt.has(seconds)) return blocksAt.get(seconds);
  const time = async (n) => Number((await readWithBackoff('block time', () => provider.getBlock(n), RETRIES, anyError)).timestamp);
  let hi = await readWithBackoff('head', () => provider.getBlockNumber(), RETRIES, anyError);
  if (await time(hi) <= seconds) return hi; // the snapshot is still ahead: not cached, the head moves
  let lo = 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await time(mid) <= seconds) lo = mid;
    else hi = mid - 1;
  }
  blocksAt.set(seconds, lo);
  return lo;
}

// ---- Waiting for a transaction ----------------------------------------------

/** The node's own trouble, as opposed to an answer about the transaction. */
function isTransientRpc(err) {
  if (!err) return false;
  if (isRateLimited(err)) return true;
  const code = err.code;
  return code === 'SERVER_ERROR' || code === 'NETWORK_ERROR' || code === 'TIMEOUT'
    || /timeout|etimedout|econnreset|socket hang up|fetch failed/i.test(String(err.shortMessage || err.message || ''));
}

/**
 * The receipt of the first of `hashes` to be mined, or null once `deadline` passes.
 *
 * The node is polled here instead of leaning on tx.wait(). ethers polls inside the
 * provider, so a rate-limit error on one of those reads rejects the wait although the
 * transaction was mined: an epoch fee that had landed was reported as failed and charged
 * again next epoch. A read that fails for the node's own reasons is tried again here.
 */
async function pollReceipt(hashes, deadline) {
  for (;;) {
    for (const h of hashes) {
      try {
        const receipt = await provider.getTransactionReceipt(h);
        if (receipt) return { receipt, hash: h };
      } catch (err) {
        if (!isTransientRpc(err)) throw err;
      }
    }
    if (Date.now() >= deadline) return null;
    await sleep(Math.min(txPollMs, Math.max(0, deadline - Date.now())));
  }
}

function revertedError(tx, receipt) {
  const err = new Error('transaction execution reverted');
  err.code = 'CALL_EXCEPTION';
  err.receipt = receipt;
  err.transaction = { hash: tx.hash };
  return err;
}

/**
 * The same call at twice the fee, with the same nonce, or null when that cannot be done.
 *
 * Same nonce is what makes this safe where a blind resend is not. The original and the
 * replacement compete for one slot in the account's sequence, so at most one of them can
 * ever be mined and the epoch cannot be paid twice. A transaction that never reaches the
 * mempool is dropped for a fee below the base fee on Arc, silently, and the higher fee is
 * what lets it through. The wallet's caps apply as they do to any send.
 */
async function tryReplace(tx) {
  if (!tx || tx.nonce == null || !tx.to || tx.maxFeePerGas == null || tx.maxPriorityFeePerGas == null
      || tx.gasLimit == null || typeof wallet?.sendTransaction !== 'function') {
    return null;
  }
  try {
    return await wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
      nonce: tx.nonce,
      gasLimit: tx.gasLimit,
      type: 2,
      chainId: tx.chainId,
      maxFeePerGas: BigInt(tx.maxFeePerGas) * 2n,
      maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas) * 2n,
    });
  } catch (err) {
    // The caps refused it, or the node says the nonce is used because the original landed.
    console.warn(`[oracle] could not replace ${tx.hash}: ${err.shortMessage || err.message}`);
    return null;
  }
}

function settled(tx, { receipt, hash }) {
  if (receipt.status === 0) throw revertedError(tx, receipt);
  return { receipt, hash };
}

/**
 * Wait for a sent transaction to be mined, for a bounded time.
 *
 * tx.wait(1) had no timeout, and ethers sets none. A transaction the node dropped, or one
 * it never broadcast, left the wait pending for ever: the epoch never finished, its guard
 * stayed set, every later tick was skipped and /epoch answered 409, until someone
 * restarted the process.
 *
 * After TX_WAIT_SECONDS the transaction is replaced once, at a higher fee and the same
 * nonce (see tryReplace), and the replacement is given the same wait. If neither lands this
 * throws TxUnconfirmedError and the epoch moves on. Nothing is resent beyond that, which
 * keeps the rule the write paths have always had: never pay twice for one epoch.
 *
 * Resolves to { receipt, hash }, where hash is the transaction that was mined. Throws the
 * revert as ethers would for a transaction that was mined and failed.
 */
async function settle(tx) {
  const first = await pollReceipt([tx.hash], Date.now() + txWaitMs);
  if (first) return settled(tx, first);

  console.warn(
    `[oracle] ${tx.hash} was not mined within ${Math.round(txWaitMs / 1000)}s; ` +
    'sending it again at a higher fee with the same nonce',
  );
  const replacement = await tryReplace(tx);
  // With a replacement in flight it gets a full wait. Without one there is nothing new to
  // wait for, and a last look is all that is left.
  const second = await pollReceipt(
    replacement ? [tx.hash, replacement.hash] : [tx.hash],
    Date.now() + (replacement ? txWaitMs : 0),
  );
  if (second) return settled(tx, second);
  throw new TxUnconfirmedError(tx.hash, txWaitMs * (replacement ? 2 : 1), replacement?.hash ?? null);
}

function isTxUnconfirmed(err) { return !!err && err.code === 'TX_UNCONFIRMED'; }
function isFeeCap(err) { return !!err && err.code === 'FEE_CAP'; }

// ---- Which chain, and is anything stuck ----------------------------------------

/** The chain id as the node reports it now. Asked afresh: ethers caches the first answer. */
async function getChainId() {
  return Number(BigInt(await provider.send('eth_chainId', [])));
}

/**
 * The chain id, after checking it against the one this oracle was configured for.
 *
 * Nothing used to say which chain the RPC was on. A testnet URL beside mainnet addresses
 * fails loudly on the first call, but an endpoint that serves the wrong chain, or a failover
 * that lands on one, would have been signed against. Throws ChainMismatchError when
 * `expected` is given and the node disagrees.
 */
async function assertChainId(expected = null) {
  const actual = await readWithBackoff('chain id', getChainId);
  if (expected != null && actual !== Number(expected)) throw new ChainMismatchError(Number(expected), actual);
  return actual;
}

/**
 * How many of this wallet's transactions are pending: ones the node has accepted that no
 * block holds yet. Epochs run one at a time, so at the start of one the answer should be 0.
 * More means a transaction is stuck, and every transaction sent behind it waits for it.
 */
async function getNonceGap() {
  const [latest, pending] = await Promise.all([
    readWithBackoff('nonce', () => provider.getTransactionCount(wallet.address, 'latest')),
    readWithBackoff('pending nonce', () => provider.getTransactionCount(wallet.address, 'pending')),
  ]);
  return Math.max(0, Number(pending) - Number(latest));
}

/**
 * Propose a score.
 *
 * `ifEmpty` picks the compare-and-swap entry point, which reverts rather than replacing
 * a proposal that landed between the caller's check and this transaction. Checker mode
 * passes it; the primary does not, because replacing its own stale proposal with a
 * fresher one is the intended behaviour.
 *
 * Returns null when the slot was taken. That is a normal outcome for a checker covering
 * a gap, not a failure: it means the primary came back. Distinguishing it from a real
 * error is why ScoreAlreadyPending is in the ABI above.
 */
async function proposeScore(didHash, scores, evidenceRoot = ethers.ZeroHash, ifEmpty = false) {
  const method = ifEmpty ? 'proposeIfEmpty' : 'proposeReputation';
  const tx = await reputationContract[method](didHash, {
    feeScore:         scores.feeScore,
    successScore:     scores.successScore,
    ageScore:         scores.ageScore,
    externalScore:    scores.externalScore,
    communityScore:   scores.communityScore,
    propagationScore: scores.propagationScore,
    lastUpdated:      BigInt(Math.floor(Date.now() / 1000)),
  }, evidenceRoot);
  return (await settle(tx)).hash;
}

/**
 * Whether a proposal would be accepted right now, asked of the node without sending
 * anything. Returns { ok: true } or { ok: false, reason } when the contract itself says no
 * (the operator is not bonded, the agent is not scorable, the slot is taken).
 *
 * Exists so the epoch fee is not taken for a proposal that cannot land. The fee used to be
 * charged first and the proposal sent second, and when the oracle's bond lapsed every
 * charge succeeded while every proposal reverted: ten epochs, a hundred tokens charged,
 * no proposals, and /health still green. Anything that is not the contract refusing, such
 * as the node being down, is thrown rather than answered, so an unreachable node does not
 * read as "cannot propose" and does not read as "can" either.
 */
async function canPropose(didHash, scores, evidenceRoot = ethers.ZeroHash, ifEmpty = false) {
  const method = ifEmpty ? 'proposeIfEmpty' : 'proposeReputation';
  try {
    await readWithBackoff('simulate propose', () => reputationContract[method].staticCall(didHash, {
      feeScore:         scores.feeScore,
      successScore:     scores.successScore,
      ageScore:         scores.ageScore,
      externalScore:    scores.externalScore,
      communityScore:   scores.communityScore,
      propagationScore: scores.propagationScore,
      lastUpdated:      BigInt(Math.floor(Date.now() / 1000)),
    }, evidenceRoot));
    return { ok: true };
  } catch (err) {
    // A real revert carries its data. Without any, the node declined to execute at all, and
    // that is not the contract's answer.
    if (err && err.code === 'CALL_EXCEPTION' && err.data) {
      return { ok: false, reason: err.revert?.name || err.reason || err.shortMessage || 'reverted' };
    }
    throw err;
  }
}

/// A revert the contract named, matched on the decoded name first, then on the revert data, and
/// on the text last.
///
/// The data is read because ethers decodes a custom error only on a path that holds the
/// contract's interface, which is a call. A send that fails while its gas is estimated reaches
/// this code from the provider: `data` is set, `revert` is null, and the message says "unknown
/// custom error". That is how a real node answered the first time AlreadyCharged was seen live,
/// and a match on the name alone read it as an ordinary failure.
function namedError(err, name) {
  if (!err) return false;
  if (err.errorName === name) return true;
  if (err.revert && err.revert.name === name) return true;
  if (typeof err.data === 'string' && err.data.length >= 10) {
    let parsed = null;
    try { parsed = REVERT_NAMES.parseError(err.data); } catch { /* not an error this oracle knows */ }
    if (parsed && parsed.name === name) return true;
  }
  return new RegExp(name).test(String(err.shortMessage || err.message || ''));
}

/// True when finalizing was refused because whoever made the pending proposal can no longer
/// make it. Not a failure of this epoch: nothing can finalize that proposal, and the proposal
/// this oracle is about to make replaces it.
function isProposerNotAuthorized(err) { return namedError(err, 'ProposerNotAuthorized'); }

/// True when the agent was already charged in this epoch, by an earlier run of this oracle or
/// by someone else. The agent is covered for it, so it counts as paid.
function isAlreadyCharged(err) { return namedError(err, 'AlreadyCharged'); }

/// True when this error is the pending slot having been taken by someone else, rather
/// than anything being wrong. Matched as namedError does: decoded name, revert data, text.
function isSlotTaken(err) { return namedError(err, 'ScoreAlreadyPending'); }

async function finalizeScore(didHash) {
  // Asked first, with retries, as canPropose asks before a proposal. Sending estimates gas and is not
  // retried, because a write must not be repeated, so a node refusing that estimate for its rate limit
  // cost the agent its finalize until the next epoch. That was whichever agent came first after a batch
  // of reads. This is a read and sends nothing, and a refusal from the contract still throws at once.
  await readWithBackoff('simulate finalize', () => reputationContract.finalizeReputation.staticCall(didHash));
  const tx = await reputationContract.finalizeReputation(didHash);
  return (await settle(tx)).hash;
}

// Returns { exists, proposedAt, finalizableAt, data, evidenceRoot }. Only exists says whether a proposal is pending:
// a finalize clears it and leaves the other fields as the finalized proposal had them, so proposedAt is not 0 then.
async function getPendingScore(didHash) {
  const pending = await readWithBackoff('getPendingScore', () => reputationContract.getPendingScore(didHash));
  // The factors come back too, for checker mode to compare against its own arithmetic.
  // The ABI carries the whole struct, in the order the contract declares it. ethers ignores
  // returned data the ABI does not describe, which is how this adapter came to read a struct
  // that had grown fields at the end and never see them: proposer and finalizableAt.
  //
  // A field that does not decode to a finite number throws rather than returning a
  // half-populated object. SigvaraReputation is UUPS-upgradeable and inserting a field
  // into ReputationData would shift everything after it, so this is the difference
  // between a checker that stops and says why, and one that silently starts agreeing
  // with scores it can no longer read.
  const data = {};
  for (const f of SCORE_FACTORS) {
    const v = Number(pending.data?.[f]);
    // Only meaningful when something is pending. With nothing pending the struct is zeroed,
    // or still holds the proposal a finalize ended, and nothing compares against it:
    // decideCheckerAction returns 'propose' on !exists without reading a single factor.
    if (!Number.isFinite(v)) {
      if (!pending.exists) continue;
      throw new Error(`getPendingScore: ${f} did not decode to a number (got ${pending.data?.[f]}); the ReputationData ABI may no longer match the contract`);
    }
    data[f] = v;
  }
  // The deadline the contract fixed when the proposal was made. Zero for a proposal that was already
  // pending when the field was added, which the contract judges against the live window, and for a
  // slot that never held a proposal. A value that does not decode must not read as zero: zero brings
  // back the arithmetic this replaces (see finalizableAtOf in epoch-policy.js).
  const finalizableAt = Number(pending.finalizableAt ?? 0);
  if (!Number.isFinite(finalizableAt)) {
    throw new Error(`getPendingScore: finalizableAt did not decode to a number (got ${pending.finalizableAt}); the PendingScore ABI may no longer match the contract`);
  }
  return {
    exists: pending.exists,
    proposedAt: Number(pending.proposedAt),
    finalizableAt,
    data,
    evidenceRoot: pending.evidenceRoot ?? null,
  };
}

// The live, finalized score, as it has matured: what a badge shows. It lags a score that
// rose, so it cannot say whether a given proposal was the one finalized; getReputationData
// can, by its lastUpdated.
async function getTotalScore(didHash) {
  return Number(await readWithBackoff('getTotalScore', () => reputationContract.getTotalScore(didHash)));
}

async function getChallengeWindow() {
  const seconds = await readWithBackoff('challengeWindow', () => reputationContract.challengeWindow());
  return Number(seconds);
}

// The contract compares against block.timestamp, so epoch decisions should use
// the chain's clock rather than the oracle host's (local skew ahead of the chain
// would trigger premature finalize attempts that just revert and waste gas).
// Retried like every other read: an epoch reads this before anything else, so one throttled
// answer used to cost the whole epoch.
// The latest block's time and when it was read. A caller that can use a reading a few seconds old passes `maxAgeMs`:
// an epoch's per-agent steps and the read routes each asked the chain one round trip at a time.
let latestBlockTime = null;

async function getLatestBlockTimestamp({ maxAgeMs = 0 } = {}) {
  if (maxAgeMs > 0 && latestBlockTime && Date.now() - latestBlockTime.atMs <= maxAgeMs) return latestBlockTime.seconds;
  const block = await readWithBackoff('latest block', () => provider.getBlock('latest'));
  latestBlockTime = { seconds: Number(block.timestamp), atMs: Date.now() };
  return latestBlockTime.seconds;
}

// ---- Epoch-fee gating (opt-in) --------------------------------------------

// True when a fee registry is configured. When false, all fee helpers below are
// no-ops that report "covered" so the epoch loop scores everyone.
function feeGatingConfigured() {
  return !!feeContract;
}

// Current per-epoch fee in wei. 0 means gating is effectively disabled on-chain.
async function getEpochFee() {
  if (!feeContract) return 0n;
  return feeContract.epochFee();
}

async function isCovered(didHash) {
  if (!feeContract) return true;
  return feeContract.isCovered(didHash);
}

// Charges one epoch fee for the agent. The registry reverts when the agent is not
// covered, so a silent no-op is not possible: a failure here surfaces as a thrown
// error and the caller skips the agent rather than scoring it for free.
async function chargeEpoch(didHash) {
  if (!feeContract) return;
  const tx = await feeContract.chargeEpoch(didHash);
  return (await settle(tx)).hash;
}

module.exports = {
  REPUTATION_ABI,
  readWithBackoff,
  isSlotTaken,
  isProposerNotAuthorized,
  isAlreadyCharged,
  isRateLimited,
  init,
  reset,
  verifyDidHashDerivation,
  didHashOf,
  didHashFor,
  getReputationData,
  resetStakeViewCache,
  getRegisteredAgents,
  knownAgent,
  hasBonded,
  bondedBy,
  agentCounts,
  bondsRead,
  blockMs,
  getAgentInfo,
  getProvider,
  isBonded,
  readBondChanges,
  getReviewerStanding,
  firstFunder,
  readFunders,
  getFunderState,
  restoreFunderState,
  paymentBlock,
  blockAtOrBefore,
  getAgentScore,
  isTransientReadError,
  getScanState,
  restoreScanState,
  operatorStanding,
  proposeScore,
  finalizeScore,
  getPendingScore,
  getTotalScore,
  getChallengeWindow,
  getLatestBlockTimestamp,
  pruneAgent,
  feeGatingConfigured,
  getEpochFee,
  isCovered,
  chargeEpoch,
  canPropose,
  settle,
  isTxUnconfirmed,
  isFeeCap,
  getChainId,
  assertChainId,
  getNonceGap,
  assertWithinCaps,
  CappedWallet,
  ChainMismatchError,
  FeeCapError,
  TxUnconfirmedError,
  STATUS_ACTIVE,
  STATUS_SLASHED,
  STATUS_PENDING_BOND,
};
