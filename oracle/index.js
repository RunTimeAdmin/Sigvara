'use strict';

require('dotenv').config();

// Before any module reads its own settings. A typo in a numeric one used to turn a control
// off without a word: PAYMENT_MAX_PER_PAYER=four removed the per-payer cap. See config.js.
require('./config').requireValidNumericConfig('oracle');
// Likewise the mode: a typo here does not turn a control off, it picks the wrong role.
{
  const modeErr = require('./config').oracleModeError(process.env.ORACLE_MODE);
  if (modeErr) {
    console.error(`[oracle] ${modeErr}`);
    process.exit(1);
  }
}

const http = require('http');
const chain = require('./chain');
const external = require('./external');
const { createLinkScanner } = require('./link-scan');
const reviewers = require('./reviewers');
const { computeScore } = require('./scoring');
const {
  decideAction, decideCheckerAction, checkerGraceMs, finalizableAtOf, scoreDivergence,
  epochIntervalError, divergenceToleranceError, DEFAULT_DIVERGENCE_TOLERANCE,
  mapChunked, chunkForReads, READ_PACE_MS, REREAD_PAUSE_MS, clockSkewError, scoringIsStale,
  scoreRefreshSeconds, writeDueAt, writeOrder, DEFAULT_MAX_WRITES_PER_EPOCH,
} = require('./epoch-policy');
const { createBondWatch } = require('./bond-watch');
const { numberSetting } = require('./config');
const {
  json, readBody, uncaughtReply, readCredentials, identifyCaller, mayAttestUnauthenticated, parseScorePath, parseDidHash,
  rateLimited, clientKey, adminTokenPolicyError, runningCommit,
  parseTrustedProxies, parseRequestTarget, readScopes, mayUse, readAgentLimits, mayActOn, weakCredentials, MIN_TOKEN_LENGTH,
  ATTEST_MAX_BODY_SIZE,
} = require('./http-helpers');
const payments = require('./payments');
const merkle = require('./merkle');
const { evidenceAsOf } = require('./evidence-as-of');
const { createResponseCache } = require('./response-cache');
const badge = require('./badge');
const jobs = require('./jobs');
const paymentScan = require('./payment-scan');
const paymentChains = require('./payment-chains');
const payerOutcome = require('./payer-outcome');
const negativeHold = require('./negative-hold');
const creditReread = require('./credit-reread');
const metrics = require('./metrics');
const { readPrivateKey } = require('./secrets');

// Verified-payment settings. Read once at startup so a malformed value fails the
// process rather than silently disabling verification on the first request.
const paymentCfg = payments.readConfig();
// Outcomes signed by the payer (docs/adr/0006-payer-signed-outcomes.md). Off unless set, and
// to be set the same on every operator: one taking them and another not is a delivery gap.
const payerOutcomeCfg = payerOutcome.readConfig(process.env, paymentCfg);
// How long a payer's "not delivered" is held before it counts, unless the agent refunds the payer
// (docs/adr/0011-who-rules-negative-outcomes.md). Only negatives, so only under PAYER_OUTCOMES=both.
const negativeHoldCfg = negativeHold.readConfig(process.env);

// A minimum of zero with verification on means a transfer of one unit counts as a payment,
// so a counterparty that is not real costs only the gas to send it. The setting is easy to
// leave at its default, so the process refuses to start rather than run that way. (A
// zero-value transfer never counts, whatever this is; see payments.countsAsPayment.)
if (payments.required(paymentCfg) && paymentCfg.minAmount <= 0n) {
  console.error(
    '[oracle] PAYMENT_VERIFICATION=required needs PAYMENT_MIN_AMOUNT above 0, in the asset\'s base ' +
    'units (10000 is one cent of 6-decimal USDC). At 0, a transfer of a single unit counts as a payment.',
  );
  process.exit(1);
}

// ERC-8183 job registry, read-only and off unless JOBS_REGISTRY_ADDRESS is set. Parsed
// at startup so a malformed address stops the process rather than failing on the first
// request, the same way the payment config does.
const paymentScanCfg = paymentScan.readConfig();
const jobsCfg = jobs.readConfig();
/**
 * Widest block range one /jobs request may scan. Module scope because the /jobs handler
 * reads it: declared inside runEpochInner it was out of reach there, and every /jobs
 * request threw a ReferenceError and answered 502.
 */
const JOBS_MAX_SPAN = Number(process.env.JOBS_MAX_SPAN || 50_000);
let jobsProvider = null;
let jobsChainId = null;


// ---- Config ----------------------------------------------------------------

const trimTrailingSlash = (u) => String(u).endsWith('/') ? String(u).replace(/\/+$/, '') : String(u);

// From ORACLE_PRIVATE_KEY_FILE or ORACLE_PRIVATE_KEY. Read inside a try so that a malformed
// key stops the process with a fixed message: ethers puts the whole value in its own error,
// and a restart loop would print it on every restart. See secrets.js.
let privateKey = '';
try {
  privateKey = readPrivateKey();
} catch (err) {
  console.error(`[oracle] ${err.message}`);
  process.exit(1);
}

const cfg = {
  rpcUrl:            process.env.RPC_URL            || '',
  privateKey,
  identityAddress:   process.env.IDENTITY_ADDRESS   || '',
  reputationAddress: process.env.REPUTATION_ADDRESS || '',
  epochMs:           Number(process.env.EPOCH_HOURS || 24) * 3_600_000,
  host:              process.env.HOST || '127.0.0.1',
  port:              Number(process.env.PORT || 3030),
  fromBlock:         Number(process.env.FROM_BLOCK  || 0),
  logChunkSize:      Number(process.env.LOG_CHUNK_SIZE || 2000),
  adminToken:        process.env.ORACLE_ADMIN_TOKEN || '',
  // name -> token, from ORACLE_ADMIN_TOKEN and every ORACLE_TOKEN_<NAME>. Read once so
  // a credential cannot be added or revoked without a restart anyone can see.
  credentials:       readCredentials(),
  // Optional: SigvaraEpochFees address. When set (and its on-chain epochFee > 0),
  // the oracle only scores agents with fee coverage and charges them per epoch.
  feeRegistryAddress: process.env.FEE_REGISTRY_ADDRESS || '',
  // Optional: ERC-8004 registries (typically Base Sepolia) for the externalScore
  // factor. When all three are set, linked agents get an external-trust score from
  // their 8004 feedback; unset leaves externalScore at 0. See external.js.
  externalRpc:        process.env.EXTERNAL_RPC || '',
  externalIdentity:   process.env.EXTERNAL_IDENTITY_ADDRESS || '',
  externalReputation: process.env.EXTERNAL_REPUTATION_ADDRESS || '',
  // Where the scan for links made on chain starts (link-claims.js). Unset leaves POST /link as
  // the only way to link. Every operator must use the same block, or one finds a link the
  // other never sees.
  externalLinkFromBlock: String(process.env.EXTERNAL_LINK_FROM_BLOCK ?? '').trim() === ''
    ? null : Number(process.env.EXTERNAL_LINK_FROM_BLOCK),
  // Wallets that fund everyone, such as a faucet or an exchange, so a reviewer funded by one
  // is not clustered with every other (reviewers.js). Checked at startup.
  publicFunders:      reviewers.parsePublicFunders(process.env.EXTERNAL_PUBLIC_FUNDERS),
  // Checker mode: a second bonded operator that audits the primary's proposals rather
  // than racing them. It scores every agent independently and compares; it proposes only
  // when nothing is pending, and never finalizes or overwrites a score it disputes.
  // See decideCheckerAction in epoch-policy.js for why those two prohibitions matter.
  checkerMode:        process.env.ORACLE_MODE === 'checker',
  // How long a checker leaves a finalizable proposal or an empty slot to the primary
  // (checkerGraceMs in epoch-policy.js). Checked at startup in checker mode.
  checkerGrace:       checkerGraceMs(process.env.CHECKER_GRACE_MINUTES, Number(process.env.EPOCH_HOURS || 24) * 3_600_000),
  // How old an unchanged score's last write may get before it is proposed again (writeDueAt), and the most proposals
  // one epoch sends. Both operators must run the same values: a checker reads an empty slot as nothing due by the first,
  // and its own failover is held by the second. Checked at startup.
  scoreRefresh:       scoreRefreshSeconds(process.env.SCORE_REFRESH_HOURS, Number(process.env.EPOCH_HOURS || 24) * 3_600_000),
  maxWritesPerEpoch:  numberSetting(process.env.MAX_WRITES_PER_EPOCH, DEFAULT_MAX_WRITES_PER_EPOCH),
  divergenceTolerance: Number(process.env.DIVERGENCE_TOLERANCE || DEFAULT_DIVERGENCE_TOLERANCE),
  // Named in divergence records so a reader is told where the other side's evidence
  // lives, rather than having to already know the deployment's endpoint layout.
  primaryEvidenceUrl: trimTrailingSlash(process.env.PRIMARY_EVIDENCE_URL || 'https://oracle.sigvara.xyz'),
  // The chain this oracle is for. When set, nothing is read for scoring or signed while the
  // RPC reports another, and the saved state must belong to it. Unset keeps the old
  // behaviour of signing for whatever the RPC serves, with a warning at startup.
  expectedChainId: process.env.EXPECTED_CHAIN_ID ? Number(process.env.EXPECTED_CHAIN_ID) : null,
  // How long a transaction is waited for before it is replaced once at a higher fee, and
  // then given up on. See chain.settle.
  txWaitMs: Number(process.env.TX_WAIT_SECONDS || 60) * 1000,
  // Ceilings on what one transaction may cost, enforced before signing. See chain.CappedWallet.
  maxFeeGwei: process.env.MAX_FEE_GWEI ? Number(process.env.MAX_FEE_GWEI) : undefined,
  maxTxCost: process.env.MAX_TX_COST || undefined,
  // How far the chain's clock may be from this host's before the epoch is not run.
  maxClockSkewMs: Number(process.env.MAX_CLOCK_SKEW_SECONDS || 600) * 1000,
};

// A payer signs over the chain its payment settled on and this deployment's SigvaraReputation
// proxy, so both must be known, and the payment must be verified to have a payer at all.
if (payerOutcomeCfg.mode !== 'off') {
  const missing = [
    !payments.required(paymentCfg) && 'PAYMENT_VERIFICATION=required',
    !cfg.expectedChainId && 'EXPECTED_CHAIN_ID',
    !cfg.reputationAddress && 'REPUTATION_ADDRESS',
  ].filter(Boolean);
  if (missing.length) {
    console.error(`[oracle] PAYER_OUTCOMES=${payerOutcomeCfg.mode} needs ${missing.join(', ')}.`);
    process.exit(1);
  }
}

if (!cfg.rpcUrl || !cfg.privateKey || !cfg.identityAddress || !cfg.reputationAddress) {
  console.error('[oracle] Missing required env vars. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// Chains whose payments count beside the scored chain's (ADR 0009). Read once cfg is known, since
// a payment chain must not be the scored one, and only with EXPECTED_CHAIN_ID set, since without it
// nothing says which chain is the scored one.
let paymentChainsCfg;
try {
  paymentChainsCfg = paymentChains.readConfig(process.env, {
    scoredChainId: cfg.expectedChainId, paymentRequired: payments.required(paymentCfg),
  });
} catch (err) {
  console.error(`[oracle] ${err.message}`);
  process.exit(1);
}
if (paymentChainsCfg.chains.length && !cfg.expectedChainId) {
  console.error('[oracle] PAYMENT_CHAIN_IDS needs EXPECTED_CHAIN_ID, so that the scored chain is known.');
  process.exit(1);
}
// A score's evidence is cut where this operator's scans have reached, on every chain (evidenceCutFor),
// so the scored chain's payments must be found by its own scan, not only as somebody reports them.
if (paymentChainsCfg.chains.length && !paymentScanCfg.enabled) {
  console.error('[oracle] PAYMENT_CHAIN_IDS needs PAYMENT_SCAN_ENABLED=1, so that both operators hold the same scored-chain payments.');
  process.exit(1);
}
// How long a proposal may take to land after its evidence was chosen: a charge and a proposal, each
// waited for and replaced once. It has to fit well inside the half hour a checker searches.
const proposeMarginMs = 2 * 2 * cfg.txWaitMs + 60_000;
if (paymentChains.active(paymentChainsCfg) && proposeMarginMs > paymentChains.AUDIT_WINDOW_MS / 2) {
  console.error(`[oracle] TX_WAIT_SECONDS=${cfg.txWaitMs / 1000} is too long with a payment chain on: a proposal could land after the half hour a checker searches for its evidence.`);
  process.exit(1);
}
// One provider per payment chain.
const paymentChainProviders = new Map(paymentChainsCfg.chains.map((c) => [c.chainId, paymentChains.providerFor(c)]));
const paymentChainsOn = paymentChainsCfg.chains.filter((c) => c.mode === 'on');
const paymentChainsInShadow = paymentChainsCfg.chains.filter((c) => c.mode !== 'on');
let shadowScansRunning = false;
// The last scan of each payment chain, for /health.
const lastPaymentChainScans = new Map();
// What held back the last epoch, for /health: the chains whose scans held all of it, or how many agents
// were left unscored when the scans fell behind while it ran, and why (HOLD). Null when it was not held.
let lastEpochHold = null;
// Why an epoch left agents unscored: a scan behind where the evidence must be cut, or a payer's negative that is due
// and not read, or starts to count before a proposal could land (negative-hold.js), or the epoch's proposals
// (MAX_WRITES_PER_EPOCH) spent.
const HOLD = Object.freeze({
  SCAN_BEHIND: 'scan_behind', PAYER_NEGATIVE: 'payer_negative', WRITE_BUDGET: 'write_budget',
});
// Agents with no bond, left out of the epoch's reads until a log says that may have changed (bond-watch.js).
const bondWatch = createBondWatch();
// The cut-off the scans were last run again for (evidenceCutFor).
let lastRescanForMs = null;
// How long one epoch spends catching a payment chain up, in steps of MAX_BLOCKS, before it leaves the
// rest to the next epoch.
const PAYMENT_CHAIN_SCAN_BUDGET_MS = 10 * 60_000;
// How much of an epoch goes to reading who funded reviewers (chain.readFunders): at most this many reads,
// and at most as long as a payment chain's catching up. Paced as the payment scan is, but never faster than
// FUNDER_READ_PACE_MS. The payment scan's 500 ms default (payment-scan.js) no longer holds for a long run:
// Arc testnet's public RPC refused eth_getLogs after about 60 in 41 s and answered all 481 of these reads
// sent 1.1 s apart for ten minutes (December 2026), and at 500 ms they ran into its limit after about 50
// an epoch.
const FUNDER_READS_PER_EPOCH = 1_000;
const FUNDER_READ_BUDGET_MS = PAYMENT_CHAIN_SCAN_BUDGET_MS;
const FUNDER_READ_PACE_MS = 1_100;

// Checked before anything starts, because the failure is silent: a bad interval does
// not throw, it just runs the epoch loop flat out against the RPC.
const epochErr = epochIntervalError(cfg.epochMs);
if (epochErr) {
  console.error(`[oracle] ${epochErr}`);
  process.exit(1);
}
if (cfg.scoreRefresh.error) {
  console.error(`[oracle] ${cfg.scoreRefresh.error}`);
  process.exit(1);
}
console.log(
  `[oracle] an unchanged score is proposed again once its last write is ${cfg.scoreRefresh.seconds / 3600} hours old; ` +
  `at most ${cfg.maxWritesPerEpoch} proposals an epoch`,
);

// Same reasoning as the interval, and the same failure shape. An unparseable tolerance
// does not make the checker noisy, it makes it agree with everything: every comparison
// against NaN is false. Refuse to start rather than run a check that cannot fail.
if (cfg.checkerMode) {
  const tolErr = divergenceToleranceError(cfg.divergenceTolerance);
  if (tolErr) {
    console.error(`[oracle] ${tolErr}`);
    process.exit(1);
  }
  if (cfg.checkerGrace.error) {
    console.error(`[oracle] ${cfg.checkerGrace.error}`);
    process.exit(1);
  }
  console.log(`[oracle] checker leaves finalizes and empty slots to the primary for ${cfg.checkerGrace.ms / 60_000} minutes`);
  // A checker that proposes as failover would otherwise run the primary's fee path. A fee
  // registry from before the once-per-epoch charge would debit the agent a second time for
  // one scoring epoch, and a current one would refuse the second charge while the two
  // operators raced for the first. A checker does not bill.
  if (cfg.feeRegistryAddress) {
    console.error(
      '[oracle] ORACLE_MODE=checker with FEE_REGISTRY_ADDRESS set. A checker must not ' +
      'charge epoch fees: the primary bills, and a second operator charging would either ' +
      'debit the agent twice on an older registry or race the primary for the one charge ' +
      'a newer one allows. Unset FEE_REGISTRY_ADDRESS on the checker.',
    );
    process.exit(1);
  }
}

// Which peers may vouch for X-Forwarded-For, besides loopback. Behind a reverse proxy in a
// container the peer is a bridge address, and without this every visitor shares one
// rate-limit bucket. A typo stops the process rather than quietly trusting nothing.
let isTrustedProxy;
try {
  isTrustedProxy = parseTrustedProxies(process.env.TRUSTED_PROXIES);
} catch (err) {
  console.error(`[oracle] ${err.message}`);
  process.exit(1);
}

// What each credential may do. A restriction that names a credential that does not exist, or
// a scope that does not exist, stops the process: either typo would leave a credential with
// more power than the operator meant it to have.
try {
  cfg.scopes = readScopes(process.env, cfg.credentials);
  cfg.agents = readAgentLimits(process.env, cfg.credentials);
} catch (err) {
  console.error(`[oracle] ${err.message}`);
  process.exit(1);
}

if (cfg.publicFunders.error) {
  console.error(`[oracle] ${cfg.publicFunders.error}`);
  process.exit(1);
}

chain.init(cfg);
external.init(cfg);
// Resolve the external chain id once at boot, so /health can answer without a round trip
// and a feed pointed at a dead host is visible from the first request rather than the
// first time somebody thinks to check.
external.refreshChainId().catch(() => {});
// How old the feed's last check may be before /health asks again. Asked only while unreachable, a
// feed reached once read as configured for as long as the process ran, whatever became of it.
const EXTERNAL_RECHECK_MS = 5 * 60_000;

// Most recent divergences returned by the collection route. Bounded so an anonymous
// caller cannot make the oracle serialise its whole history on every request.
const DIVERGENCE_PAGE = 100;

// The challenge window as of the last epoch, so /divergence can say whether this
// checker's cadence is short enough to actually see proposals before they expire.
let lastChallengeWindow = null;

// ---- Persistent state ------------------------------------------------------
// attestations/flags drive score factors that accumulate and cannot be
// recomputed from chain, so they are persisted to a mounted volume. See store.js.
const {
  attestations,
  flags,
  addFlag,
  flagCount,
  decayedFlagCount,
  pruneFlags,
  resolveFlags,
  links,
  load: loadState,
  persist: saveState,
  checkAttestCooldown,
  recordAttestation,
  creditPayment,
  creditPayments,
  trimLedger,
  isDropped,
  setLedgerFeeUnits,
  setPaymentOutcome,
  recordPayerOutcome,
  hasPayerOutcome,
  payerOutcomesSince,
  payerOutcomeFor,
  getScanState: loadScanState,
  setScanState,
  getPaymentScanState,
  setPaymentScanState,
  getPaymentChainScanState,
  setPaymentChainScanState,
  getLinkScanState,
  setLinkScanState,
  getFunderScanState,
  setFunderScanState,
  isCredited,
  getLastPersist,
  getPaymentEvents,
  ledgerStatus,
  allPaymentEvents,
  prunePaymentEvents,
  setCreditAgeLimit,
  tooOldToCredit,
  pruneExpiredCooldowns,
  isStatePathWritable,
  getStatePath,
  getLoadReport,
  getStateChainId,
  setStateChainId,
  recordDivergence,
  getDivergences,
  allDivergences,
  pruneDivergences,
  forgetAgent,
  setRefundCheck,
  setPayerOutcomeCheck,
  setRereads,
  removedCount,
  ATTEST_COOLDOWN_MS,
} = require('./store');

/** Writes the whole state (store.persist), counted for /metrics. Returns whether it landed. */
function persistState() {
  metrics.inc('stateSaves');
  return saveState();
}

// No settlement older than pruning keeps is credited, by any path: the same half-life the epoch prunes by.
setCreditAgeLimit(paymentCfg.halfLifeMs);
// A full ledger drops its smallest payments first, measured in fee units as the score measures them.
setLedgerFeeUnits(paymentCfg.feeUnit, paymentChainsCfg.chains);

/**
 * The payments a score made at `atMs` reads: every one on the scored chain, and a payment chain's
 * once it is older than that chain's delay (payment-chains.eventsAt). The proposal, its evidence
 * root, the checker's audit and /score all choose evidence here, so they cannot drift apart. Not a payment
 * chain's from a payer named the agent's operator by `atMs` (operatorNamedAt), nor one a reorganization
 * removed by then (ADR 0012) unless `keepRemoved`.
 */
function evidenceAt(didHash, atMs, namedAt = operatorNamedAt(didHash), { keepRemoved = false } = {}) {
  // A payer's "not delivered" reads as not reported until it counts (negative-hold.present), here, so the
  // score, the root and the audit all see it the same way.
  return negativeHold.present(
    paymentChains.eventsAt(getPaymentEvents(didHash), atMs, paymentChainsCfg, namedAt, { keepRemoved }), atMs, negativeHoldCfg,
  );
}

/**
 * When an address was first named this agent's operator, in ms (paymentScan.operatorsNamedAt), from what the
 * registry scan holds: a payment chain's payment from it stops counting then (ADR 0009, section 7). A score's
 * cut-off is before the scored chain's payment scan's reach, which stops at the registry scan's, and a checker
 * audits a proposal only once that scan has passed it, so each operator has read every change up to the time it
 * asks about. The registry scan holds every agent registered since its FROM_BLOCK with its whole history, and
 * no payment chain's payment is credited to any other; one it does not hold has every payer named from the start.
 */
function operatorNamedAt(didHash) {
  const agent = chain.knownAgent(didHash);
  if (!agent) return () => -Infinity;
  const named = paymentScan.operatorsNamedAt(agent);
  return (payer) => named.get(String(payer).toLowerCase());
}

// Nobody named: every payment that counts by its time, whoever paid it.
const NOBODY_NAMED = () => undefined;

// A transaction hash as a caller may send it, in either case.
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

// How old a reading of the chain's clock an epoch's per-agent steps and the read routes take: each read it one round
// trip at a time, against a margin of minutes. The epoch's own reading, at its start, is always fresh.
const CHAIN_TIME_REUSE_MS = 5_000;

/**
 * How the checker reads a proposal's evidence (evidence-as-of.js). With a payment chain on, at each
 * whole-minute cut-off in the half hour before it (payment-chains.auditCuts), since the proposer chose its
 * evidence at one of them and its transaction landed later. A payment chain's payment from a payer named the
 * agent's operator (`namedAt`) stops counting at the cut-off it was named by, which may be after the proposer's.
 * A payment a reorganization removed stops counting at its `removedAt` (ADR 0012), with a payment chain on or not.
 */
const removedFrom = (e) => (e.removedAt != null ? Number(e.removedAt) : Infinity);
const auditOptions = (atMs, namedAt = NOBODY_NAMED) => (paymentChains.active(paymentChainsCfg)
  ? {
    eligibleAt: (e) => paymentChains.eligibleAtMs(e, paymentChainsCfg),
    endsAt: (e) => Math.min(removedFrom(e), e.chainId == null ? Infinity : namedAt(e.payer) ?? Infinity),
    cuts: paymentChains.auditCuts(atMs, paymentChainsCfg),
  }
  : { endsAt: removedFrom });

/** Every agent's payments that settled on `chainId`, or on the scored chain when it is null. */
function eventsOnChain(chainId) {
  const out = new Map();
  for (const [did, events] of allPaymentEvents()) {
    const here = events.filter((e) => (chainId == null ? e.chainId == null : e.chainId === chainId));
    if (here.length) out.set(did, here);
  }
  return out;
}

// With verification on, the payment log replaces both the attestation-count proxy
// for feeScore and the raw attestation tally for successScore, and both are weighted
// by age. Nulls keep computeScore on the old path. Used by the epoch and by /score so
// the number served matches the number proposed.
// `now` is required, not defaulted. Both callers pass the chain's clock in
// milliseconds, and a default of Date.now() would let a future third caller silently
// reintroduce host-clock drift into a score — the exact failure this parameter exists to
// remove, and one that shows up as an unexplainable divergence between operators rather
// than as an error.
function measuredFactorsFor(didHash, now, payerScores = null, held = evidenceAt(didHash, now)) {
  if (!Number.isFinite(now)) {
    throw new TypeError('measuredFactorsFor: now (ms, from the chain clock) is required');
  }
  if (!payments.required(paymentCfg)) {
    return { measuredFeeScore: null, measuredAttestations: null, activity: null, propagation: 0 };
  }
  // A payment chain's amounts in this chain's fee units, so that one cap and one fee unit apply to
  // all of an agent's payments (ADR 0009). The same array when it has none.
  const events = paymentChains.forScoring(held, paymentCfg.feeUnit, paymentChainsCfg);
  // Group once. diversifiedVolume, diversifiedAttestations and distinctPayers each used
  // to call byPayer independently, so one agent's evidence was walked three times an
  // epoch with the BigInt decay arithmetic run on each pass. Same answers, a third of
  // the work — though at ~2 ms per agent this is tidiness, not the bottleneck: the
  // round trips above are worth sixty times more.
  const grouped = payments.byPayer(events, paymentCfg.halfLifeMs, now);

  // Diversified, not just decayed: one counterparty's evidence is capped, so a ring
  // of wallets cannot substitute for a customer base. payerScores raises that cap for
  // counterparties that are themselves scored agents.
  const volume = payments.diversifiedVolume(events, paymentCfg, now, payerScores, grouped);
  return {
    measuredFeeScore: payments.feeScoreFromVolume(volume, paymentCfg.feeUnit),
    measuredAttestations: payments.diversifiedAttestations(events, paymentCfg, now, payerScores, grouped),
    distinctPayers: grouped.size,
    propagation: payments.propagationScore(events, payerScores),
    // Tenure replaces calendar age: time since registration cost nothing, so it
    // was the cheapest twenty points an idle farm could collect.
    activity: payments.activityWindow(events, paymentCfg.halfLifeMs, now),
  };
}

/**
 * For each payer's "not delivered" still held, reads the agent's transfers to that payer from where the last
 * read stopped (negative-hold.readRefund), and records how far it got and whether a refund cured it
 * (docs/adr/0011-who-rules-negative-outcomes.md). Only agents with such a negative cost any read, so with
 * PAYER_OUTCOMES at its default nothing is read. A read that fails is tried again next epoch, from where it got;
 * until it finishes, an agent whose negative is due is skipped rather than scored on a guess. Each negative gets
 * enough reads to reach its hold's end by the time it counts (negative-hold.readBudget), and all of them together
 * at most REFUND_READ_BUDGET_MS an epoch: the most urgent first (negative-hold.readOrder), the deadline checked
 * before each and before every getLogs, and each chain's head read once an epoch.
 */
async function settleNegatives(agentInfos, deadline = Date.now() + REFUND_READ_BUDGET_MS) {
  let recorded = false;
  const items = [];
  for (const info of agentInfos) {
    if (info.error || !info.agentAddress) continue;
    for (const e of negativeHold.toRead(getPaymentEvents(info.didHash))) {
      if (e.chainId != null && !paymentChainsCfg.byId.get(e.chainId)) continue;
      items.push({ didHash: info.didHash, info, e });
    }
  }
  // Each chain's settled head and its time, read once this epoch: { headBlock, headMs }, or null where it failed.
  const heads = new Map();
  const left = await negativeHold.readInTurn(items, negativeHoldCfg, { deadline, read: async ({ info, e: held }) => {
    let e = held;
    const pc = e.chainId != null ? paymentChainsCfg.byId.get(e.chainId) : null;
    const provider = pc ? paymentChainProviders.get(pc.chainId) : chain.getProvider();
    // With backoff, as the scans read, and on a payment chain with their deadline and without the URL in an error.
    const read = pc
      ? (label, fn) => chain.readWithBackoff(label, () => paymentChains.withDeadline(fn)).catch((err) => { throw paymentChains.rpcError(err, pc.rpcUrl); })
      : (label, fn) => chain.readWithBackoff(label, fn);
    const blockMs = async (n) => {
      const block = await read('refund read getBlock', () => provider.getBlock(n));
      if (!block) throw new Error(`no block ${n}`);
      return Number(block.timestamp) * 1000;
    };
    const chainKey = pc ? pc.chainId : 'scored';
    if (heads.get(chainKey) === null) return;
    try {
      // An outcome recorded before its block's time was kept: dated from that block on the payment's chain, as an
      // operator importing it dates it, so that every operator holds it from the same moment.
      const checkedAtBlock = e.payerOutcome.checkedAtBlock;
      if (!Number.isSafeInteger(e.payerOutcome.checkedAtMs) && Number.isInteger(checkedAtBlock)) {
        const checkedAtMs = await blockMs(checkedAtBlock);
        recorded = setPayerOutcomeCheck(info.didHash, e.txHash, e.payer, e.chainId ?? null, { checkedAtMs }) || recorded;
        e = { ...e, payerOutcome: { ...e.payerOutcome, checkedAtMs } };
      }
      if (!heads.has(chainKey)) {
        try {
          const headBlock = pc
            ? (await read('refund read finalized block', () => provider.getBlock('finalized'))).number
            : paymentScan.safeHead(await read('refund read head', () => provider.getBlockNumber()), paymentScanCfg.confirmations);
          heads.set(chainKey, { headBlock, headMs: await blockMs(headBlock) });
        } catch (err) {
          // Not asked again this epoch: every negative on this chain would ask, one after the other.
          heads.set(chainKey, null);
          throw err;
        }
      }
      const { headBlock, headMs } = heads.get(chainKey);
      const check = await negativeHold.readRefund(e, negativeHoldCfg, {
        getLogs: (filter) => read('refund read getLogs', () => provider.getLogs(filter)),
        blockMs,
        asset: pc ? pc.asset : paymentCfg.asset,
        agent: info.agentAddress,
        headBlock,
        headMs,
        chunk: pc ? pc.chunkSize : paymentScanCfg.chunkSize,
        paceMs: pc ? pc.paceMs : 0,
        epochMs: cfg.epochMs,
        deadline,
      });
      if (check.passedOver) {
        console.error(
          `[oracle]   ${info.didHash.slice(0, 10)}… payer negative on ${e.txHash.slice(0, 10)}…: block(s) ${check.passedOver.join(', ')} ` +
          'hold more matching transfers than one answer takes; read as holding no refund',
        );
      }
      // A final read keeps the end of the hold it was read against.
      const kept = check.final ? { ...check, holdEndMs: negativeHold.holdEndMs(e, negativeHoldCfg) } : check;
      recorded = setRefundCheck(info.didHash, e.txHash, e.payer, e.chainId ?? null, kept) || recorded;
      if (check.final) {
        console.log(`[oracle]   ${info.didHash.slice(0, 10)}… payer negative on ${e.txHash.slice(0, 10)}…: ${check.refunded ? 'refunded, so it does not count' : 'not refunded, so it counts'}`);
      } else if (check.error) {
        console.warn(`[oracle]   ${info.didHash.slice(0, 10)}… could not read refunds for ${e.txHash.slice(0, 10)}… past block ${check.readThroughBlock}: ${check.error.message}`);
      } else if (Date.now() >= deadline) {
        const countsFrom = negativeHold.countsFromMs(e, negativeHoldCfg);
        console.warn(
          `[oracle]   ${info.didHash.slice(0, 10)}… refunds for ${e.txHash.slice(0, 10)}… read through block ${check.readThroughBlock}, ` +
          `and this epoch's time for reading them is spent: it may not be settled by ${Number.isFinite(countsFrom) ? new Date(countsFrom).toISOString() : 'the time it counts'}`,
        );
      }
    } catch (err) {
      const message = pc ? paymentChains.rpcError(err, pc.rpcUrl).message : err.message;
      console.warn(`[oracle]   ${info.didHash.slice(0, 10)}… could not read refunds for ${e.txHash.slice(0, 10)}…: ${message}`);
    }
  } });
  if (left) {
    console.warn(`[oracle] ${left} payer negative(s) not read for refunds this epoch: its time for reading them is spent, and the most urgent go first next epoch`);
    metrics.inc('payerNegativesUnread', left);
  }
  if (recorded) persistState();
}

// How long one epoch spends reading refunds, for every held negative together, before it leaves the rest to the next.
// Credits read again once final (rereadCredits) have what the refunds leave of it.
const REFUND_READ_BUDGET_MS = PAYMENT_CHAIN_SCAN_BUDGET_MS;

// When the divergence watcher last read /divergence here, in ms, for /health: it alerts on changes only, so this is how
// a check from outside tells a watcher that stopped from one with nothing to report (scripts/check-live.mjs). It goes
// by the watcher's User-Agent, which anyone can send, so it can make a stopped watcher look alive but never the reverse.
// In memory: a restart forgets it until the next poll.
let watcherSeenAt = null;

// Held credits a reorganization removed, for /health and so the watcher: counted when first asked and again after each
// epoch's re-read, since /health is public and unmetered and a count walks every payment held.
let removedHeld = null;
const removedCredits = () => removedHeld ?? (removedHeld = removedCount());

/**
 * Reads each scored-chain credit once more after its block is final, the oldest first (credit-reread.js,
 * docs/adr/0012-a-credit-a-reorganization-removed.md), until `deadline`: the time for reading refunds, which go first
 * because they are due by a set time. A credit the chain no longer holds gets removedAt, the time of the finalized block
 * it was read against, and evidence leaves it out from then on. One not reached, or that the reads did not settle,
 * still counts and is read first next epoch. Each read is paced as the scan's are: a backlog can be a receipt, a block
 * and a log read a credit.
 */
async function rereadCredits(agentInfos, deadline) {
  removedHeld = null;
  if (!payments.required(paymentCfg) || !paymentCfg.asset) return;
  const addresses = new Map();
  for (const info of agentInfos) if (!info.error && info.agentAddress) addresses.set(info.didHash, info.agentAddress);
  const provider = chain.getProvider();
  let lastRead = 0;
  const read = async (label, fn) => {
    const wait = lastRead + paymentScanCfg.paceMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRead = Date.now();
    return chain.readWithBackoff(label, fn);
  };
  let finalized;
  try {
    finalized = await read('re-read finalized block', () => provider.getBlock('finalized'));
  } catch (err) {
    console.warn(`[oracle] could not read the finalized block, so no credit is read again this epoch: ${err.message}`);
    return;
  }
  if (!finalized || !Number.isInteger(finalized.number) || !Number.isFinite(Number(finalized.timestamp))) {
    console.warn('[oracle] the finalized block is unavailable, so no credit is read again this epoch');
    return;
  }
  const items = creditReread.toReread(allPaymentEvents(), finalized.number, (did) => addresses.get(did) ?? null);
  if (!items.length) return;
  const removedAt = Number(finalized.timestamp) * 1000;
  const updates = new Map();
  let reached = 0;
  let unsure = 0;
  for (const { didHash, agent, e } of items) {
    if (Date.now() >= deadline) break;
    reached += 1;
    let verdict;
    try {
      verdict = await creditReread.reread(e, {
        agent,
        asset: paymentCfg.asset,
        getReceipt: (hash) => read('re-read receipt', () => provider.getTransactionReceipt(hash)),
        getBlock: (n) => read('re-read block', () => provider.getBlock(n)),
        getLogs: (filter) => read('re-read getLogs', () => provider.getLogs(filter)),
      });
    } catch (err) {
      verdict = { unsure: err.message };
    }
    if (verdict.unsure) {
      unsure += 1;
      console.warn(`[oracle]   ${didHash.slice(0, 10)}… credit ${e.txHash.slice(0, 10)}… not settled by reading it again: ${verdict.unsure}`);
      continue;
    }
    const update = { txHash: e.txHash, payer: e.payer, rereadBlock: finalized.number };
    if (verdict.removed) {
      Object.assign(update, { removedAt, removedWhy: verdict.removed });
      metrics.inc('creditsRemoved');
      console.error(
        `[oracle] REMOVED credit ${e.txHash} from ${e.payer} to ${didHash} (block ${e.blockNumber}): ${verdict.removed}. ` +
        `It stops counting from ${new Date(removedAt).toISOString()}, the time of finalized block ${finalized.number}.`,
      );
    }
    if (!updates.has(didHash)) updates.set(didHash, []);
    updates.get(didHash).push(update);
  }
  for (const [didHash, list] of updates) setRereads(didHash, list);
  removedHeld = null;
  const left = items.length - reached + unsure;
  if (left) {
    console.warn(`[oracle] ${left} credit(s) not read again this epoch (${unsure} unsettled); they count, and go first next epoch`);
    metrics.inc('creditsNotReread', left);
  }
  if (updates.size) persistState();
}

// Counterparty standing, for the web of trust: each payer's standing as of the snapshot, the start of the
// UTC day containing the score's time (reviewers.snapshotOf), read at the snapshot's block as the external
// factor's reviewers are. A standing read there cannot change, so it is kept until the snapshot moves, and
// a checker auditing a proposal made the same day reads exactly what its primary read. Each lookup is two
// or three chain reads. Standings used to be read at the latest block and cleared at every epoch, so every
// payer was read again every hour, and 20,000 one-time payers added most of an hour to every epoch.
const standingsBySnapshot = new Map(); // snapshot block => Map(lowercased payer => standing)
// Today's, and yesterday's for a checker auditing a proposal made just before midnight.
const STANDING_SNAPSHOTS_KEPT = 2;
// Reads in flight, by snapshot block and payer, so the epoch and every concurrent GET /score share one
// read per payer. Each caller used to read every payer missing when it started, so 30 requests for an
// agent with 300 payers made 4,650 reads in 45 s, against the 6.7 a second the epoch keeps to.
const standingReads = new Map();

function standingsAt(block) {
  let standings = standingsBySnapshot.get(block);
  if (!standings) {
    standings = new Map();
    standingsBySnapshot.set(block, standings);
    while (standingsBySnapshot.size > STANDING_SNAPSHOTS_KEPT) {
      standingsBySnapshot.delete(Math.min(...standingsBySnapshot.keys()));
    }
  }
  return standings;
}

async function standingsBlockFor(nowMs) {
  return chain.blockAtOrBefore(reviewers.snapshotOf(Math.floor(nowMs / 1000)));
}

function standingOf(block, key, address) {
  const standings = standingsAt(block);
  if (standings.has(key)) return Promise.resolve(standings.get(key));
  const id = `${block}|${key}`;
  let read = standingReads.get(id);
  if (!read) {
    read = chain.getAgentScore(address, block)
      .then((standing) => { standings.set(key, standing); return standing; })
      .finally(() => standingReads.delete(id));
    standingReads.set(id, read);
  }
  return read;
}

/** An agent's payers, each once: lowercased key => the address as recorded. */
function payersOf(events) {
  const unique = new Map();
  for (const e of events) {
    const key = String(e.payer || '').toLowerCase();
    if (!unique.has(key)) unique.set(key, e.payer);
  }
  return unique;
}

// A checker's memory of empty slots (decideCheckerAction): when it first found each agent's
// slot empty, in chain seconds, and which agents it is covering because it finalized their
// proposal itself once the primary was a grace late. In memory only. A restart forgets both,
// which delays failover by one grace and never brings it forward.
const emptySeenAt = new Map();
const coveringLate = new Set();
// What ends that memory. A slot found occupied, and an agent this checker did not look at in an epoch
// (slashed, unbonded, held, or skipped on an error): an agent nobody scored for a week and then bonded
// again is not a primary a week late, so the grace is counted afresh from the next look.
const checkerSlots = {
  occupied(didHash) { emptySeenAt.delete(didHash); coveringLate.delete(didHash); },
  forget(didHash) { emptySeenAt.delete(didHash); coveringLate.delete(didHash); },
  /** Forget every agent remembered whose slot was not read this epoch. */
  forgetAllBut(read) {
    for (const didHash of [...emptySeenAt.keys(), ...coveringLate]) if (!read.has(didHash)) this.forget(didHash);
  },
};

// How fast to ask for payers' standing, as measured on Arc's public RPC on 4 Nov 2026. ethers sends what
// is asked in one tick as one batch, the RPC refuses past 20 calls in a batch, and a payer with a
// standing takes two more reads. It also has a budget that runs out: at 600 ms between chunks it
// refused from about 350 payers on, and at this pace none of 2,000 was refused. All at once, the
// backoff could not catch up past about 80 payers, and the agent went unscored for having customers.
const PAYER_READ_CHUNK = 10;
const PAYER_READ_PACE_MS = 1_500;

async function payerScoresFor(didHash, events, nowMs) {
  if (!payments.required(paymentCfg)) return null;

  // Unique payers first: an address recurs across an agent's events, and this way it is
  // neither looked up nor awaited twice.
  const unique = payersOf(events);
  const block = await standingsBlockFor(nowMs);
  const standings = standingsAt(block);

  // Resolve the cache misses together, a chunk at a time, rather than one at a time.
  //
  // These reads are independent, and awaiting them in sequence cost a full round trip
  // each. ethers batches calls issued in the same tick into one JSON-RPC request, which
  // a for-loop with an await inside defeats completely. Measured against Arc testnet:
  // twelve calls take 1,491 ms sequentially and 118 ms concurrently.
  //
  // getAgentScore retries a throttled or dropped read, and still rejects when the node cannot be
  // reached, because a counterparty the node could not answer for is not one with no standing. What was
  // read is kept either way, so the next try asks only for what is missing. The rejection reaches the
  // agent's own handler, which skips the agent for this epoch, so the rest are not asked for: that
  // would only press a node that is already failing.
  //
  // The cache is checked as each chunk is made up, not once before the first, so a payer another caller
  // has read in the meantime is not read again; a read another caller has in flight is shared.
  const out = {};
  const all = [...unique];
  let first = true;
  for (let i = 0; i < all.length;) {
    const chunk = [];
    for (; i < all.length && chunk.length < PAYER_READ_CHUNK; i += 1) {
      const [key] = all[i];
      if (standings.has(key)) out[key] = standings.get(key);
      else chunk.push(all[i]);
    }
    if (!chunk.length) break;
    if (!first) await new Promise((r) => setTimeout(r, PAYER_READ_PACE_MS));
    first = false;
    const settled = await Promise.allSettled(chunk.map(([key, addr]) => standingOf(block, key, addr)));
    chunk.forEach(([key], j) => { if (settled[j].status === 'fulfilled') out[key] = settled[j].value; });
    const failed = settled.find((s) => s.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return out;
}

// GET /score reads payers' standings for itself only between epochs, at most a chunk a request, and all
// requests together no faster than the epoch reads (a bucket of two chunks, refilled at the epoch's
// pace). A request that finds more than a chunk unread reads one chunk and asks to be tried again, so
// each request moves the reads on and no burst of requests outruns the epoch. Requests used to read
// their whole list each, and could be timed, by /health's epochRunning, to land on the epoch, whose
// reads then failed and whose agents were skipped.
const PREVIEW_READ_BURST = 2 * PAYER_READ_CHUNK;
let previewReads = { tokens: PREVIEW_READ_BURST, at: 0 };

function takePreviewReads(n) {
  const now = Date.now();
  const refilled = previewReads.tokens + ((now - previewReads.at) * PAYER_READ_CHUNK) / PAYER_READ_PACE_MS;
  const tokens = Math.min(PREVIEW_READ_BURST, refilled);
  if (tokens < n) {
    previewReads = { tokens, at: now };
    return false;
  }
  previewReads = { tokens: tokens - n, at: now };
  return true;
}

async function previewStandingsReady(events, nowMs) {
  if (!payments.required(paymentCfg)) return { ready: true };
  const block = await standingsBlockFor(nowMs);
  const standings = standingsAt(block);
  const unread = [...payersOf(events)].filter(([key]) => !standings.has(key) && !standingReads.has(`${block}|${key}`));
  if (!unread.length) return { ready: true };
  if (epochRunning) return { ready: false, retryAfter: 60 };
  const chunk = unread.slice(0, PAYER_READ_CHUNK);
  if (!takePreviewReads(chunk.length)) return { ready: false, retryAfter: 2 };
  if (unread.length === chunk.length) return { ready: true }; // scoreAt reads them, as one chunk
  await Promise.allSettled(chunk.map(([key, addr]) => standingOf(block, key, addr)));
  return { ready: false, retryAfter: 2 };
}

// An agent's external factor, kept per snapshot. Read at one block with the same evidence it cannot
// change, so the epoch, the checker's audit and every GET /score can share one reading, and feedback
// posted later waits for the next snapshot as it always did. A registry on another chain is read at
// its latest block, so there it is kept for a few minutes. A failure is not kept: the next to ask
// tries again. Nor is a reading that left a reviewer's funding unread, which the next epoch may have read.
const EXTERNAL_SCORES_KEPT = 1024;
const EXTERNAL_LATEST_HELD_MS = 5 * 60_000;
const externalScores = new Map();

function externalScoreOnce(key, read) {
  if (!externalScores.has(key)) {
    if (externalScores.size >= EXTERNAL_SCORES_KEPT) externalScores.delete(externalScores.keys().next().value);
    const reading = read();
    externalScores.set(key, reading);
    reading.then((r) => { if (r.unread) externalScores.delete(key); }, () => externalScores.delete(key));
  }
  return externalScores.get(key);
}

/**
 * The external factor for one agent: the feedback on its linked ERC-8004 identity, counted
 * only from the reviewers reviewers.js accepts. 0 when nothing is linked or the feed is off.
 * Throws when the registry, the snapshot or a reviewer cannot be read, and the agent is
 * skipped this epoch. `nowMs` is the chain's clock, as for scoreAt, and
 * `events` the payment evidence to judge reviewers by: the checker passes the evidence as it
 * stood at the proposal it audits.
 *
 * Everything is read as of the snapshot, the start of the UTC day containing `nowMs`
 * (reviewers.snapshotOf): the registry and each reviewer's standing at the snapshot's block,
 * and only evidence settled by then. A checker auditing a proposal made the same day reads
 * exactly what its primary read. The feedback itself is read at that block only when the
 * ERC-8004 registry is on this chain; on another chain it is read at its latest block.
 *
 * Returns { score, agentId, unread }: the factor, the ERC-8004 agent it was read from (null when none),
 * and how many reviewers it left out because their funding is not read yet (funder-scan.js).
 */
async function externalScoreOf(didHash, { operator, agentAddress }, nowMs, events = evidenceAt(didHash, nowMs)) {
  if (!external.configured() || !hasLink(didHash)) return { score: 0, agentId: null };
  const snapshotSec = reviewers.snapshotOf(Math.floor(nowMs / 1000));
  const snapshotBlock = await chain.blockAtOrBefore(snapshotSec);
  const sameChain = externalOnThisChain();
  // The operator as of the snapshot as well, when the registry's blocks are this chain's. An agent
  // that changed operator since would otherwise have its 8004 agent's owner tested against one
  // wallet by the primary and another by a checker that audits after the change.
  const snapshotOperator = sameChain ? (await chain.getAgentInfo(didHash, snapshotBlock)).operator : operator;
  const linkedId = await linkedAgentId(didHash, snapshotOperator, sameChain ? snapshotBlock : undefined);
  if (linkedId === undefined) return { score: 0, agentId: null };
  // The scored chain's payments only. A reviewer's payment is traced back to its funder on this
  // chain, by block, and a payment chain's block number means nothing here.
  const evidence = events.filter((e) => e.chainId == null && e.ts <= snapshotSec * 1000);
  const key = [
    didHash, linkedId, snapshotOperator, snapshotSec,
    sameChain ? snapshotBlock : `latest ${Math.floor(Date.now() / EXTERNAL_LATEST_HELD_MS)}`,
    reviewers.evidenceDigest(evidence),
  ].join('|');
  const reading = await externalScoreOnce(key, async () => {
    let unread = 0;
    const score = await external.externalScoreFor(linkedId, snapshotOperator, async (rows) => {
      const result = await reviewers.scoreFeedback(
        rows,
        {
          agent: { operator: snapshotOperator, agentAddress },
          events: evidence,
          nowMs: snapshotSec * 1000,
        },
        {
          standingOf: (address) => chain.getReviewerStanding(address, snapshotBlock),
          funderOf: chain.firstFunder,
          paymentBlock: chain.paymentBlock,
          snapshotBlock,
          publicFunders: cfg.publicFunders.set,
        },
      );
      if (rows.length) console.log(`[oracle]   ${didHash.slice(0, 10)}… external: ${reviewers.describe(result)}`);
      unread = result.excluded['funder-unread'] ?? 0;
      return result.score;
    }, sameChain ? snapshotBlock : undefined, reviewers.payersByAmount(evidence));
    return { score, unread };
  });
  return { score: reading.score, agentId: linkedId, unread: reading.unread };
}

// ---- Links made on chain (link-claims.js) ------------------------------------

// The registry's chain as this epoch found it when it checked it, and undefined outside an epoch. Read
// once, so that a check failing halfway through the epoch, which any GET /health may start, cannot turn
// the links made on chain into no links for every agent after it and score those without the factor.
let epochFeedChainId;

// Whether the ERC-8004 registry is on the chain this oracle scores, so that its reads can be
// pinned to this chain's snapshot block.
function externalOnThisChain() {
  const feed = epochFeedChainId !== undefined ? epochFeedChainId : external.chainState().chainId;
  return verifiedChainId !== null && feed === verifiedChainId;
}

// Whether EXTERNAL_LINK_FROM_BLOCK asks for links made on chain to be read.
function linksOnChain() {
  return external.configured() && cfg.externalLinkFromBlock !== null;
}

// Whether they are read. Only when the registry is on this chain: there every read is pinned to a
// block both operators share, which is what makes them agree. Elsewhere POST /link is the only way.
function onChainLinks() {
  return linksOnChain() && externalOnThisChain();
}

// The scan and the test of a claim, shared with the ERC-8004 publisher (link-scan.js).
const linkScanner = createLinkScanner({
  chain, external,
  fromBlock: cfg.externalLinkFromBlock,
  chunkSize: cfg.logChunkSize,
  getState: getLinkScanState,
  setState: setLinkScanState,
  persist: persistState,
});

function hasLink(didHash) {
  return links.has(didHash) || (onChainLinks() && linkScanner.hasClaims(didHash));
}

/**
 * The ERC-8004 agent `didHash` is linked to, as of `blockTag` when given: the newest claim made on
 * chain that still holds (link-scan.js), or else the link made with POST /link, or undefined.
 * Throws when the node could not answer, and the agent is skipped this epoch.
 */
async function linkedAgentId(didHash, operator, blockTag) {
  if (onChainLinks()) {
    const claimed = await linkScanner.claimedAgentAt(didHash, operator, blockTag);
    if (claimed !== undefined) return claimed;
  }
  return links.get(didHash);
}

/**
 * Reads the links made on chain since the last scan (link-scan.js). A claim counts only once its agent had bonded by
 * the claim's block, as its evidence does (ADR 0013): a log naming any other didHash costs no read, and this scan reads
 * no further than the registry scan did, so a bond it has read decides alike on every operator. What a scan that falls
 * behind costs is decided in the epoch (uncheckedLinkAgents).
 */
async function runLinkScan() {
  const found = await linkScanner.scan({
    known: chain.bondedBy,
    upTo: chain.getScanState()?.lastScannedBlock ?? Infinity,
  });
  if (found) console.log(`[oracle] ERC-8004 link scan: ${found} link(s) made on chain`);
}

// The didHashes named by link logs the scan has not checked yet, up to `block` (link-scan.js).
function uncheckedLinkAgents(block) {
  return linkScanner.uncheckedAgents(block);
}

/**
 * One agent's score at `nowMs` (the chain's clock, in milliseconds): the single assembly
 * shared by the epoch, the checker's re-score at a proposal's own time, and GET /score.
 * It was written out three times, and the point of each copy was to match the others,
 * so the number served is the number proposed. Returns the measured factors too, which
 * callers report. `events`, when given, is the evidence to score instead of all this
 * operator holds: the checker passes the evidence as it stood at a proposal.
 */
async function scoreAt(didHash, { registeredAt, att, flagWeight, externalScore }, nowMs, events) {
  // The evidence this score reads, once: the payers looked up are the ones it scores. By default
  // what counted by the cut-off for a score made now (payment-chains.cutFor), as the epoch uses.
  const held = events ?? evidenceAt(didHash, paymentChains.cutFor(nowMs, paymentChainsCfg));
  const measured = measuredFactorsFor(didHash, nowMs, await payerScoresFor(didHash, held, nowMs), held);
  const scores = computeScore({
    registeredAt,
    attestations: measured.measuredAttestations ?? att,
    flags: flagWeight,
    externalScore,
    measuredFeeScore: measured.measuredFeeScore,
    activity: measured.activity,
    propagation: measured.propagation,
    now: nowMs,
  });
  return { measured, scores };
}

// ---- Epoch -----------------------------------------------------------------

// Guards against overlapping epochs from the setInterval tick and the manual
// /epoch endpoint firing at the same time, which would submit tx's with colliding
// nonces from the shared oracle wallet.
let epochRunning = false;

// The chain the RPC was last verified on, once both checks pass. What the code relies on.
let verifiedChainId = null;
// The chain the RPC was last seen on, verified or not, which is what /health reports: after a failover
// to another chain every epoch aborts, and the last verified chain said all was well.
let seenChainId = null;
let warnedNoExpectedChain = false;

/**
 * The chain the RPC is on, checked against EXPECTED_CHAIN_ID and against the chain the saved
 * state belongs to. Throws chain.ChainMismatchError when either disagrees.
 *
 * Nothing said which chain an RPC was serving. A testnet URL beside mainnet addresses fails
 * on the first call, but a node that serves the wrong chain, or a failover that lands on
 * one, would have been signed against, and state copied from one chain onto another would
 * have scored mainnet agents with testnet payments. Asked before every epoch and at startup;
 * the answer comes from the node each time, because ethers remembers its first.
 */
async function ensureChain() {
  let actual;
  try {
    actual = await chain.assertChainId(cfg.expectedChainId);
  } catch (err) {
    if (err instanceof chain.ChainMismatchError) seenChainId = err.actual;
    throw err;
  }
  seenChainId = actual;
  const stored = getStateChainId();
  if (stored != null && stored !== actual) throw new chain.ChainMismatchError(stored, actual, 'state');
  if (stored == null) {
    // First run on this state file: it now belongs to this chain.
    setStateChainId(actual);
    persistState();
  }
  if (cfg.expectedChainId == null && !warnedNoExpectedChain) {
    warnedNoExpectedChain = true;
    console.warn(
      `[oracle] WARNING: EXPECTED_CHAIN_ID is not set, so this oracle will sign for whatever chain RPC_URL ` +
      `serves (chain ${actual} now). Set EXPECTED_CHAIN_ID=${actual}.`,
    );
  }
  verifiedChainId = actual;
  return actual;
}

async function runEpoch() {
  if (epochRunning) {
    console.log('[oracle] epoch already running, skipping this trigger');
    return;
  }
  epochRunning = true;

  try {
    await runEpochInner();
  } catch (err) {
    // runEpochInner reads chain config (challenge window, chain clock, epoch fee)
    // outside any per-agent guard. A transient RPC failure there used to escape as
    // an unhandled rejection and kill the process; the container then restarted and
    // immediately re-ran the epoch, which is how an agent could be charged twice.
    // An epoch that cannot start is skipped until the next tick instead.
    console.error('[oracle] epoch aborted:', err.message);
    metrics.inc('epochsFailed');
  } finally {
    epochRunning = false;
    epochFeedChainId = undefined;
  }
}

/**
 * Find payments by scanning the chain, rather than waiting to be told about them.
 *
 * ADR 0003. Verification was always chain-based; only the notification was not, and with
 * two operators that difference produced a 29-point divergence where nobody misbehaved:
 * the evidence simply never arrived at one of them, because arrival was per-operator and
 * by HTTP.
 *
 * Credited with no outcome. Money moving is on chain; whether the work was good is not.
 *
 * Returns a summary rather than throwing. A failed payment scan must not lose the epoch:
 * scoring from the payments already known is strictly better than not scoring, and the
 * checkpoint is only advanced on success so the range is simply retried next time.
 */
/**
 * Prove the scan's own query still finds something it is known to find.
 *
 * Re-runs the same filter shape against one settlement already in this operator's
 * state: one recipient, one block, one expected transaction. Passing means an empty
 * scan really was an empty range. Failing means the query is broken, so the range is
 * unverified, which is a different thing and must not be reported as quiet.
 *
 * Returns 'unavailable' when there is no prior payment to point at, rather than
 * 'passed'. A check that reports success when it did not run is the failure it exists
 * to prevent.
 */
async function runScanCanary(byAddress, provider) {
  const byDidAddress = new Map();
  for (const a of byAddress.values()) byDidAddress.set(a.didHash, a.agentAddress);

  // This chain's payments only. A payment chain's newest settlement is not on this chain, and
  // looking for it here would fail the canary and hold the checkpoint for good.
  // Also after a payment chain is dropped from the config while its payments are still held.
  const known = eventsOnChain(null);
  const canary = paymentScan.pickCanary(known, (did) => byDidAddress.get(did) ?? null);
  if (!canary) return 'unavailable';

  try {
    // The event's own block when it has one, which is every settlement credited since
    // this was stored. Otherwise the receipt, which is how this used to work and still
    // has to, for events written before then.
    //
    // That fallback is the part that fails in practice: both live endpoints prune the
    // transaction index, around 6 days on Circle's and 13 on QuickNode's, so a receipt
    // lookup for anything older returns null and the canary could prove nothing. One
    // extra call, on a path that only runs when a scan found nothing.
    let blockNumber = canary.blockNumber;
    if (!Number.isInteger(blockNumber)) {
      const receipt = await chain.readWithBackoff(
        'canary receipt', () => provider.getTransactionReceipt(canary.txHash),
      );
      if (!receipt || !Number.isInteger(receipt.blockNumber)) {
        return 'unavailable'; // cannot locate the settlement, so this proves nothing
      }
      blockNumber = receipt.blockNumber;
    }
    const logs = await chain.readWithBackoff(
      'canary getLogs',
      () => provider.getLogs(
        paymentScan.canaryFilter(paymentCfg.asset, canary.recipient, blockNumber),
      ),
    );
    return paymentScan.canaryVerdict(logs, canary.txHash);
  } catch (err) {
    // An RPC failure is not evidence that the filter is broken.
    console.warn(`[oracle] payment scan canary could not run: ${err.message}`);
    return 'unavailable';
  }
}

// Half of the 20 calls Arc's public RPC answers in one batch (measured 4 Nov 2026), as for payers' standing.
const SCAN_BLOCKS_PER_BATCH = 10;

async function runPaymentScan(agents) {
  if (!paymentScanCfg.enabled) return null;
  if (!paymentCfg.asset) {
    console.warn('[oracle] payment scan enabled but PAYMENT_ASSET is unset; skipping');
    return null;
  }

  const provider = chain.getProvider();
  const head = await provider.getBlockNumber();
  // No further than the registry scan has read, as the link scan (runLinkScan). Transfers are asked for only to
  // the agents it holds, so past it a payment to an agent that bonded since would be passed over for good.
  const reach = chain.getScanState()?.lastScannedBlock;
  // Nor past the finalized block, as the attested path (ADR 0012). On Arc it is ahead of the safe head anyway.
  const finalized = await chain.readWithBackoff('payment-scan finalized block', () => provider.getBlock('finalized'));
  if (!finalized || !Number.isInteger(finalized.number)) throw new Error('the finalized block is unavailable');
  const to = Math.min(
    paymentScan.safeHead(head, paymentScanCfg.confirmations), finalized.number, Number.isInteger(reach) ? reach : Infinity,
  );
  const checkpoint = getPaymentScanState();
  const from = checkpoint && Number.isInteger(checkpoint.lastBlock)
    ? checkpoint.lastBlock + 1
    : paymentScanCfg.fromBlock;

  if (from > to) {
    // Nothing new, but a reach recorded before its time was kept still needs one (scoredReachMs).
    if (paymentChains.active(paymentChainsCfg) && checkpoint && !Number.isFinite(checkpoint.lastBlockTs)) {
      const block = await chain.readWithBackoff('payment-scan getBlock', () => provider.getBlock(checkpoint.lastBlock));
      if (block) setPaymentScanState({ ...checkpoint, lastBlockTs: Number(block.timestamp) });
    }
    return { from, to, credited: 0, skipped: 0, upToDate: true };
  }

  const byAddress = new Map();
  const byDid = new Map();
  for (const a of agents) {
    if (a.agentAddress) byAddress.set(a.agentAddress.toLowerCase(), a);
    byDid.set(a.didHash, a);
  }

  // Backoff belongs to chain.js, which already owns retry policy for this RPC.
  const readLogs = (filter) =>
    chain.readWithBackoff('payment-scan getLogs', () => provider.getLogs(filter));

  const logs = await paymentScan.scanRange(
    // paceMs is how fast this scan may ask, which is a different thing from how it
    // reacts to being refused. Backoff is in readLogs above; this stops provoking the
    // refusal in the first place, and only applies between calls, so a steady one-chunk
    // epoch pays nothing for it.
    {
      readLogs, asset: paymentCfg.asset, paceMs: paymentScanCfg.paceMs,
      onSkip: ({ block, recipient }) => console.error(
        `[oracle] payment scan: block ${block} holds more transfers to ${recipient} than one answer takes; ` +
        'passed over, so that agent gets no credit from that block',
      ),
    },
    [...byAddress.values()].map((a) => a.agentAddress),
    from, to, paymentScanCfg.chunkSize,
  );

  const { credits, skipped } = paymentScan.planCredits(logs.map((log) => paymentScan.decodeTransfer(log, paymentCfg.asset)), {
    didHashOf: (address) => byAddress.get(address.toLowerCase())?.didHash ?? null,
    operatorOf: (didHash, block) => paymentScan.operatorAt(byDid.get(didHash), block),
    // Ask the store, so the scan's pre-check and creditPayment cannot drift apart.
    isUsed: (txHash, didHash, payer) => isCredited(txHash, didHash, payer),
    minAmount: paymentCfg.minAmount,
    // Every agent here is held from its first bond, so a payment from before the agent is held is before its bond.
    bondedBlockOf: (didHash) => byDid.get(didHash)?.bondedBlock ?? null,
  });

  // The settlement time is the block's, not now. Crediting a back-scanned payment with
  // the current clock would make an old settlement look fresh and defeat the decay that
  // every volume figure depends on.
  //
  // Asked SCAN_BLOCKS_PER_BATCH blocks at a time, which ethers sends as one batch, paced as the log reads
  // are. They went one round trip at a time with no pace, which ran through Arc's bucket of about 60
  // requests and then crawled on backoff, so payments in enough blocks could keep the scan behind, and a
  // scan far enough behind holds every agent.
  const times = new Map();
  const blocks = [...new Set(credits.map((c) => c.blockNumber))];
  for (let i = 0; i < blocks.length; i += SCAN_BLOCKS_PER_BATCH) {
    if (i > 0) await new Promise((r) => setTimeout(r, paymentScanCfg.paceMs));
    await Promise.all(blocks.slice(i, i + SCAN_BLOCKS_PER_BATCH).map(async (n) => {
      const block = await chain.readWithBackoff('payment-scan getBlock', () => provider.getBlock(n));
      if (block) times.set(n, Number(block.timestamp) * 1000);
    }));
  }

  let credited = 0;
  let refused = 0;
  const unresolved = [];
  const toCredit = [];
  for (const c of credits) {
    const ts = times.get(c.blockNumber);
    if (ts === undefined) {
      // No block timestamp means no decay basis, so it cannot be credited yet. The
      // checkpoint below stops short of it so it is retried rather than skipped.
      unresolved.push(c);
      continue;
    }
    // Older than pruning keeps, or than the caps keep for this agent, so the store refuses it (creditPayment), and
    // that is no disagreement.
    if (tooOldToCredit(ts, undefined, c.didHash)) continue;
    toCredit.push(c);
  }
  // In one call, so that a full ledger is copied once a scan rather than once a payment (creditPayments).
  const results = creditPayments(toCredit.map((c) => ({
    didHash: c.didHash, txHash: c.txHash, amount: c.amount, payer: c.payer, ts: times.get(c.blockNumber), blockNumber: c.blockNumber,
  })));
  for (const [i, c] of toCredit.entries()) {
    if (results[i]) {
      credited += 1;
    } else {
      // planCredits already asked isCredited about this exact pair, so a refusal here
      // means the scan's pre-check and the store disagree. That should be impossible.
      //
      // Counted and said out loud because the silent version of this hid a real bug: the
      // dedupe key was the transaction hash alone, so a batch payment crediting two
      // agents dropped the second, and this branch discarded the only evidence of it
      // while the checkpoint moved past the block. A refused credit is either that class
      // of disagreement or a legacy bare-hash entry, and both are worth seeing.
      refused += 1;
      console.warn(
        `[oracle] payment scan: ${c.txHash} for ${c.didHash} passed planCredits and was ` +
        'then refused by the store. Pre-check and store disagree, or a pre-migration ' +
        'entry blocks it.',
      );
    }
  }
  if (refused) metrics.inc('paymentScanRefused', refused);

  // An empty scan is only meaningful once the query is known to work. Run when nothing
  // was credited, which is the only time the distinction between "nobody was paid" and
  // "the filter is broken" decides anything.
  let canary = 'not_run';
  if (credited === 0) {
    canary = await runScanCanary(byAddress, provider);
    if (canary === 'failed') {
      metrics.inc('paymentScanCanaryFailures');
      console.error(
        '[oracle] payment scan canary FAILED: a known settlement was not found by the ' +
        'same filter the scan uses. Treat this range as unverified, not as quiet; the checkpoint ' +
        `stays at ${from - 1} and the range is scanned again next epoch.`,
      );
    }
  }

  // Never past a block still unresolved, and not at all after a failed canary. The scan only moves
  // forward, so advancing over either would lose a payment for good.
  const nextCheckpoint = paymentScan.checkpointAfter(unresolved, from, to, canary);
  if (nextCheckpoint !== null) {
    // With a payment chain on, also the block's time: a score's evidence is cut no later than this
    // scan has reached (evidenceCutFor). Unrecorded otherwise, so the state is as it always was.
    let lastBlockTs;
    if (paymentChains.active(paymentChainsCfg)) {
      const block = await chain.readWithBackoff('payment-scan getBlock', () => provider.getBlock(nextCheckpoint));
      if (block) lastBlockTs = Number(block.timestamp);
    }
    setPaymentScanState({ lastBlock: nextCheckpoint, at: Date.now(), ...(lastBlockTs !== undefined ? { lastBlockTs } : {}) });
  }
  metrics.inc('paymentScans');
  if (credited) metrics.inc('paymentsPulled', credited);

  const bySkipReason = {};
  for (const sk of skipped) bySkipReason[sk.reason] = (bySkipReason[sk.reason] || 0) + 1;
  console.log(
    `[oracle] payment scan ${from}-${to}: ${credited} credited, ${skipped.length} skipped` +
    (canary === 'not_run' ? '' : `, canary ${canary}`) +
    (skipped.length ? ` (${JSON.stringify(bySkipReason)})` : ''),
  );

  return { from, to, credited, skipped: skipped.length, unresolved: unresolved.length, checkpoint: nextCheckpoint, canary, reasons: bySkipReason };
}

/**
 * Scan these payment chains (ADR 0009), one after another. A chain that fails is logged and left at
 * its checkpoint; whether the epoch may still score is decided once the chain's clock is known
 * (paymentChains.behind, in runEpochInner).
 */
async function runPaymentChainScans(agents, chains) {
  // When each agent registered, in ms, read once a run (scanChain's before_registration).
  const registered = new Map();
  // And when it first bonded, its bond block's time (scanChain's before_bond, ADR 0013). An agent with no bond the
  // registry scan has seen is never handed to a scan, and would count nothing if it were.
  const bondBlocks = new Map(agents.map((a) => [a.didHash, a.bondedBlock]));
  const bonded = new Map();
  // The time of the last block the registry scan has read, read once a run: no scan reads a block from then on
  // (scanChain's reachMs). Null before the registry scan has read anything.
  let reachMs;
  for (const pc of chains) {
    const key = paymentChains.stateKey(pc);
    const startedAt = Date.now();
    // Steps of at most MAX_BLOCKS and MAX_READS, each saved as it completes, until the scan reaches the
    // finalized block or the time budget is spent. One step an epoch could not keep up with a chain that makes
    // more blocks an epoch than a step covers, and a failure costs only the step it happens in.
    try {
      if (reachMs === undefined) {
        const reach = chain.getScanState()?.lastScannedBlock;
        const block = Number.isInteger(reach)
          ? await chain.readWithBackoff('registry reach getBlock', () => chain.getProvider().getBlock(reach)) : null;
        if (Number.isInteger(reach) && !block) throw new Error(`the scored chain did not return block ${reach}`);
        reachMs = block ? Number(block.timestamp) * 1000 : null;
      }
      for (;;) {
        const summary = await paymentChains.scanChain(pc, {
          provider: paymentChainProviders.get(pc.chainId),
          scoredProvider: chain.getProvider(),
          agents,
          state: getPaymentChainScanState(key),
          isCredited: (txHash, didHash, payer) => isCredited(txHash, didHash, payer, pc.chainId),
          creditAll: (list) => creditPayments(list.map(({ credit: c, ts }) => ({
            didHash: c.didHash, txHash: c.txHash, amount: c.amount, payer: c.payer, ts, blockNumber: c.blockNumber, chainId: pc.chainId,
          }))),
          knownOnChain: eventsOnChain(pc.chainId),
          registeredAtMs: async (didHash) => {
            if (!registered.has(didHash)) registered.set(didHash, Number((await chain.getAgentInfo(didHash)).registeredAt) * 1000);
            return registered.get(didHash);
          },
          bondedAtMs: async (didHash) => {
            if (!bonded.has(didHash)) {
              const block = bondBlocks.get(didHash);
              bonded.set(didHash, Number.isInteger(block) ? await chain.blockMs(block) : Infinity);
            }
            return bonded.get(didHash);
          },
          // Every error leaves here without the URL, which carries the provider's key (paymentChains.rpcError).
          read: (label, fn) => chain.readWithBackoff(label, () => paymentChains.withDeadline(fn)).catch((err) => { throw paymentChains.rpcError(err, pc.rpcUrl); }),
          reachMs,
        });
        if (summary.state) setPaymentChainScanState(key, summary.state);
        metrics.inc('paymentChainScans');
        if (pc.mode === 'on' && summary.credited) metrics.inc('paymentsPulled', summary.credited);
        if (summary.refused) metrics.inc('paymentScanRefused', summary.refused);
        // In shadow mode `credited` is what would have been.
        const counted = pc.mode === 'on' ? 'credited' : 'would credit';
        lastPaymentChainScans.set(pc.chainId, {
          at: new Date().toISOString(),
          from: summary.from,
          to: summary.to,
          [pc.mode === 'on' ? 'credited' : 'wouldCredit']: summary.credited,
          skipped: summary.skipped,
          reasons: summary.reasons,
          canary: summary.canary ?? null,
          ...(summary.readLimited ? { readLimited: true } : {}),
        });
        if (!summary.upToDate) {
          console.log(
            `[oracle] payment chain ${pc.chainId} (${pc.mode}) ${summary.from}-${summary.to}: ` +
            `${summary.credited} ${counted}, ${summary.skipped} skipped` +
            (summary.canary && summary.canary !== 'not_run' ? `, canary ${summary.canary}` : '') +
            (summary.skipped ? ` (${JSON.stringify(summary.reasons)})` : '') +
            (summary.readLimited ? ', stopped at MAX_READS' : ''),
          );
        }
        if (summary.upToDate || summary.caughtUp || !summary.state) break;
        if (Date.now() - startedAt > PAYMENT_CHAIN_SCAN_BUDGET_MS) {
          console.warn(`[oracle] payment chain ${pc.chainId}: still catching up at block ${summary.to}; continuing next epoch`);
          break;
        }
      }
    } catch (err) {
      metrics.inc('paymentChainScanErrors');
      console.error(`[oracle] payment chain ${pc.chainId} scan failed: ${paymentChains.rpcError(err, pc.rpcUrl).message}`);
    }
  }
}

/**
 * Scan the chains in shadow beside the epoch, not in it. They only report, so neither a hung endpoint
 * nor a flood of payments to an agent may hold up a score. One run at a time: an epoch that finds the
 * last run still going leaves it to finish.
 */
function startShadowScans(agents) {
  if (!paymentChainsInShadow.length || shadowScansRunning) return;
  shadowScansRunning = true;
  runPaymentChainScans(agents, paymentChainsInShadow)
    .catch(() => console.error('[oracle] payment chain shadow scans stopped unexpectedly'))
    .finally(() => { shadowScansRunning = false; });
}

/** How far the scored chain's payment scan has reached, as its last block's time in ms, or 0 when unknown. */
function scoredReachMs() {
  const ts = (getPaymentScanState() || {}).lastBlockTs;
  return Number.isFinite(ts) ? ts * 1000 : 0;
}

/** Whether a cut-off is missing, or too old for a proposal to land within the half hour a checker searches. */
function cutTooOld(nowMs, cutMs) {
  return cutMs === null || nowMs - cutMs > paymentChains.AUDIT_WINDOW_MS - proposeMarginMs;
}

/**
 * What a failed write was, one of: 'slot_taken' (a proposal landed first), 'throttled' (by the provider),
 * 'fee_cap' (this oracle would not sign it), 'unconfirmed' (sent and not seen mined), 'stranded' (the
 * pending proposal's proposer lost its authority), 'other'. Asked before the slot is read again: a write
 * that was throttled, unsigned or unconfirmed leaves the slot as it was, and the re-read took that for a
 * refusal, so one failure was counted twice.
 */
function classifyWrite(err) {
  if (chain.isSlotTaken(err)) return 'slot_taken';
  if (chain.isRateLimited(err)) return 'throttled';
  if (chain.isFeeCap(err)) return 'fee_cap';
  if (chain.isTxUnconfirmed(err)) return 'unconfirmed';
  if (chain.isProposerNotAuthorized(err)) return 'stranded';
  return 'other';
}

/**
 * The cut-off for the agent about to be scored, with a payment chain on (ADR 0009), and the clock it
 * was read at: a whole minute before the chain's clock, brought down to where every scan of this
 * operator has reached, so that the evidence holds everything that counted by it and nothing an
 * operator scanned later could add. A scan that has fallen behind the cut-off this agent wants is run
 * again first, so a long epoch neither cuts its last agents short nor leaves them stale; only once per
 * cut-off, so a scan that cannot move costs one pass a minute and not one per agent. Null when the
 * cut-off would be too old to use (cutTooOld).
 */
async function evidenceCutFor() {
  const nowMs = (await chain.getLatestBlockTimestamp()) * 1000;
  const wantMs = paymentChains.cutFor(nowMs, paymentChainsCfg);
  const scoredStale = scoredReachMs() <= wantMs;
  const chainsStale = paymentChains.behind(paymentChainsCfg, getPaymentChainScanState, wantMs).length > 0;
  if ((scoredStale || chainsStale) && wantMs !== lastRescanForMs) {
    lastRescanForMs = wantMs;
    // The registry is read again first. A scan moves its cursor past every block in its range, so with
    // the list this epoch started from, a payment to an agent that bonded since would be lost for good.
    let agents = null;
    try {
      agents = await chain.getRegisteredAgents();
    } catch (err) {
      console.error(`[oracle] could not read the registry again, so the scans stay where they are: ${err.message}`);
    }
    if (agents && scoredStale) {
      try {
        await runPaymentScan(agents);
      } catch (err) {
        metrics.inc('paymentScanErrors');
        console.error('[oracle] payment scan failed:', err.message);
      }
    }
    if (agents && chainsStale) await runPaymentChainScans(agents, paymentChainsOn);
  }
  const cutMs = paymentChains.coveredCut(wantMs, scoredReachMs(), paymentChainsCfg, getPaymentChainScanState);
  return { nowMs, cutMs: cutTooOld(nowMs, cutMs) ? null : cutMs };
}

async function runEpochInner() {
  const start = Date.now();
  // This epoch's own, so one that stops early does not leave the last one's showing.
  lastEpochHold = null;
  console.log(`[oracle] epoch start — ${new Date().toISOString()}`);
  metrics.inc('epochsStarted');

  // Before anything is read for scoring or signed. A mismatch throws, and runEpoch logs the
  // epoch as aborted and tries again at the next tick.
  await ensureChain();

  // Epochs run one at a time, so a pending transaction from this wallet at this point is
  // left over from an earlier one, and everything sent now queues behind it. Informational:
  // chain.settle already replaces a transaction that does not land.
  let stuck = 0;
  try {
    stuck = await chain.getNonceGap();
    if (stuck > 0) {
      console.warn(
        `[oracle] WARNING: ${stuck} transaction(s) from this wallet are still pending from before this epoch. ` +
        'Anything sent now queues behind them.',
      );
    }
  } catch { /* a missing warning is not worth an epoch */ }

  // The chain's clock against this host's, before anything is credited or scored from it.
  // Payments are stored with the block time the RPC reports and every score is dated by it,
  // so a node serving a stale or false head would date all of it wrongly, unseen, and the
  // payment record is permanent.
  const skewReason = clockSkewError(await chain.getLatestBlockTimestamp(), Date.now(), cfg.maxClockSkewMs);
  if (skewReason) throw new Error(skewReason);

  // Before scoring, and before the registry read so that failing does not stop it too: this epoch
  // scores every payer-signed outcome another operator holds, not only the ones posted here
  // (ADR 0006, section 6). Failure is logged and swallowed, as the payment scan's is.
  if (payerOutcomeCfg.peers.length) {
    try {
      await importPayerOutcomes();
    } catch (err) {
      metrics.inc('payerOutcomeImportErrors');
      console.error('[oracle] payer outcome import failed:', err.message);
    }
  }

  let agents;
  try {
    agents = await chain.getRegisteredAgents();
  } catch (err) {
    // Keep whatever the scan managed before it failed. Chunks are checkpointed, so
    // an aborted backfill resumes rather than starting over, and a long catch-up on
    // a rate-limited node finishes across several epochs instead of never.
    setScanState(chain.getScanState());
    persistState();
    console.error('[oracle] could not fetch registered agents:', err.message);
    metrics.inc('epochsFailed');
    return;
  }

  // Only the agents that have bonded are held, read or scanned for: an agent's evidence starts at its first bond
  // (ADR 0013), and a registration costs only gas.
  console.log(`[oracle] ${agents.length} bonded agent(s)`);

  // Each payment chain that is on first (ADR 0009), however long that takes, so that the scored chain's
  // scan stays the last thing read before scoring, as it is with none. runPaymentChainScans logs its own
  // failures.
  if (paymentChainsOn.length) await runPaymentChainScans(agents, paymentChainsOn);

  // Before scoring, so this epoch scores what the chain shows rather than what happened
  // to be posted to this operator. Failure is logged and swallowed: scoring from the
  // payments already known beats not scoring at all.
  try {
    await runPaymentScan(agents);
  } catch (err) {
    metrics.inc('paymentScanErrors');
    console.error('[oracle] payment scan failed:', err.message);
  }
  startShadowScans(agents);
  // Likewise the links made on chain since the last scan. A failure is logged here; what it
  // costs is decided once the chain's clock is known, below.
  if (linksOnChain()) {
    if (external.chainState().chainId === null) await external.refreshChainId();
    if (onChainLinks()) {
      try {
        await runLinkScan();
      } catch (err) {
        console.error('[oracle] ERC-8004 link scan failed:', err.message);
      }
    } else if (external.chainState().chainId !== null) {
      console.error('[oracle] EXTERNAL_LINK_FROM_BLOCK is set, but the ERC-8004 registry is on another chain; links made on chain are read only from a registry on this one');
    }
  }
  // Who funded the reviewers that scoring asked about and found unread (funder-scan.js), from block 0, a
  // budget at a time. Before scoring, as the scans are, so what is read here counts this epoch. Saved
  // when anything was read; a reviewer not read yet does not count, and its agent waits (below).
  {
    const read = await chain.readFunders({
      maxReads: FUNDER_READS_PER_EPOCH,
      paceMs: Math.max(paymentScanCfg.paceMs, FUNDER_READ_PACE_MS),
      deadline: Date.now() + FUNDER_READ_BUDGET_MS,
    });
    if (read.reads) {
      persistState();
      console.log(`[oracle] reviewer funding: ${read.reads} read(s), ${read.left} wallet(s) still to read`);
    }
    if (read.error) console.error(`[oracle] reviewer funding read failed: ${read.error.message}`);
  }
  let proposed = 0;
  // Agents this epoch computed a score for, proposed or not (the activeAgents gauge).
  let scored = 0;
  // Agents whose empty-slot memory a checker consulted this epoch (checkerSlots). The rest are forgotten.
  const slotsJudged = new Set();
  // Set when a transaction from this wallet was sent and not seen mined, this epoch or before it, with a
  // payment chain on: everything sent after it queues behind it, so a proposal could land after the half
  // hour a checker searches.
  let proposalsStopped = stuck > 0;
  // A finalize the provider throttled, that this oracle would not sign, or that was sent and not seen
  // mined: said and counted once, as the propose path counts the same three. False for any other failure.
  const countedFinalizeFailure = (failure, didHash, err) => {
    if (failure === 'throttled') {
      console.warn(`[oracle]   ${didHash.slice(0, 10)}… RPC throttled the finalize; retrying next epoch`);
      metrics.inc('finalizeThrottled');
    } else if (failure === 'fee_cap' || failure === 'unconfirmed') {
      console.error(`[oracle]   ${didHash.slice(0, 10)}… ${err.message}`);
      metrics.inc(failure === 'fee_cap' ? 'txCapped' : 'txUnconfirmed');
      if (failure === 'unconfirmed') proposalsStopped = true;
    } else {
      return false;
    }
    return true;
  };
  // Agents left unscored because this operator's scans fell behind while the epoch ran, and because of a payer's
  // negative (HOLD).
  let agentsHeld = 0;
  let agentsHeldByNegative = 0;
  // Proposals sent this epoch against MAX_WRITES_PER_EPOCH, and the agents left for the next one once it was spent.
  // A finalize is not counted: each makes live a proposal some epoch already counted.
  let proposalsSent = 0;
  let agentsHeldByBudget = 0;
  // Agents whose score is the one on chain, written recently enough that nothing is due (writeDueAt).
  let unchanged = 0;
  let finalized = 0;
  let diverged = 0;

  const challengeWindow = await chain.getChallengeWindow();
  lastChallengeWindow = challengeWindow;
  // A proposal is only auditable while it sits in pendingScores. A checker whose epoch
  // is not comfortably shorter than that window simply misses proposals, and an empty
  // /divergence would then read as "checked, found nothing" rather than "did not look".
  if (cfg.checkerMode && cfg.epochMs >= (challengeWindow * 1000) / 2) {
    console.warn(
      `[oracle] WARNING: checker epoch is ${cfg.epochMs / 3_600_000}h against a ` +
      `${challengeWindow / 3600}h challenge window. Proposals will expire unseen. ` +
      'Set EPOCH_HOURS below half the challenge window.',
    );
  }
  // Use the chain's clock for window math, not the local one — the contract
  // compares against block.timestamp. Fetched once per epoch; going slightly
  // stale during a long epoch only errs toward 'skip', never toward a
  // premature finalize that would revert.
  const chainNow = await chain.getLatestBlockTimestamp();

  // A payment chain's evidence counts once it is older than the chain's delay (evidenceAt). A scan
  // that has not reached that far may be missing a payment the other operator holds, so this
  // operator neither proposes nor finalizes until it has (ADR 0009, decision 3). Saved first, so the
  // scans' progress survives a restart while it waits.
  // The scored chain's scan the same way. Far enough behind, every agent's cut-off would be too old to use,
  // and an epoch that skipped them all one by one would pass for one that ran.
  const chainNowMs = chainNow * 1000;
  const wantCutMs = paymentChains.cutFor(chainNowMs, paymentChainsCfg);
  const heldBy = paymentChains.behind(paymentChainsCfg, getPaymentChainScanState, wantCutMs);
  const scoredHeld = paymentChains.active(paymentChainsCfg) && !heldBy.length
    && cutTooOld(chainNowMs, paymentChains.coveredCut(wantCutMs, scoredReachMs(), paymentChainsCfg, getPaymentChainScanState));
  if (heldBy.length || scoredHeld) {
    for (const h of heldBy) {
      const reached = h.reachedMs === null ? 'no block yet' : new Date(h.reachedMs).toISOString();
      console.error(
        `[oracle] payment chain ${h.chainId}: the scan has reached ${reached} and this epoch needs ` +
        `${new Date(h.neededMs).toISOString()}; scoring nothing this epoch`,
      );
    }
    if (scoredHeld) {
      const reach = scoredReachMs();
      console.error(
        `[oracle] the scored chain's payment scan has reached ${reach ? new Date(reach).toISOString() : 'no block yet'}, ` +
        'too far behind for a proposal to land in time; scoring nothing this epoch',
      );
    }
    lastEpochHold = {
      at: new Date().toISOString(),
      chains: [...heldBy.map((h) => h.chainId), ...(scoredHeld ? [Number(cfg.expectedChainId)] : [])],
      reasons: [HOLD.SCAN_BEHIND],
    };
    metrics.inc('epochsHeldByPaymentChain');
    metrics.inc('epochsFailed');
    persistState();
    return;
  }

  // A link made on chain applies from the first snapshot after it, so two operators agree about
  // it once both have scanned past that snapshot. One that has not may be missing a link the
  // other holds, and would score that agent differently: it scores nothing this epoch rather
  // than propose or dispute on a number it may have wrong.
  // The same when the registry's chain cannot be read at all: this oracle cannot tell whether it
  // is this one, and so whether the other operator is reading links it is not.
  let linksUnchecked = new Set();
  epochFeedChainId = external.chainState().chainId;
  if (linksOnChain() && epochFeedChainId === null) {
    console.error("[oracle] the ERC-8004 registry's chain could not be read, so neither could its links; scoring nothing this epoch");
    metrics.inc('epochsFailed');
    return;
  }
  if (onChainLinks()) {
    const snapshotBlock = await chain.blockAtOrBefore(reviewers.snapshotOf(chainNow));
    if (!linkScanner.covers(snapshotBlock)) {
      // Behind. Only the agents its unchecked logs name are at risk, so those are skipped and the
      // rest are scored. If even the logs cannot be listed, any agent could be, and none is scored.
      try {
        linksUnchecked = await uncheckedLinkAgents(snapshotBlock);
      } catch (err) {
        console.error(`[oracle] the ERC-8004 link scan has not reached block ${snapshotBlock}, today's snapshot, and its logs could not be listed (${err.message}); scoring nothing this epoch`);
        metrics.inc('epochsFailed');
        return;
      }
      console.warn(`[oracle] the ERC-8004 link scan has not reached block ${snapshotBlock}, today's snapshot; skipping the ${linksUnchecked.size} agent(s) its unchecked logs name`);
    }
  }

  // Epoch-fee gating (opt-in via FEE_REGISTRY_ADDRESS). Active only when a fee
  // registry is configured AND the on-chain epochFee is non-zero. When inactive,
  // every agent is treated as covered and nothing is charged.
  const gatingActive = chain.feeGatingConfigured() && (await chain.getEpochFee()) > 0n;
  if (gatingActive) console.log('[oracle] epoch-fee gating ACTIVE');

  // Phase 1: reads are stateless — fire them concurrently, but a chunk at a time.
  //
  // "Concurrently" and "all at once" are not the same thing, and this used to be all at
  // once: one Promise.all over every registered agent, which is 2 logical reads each, or
  // 3 with fee gating. The agent set is small today and that was fine. At 10,000 agents
  // it is 30,000 reads released in a single tick.
  //
  // What that actually costs is worth stating precisely, because the logical number
  // overstates it. ethers folds calls issued in the same tick into batched JSON-RPC
  // requests (measured on ethers 6.17: batchMaxCount 100, batchStallTime 10ms), so
  // 30,000 reads arrive as ~300 HTTP requests carrying 100 calls each, not 30,000
  // sockets. That is still the wrong shape in two ways: 300 near-simultaneous requests
  // is a burst most public endpoints will rate-limit, and a 100-call batch is itself
  // over the limit several providers accept. Both failures then land in
  // readWithBackoff, which retries, which makes the burst worse rather than better.
  //
  // Sized in calls, so one chunk is one batched round trip within what a node accepts
  // (chunkForReads), and paced (READ_PACE_MS). See mapChunked for what chunking costs. It preserves input order, so
  // agentInfos stays aligned with the agents read; writeOrder sets the order the writes take below.
  //
  // Agents with no bond are not read, until a stake, status or minimum-stake log says that may have changed, and all
  // are read once a day (bond-watch.js). The payment scans above read every agent's payments all the same.
  const bondCheck = await bondWatch.refresh({
    readHead: () => chain.readWithBackoff('bond head', () => chain.getProvider().getBlockNumber()),
    readChanges: (from, to) => chain.readBondChanges(from, to),
    nowMs: Date.now(),
  });
  if (bondCheck.error) console.warn(`[oracle] could not read what changed agents' bonds, so every agent is read this epoch: ${bondCheck.error.message}`);
  const notRead = agents.filter((a) => bondWatch.excluded(a.didHash));
  const PHASE_ONE_CHUNK = chunkForReads(gatingActive ? 4 : 3);
  const readFirst = async ({ didHash }) => {
    try {
      const [info, pending, reputation, covered] = await Promise.all([
        chain.getAgentInfo(didHash),
        chain.getPendingScore(didHash),
        // The score on chain, for the order the writes take and whether one is due (writeDueAt). Unread, the agent is
        // written as it always was.
        chain.getReputationData(didHash).catch(() => null),
        gatingActive ? chain.isCovered(didHash) : Promise.resolve(true),
      ]);
      return { didHash, ...info, pending, reputation, covered, error: null };
    } catch (err) {
      return { didHash, registeredAt: 0, status: -1, pending: null, reputation: null, covered: false, error: err };
    }
  };
  const agentInfos = await mapChunked(notRead.length ? agents.filter((a) => !bondWatch.excluded(a.didHash)) : agents, PHASE_ONE_CHUNK, readFirst, READ_PACE_MS);
  // An agent whose reads the node refused through every retry is read once more after REREAD_PAUSE_MS, instead of
  // waiting for the next epoch: a burst of refusals usually passes in seconds. Nothing has been written for it yet.
  const refused = agentInfos.filter((info) => info.error && chain.isTransientReadError(info.error));
  if (refused.length) {
    console.warn(`[oracle] the node refused the first reads of ${refused.length} agent(s); reading them again in ${REREAD_PAUSE_MS / 1000} s`);
    await new Promise((r) => setTimeout(r, REREAD_PAUSE_MS));
    const again = new Map((await mapChunked(refused, PHASE_ONE_CHUNK, readFirst, READ_PACE_MS)).map((info) => [info.didHash, info]));
    agentInfos.forEach((info, i) => { if (again.has(info.didHash)) agentInfos[i] = again.get(info.didHash); });
  }

  // Refund reads for payers' held negatives, before any agent's evidence is chosen (ADR 0011). Also for an agent not
  // read for want of a bond, so that a negative is settled on the same reads whether or not its agent is bonded.
  const allInfos = [...agentInfos, ...notRead.map((a) => ({ didHash: a.didHash, agentAddress: a.agentAddress, error: null }))];
  const readDeadline = Date.now() + REFUND_READ_BUDGET_MS;
  await settleNegatives(allInfos, readDeadline);
  // Each credit once more now that its block is final (ADR 0012), with the time the refunds left, before any evidence is
  // chosen.
  await rereadCredits(allInfos, readDeadline);

  // Agents worth writing for, filtered from the phase-1 batch before any further reads.
  const candidates = [];
  for (const info of agentInfos) {
    if (info.error) {
      console.error(`[oracle]   ${info.didHash.slice(0, 10)}… error: ${info.error.message}`);
      continue;
    }
    // Slashed agents are terminal — their score was zeroed by SigvaraStaking.
    if (info.status === chain.STATUS_SLASHED) {
      chain.pruneAgent(info.didHash);
      forgetAgent(info.didHash);
      continue;
    }
    // Uncovered agents fall out of the active scoring run (tokenomics §4).
    if (gatingActive && !info.covered) {
      console.log(`[oracle]   ${info.didHash.slice(0, 10)}… uncovered (no epoch fee), skipping`);
      continue;
    }
    candidates.push(info);
  }

  // Phase 2: writes share the oracle wallet's nonce, so they stay sequential. The two
  // guard reads before each write do not, and used to be sequential awaits inside the
  // loop — two full round trips per agent, about 248 ms each on Arc, before any work
  // happened. At a thousand agents that alone is four minutes of an epoch spent waiting.
  //
  // Both guards are gas savers, not safety checks: SigvaraReputation._requireScorable
  // enforces AgentSlashed and AgentNotBonded itself, so acting on a read that went stale
  // costs a reverted proposal and nothing else. Reading a chunk ahead rather than
  // hoisting the lot keeps the guards close to the writes they guard, so the window
  // stays bounded by the chunk instead of by the epoch.
  const GUARD_CHUNK = chunkForReads(2);
  // Logged once for the epoch, not a line each: registering takes no stake, so their number has no bound.
  const unbonded = [];
  // The oldest scores on chain first, so the write budget goes to them (writeOrder).
  const queue = writeOrder(candidates);
  // An agent whose guard read the node refused through every retry goes back on the end of the queue, once, and is read
  // again after the rest and at least REREAD_PAUSE_MS after the refusal. The guards come before any write for the agent,
  // so reading it again repeats nothing. Refused a second time, it waits for the next epoch as before.
  const firstPass = queue.length;
  const putBack = new Set();
  let putBackAt = 0;

  for (let c = 0; c < queue.length;) {
    // The first of these follows the last chunk of phase 1, so it waits too. A chunk of agents put back waits out the
    // node's refusals, and no chunk holds both kinds.
    const again = c >= firstPass;
    await new Promise((r) => setTimeout(r, again ? Math.max(READ_PACE_MS, putBackAt + REREAD_PAUSE_MS - Date.now()) : READ_PACE_MS));
    const chunk = queue.slice(c, again ? c + GUARD_CHUNK : Math.min(c + GUARD_CHUNK, firstPass));
    c += chunk.length;
    // One batch for the whole chunk: ethers folds calls issued in the same tick into a
    // single JSON-RPC request, so this is one round trip rather than 2 x chunk.
    const guards = await Promise.all(chunk.map(async a => {
      try {
        const [fresh, bonded] = await Promise.all([
          chain.getAgentInfo(a.didHash),
          chain.isBonded(a.didHash),
        ]);
        return { fresh, bonded, guardError: null };
      } catch (guardError) {
        return { fresh: null, bonded: false, guardError };
      }
    }));

    for (let k = 0; k < chunk.length; k++) {
      const { didHash, operator, agentAddress, registeredAt, pending, reputation } = chunk[k];
      const { fresh, bonded, guardError } = guards[k];
      // The score on chain once this epoch's finalize, if any, has landed: what a new score is compared with (writeDueAt).
      let onChain = reputation;
      if (guardError) {
        if (chain.isTransientReadError(guardError) && !putBack.has(didHash)) {
          putBack.add(didHash);
          putBackAt = Date.now();
          queue.push(chunk[k]);
          console.warn(`[oracle]   ${didHash.slice(0, 10)}… the node refused its guard reads (${guardError.code || 'error'}); reading it again after the others`);
          continue;
        }
        console.error(`[oracle]   ${didHash.slice(0, 10)}… error: ${guardError.message}`);
        continue;
      }
      // Set just before the proposal is sent. The proposal is the only write whose failure reaches the catch
      // below (the finalizes and the fee charge catch their own), so anything thrown before it is a read's.
      let sending = false;
      try {
        if (fresh.status === chain.STATUS_SLASHED) {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… slashed since the batch read, skipping`);
          chain.pruneAgent(didHash);
          forgetAgent(didHash);
          continue;
        }

        if (!bonded) {
          unbonded.push(didHash);
          bondWatch.add(didHash);
          metrics.inc('skippedUnbonded');
          continue;
        }

        // Checker mode decides after scoring instead, because it needs its own number to
        // compare against the pending one. The primary keeps the cheap skip: there is no
        // point computing a score it has already decided not to propose.
        const action = cfg.checkerMode ? null : decideAction(pending, challengeWindow, chainNow);

        if (action === 'skip') {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… score still pending, waiting out challenge window`);
          continue;
        }

        if (action === 'finalize-then-propose') {
          // Neither proposes nor finalizes while behind (ADR 0009, decision 3). The epoch's start checked
          // that, and a long epoch can have fallen behind since.
          if (paymentChains.active(paymentChainsCfg) && (await evidenceCutFor()).cutMs === null) {
            console.log(`[oracle]   ${didHash.slice(0, 10)}… this operator's scans have not reached a recent enough cut-off, skipping`);
            agentsHeld++;
            continue;
          }
          metrics.inc('finalizeAttempts');
          try {
            const finalizeTx = await chain.finalizeScore(didHash);
            console.log(`[oracle]   ${didHash.slice(0, 10)}… finalized tx=${finalizeTx.slice(0, 10)}…`);
            finalized++;
            metrics.inc('finalizeSuccesses');
            // The contract dates a finalized score by its proposal.
            onChain = { ...pending.data, lastUpdated: pending.proposedAt };
          } catch (finalizeErr) {
            // Named before the slot is read again, as the checker's finalize is: a throttled send never
            // reached the chain, so the slot still reads as held, and this used to count a finalize error
            // and then, in the catch below, a throttled proposal as well. The slot is held either way, so
            // nothing is proposed over it this epoch.
            const failure = classifyWrite(finalizeErr);
            if (countedFinalizeFailure(failure, didHash, finalizeErr)) continue;
            if (failure === 'stranded') {
              // The proposer of the pending proposal has lost its authority: its operator was
              // removed, its signer cleared, or its role revoked. Nobody can finalize that
              // proposal, so it is not a failure of this epoch, and the proposal made below
              // replaces it.
              console.log(`[oracle]   ${didHash.slice(0, 10)}… the pending proposal's proposer is no longer authorized; replacing it`);
              metrics.inc('proposalsStranded');
              // Replaced whatever the score: a slot held by a proposal nobody can finalize is not one left empty.
              onChain = null;
            } else {
              // finalizeReputation is permissionless, so another party can front-run
              // us. If the pending proposal is gone, that's exactly what happened —
              // the score is live, carry on and propose fresh. Anything else is a
              // real failure, counted here once, and this agent is skipped.
              const still = await chain.getPendingScore(didHash);
              if (still.exists) {
                console.error(`[oracle]   ${didHash.slice(0, 10)}… finalize failed: ${finalizeErr.message}`);
                metrics.inc('finalizeErrors');
                continue;
              }
              console.log(`[oracle]   ${didHash.slice(0, 10)}… already finalized by another party`);
              metrics.inc('finalizeSuccesses');
              onChain = { ...pending.data, lastUpdated: pending.proposedAt };
            }
          }
        }

        // A link made on chain may name this agent and is not checked yet (the snapshot check above).
        if (linksUnchecked.has(String(didHash).toLowerCase())) {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… a link made on chain for it is not checked yet, skipping`);
          continue;
        }

        const att       = attestations.get(didHash) ?? { successful: 0, total: 0 };
        // Age-weighted, not the raw count: a flag decays out of the penalty rather than
        // costing two points forever. See store.decayedFlagCount.
        const flagWeight = decayedFlagCount(didHash);
        // The chain's clock, not this host's. chainNow is a block timestamp in seconds;
        // every scoring function below measures in milliseconds, and getting that
        // conversion wrong would date every payment to 1970 and decay the lot to zero.
        //
        // Using it is what makes two operators computable against each other. Wall clocks
        // drift, so the same evidence produced fractionally different tenure and decay on
        // each machine: 0.982146 against 0.982148 on the day the checker went live. Small
        // enough to move no integer factor, large enough that the two were not computing
        // the same function. A divergence tolerance hid it rather than fixing it.
        let scoringNowMs = chainNow * 1000;
        // The evidence this agent's score and root are over (ADR 0009). With no payment chain on it is
        // everything held, as before. With one on it is what counted by the cut-off evidenceCutFor
        // gives, read again for this agent, and the score is measured at that same reading of the clock.
        let evidenceCutMs = scoringNowMs;
        if (paymentChains.active(paymentChainsCfg)) {
          const cut = await evidenceCutFor();
          if (cut.cutMs === null) {
            console.log(`[oracle]   ${didHash.slice(0, 10)}… this operator's scans have not reached a recent enough cut-off, skipping`);
            agentsHeld++;
            continue;
          }
          scoringNowMs = cut.nowMs;
          evidenceCutMs = cut.cutMs;
        }
        // A payer's negative that should count by now, whose refunds this operator has not finished reading
        // (negative-hold.js): read differently from the other operator's, it would be a disagreement that is not one.
        // Only one in the evidence: one on a payment chain this operator no longer reads never counts, and is not read.
        const chosen = paymentChains.eventsAt(getPaymentEvents(didHash), evidenceCutMs, paymentChainsCfg, operatorNamedAt(didHash));
        if (negativeHold.unresolvedAt(chosen, evidenceCutMs, negativeHoldCfg).length) {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… a payer negative is due and its refunds are not read yet, skipping`);
          agentsHeldByNegative++;
          continue;
        }
        // One that starts to count after this evidence time and before the proposal can land: the checker reads the
        // evidence at the proposal's own time, so it would count it where this does not. Proposed next epoch.
        if (!cfg.checkerMode && chosen.some(negativeHold.isPayerNegative) && negativeHold.startingBetween(
          chosen, evidenceCutMs, (await chain.getLatestBlockTimestamp({ maxAgeMs: CHAIN_TIME_REUSE_MS })) * 1000 + proposeMarginMs, negativeHoldCfg,
        ).length) {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… a payer negative starts to count before a proposal could land, skipping`);
          agentsHeldByNegative++;
          continue;
        }
        const held = evidenceAt(didHash, evidenceCutMs);
        // A proposal lands after the clock it was scored at, and a checker reads the external factor at
        // the snapshot of the proposal's own block, a UTC day (reviewers.snapshotOf). Scored at 23:59 and
        // landing after midnight, it was audited against a reading it was never given. So a linked agent
        // whose snapshot would change before its proposal could land is proposed next epoch instead.
        if (!cfg.checkerMode && external.configured() && hasLink(didHash)) {
          const landsByMs = (await chain.getLatestBlockTimestamp({ maxAgeMs: CHAIN_TIME_REUSE_MS })) * 1000 + proposeMarginMs;
          if (reviewers.snapshotOf(Math.floor(scoringNowMs / 1000)) !== reviewers.snapshotOf(Math.floor(landsByMs / 1000))) {
            console.log(`[oracle]   ${didHash.slice(0, 10)}… its external factor's snapshot changes before a proposal could land; proposing next epoch`);
            continue;
          }
        }
        // externalScore: only for agents linked to an ERC-8004 identity they own, and only from
        // the reviewers reviewers.js accepts. Ownership is re-verified inside externalScoreFor;
        // a registry the node cannot read skips the agent.
        const { score: externalScore, unread } = await externalScoreOf(didHash, { operator, agentAddress }, scoringNowMs, held);
        // A reviewer whose funding is not read yet does not count, and an operator that has read it may
        // count it. Proposed or audited now, the two would disagree over a read one has not finished.
        if (unread) {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… ${unread} reviewer(s) with funding not read yet, skipping`);
          continue;
        }
        const inputs = { registeredAt, att, flagWeight, externalScore };
        const { measured, scores } = await scoreAt(didHash, inputs, scoringNowMs, held);
        scored++;

        // Checker mode: compare rather than compete. This oracle holds ORACLE_ROLE and a
        // bond like any other, so it *could* overwrite the primary's proposal — and must
        // not. Overwriting restarts the six-hour challenge window, which would hand a bad
        // proposal another window out of the slashing committee's reach. So the only
        // writes a checker makes are proposing into an empty slot and finalizing a score
        // it agrees with.
        if (cfg.checkerMode) {
          // Re-read rather than trusting the batch. `pending` was fetched for every agent
          // before phase 2 began, and phase 2 is sequential with a tx wait per write, so
          // by the time this agent is reached the snapshot can be minutes old. Deciding
          // on it would mean proposing into a slot that is no longer empty — overwriting
          // a live proposal, restarting its challenge window, and recording no divergence,
          // because the overwrite path never reaches recordDivergence. The checker would
          // be destroying exactly the evidence it exists to produce.
          //
          // This narrows the race to one round trip. The rest is closed by the contract:
          // the propose below uses proposeIfEmpty, which reverts rather than replacing a
          // proposal that lands in the remaining gap.
          let freshPending = await chain.getPendingScore(didHash);
          let coveringStranded = false;

          // A proposal whose proposer has lost its authority holds the slot in name only. It
          // can never be finalized, and the contract lets proposeIfEmpty replace it, which is
          // how a checker takes over from a primary that was removed. The contract is asked
          // rather than the answer worked out here: a compare-and-swap that would be accepted
          // over an occupied slot means the occupant is dead. Anything short of a clear yes
          // leaves the proposal alone, which is the safe reading.
          if (freshPending.exists) {
            let probe = { ok: false };
            try {
              probe = await chain.canPropose(didHash, scores, undefined, true);
            } catch { /* cannot ask, so leave it alone */ }
            if (probe.ok) {
              console.log(`[oracle]   ${didHash.slice(0, 10)}… the pending proposal's proposer is no longer authorized; covering for it`);
              metrics.inc('proposalsStranded');
              freshPending = { exists: false, proposedAt: 0, data: {}, evidenceRoot: null };
              coveringStranded = true;
            }
          }

          // Score the proposal against ITS OWN clock, not this epoch's.
          //
          // `scores` above was computed at chainNow. The proposal being audited was made
          // minutes or hours earlier, and every decay weight and the recency that fades
          // tenure are measured against the time of measurement. Comparing the two means
          // comparing scores computed at different moments, which differ even when both
          // operators are perfectly honest and hold identical evidence. That difference is
          // real: at 20 seconds apart it moves recency by 2e-6, and it grows with the gap.
          //
          // Using the chain's clock does not fix this on its own, because two operators
          // run on independent schedules and therefore read different blocks. The fix is
          // to ask the right question: not "what do I compute now" but "what should the
          // primary have computed when it proposed this". Re-measuring at proposedAt
          // answers that, so a divergence means the evidence disagreed rather than the
          // epochs being minutes apart.
          //
          // Cheap: measuredFactorsFor and computeScore are pure functions over payment
          // events already in memory. No extra chain reads.
          //
          // And over the evidence as it stood then, not as it stands now. A payment that
          // settled after the proposal is one its proposer could not have had, and counting it
          // disputed an honest proposal and asked the committee to reject it (2026-11-01).
          // evidenceAsOf finds the evidence the proposal committed to when its root says so,
          // and otherwise keeps only what had settled by then (evidence-as-of.js).
          let auditScores = scores;
          let asOf = null;
          if (freshPending.exists && freshPending.proposedAt > 0) {
            const atProposalMs = freshPending.proposedAt * 1000;
            // With a payment chain on, a proposal's evidence is only checked once this operator's own
            // scans have passed its time on every chain; before that it could lack a payment the
            // proposer had, and a missing payment is not a disagreement. It is checked next epoch.
            if (paymentChains.active(paymentChainsCfg) && (scoredReachMs() <= atProposalMs
                || paymentChains.behind(paymentChainsCfg, getPaymentChainScanState, atProposalMs).length)) {
              console.log(`[oracle]   ${didHash.slice(0, 10)}… this operator's scans have not passed the pending proposal's time; checking it next epoch`);
              continue;
            }
            // Whoever paid, and removed or not: a payer named the operator, or a payment removed, after the proposer's
            // cut-off still counted for it, so each cut-off is judged on its own (auditOptions).
            asOf = payments.required(paymentCfg)
              ? await evidenceAsOf(evidenceAt(didHash, atProposalMs, NOBODY_NAMED, { keepRemoved: true }), atProposalMs, freshPending.evidenceRoot ?? null,
                auditOptions(atProposalMs, operatorNamedAt(didHash)))
              : null;
            // The external factor too, as the primary would have read it at its proposal: same
            // snapshot, same evidence. Computed at this epoch's clock instead, a reviewer that
            // changed in the hours between made an honest proposal look wrong.
            // And this operator's flags weighed at the proposal's time, as its proposer weighed them then.
            // Weighed at this epoch's clock, a flag that passed a step of its decay in between moved
            // communityScore.
            const flagWeightThen = decayedFlagCount(didHash, atProposalMs);
            const externalThen = hasLink(didHash)
              ? await externalScoreOf(didHash, { operator, agentAddress }, atProposalMs, asOf?.events ?? evidenceAt(didHash, atProposalMs))
              : null;
            if (externalThen?.unread) {
              console.log(`[oracle]   ${didHash.slice(0, 10)}… the pending proposal's reviewers have funding not read yet; checking it next epoch`);
              continue;
            }
            const auditInputs = externalThen
              ? { ...inputs, flagWeight: flagWeightThen, externalScore: externalThen.score }
              : { ...inputs, flagWeight: flagWeightThen };
            auditScores = (await scoreAt(didHash, auditInputs, atProposalMs, asOf?.events)).scores;
          }

          // auditScores for every comparison; `scores` stays as-is for the propose path
          // below, because covering a silent primary means proposing a CURRENT score, not
          // a reconstruction of some past moment.
          // When the slot became empty, as far as this checker can tell: the last finalized
          // score, registration for an agent never scored, or the first epoch it found the slot
          // empty, whichever is latest. The last is what catches a slot emptied by anything but a
          // finalize. A committee rejection deletes the proposal and leaves lastUpdated where it
          // was, and so does a stretch the primary skipped an agent while it was unbonded or
          // uncovered; counted from lastUpdated, either looked like a primary days late.
          // A slot held by a stranded proposer counts as empty at once, and so does one this
          // checker emptied itself by finalizing for a primary that was already a grace late.
          // Neither is due while the score on chain is this checker's own and was written recently
          // enough (writeDueAt): the primary skips that slot on purpose. The first epoch is then the
          // first to find it due, not the first to find it empty.
          let emptySince = 0;
          let notDueUntil = 0;
          slotsJudged.add(didHash);
          if (freshPending.exists) {
            checkerSlots.occupied(didHash);
          } else if (!coveringStranded) {
            const rep = await chain.getReputationData(didHash);
            notDueUntil = writeDueAt(rep, scores, cfg.scoreRefresh.seconds);
            if (chainNow < notDueUntil) {
              emptySeenAt.delete(didHash);
            } else if (!coveringLate.has(didHash)) {
              if (!emptySeenAt.has(didHash)) emptySeenAt.set(didHash, chainNow);
              emptySince = Math.max(Number(registeredAt) || 0, Number(rep.lastUpdated) || 0, emptySeenAt.get(didHash));
            }
          }
          const graceSeconds = cfg.checkerGrace.ms / 1000;
          const decision = decideCheckerAction(
            freshPending, auditScores, challengeWindow, chainNow, cfg.divergenceTolerance, { graceSeconds, emptySince, notDueUntil },
          );

          if (decision === 'not-due') {
            unchanged++;
            continue;
          }

          if (decision === 'diverged') {
            const d = scoreDivergence(freshPending.data, auditScores);
            // Publish what each side was scoring, not just that the numbers differ.
            // ownEvidenceRoot is over this operator's payment events; proposedEvidenceRoot
            // is the one the primary committed to on chain. Different roots mean different
            // evidence, which is diagnosable; identical roots with different scores would
            // mean an arithmetic disagreement, which is a much more serious finding.
            const ownEvents = held;
            recordDivergence(didHash, d, freshPending.proposedAt, Date.now(), {
              ownEvidenceRoot: payments.required(paymentCfg) ? merkle.rootFor(ownEvents) : null,
              proposedEvidenceRoot: freshPending.evidenceRoot ?? null,
              ownPaymentEvents: ownEvents.length,
              ownDistinctPayers: measured.distinctPayers ?? null,
              // What the comparison used: this operator's evidence as it stood at the
              // proposal, and whether its root is the one the proposal committed to. A match
              // with different scores is an arithmetic disagreement, the serious kind.
              ownEvidenceRootAtProposal: asOf ? merkle.rootFor(asOf.events) : null,
              ownPaymentEventsAtProposal: asOf ? asOf.events.length : null,
              evidenceMatchesProposal: asOf ? asOf.matchedRoot : null,
              // Where to go next. Named in the payload so the diagnosis does not depend on
              // knowing the protocol's endpoint layout.
              compareWith: `${cfg.primaryEvidenceUrl}/evidence/${didHash}`,
            });
            const open = chainNow < finalizableAtOf(freshPending, challengeWindow);
            const detail = Object.entries(d.factors)
              .map(([f, v]) => `${f} pending=${v.pending} ours=${v.own}`).join(', ');
            console.error(
              `[oracle]   ${didHash.slice(0, 10)}… DIVERGENCE pending=${d.pendingTotal} ours=${d.ownTotal} ` +
              `(${detail})${open ? ' — challenge window OPEN, committee can still reject' : ' — window closed'}`,
            );
            metrics.inc('checkerDivergences');
            diverged++;
            continue;
          }

          if (decision === 'skip') {
            metrics.inc('checkerAgreed');
            continue;
          }

          // Not yet late. The primary finalizes and proposes again in one epoch, so a checker that
          // finalized first emptied the slot and then often proposed into it ahead of the primary,
          // a score nothing recomputes. It waits out the grace instead (decideCheckerAction).
          if (decision === 'defer-finalize') {
            metrics.inc('checkerAgreed');
            metrics.inc('checkerDeferredFinalize');
            const at = finalizableAtOf(freshPending, challengeWindow) + graceSeconds;
            console.log(`[oracle]   ${didHash.slice(0, 10)}… agreed; leaving the finalize to the primary until ${new Date(at * 1000).toISOString()}`);
            continue;
          }
          if (decision === 'defer-propose') {
            metrics.inc('checkerDeferredPropose');
            console.log(`[oracle]   ${didHash.slice(0, 10)}… slot empty, counted from ${new Date(emptySince * 1000).toISOString()}; leaving it to the primary until ${new Date((emptySince + graceSeconds) * 1000).toISOString()}`);
            continue;
          }

          if (decision === 'finalize') {
            // Agreed, and the window is up. Finalizing is permissionless and this oracle
            // has checked the number itself, which is the only condition under which a
            // checker should be the one to make it live.
            //
            // The proposal was re-read a few lines above, so this is the one that was
            // checked. A replacement landing in the gap that remains is caught by the
            // contract rather than by this code: any replacement sets proposedAt to its
            // own block, so the window is open again and finalize reverts with
            // ChallengeWindowActive. That backstop depends on challengeWindow being
            // non-trivial — setChallengeWindow has no lower bound — so it is a second
            // line of defence behind the re-read, not the first.
            metrics.inc('finalizeAttempts');
            try {
              const finalizeTx = await chain.finalizeScore(didHash);
              console.log(`[oracle]   ${didHash.slice(0, 10)}… agreed, finalized tx=${finalizeTx.slice(0, 10)}…`);
              finalized++;
              metrics.inc('finalizeSuccesses');
              // The primary was a grace late with this one, so the slot this leaves is covered at
              // the next epoch rather than after a second grace.
              coveringLate.add(didHash);
            } catch (finalizeErr) {
              // Same distinction as the propose path, and checked before the pending
              // re-read: a throttled send never reached the chain, so the slot is still
              // occupied and the code below would otherwise read that as a failure to
              // finalize, counting one throttle twice.
              const failure = classifyWrite(finalizeErr);
              if (countedFinalizeFailure(failure, didHash, finalizeErr)) continue;
              // The proposer lost its authority between the probe above and this call. The next
              // epoch's probe sees it and covers for it.
              if (failure === 'stranded') {
                console.log(`[oracle]   ${didHash.slice(0, 10)}… the proposer is no longer authorized; covering for it next epoch`);
                metrics.inc('proposalsStranded');
                continue;
              }
              const still = await chain.getPendingScore(didHash);
              if (still.exists) {
                console.error(`[oracle]   ${didHash.slice(0, 10)}… finalize failed: ${finalizeErr.message}`);
                metrics.inc('finalizeErrors');
                continue;
              }
              // The slot is empty, and not by a committee rejection: this checker finalizes only once the
              // deadline is a grace past, and the committee can reject only before it. So someone else
              // finalized it, which the contract records by dating the live score to the proposal and
              // copying its factors. getTotalScore is no test of that: it serves the matured score, which
              // lags a rising one by design. Anything else (a slash zeroes the score and clears the slot) is
              // said, and not counted as a finalize or as a rejection.
              const rep = await chain.getReputationData(didHash);
              const live = scoreDivergence(freshPending.data, rep);
              if (rep.lastUpdated === freshPending.proposedAt && live.comparable && Object.keys(live.factors).length === 0) {
                console.log(`[oracle]   ${didHash.slice(0, 10)}… already finalized by another party`);
                metrics.inc('finalizeSuccesses');
              } else {
                console.warn(
                  `[oracle]   ${didHash.slice(0, 10)}… the pending proposal is gone, and the live score is not the one it proposed ` +
                  `(live total ${live.ownTotal}, last updated ${rep.lastUpdated}; proposed ${live.pendingTotal} at ${freshPending.proposedAt})`,
                );
              }
            }
            continue;
          }
          // 'propose' falls through: nothing is pending, so the primary is silent and
          // this operator covers for it. That is the failover half of running a second.
        }

        // The score already on chain, written recently enough, is not proposed again (writeDueAt). A checker has decided
        // this above, as 'not-due'.
        if (!cfg.checkerMode && chainNow < writeDueAt(onChain, scores, cfg.scoreRefresh.seconds)) {
          unchanged++;
          continue;
        }

        // Commit to the evidence alongside the score. Without it the only record of
        // which payments produced this number is the oracle's own state file, and a
        // third party checking the arithmetic would have to take that on trust.
        // Worked out before the fee, because the fee now waits on a dry run of the proposal.
        const evidenceRoot = payments.required(paymentCfg)
          ? merkle.rootFor(held)
          : undefined;

        // Charge before proposing, not after. The coverage read above and the
        // charge are separated by at least the propose transaction, and an
        // operator can withdraw in that gap: they would be scored for free, and
        // because the charge used to be fire-and-forget the failure was silent.
        // Taking the fee first means a withdrawal after the charge costs them
        // nothing to us. The trade-off is that an agent charged for an epoch whose
        // proposal then fails has paid for a run it did not get; that is logged
        // and counted, and is the lesser of the two errors.
        // Never in checker mode. On a registry from before the once-per-epoch charge a second
        // operator running this path would debit the agent a second time for one scoring
        // epoch, and on a current one it would race the primary for the single charge.
        // Startup already refuses checker + FEE_REGISTRY_ADDRESS; this is the second lock on
        // a path that moves real value.
        // With a payment chain on, a proposal must land within the half hour a checker searches for its
        // cut-off. Not proposed behind a stuck transaction, nor when what is left of that half hour is
        // shorter than a charge and a proposal can take; the next epoch proposes afresh.
        if (paymentChains.active(paymentChainsCfg)) {
          if (proposalsStopped) {
            console.log(`[oracle]   ${didHash.slice(0, 10)}… a transaction from this wallet has not been seen mined; proposing next epoch`);
            continue;
          }
          if (cutTooOld((await chain.getLatestBlockTimestamp({ maxAgeMs: CHAIN_TIME_REUSE_MS })) * 1000, evidenceCutMs)) {
            console.log(`[oracle]   ${didHash.slice(0, 10)}… its evidence was chosen too long ago to propose; proposing next epoch`);
            continue;
          }
        }

        // The epoch's proposals are spent (MAX_WRITES_PER_EPOCH), in the order writeOrder set; the rest wait for the next
        // epoch, before any fee is taken for them.
        if (proposalsSent >= cfg.maxWritesPerEpoch) {
          agentsHeldByBudget++;
          continue;
        }

        if (gatingActive && !cfg.checkerMode) {
          // Ask the contract whether this proposal would be accepted before taking the fee
          // for it. Charging first is still right, for the reason above, but it used to be
          // unconditional: when the oracle's bond lapsed, or an agent stopped being
          // scorable, every charge succeeded and every proposal reverted, every epoch, and
          // /health stayed green. A refusal here costs the agent nothing. Not being able to
          // ask is not a yes either: the agent is skipped this epoch, uncharged.
          let verdict;
          try {
            verdict = await chain.canPropose(didHash, scores, evidenceRoot, cfg.checkerMode);
          } catch (simErr) {
            console.error(`[oracle]   ${didHash.slice(0, 10)}… could not check the proposal before charging, skipping: ${simErr.message}`);
            metrics.inc('feeChargesSkipped');
            continue;
          }
          if (!verdict.ok) {
            console.warn(`[oracle]   ${didHash.slice(0, 10)}… the contract would refuse this proposal (${verdict.reason}); no fee taken`);
            metrics.inc('feeChargesSkipped');
            continue;
          }
          try {
            await chain.chargeEpoch(didHash);
            metrics.inc('feeCharges');
          } catch (chargeErr) {
            if (chain.isAlreadyCharged(chargeErr)) {
              // Charged earlier in this epoch, by an earlier run of this oracle or by anyone
              // else. The agent has paid for it, so scoring carries on and nothing more is taken.
              console.log(`[oracle]   ${didHash.slice(0, 10)}… already charged this epoch; scoring without charging again`);
              metrics.inc('feeChargesAlreadyPaid');
            } else {
              // A charge that was sent and not seen mined may still land. Said plainly, because
              // the agent may have paid for an epoch that is not scored.
              if (chain.isTxUnconfirmed(chargeErr)) {
                metrics.inc('txUnconfirmed');
                proposalsStopped = true;
                console.error(`[oracle]   ${didHash.slice(0, 10)}… epoch-fee charge not confirmed, not scoring: ${chargeErr.message}`);
              } else {
                console.error(`[oracle]   ${didHash.slice(0, 10)}… epoch-fee charge failed, not scoring: ${chargeErr.message}`);
              }
              metrics.inc('feeChargeErrors');
              continue;
            }
          }
        }

        proposalsSent++;
        metrics.inc('proposeAttempts');
        // Checker mode uses the compare-and-swap entry point. It decided to propose by
        // reading the slot and finding it empty, and the primary can land a proposal in
        // the gap between that read and this transaction. proposeReputation would replace
        // it, restart its six-hour window, and record no divergence, so the checker would
        // be destroying the evidence it exists to produce. proposeIfEmpty makes the
        // contract check and write in the same breath, which is the only place that gap
        // can actually be closed.
        //
        // The primary keeps the replacing entry point: overwriting its own stale proposal
        // with a fresher one is the intended behaviour, not a race.
        sending = true;
        const txHash    = await chain.proposeScore(didHash, scores, evidenceRoot, cfg.checkerMode);
        metrics.inc('proposeSuccesses');

        console.log(`[oracle]   ${didHash.slice(0, 10)}… proposed score=${scores.total}/100 tx=${txHash.slice(0, 10)}…`);
        proposed++;
      } catch (err) {
        // Losing the race is the system working, not an error. The checker went to cover
        // a silent primary and the primary came back first, which is the outcome anyone
        // would want. Counting it as a failure would make a healthy handover look like
        // an incident, and would bury real propose errors in the same number.
        const failure = classifyWrite(err);
        if (failure === 'slot_taken') {
          console.log(`[oracle]   ${didHash.slice(0, 10)}… primary proposed first, standing down`);
          metrics.inc('proposeSlotTaken');
          continue;
        }
        // Being throttled is the provider's limit, not this operator failing. Counted
        // apart from proposeErrors so the number that means "something is wrong here"
        // keeps meaning that, and logged as a sentence rather than the JSON-RPC payload
        // ethers wraps it in. The epoch will try again; nothing is resent now, because a
        // write that may already be in the mempool must not be repeated.
        if (failure === 'throttled') {
          // A read refused past its retries matches the same test (ethers ends it with "exceeded maximum retry
          // limit"), and nothing was sent for it, so it is not counted as a throttled proposal.
          if (!sending) {
            console.warn(`[oracle]   ${didHash.slice(0, 10)}… RPC throttled one of its reads; nothing sent, trying again next epoch`);
            metrics.inc('agentsHeldByThrottledRead');
            continue;
          }
          console.warn(
            `[oracle]   ${didHash.slice(0, 10)}… RPC throttled the proposal; retrying next epoch`,
          );
          metrics.inc('proposeThrottled');
          continue;
        }
        // A transaction the oracle would not sign, or one that was sent and never seen mined.
        // Each has its own counter, because neither is the contract refusing and neither is
        // the provider throttling, and a fee cap that trips is a reason to look at the RPC.
        if (failure === 'fee_cap') {
          console.error(`[oracle]   ${didHash.slice(0, 10)}… ${err.message}`);
          metrics.inc('txCapped');
          continue;
        }
        if (failure === 'unconfirmed') {
          console.error(`[oracle]   ${didHash.slice(0, 10)}… ${err.message}`);
          metrics.inc('txUnconfirmed');
          proposalsStopped = true;
          continue;
        }
        console.error(`[oracle]   ${didHash.slice(0, 10)}… error: ${err.message}`);
        metrics.inc('proposeErrors');
      }
    }
  }
  if (unbonded.length) {
    const named = unbonded.slice(0, 10).map((d) => `${d.slice(0, 10)}…`).join(', ');
    const more = unbonded.length > 10 ? `, and ${unbonded.length - 10} more` : '';
    console.log(`[oracle] ${unbonded.length} agent(s) below minimum stake, skipped: ${named}${more}`);
  }
  if (notRead.length) {
    console.log(`[oracle] ${notRead.length} agent(s) with no bond not read this epoch: no stake, status or minimum-stake log has named them since`);
  }
  if (unchanged) {
    console.log(`[oracle] ${unchanged} agent(s) unchanged since their last write, less than SCORE_REFRESH_HOURS ago: not proposed`);
    metrics.inc('proposalsSkippedUnchanged', unchanged);
  }
  if (cfg.checkerMode) checkerSlots.forgetAllBut(slotsJudged);

  // Once an event's weight is negligible it cannot move an integer score, so
  // keeping it only grows the state file. Pruning here rather than on the write
  // path keeps /attest fast and bounds the work to once an epoch.
  // Record how far the scan got, so a restart does not replay the chain.
  setScanState(chain.getScanState());

  const pruned = prunePaymentEvents(paymentCfg.halfLifeMs);
  // Same reason, same place: a flag too old to move an integer score is dead weight
  // in the state file.
  pruneFlags();
  // And the same again for divergences, which are capped per agent but not in the number
  // of agents, and are re-serialised on every persist().
  if (cfg.checkerMode) {
    const droppedDivergences = pruneDivergences();
    if (droppedDivergences > 0) console.log(`[oracle] pruned ${droppedDivergences} expired divergence record(s)`);
  }
  if (pruned > 0) console.log(`[oracle] pruned ${pruned} fully decayed payment event(s)`);
  persistState();

  if (agentsHeld) {
    console.error(`[oracle] ${agentsHeld} agent(s) left unscored: this operator's scans fell behind while the epoch ran`);
    metrics.inc('epochsHeldByPaymentChain');
  }
  if (agentsHeldByNegative) {
    console.warn(`[oracle] ${agentsHeldByNegative} agent(s) left unscored for a payer's negative: due with its refunds not read, or counting before a proposal could land`);
    metrics.inc('agentsHeldByPayerNegative', agentsHeldByNegative);
  }
  if (agentsHeldByBudget) {
    console.error(`[oracle] ${agentsHeldByBudget} agent(s) left unscored: this epoch's ${cfg.maxWritesPerEpoch} proposal(s) (MAX_WRITES_PER_EPOCH) were spent`);
    metrics.inc('agentsHeldByWriteBudget', agentsHeldByBudget);
  }
  {
    const ledger = ledgerStatus();
    if (ledger.events >= ledger.maxTotal * 0.8) {
      console.error(`[oracle] payment ledger at ${ledger.events} of ${ledger.maxTotal} events; ${ledger.dropped} payment(s) dropped since start`);
    }
  }
  if (agentsHeld || agentsHeldByNegative || agentsHeldByBudget) {
    lastEpochHold = {
      at: new Date().toISOString(),
      agents: agentsHeld + agentsHeldByNegative + agentsHeldByBudget,
      reasons: [
        ...(agentsHeld ? [HOLD.SCAN_BEHIND] : []),
        ...(agentsHeldByNegative ? [HOLD.PAYER_NEGATIVE] : []),
        ...(agentsHeldByBudget ? [HOLD.WRITE_BUDGET] : []),
      ],
    };
  }

  console.log(
    `[oracle] epoch done — ${proposed} proposed, ${finalized} finalized` +
    (cfg.checkerMode ? `, ${diverged} diverged` : '') +
    ` in ${Date.now() - start}ms`,
  );
  // One that held every agent it would have scored did no more than one held at its start, and counts the same.
  if (candidates.length && agentsHeld + agentsHeldByNegative === candidates.length) {
    metrics.inc('epochsFailed');
  } else {
    metrics.inc('epochsSucceeded');
    metrics.set('lastSuccessfulEpochMs', Date.now());
  }
  metrics.set('activeAgents', scored);

  pruneExpiredCooldowns();
}

/**
 * A save shared by the writes that arrive together, resolving to whether it landed.
 *
 * A save writes the whole state and fsyncs it: about 2.8 s at the ledger's caps (performance review, 15 November).
 * With one for every accepted /attest, a steady stream of them kept this oracle saving and fell behind. Each write
 * still answers only after a save that includes it, so a 200 is as durable as it was. The token-only routes (/flag,
 * /link) keep their own save: their replies are remembered for a retry, and a retry must not land between a change
 * and its save.
 */
const SAVE_WINDOW_MS = 100;
let nextSave = null;
function saveSoon() {
  nextSave ??= new Promise((resolve) => {
    setTimeout(() => {
      nextSave = null;
      resolve(persistState());
    }, SAVE_WINDOW_MS);
  });
  return nextSave;
}

// ---- HTTP API --------------------------------------------------------------

// The answer to an error a write route's own checks did not catch (http-helpers.uncaughtReply), with its words logged.
function answerUncaught(res, err, route) {
  const reply = uncaughtReply(err);
  if (reply.log) console.warn(`[oracle] ${route} failed: ${reply.log}`);
  return json(res, reply.status, reply.body);
}

// 32MB of serialized evidence responses. The revision token is the payment-event array
// itself: the store replaces it on every change, so nothing has to remember to
// invalidate this, and a case it somehow missed degrades to a cache miss rather than to
// stale evidence.
const evidenceCache = createResponseCache({ maxBytes: 32 * 1024 * 1024 });

const badgeCache = badge.createBadgeCache({ ttlMs: 60_000, maxEntries: 500 });

/**
 * The job registry's provider, built on first use.
 *
 * Separate from the oracle's own provider because the registry may sit on a different
 * chain, exactly as the ERC-8004 feed may. The chain id is resolved alongside it for the
 * same reason /health reports one for the external feed: a reader pointed at the wrong
 * chain finds no jobs, which is indistinguishable from an agent that has done none.
 */
async function jobsProviderOrNull() {
  if (!jobs.enabled(jobsCfg)) return null;
  if (!jobsProvider) jobsProvider = jobs.makeProvider(jobsCfg);
  // Asked again until the node answers. Asked only once, one failed read left it unknown for the life of
  // the process.
  if (jobsChainId === null) {
    try {
      jobsChainId = Number((await jobsProvider.getNetwork()).chainId);
    } catch {
      jobsChainId = null;
    }
  }
  return jobsProvider;
}

/**
 * What an address's badge should say, read from the chain.
 *
 * Reports the FINALIZED score, not this oracle's preview. A badge is shown to strangers
 * as a trust claim, so it carries the number that survived a challenge window rather
 * than the number this operator would like to propose.
 */
async function readBadgeState(address) {
  try {
    const didHash = await chain.didHashFor(address);
    const info = await chain.getAgentInfo(didHash);
    if (!info.registeredAt) return { kind: 'unregistered' };
    if (info.status === chain.STATUS_SLASHED) return { kind: 'slashed' };

    // getTotalScore applies maturity, so it is not the sum of the factors and has to be
    // read rather than derived. lastUpdated comes along to tell a genuine zero apart
    // from an agent nobody has scored yet.
    const [rep, score] = await Promise.all([
      chain.getReputationData(didHash),
      chain.getTotalScore(didHash),
    ]);
    if (!rep.lastUpdated) return { kind: 'unscored' };
    return { kind: 'scored', score };
  } catch (err) {
    metrics.inc('badgeRpcErrors');
    console.warn(`[oracle] /badge chain read failed for ${address}: ${err.message}`);
    return { kind: 'unavailable' };
  }
}

/**
 * The agent as it stood at a verified payment's block, asked of the chain there so a report and a scan
 * draw the same lines. registeredAt is 0 when the payment came before it registered, which the scan
 * skips too (planCredits). The operator is who could not have been a customer then, as the scan judges
 * it (paymentScan.operatorAt). Against today's operator, a former operator could pay its own agent,
 * hand it on, and attest, and a new operator's payment from before would be refused. Throws when the
 * chain cannot be read.
 */
function agentAtPayment(didHash, credited) {
  return chain.getAgentInfo(didHash, credited.blockNumber);
}

/**
 * Whether the agent had bonded by a verified payment, which is where its evidence starts (ADR 0013): 'yes', 'no', or
 * 'unread' while the registry scan has not read far enough to say. `atPayment` is the agent at the payment's block on
 * the scored chain, and today on a payment chain. PendingBond answers no on either, since nothing returns to it, and
 * Active at the payment's block yes. A slashed agent, at the payment or today (`today`), is scored no more, so it is
 * taken as it was before this rule. Otherwise, an agent its operator suspended without a bond among them, the first
 * bond the registry scan recorded decides: by block on the scored chain, by that block's time on a payment chain.
 * Throws when the chain cannot be read.
 */
async function bondedByPayment(didHash, credited, atPayment, pc, today) {
  const status = Number(atPayment.status);
  if (status === chain.STATUS_PENDING_BOND) return 'no';
  if (status === chain.STATUS_SLASHED || Number(today?.status) === chain.STATUS_SLASHED) return 'yes';
  if (!pc && status === chain.STATUS_ACTIVE) return 'yes';
  const bondedBlock = chain.knownAgent(didHash)?.bondedBlock;
  const readTo = chain.bondsRead();
  if (!pc) {
    if (Number.isInteger(bondedBlock)) return credited.blockNumber >= bondedBlock ? 'yes' : 'no';
    return Number.isInteger(readTo) && readTo >= credited.blockNumber ? 'no' : 'unread';
  }
  if (Number.isInteger(bondedBlock)) return credited.settledAt >= await chain.blockMs(bondedBlock) ? 'yes' : 'no';
  // Read past the payment's time and no bond found, so none came by then. Blocks of the same second may be unread.
  return Number.isInteger(readTo) && await chain.blockMs(readTo) > credited.settledAt ? 'no' : 'unread';
}

const BEFORE_BOND = 'this payment was made before the agent first bonded, which is where its evidence starts';
const BOND_NOT_SEEN = 'this operator has not yet read whether the agent had bonded by this payment; try again later';

const badSignatures = payerOutcome.badSignatureLimiter();

/** The signing domain of a payment: on the payment chain it settled on, or on the scored chain when that is null. */
const outcomeDomain = (chainId = null) => payerOutcome.domain(chainId ?? cfg.expectedChainId, cfg.reputationAddress);

/** The EIP-712 hash of a leg's payer-signed outcome, in the domain of the chain its payment settled on. */
const payerOutcomeHashOf = (didHash, txHash, value, chainId = null) =>
  payerOutcome.outcomeHash(outcomeDomain(chainId), didHash, txHash, value);

/**
 * What a 409 says of the payer-signed outcome already held for the posted one's leg: its hash,
 * and whether it is the posted outcome. A carrier sending an outcome again (CounterAudit's outbox)
 * can then tell its own outcome, taken before, from a different one held in its place.
 */
function heldOutcomeReply(didHash, txHash, posted, chainId = null) {
  const held = payerOutcomeFor(didHash, txHash, posted.payer, chainId);
  if (!held) return { sameOutcome: false };
  // The stored record leaves out the payer: it is the leg's, the one looked up by.
  const heldOutcomeHash = payerOutcomeHashOf(didHash, txHash, { ...held, payer: posted.payer }, chainId);
  return {
    heldOutcomeHash,
    sameOutcome: heldOutcomeHash === payerOutcomeHashOf(didHash, txHash, posted, chainId),
    // Held in memory but not yet saved (the last save failed), as a 202 says: a restart loses it.
    ...(getLastPersist().ok ? {} : { durable: false }),
  };
}

/**
 * The payment an outcome names on a payment chain (ADR 0009, section 7). The recipient's code on the
 * scored chain is read at the block the registry scan holds the agent from, its first bond's (ADR 0013).
 * An agent it does not hold has not bonded as far as it has read, so the bond check that follows decides
 * (bondedByPayment), and its code is read as it is now. One slashed and forgotten is not taken.
 * @throws {payments.PaymentError}
 */
async function paymentOnChain(pc, didHash, info, txHash) {
  const held = chain.knownAgent(didHash);
  if (!held && Number(info.status) === chain.STATUS_SLASHED) {
    throw new payments.PaymentError('agent_not_seen', 'this operator has not yet read this agent\'s registration; try again later');
  }
  const agent = held ?? { agentAddress: info.agentAddress };
  return paymentChains.lookUpPayment(pc, {
    provider: paymentChainProviders.get(pc.chainId),
    scoredProvider: chain.getProvider(),
    agent,
    registeredAtMs: Number(info.registeredAt) * 1000,
  }, txHash);
}

// What a payment chain's lookup says when the answer can still change. Finality alone takes a quarter
// of an hour, so these are the usual answers to an outcome posted just after paying.
const NOT_YET = ['unconfirmed', 'not_found', 'agent_not_seen'];

// The answer to a payment older than pruning keeps, or than the caps keep for its agent (store.tooOldToCredit), on
// POST /attest and for a payer's outcome.
const SETTLEMENT_TOO_OLD = 'this payment is older than this oracle keeps payments to this agent for, so it cannot be credited';
// The answer to an outcome for a payment credited and since dropped from the agent's full ledger (store.dropPastCaps),
// on POST /attest and for a payer's outcome. Final: the payment cannot come back.
const PAYMENT_DROPPED = 'this payment was dropped from the agent\'s payment ledger, which was past its cap while its payer '
  + 'held more than its share, so no outcome can be recorded for it';

/**
 * Takes an outcome the payer signed, once its payment has been verified
 * (docs/adr/0006-payer-signed-outcomes.md, section 3): the signer's own leg, the timing, the
 * signature, then the precedence rules. Refuses at the first failure with a named code.
 *
 * Shared by POST /attest and the import from other operators (section 6), so an import is
 * checked as if it had been posted here. The difference is the block the signature is checked at:
 * a post's is this node's confirmed head, an import's the block the accepting operator recorded,
 * which must not be before the payment or past this node's confirmed head. The deadline is judged
 * at that block's time, so both operators reach the same answer about it. The replacement window
 * is judged at this node's confirmed head, the time the outcome arrived here, so a peer naming an
 * old block cannot reopen it. An import is also not throttled (the peer is configured, and each
 * run is bounded) and not saved one by one: the import saves once when it is done.
 *
 * `pc` is the payment chain the payment settled on (ADR 0009, section 7), or null for the scored
 * chain. The domain, the payer's code and ERC-1271 are then all that chain's, and its finalized block
 * takes the place of the confirmed head, so that another operator can read the same block. Its own
 * money is then judged as the scan judges it: the agent's address, or an address named its operator
 * by the payment's time (operatorNamedAt). A post is refused from today's operator (`info`) as well;
 * an import is not, since today is not when the other operator took it.
 *
 * @returns {Promise<{ status: number, body: object, metric: string }>} the reply, and the counter
 *   a POST counts it under
 */
async function admitPayerOutcome({ didHash, credited, info, signed, packetId = null, pc = null }, { peerBlock = null, client = null } = {}) {
  const fromPeer = peerBlock !== null;
  const chainId = pc ? pc.chainId : null;
  // Fit to log: on a payment chain the provider's message can carry the RPC URL, key and all.
  const said = (err) => (pc ? paymentChains.rpcError(err, pc.rpcUrl).message : err.message);
  const refuse = (status, code, error, metric) => ({ status, body: { error, code }, metric });
  const namedAt = pc ? operatorNamedAt(didHash) : null;
  const ownMoney = (payer) => (pc
    ? payments.isSelfPayment(payer, { agentAddress: info.agentAddress, operator: fromPeer ? null : info.operator })
      || namedAt(payer) <= credited.settledAt
    : payments.isSelfPayment(payer, info));
  const leg = (credited.legs ?? []).find((l) => l.payer.toLowerCase() === signed.payer.toLowerCase());
  if (!leg) {
    return refuse(402, 'payer_mismatch', 'no payment from this payer to this agent in this transaction', 'attestRejectedPayment');
  }
  if (ownMoney(leg.payer)) {
    return refuse(402, 'self_payment', 'an agent cannot attest itself: the payer is its own operator or agent address', 'attestRejectedPayment');
  }
  const delivered = signed.outcome === payerOutcome.DELIVERED;
  // PAYER_NEGATIVE_MIN_AMOUNT is in the scored chain's asset. A payment chain's leg has met that chain's own minimum.
  if (!pc && !delivered && leg.amount < payerOutcomeCfg.negativeMinAmount) {
    return refuse(402, 'below_minimum', `a "not delivered" needs a payment of at least ${payerOutcomeCfg.negativeMinAmount}`, 'attestRejectedPayment');
  }
  // The timing that needs no chain read, first.
  const early = payerOutcome.timingProblem(signed, credited.settledAt);
  if (early) return refuse(400, 'outcome_window', early, 'attestRejectedOther');
  // Its payment is credited below, which the store refuses for one this old (creditPayment). Said here, for an
  // import as well as a post.
  if (tooOldToCredit(credited.settledAt, undefined, didHash)) {
    return refuse(402, 'settlement_too_old', SETTLEMENT_TOO_OLD, 'attestRejectedPayment');
  }

  // Before any chain read. Only a contract's bad signatures are ever noted, below, so this slows down
  // whoever keeps making a contract account's code run, and nobody else.
  const throttleKey = `${client}|${didHash}|${credited.txHash}|${leg.payer.toLowerCase()}`;
  if (!fromPeer && badSignatures.blocked(throttleKey)) {
    return refuse(429, 'bad_signature_throttled', 'too many bad signatures for this payment; try again later', 'attestRejectedOther');
  }
  // On a payment chain each read has the scan's deadline, since an endpoint answering a byte at a time would hold an
  // import, and so the epoch, for good.
  const provider = pc ? paymentChains.boundedProvider(paymentChainProviders.get(pc.chainId)) : chain.getProvider();
  const blockMs = async (n) => {
    const ms = Number((await provider.getBlock(n))?.timestamp) * 1000;
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`no timestamp for block ${n}`);
    return ms;
  };
  // The block the signature is checked at, recorded with the outcome whatever kind of account
  // signed: under EIP-7702 an address can gain code later, so another operator checking
  // afterwards must ask the same question of the same state.
  let confirmed;
  let checkedAtBlock;
  let checkedAtMs;
  let arrivedAtMs;
  try {
    if (pc) {
      const finalized = await provider.getBlock('finalized');
      if (!finalized || !Number.isInteger(finalized.number)) throw new Error(`payment chain ${pc.chainId} did not return a finalized block`);
      confirmed = finalized.number;
    } else {
      confirmed = Math.max(0, (await provider.getBlockNumber()) - (paymentCfg.minConfirmations - 1));
    }
    if (confirmed < credited.blockNumber) {
      // A node behind the one that just confirmed the payment (a load balancer's other half):
      // a block before the payment would be refused by every operator importing it.
      throw new Error(`confirmed head ${confirmed} is before the payment's block ${credited.blockNumber}`);
    }
    arrivedAtMs = await blockMs(confirmed);
    // A node far behind would stretch the deadline and the window by as much. A payment chain's
    // finalized block is always a quarter of an hour behind, so its limit is the chain's delay: past
    // that this operator is holding its epochs too (paymentChains.behind).
    const stale = pc
      ? (Date.now() - arrivedAtMs > pc.delayMs ? `chain ${pc.chainId}'s finalized block is older than its delay` : null)
      : clockSkewError(arrivedAtMs / 1000, Date.now(), cfg.maxClockSkewMs);
    if (stale) throw new Error(stale);
    if (!fromPeer) {
      checkedAtBlock = confirmed;
      checkedAtMs = arrivedAtMs;
    } else if (peerBlock < credited.blockNumber) {
      return refuse(400, 'bad_checked_block', 'the outcome was checked at a block before its payment', 'attestRejectedOther');
    } else if (peerBlock > confirmed) {
      return refuse(503, 'not_yet_confirmed', 'the outcome was checked at a block this node has not confirmed', 'paymentRpcErrors');
    } else {
      checkedAtBlock = peerBlock;
      checkedAtMs = await blockMs(peerBlock);
    }
  } catch (err) {
    console.warn(`[oracle] payer outcome block read failed for ${didHash}: ${said(err)}`);
    return refuse(502, 'rpc_error', 'could not read the chain', 'paymentRpcErrors');
  }
  // Before the signature, which can cost a contract call.
  const late = payerOutcome.checkedBlockProblem(signed, checkedAtMs)
    ?? (fromPeer ? payerOutcome.importLateProblem(signed, arrivedAtMs, payerOutcomeCfg.importGraceMs) : null);
  if (late) return refuse(400, 'outcome_window', late, 'attestRejectedOther');

  const dom = outcomeDomain(chainId);
  const msg = payerOutcome.message(didHash, credited.txHash, signed);
  let verdict;
  try {
    const check = { provider, dom, msg, signature: signed.signature, blockNumber: checkedAtBlock };
    verdict = fromPeer
      ? await payerOutcome.verifyImported({ ...check, headBlock: confirmed })
      : await payerOutcome.verifySignature(check);
  } catch (err) {
    console.warn(`[oracle] payer signature check failed for ${didHash}: ${said(err)}`);
    return refuse(502, 'rpc_error', 'could not read the chain', 'paymentRpcErrors');
  }
  if (!verdict.valid) {
    if (!fromPeer && verdict.signer === 'contract') badSignatures.note(throttleKey);
    return refuse(400, 'bad_signature', 'the signature is not the payer\'s for this outcome', 'attestRejectedOther');
  }

  // Every leg of the transaction is credited as a payment, as the credentialed path does; the
  // outcome goes on the signer's own leg only. The caps wait until it is filed (trimLedger below): the outcome
  // keeps the leg however small it is, and a leg dropped in between would have its payer's outcome refused.
  const paidLegs = (credited.legs ?? []).filter((l) => !ownMoney(l.payer));
  const credits = creditPayments(paidLegs.map((l) => ({
    didHash, txHash: credited.txHash, amount: l.amount, payer: l.payer, ts: credited.settledAt, blockNumber: credited.blockNumber, chainId,
  })), { trim: false }).filter(Boolean).length;
  const record = {
    outcome: signed.outcome,
    evidence: signed.evidence,
    signedAt: signed.signedAt,
    deadline: signed.deadline,
    signature: signed.signature,
    signer: verdict.signer,
    checkedAtBlock,
    // The time of that block. A negative's hold runs from it (negative-hold.js), and an importing operator,
    // which checks at the same block, reads the same time.
    checkedAtMs,
  };
  const before = getPaymentEvents(didHash).find(
    (e) => (e.chainId ?? null) === chainId && e.txHash === credited.txHash && String(e.payer).toLowerCase() === leg.payer.toLowerCase(),
  );
  const previous = before ? before.success : null;
  const filed = recordPayerOutcome(didHash, credited.txHash, leg.payer, delivered, record, {
    windowMs: payerOutcomeCfg.windowMs,
    // A credentialed outcome on a transaction with several payers was given for the whole
    // job and filed on its largest leg; one payer among several does not get to overturn it.
    replaceable: paidLegs.length === 1,
    now: arrivedAtMs,
    packetId,
    chainId,
    blockNumber: credited.blockNumber,
  });
  trimLedger(didHash);
  if (filed === 'already_set' || filed === 'outside_window') {
    // Payments credited above stay credited; keep them through a restart.
    if (credits > 0 && !fromPeer) await saveSoon();
    const r = refuse(409, 'outcome_recorded', filed === 'already_set'
      ? 'the payer has already signed an outcome for this payment'
      : 'an outcome recorded for this payment is final', 'attestRejectedPayment');
    return { ...r, body: { ...r.body, ...heldOutcomeReply(didHash, credited.txHash, signed, chainId) } };
  }
  if (filed === 'not_found') {
    if (credits > 0 && !fromPeer) await saveSoon();
    const r = isDropped(credited.txHash, didHash, leg.payer, chainId)
      ? refuse(409, 'payment_dropped', PAYMENT_DROPPED, 'attestRejectedPayment')
      : refuse(409, 'replayed', 'this settlement has already been credited', 'attestRejectedPayment');
    return { ...r, body: { ...r.body, sameOutcome: false } };
  }
  metrics.inc('paymentsVerified');
  const att = attestations.get(didHash) ?? { successful: 0, total: 0 };
  // A replaced outcome was counted when it was given; only its direction changes.
  if (filed === 'replaced') {
    if (delivered && previous === false) att.successful++;
    if (!delivered && previous === true) att.successful--;
  } else {
    att.total++;
    if (delivered) att.successful++;
  }
  attestations.set(didHash, att);
  // The tally as this outcome left it, since others can move it while the save is waited for.
  const tally = { ...att };
  const durable = fromPeer ? true : await saveSoon();
  return {
    status: durable ? 200 : 202,
    metric: durable ? 'attestAccepted' : 'attestAcceptedNotDurable',
    body: {
      didHash,
      attester: leg.payer,
      ...tally,
      ...(durable ? {} : { durable: false }),
      payment: { txHash: credited.txHash, amount: leg.amount.toString(), ...(pc ? { chainId } : {}) },
      outcomeRecorded: true,
      outcomeSource: 'payer_signed',
      // What was recorded, so a carrier can match the answer to the outcome it sealed.
      outcomeHash: payerOutcomeHashOf(didHash, credited.txHash, signed, chainId),
      // 'replaced' when it took the place of a credentialed outcome inside the window.
      recorded: filed,
    },
  };
}

// ---- Import from other operators (docs/adr/0006-payer-signed-outcomes.md, section 6) --------

// Where each peer's import got to. In memory on purpose: a restart starts every peer from the
// beginning, which costs a chain read only for what this oracle does not already hold, and picks
// up anything an earlier run had to pass over.
const peerImports = new Map();
// Per peer per run: outcomes checked (one this oracle already holds is not counted), pages, and
// time. The import holds up the epoch's scoring, so a slow peer must not hold it for long.
const IMPORT_CHECKS_PER_RUN = 200;
const IMPORT_PAGES_PER_RUN = 20;
const IMPORT_MS_PER_RUN = 60_000;
// Runs in a row one outcome may fail for a reason that is not its own (this node or the chain
// not answering) before it is passed over, so it cannot hold up everything after it for good.
const IMPORT_MAX_STALLS = 3;
// How far ahead of this host's clock a peer's acceptedAt may be. It is the peer's word, and it
// becomes the cursor, so one far in the future would make every later outcome look like a repeat.
const IMPORT_MAX_FUTURE_MS = 5 * 60_000;

/**
 * One outcome a peer served, put through the same checks as a POST, against this oracle's own
 * chain view.
 * @returns {Promise<{ kind: 'imported'|'held'|'refused'|'retry', code?: string }>} retry when the
 *   failure was this node's or the chain's, not the outcome's
 */
async function importOne({ didHash, txHash, chainId, checkedAtBlock, signed, packetId }, peer) {
  const settledOn = chainId === Number(cfg.expectedChainId) ? null : chainId;
  const held = payerOutcomeFor(didHash, txHash, signed.payer, settledOn);
  if (held) {
    // Not checked, so not proof the payer signed both, and anyone serving it raises the count: a
    // peer serving something other than what this oracle holds is worth a look either way. What
    // is held stays; it is final.
    if (held.outcome !== signed.outcome) {
      metrics.inc('payerOutcomeConflicts');
      console.warn(`[oracle] peer ${peer} serves outcome ${signed.outcome} for ${txHash} from ${signed.payer}; this oracle holds ${held.outcome}`);
    }
    // The same negative, taken by the peer at an earlier block than here (adoptEarlierAcceptance).
    if (signed.outcome === payerOutcome.NOT_DELIVERED && Number.isInteger(held.checkedAtBlock) && checkedAtBlock < held.checkedAtBlock
        && payerOutcomeHashOf(didHash, txHash, { ...held, payer: signed.payer }, settledOn) === payerOutcomeHashOf(didHash, txHash, signed, settledOn)) {
      const moved = await adoptEarlierAcceptance({ didHash, txHash, signed, checkedAtBlock, settledOn, held });
      if (moved === null) return { kind: 'retry', code: 'rpc_error' };
      if (moved) {
        console.log(`[oracle] payer outcome import: ${peer} took the negative on ${txHash} at block ${checkedAtBlock}, before this oracle did; its hold now runs from there`);
        return { kind: 'held', moved: true };
      }
    }
    return { kind: 'held' };
  }
  if (signed.outcome === payerOutcome.NOT_DELIVERED && payerOutcomeCfg.mode !== 'both') {
    return { kind: 'refused', code: 'negative_not_accepted' };
  }
  const pc = settledOn === null ? null : paymentChainsCfg.byId.get(settledOn);
  // A restart starts every peer from the beginning, and switching a chain on takes one.
  if (settledOn !== null && pc?.mode !== 'on') return { kind: 'refused', code: 'payment_chain_off' };
  let info;
  try {
    info = await chain.getAgentInfo(didHash);
  } catch (err) {
    console.warn(`[oracle] payer outcome import: chain read failed for ${didHash}: ${err.message}`);
    return { kind: 'retry', code: 'rpc_error' };
  }
  // The peer saw the agent registered; this node may not have caught up.
  if (!info || Number(info.registeredAt) === 0) return { kind: 'retry', code: 'unknown_agent' };
  let credited;
  try {
    credited = pc
      ? await paymentOnChain(pc, didHash, info, txHash)
      : await payments.verifyPayment({ provider: chain.getProvider(), cfg: paymentCfg }, txHash, info.agentAddress);
  } catch (err) {
    // The peer saw this payment confirmed. This node not answering, or not seeing it yet, is
    // not the outcome's fault.
    if (['rpc_error', ...NOT_YET].includes(err.code)) return { kind: 'retry', code: err.code };
    return { kind: 'refused', code: err.code || 'payment_invalid' };
  }
  // On a payment chain the agent today: its operators are judged as the scan judges them (admitPayerOutcome), since
  // the chain's blocks are not the registry's.
  let atPayment = info;
  try {
    if (!pc) atPayment = await agentAtPayment(didHash, credited);
    if (Number(atPayment.registeredAt) === 0) return { kind: 'refused', code: 'before_registration' };
    const bond = await bondedByPayment(didHash, credited, atPayment, pc, info);
    if (bond === 'no') return { kind: 'refused', code: 'before_bond' };
    if (bond === 'unread') return { kind: 'retry', code: 'bond_not_seen' };
  } catch (err) {
    console.warn(`[oracle] payer outcome import: chain read failed for ${didHash}: ${err.message}`);
    return { kind: 'retry', code: 'rpc_error' };
  }
  const r = await admitPayerOutcome({ didHash, credited, info: atPayment, signed, packetId, pc }, { peerBlock: checkedAtBlock });
  if (r.status === 200) return { kind: 'imported' };
  if (r.status === 502 || r.status === 503) return { kind: 'retry', code: r.body.code };
  return { kind: 'refused', code: r.body.code };
}

/**
 * A negative this oracle took at a later block than a peer did. Its hold runs from the first operator's acceptance
 * (ADR 0011, section 4), so this one moves to the peer's block once it has checked the outcome there as an import is
 * checked: after the payment, the deadline not passed, and the signature valid at that block. The hold keeps its
 * length and now ends sooner, so a refund found after the new end no longer cures and is read again; a read that
 * found no refund still holds.
 * @returns {Promise<boolean|null>} whether it moved, or null when this node could not read the chain
 */
async function adoptEarlierAcceptance({ didHash, txHash, signed, checkedAtBlock, settledOn, held }) {
  const e = getPaymentEvents(didHash).find((x) => x.payerOutcome && (x.chainId ?? null) === settledOn
    && x.txHash === String(txHash).toLowerCase() && String(x.payer).toLowerCase() === signed.payer.toLowerCase());
  if (!e || !(checkedAtBlock >= Number(e.blockNumber))) return false;
  const pc = settledOn === null ? null : paymentChainsCfg.byId.get(settledOn);
  if (settledOn !== null && !pc) return false;
  const provider = pc ? paymentChains.boundedProvider(paymentChainProviders.get(pc.chainId)) : chain.getProvider();
  const blockMs = async (n) => {
    const ms = Number((await provider.getBlock(n))?.timestamp) * 1000;
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`no timestamp for block ${n}`);
    return ms;
  };
  let checkedAtMs;
  let verdict;
  let refundMs = null;
  try {
    checkedAtMs = await blockMs(checkedAtBlock);
    if (payerOutcome.checkedBlockProblem(signed, checkedAtMs)) return false;
    verdict = await payerOutcome.verifyImported({
      provider, dom: outcomeDomain(settledOn), msg: payerOutcome.message(didHash, txHash, signed),
      signature: signed.signature, blockNumber: checkedAtBlock, headBlock: held.checkedAtBlock,
    });
    if (e.refundCheck?.final === true && e.refundCheck.refunded === true) refundMs = await blockMs(e.refundCheck.blockNumber);
  } catch (err) {
    console.warn(`[oracle] payer outcome import: could not check ${txHash} at block ${checkedAtBlock}: ${pc ? paymentChains.rpcError(err, pc.rpcUrl).message : err.message}`);
    return null;
  }
  if (!verdict.valid) return false;
  const rc = e.refundCheck;
  let refundCheck;
  if (rc?.final === true) {
    const was = rc.holdEndMs - negativeHold.holdStartMs(e);
    const length = Number.isFinite(was) ? was : negativeHoldCfg.holdMs;
    const holdEndMs = negativeHold.holdStartMs({ ...e, payerOutcome: { ...e.payerOutcome, checkedAtMs } }) + length;
    refundCheck = rc.refunded === true && refundMs > holdEndMs ? null : { ...rc, holdEndMs };
  }
  return setPayerOutcomeCheck(didHash, txHash, signed.payer, settledOn, { checkedAtBlock, checkedAtMs }, refundCheck);
}

/**
 * Whether the chain an outcome's payment settled on answers this node at all: its block number, in time. A retry
 * for a failed read is the outcome's stall only when it does.
 */
async function chainAnswers(chainId) {
  const settledOn = chainId === Number(cfg.expectedChainId) ? null : chainId ?? null;
  const provider = settledOn === null ? chain.getProvider() : paymentChainProviders.get(settledOn);
  if (!provider) return true;
  try {
    await paymentChains.withDeadline(() => provider.getBlockNumber());
    return true;
  } catch {
    return false;
  }
}

/**
 * Imports what `peer` has taken since this oracle last asked, counting into `tally` as it goes so
 * that what it did before a failure is still saved. Throws when the peer cannot be read.
 */
async function importFromPeer(peer, tally) {
  const state = peerImports.get(peer) ?? { cursor: 0, stalls: 0 };
  peerImports.set(peer, state);
  const until = Date.now() + IMPORT_MS_PER_RUN;
  let checks = 0;
  for (let page = 0; ; page += 1) {
    // Out of pages with more to read: the next run carries on from the cursor, and says why this
    // one stopped, as the other limits do.
    if (page === IMPORT_PAGES_PER_RUN) {
      tally.stopped = 'pages';
      return;
    }
    if (Date.now() > until) {
      tally.stopped = 'time';
      return;
    }
    const { outcomes, more } = await payerOutcome.fetchOutcomesPage(peer, state.cursor);
    let moved = false;
    for (const raw of outcomes) {
      const parsed = payerOutcome.parseServed(raw);
      if (!parsed.ok) {
        tally.refused += 1;
        metrics.inc('payerOutcomeImportRefused');
        console.warn(`[oracle] payer outcome import: ${peer} served an unusable item: ${parsed.error}`);
        continue;
      }
      const item = parsed.value;
      // Served in order, so anything at or before the cursor is a repeat.
      if (item.acceptedAt <= state.cursor) continue;
      // Passed over without moving the cursor, so it cannot hide what comes after it. A peer
      // serving it again is refused again, each run.
      if (item.acceptedAt > Date.now() + IMPORT_MAX_FUTURE_MS) {
        tally.refused += 1;
        metrics.inc('payerOutcomeImportRefused');
        console.warn(`[oracle] payer outcome import: refused ${item.txHash} from ${peer}: accepted_in_future (${new Date(item.acceptedAt).toISOString()})`);
        continue;
      }
      if (checks >= IMPORT_CHECKS_PER_RUN || Date.now() > until) {
        tally.stopped = checks >= IMPORT_CHECKS_PER_RUN ? 'budget' : 'time';
        return;
      }
      let r = await importOne(item, peer);
      if (r.kind === 'retry') {
        // This node's own RPC not answering says nothing about the outcome. The run stops without counting it a
        // stall, so an outage costs time, not the outcomes it covers.
        if (r.code === 'rpc_error' && !(await chainAnswers(item.chainId))) {
          metrics.inc('payerOutcomeImportErrors');
          tally.stopped = 'rpc_down';
          return;
        }
        state.stalls += 1;
        if (state.stalls < IMPORT_MAX_STALLS) {
          metrics.inc('payerOutcomeImportErrors');
          tally.stopped = r.code;
          return;
        }
        console.warn(`[oracle] payer outcome import: passing over ${item.txHash} from ${peer} after ${IMPORT_MAX_STALLS} runs (${r.code})`);
        r = { kind: 'refused', code: r.code };
      }
      state.stalls = 0;
      state.cursor = item.acceptedAt;
      moved = true;
      if (r.kind === 'held') {
        if (r.moved) tally.moved += 1;
        continue;
      }
      checks += 1;
      if (r.kind === 'imported') {
        tally.imported += 1;
        metrics.inc('payerOutcomesImported');
      } else {
        tally.refused += 1;
        metrics.inc('payerOutcomeImportRefused');
        console.warn(`[oracle] payer outcome import: refused ${item.txHash} from ${peer}: ${r.code}`);
      }
    }
    if (!more || !moved) break;
  }
}

/** Imports payer-signed outcomes from every configured peer, then saves once. */
async function importPayerOutcomes() {
  let changed = false;
  for (const peer of payerOutcomeCfg.peers) {
    const t = { imported: 0, refused: 0, moved: 0, stopped: null };
    try {
      await importFromPeer(peer, t);
      console.log(
        `[oracle] payer outcomes from ${peer}: ${t.imported} imported, ${t.refused} refused` +
        (t.moved ? `, ${t.moved} held from the peer's earlier acceptance` : '') +
        (t.stopped ? `, stopped early (${t.stopped})` : ''),
      );
    } catch (err) {
      metrics.inc('payerOutcomeImportErrors');
      console.warn(`[oracle] payer outcome import from ${peer} failed after ${t.imported} imported: ${err.message}`);
    }
    changed = changed || t.imported + t.refused + t.moved > 0;
  }
  // A refused outcome may still have credited its payment's legs.
  if (changed) persistState();
}

/**
 * The signing domain, as /evidence and /outcomes serve it. An outcome on a payment chain's payment
 * is signed in the same domain with that chain's id, which is served beside it.
 */
const servedDomain = () => ({
  name: 'Sigvara',
  version: '1',
  chainId: cfg.expectedChainId,
  verifyingContract: payerOutcome.domain(cfg.expectedChainId, cfg.reputationAddress).verifyingContract,
});

function outcomeSource(event) {
  if (event.payerOutcome) return 'payer_signed';
  return typeof event.success === 'boolean' ? 'credentialed' : null;
}

/** What the /evidence body says before its list of payments: the same on every page of an agent's evidence. */
function evidenceHead(didHash, events, root) {
  return {
    didHash,
    evidenceRoot: root,
    count: events.length,
    // Exactly what the root commits to, in leaf order, so nobody has to read this
    // service's source to know which fields are covered. counterauditPacketId is
    // deliberately absent: it identifies an independently timestamped record of the
    // same work, which a verifier fetches and checks for themselves, and committing
    // to it would have changed the leaf format and made roots already published on
    // chain unreproducible.
    // `success` is served as true, false or null and enters the leaf as a uint8:
    // 0 failed, 1 succeeded, 2 not reported. The third state is what a payment found
    // by scanning the chain carries, since no outcome for it exists anywhere. Encoding
    // it as a boolean made it collide with a reported failure, which the score counts
    // very differently, so the root stopped covering the arithmetic it commits to.
    committedFields: ['txHash', 'payer', 'amount', 'settledAt', 'success'],
    // A payment that settled on a payment chain (ADR 0009) commits to its chain first, and enters
    // a score only once it is older than that chain's delay. Both are here so a verifier can rebuild
    // the leaf and tell which payments a root made at a given time covers.
    ...(paymentChainsCfg.chains.length ? {
      paymentChainCommittedFields: ['chainId', 'txHash', 'payer', 'amount', 'settledAt', 'success'],
      paymentChains: paymentChainsCfg.chains.map((c) => ({ chainId: c.chainId, delaySeconds: c.delayMs / 1000 })),
      // With a chain on, a proposal's evidence is what counted by a whole minute at most this long
      // before it (payment-chains.cutFor). Absent while every chain is in shadow, which changes nothing.
      ...(paymentChains.active(paymentChainsCfg) ? {
        evidenceCut: { quantumSeconds: paymentChains.CUT_QUANTUM_MS / 1000, windowSeconds: paymentChains.AUDIT_WINDOW_MS / 1000 },
      } : {}),
    } : {}),
    // What each payer signed over, so a verifier can check a served payload without knowing
    // this deployment. outcomeSource is this oracle's own label, not part of the leaf.
    ...(payerOutcomeCfg.publish ? { payerOutcomeDomain: servedDomain() } : {}),
    // Served beside the leaf but never checked by this oracle beyond its shape. A token
    // holder supplied it, or whoever carried a payer-signed outcome; nothing here fetched the
    // packet or confirmed that it records this payment or outcome, so it is a pointer, not
    // proof, and says so in the response. For a payer-signed outcome it can be checked:
    // CounterAudit's public proof names the EIP-712 hash of the outcome it sealed.
    unverifiedFields: ['counterauditPacketId'],
  };
}

/**
 * One payment as /evidence lists it, the leaf at `i` of `tree`.
 *
 * The leaf is derivable from the payment, so a verifier rebuilds it rather than
 * trusting the one served here; it is included to make that comparison easy.
 */
function evidenceEntry(e, i, tree) {
  return {
    ...(e.chainId != null ? { chainId: e.chainId } : {}),
    txHash: e.txHash ?? null,
    payer: e.payer,
    amount: e.amount,
    settledAt: merkle.settledSeconds(e),
    success: e.success,
    // Who the outcome is the word of (docs/adr/0006-payer-signed-outcomes.md): the payer, by a
    // signature anyone can check, or a credential holder. null when there is none.
    outcomeSource: outcomeSource(e),
    // A payer's "not delivered" (ADR 0011): when it counts from, and the refund that cured it if one did.
    // `success` above is how it reads in this evidence, null until it counts. Not part of the leaf.
    ...(e.payerOutcome?.outcome === negativeHold.NOT_DELIVERED ? {
      payerNegative: {
        countsFrom: Number.isFinite(negativeHold.countsFromMs(e, negativeHoldCfg))
          ? new Date(negativeHold.countsFromMs(e, negativeHoldCfg)).toISOString() : null,
        settled: e.refundCheck?.final === true,
        refundTx: e.refundCheck?.txHash ?? null,
      },
    } : {}),
    leaf: tree.leaves[i],
    proof: merkle.proofFor(tree, i),
    // Not part of the leaf and not verified here. See committedFields and unverifiedFields above.
    ...(e.packetId ? { counterauditPacketId: e.packetId } : {}),
    // The payer's signed payload, so a verifier can check that the committed outcome is one
    // the payer signed. Served only where publishing is switched on (see payer-outcome.js).
    ...(e.payerOutcome && payerOutcomeCfg.publish ? { payerOutcome: e.payerOutcome } : {}),
  };
}

// Payments serialized between pauses while a body is built: a few milliseconds of work at a time.
const EVIDENCE_SLICE = 256;
// The most payments one page of /evidence lists (?offset=&limit=).
const EVIDENCE_PAGE_MAX = 1000;

/**
 * The /evidence body for an agent, as a JSON string.
 *
 * Built once per (agent, payment set). Everything here is a pure function of `events`,
 * which is why it caches cleanly: the tree, every proof and the serialization are
 * O(E log E) work that does not change until a payment is credited or pruned.
 *
 * Built a slice at a time with other work let in between, where it was one JSON.stringify: 2.95 s with the event loop
 * held for an agent at the cap of 25,000 payments, and /health waited 2.7 s behind one (performance review,
 * 15 November). The bytes are the ones JSON.stringify gave for the whole object.
 */
async function buildEvidenceBody(didHash, events) {
  // Payments a reorganization removed (ADR 0012): read again once final and no longer on the chain, so they leave
  // the evidence from `removedAt`. A root made before that still holds them. Absent when there are none.
  const tail = JSON.stringify(removedBody(didHash));
  const tree = await merkle.treeOf(events);
  const head = JSON.stringify(evidenceHead(didHash, events, tree.root));
  const parts = [head.slice(0, -1), ',"evidence":['];
  for (let i = 0; i < events.length; i += EVIDENCE_SLICE) {
    if (i > 0) await new Promise((resolve) => setImmediate(resolve));
    const slice = [];
    for (let j = i; j < Math.min(events.length, i + EVIDENCE_SLICE); j += 1) slice.push(JSON.stringify(evidenceEntry(events[j], j, tree)));
    parts.push((i > 0 ? ',' : '') + slice.join(','));
  }
  parts.push(']', tail === '{}' ? '' : `,${tail.slice(1, -1)}`, '}');
  return parts.join('');
}

/** Payments `offset` to `offset + limit` of the body, with what the body says before them; `next` is where the next page starts. */
async function evidencePageBody(didHash, events, offset, limit) {
  const removed = removedBody(didHash);
  const tree = await merkle.treeOf(events);
  const end = Math.min(events.length, offset + limit);
  const evidence = [];
  for (let i = offset; i < end; i += 1) evidence.push(evidenceEntry(events[i], i, tree));
  return JSON.stringify({ ...evidenceHead(didHash, events, tree.root), offset, next: end < events.length ? end : null, evidence, ...removed });
}

function removedBody(didHash) {
  const removed = getPaymentEvents(didHash).filter((e) => e.removedAt != null);
  if (!removed.length) return {};
  return {
    removed: removed.map((e) => ({
      txHash: e.txHash,
      payer: e.payer,
      amount: e.amount,
      settledAt: merkle.settledSeconds(e),
      blockNumber: e.blockNumber ?? null,
      removedAt: new Date(e.removedAt).toISOString(),
      reason: e.removedWhy ?? null,
    })),
  };
}

// The rate-limit bucket for a request: who is asking, and which kind of route. One bucket
// for every route let a client flood a cheap or expensive read and use up the allowance of
// the one that mattered. /divergence is the case: the watcher polls it, and a bucket shared
// with /evidence and /score meant anyone could make the watcher's poll fail with a 429.
const rateKey = (req, cls) => `${cls}|${clientKey(req, isTrustedProxy)}`;

/**
 * Over this caller's limit for `bucket`? When true the 429 has already been sent and the route should
 * return. Nine routes carried this block word for word. The badge route keeps its own check on purpose,
 * because it limits only a cache miss.
 */
const overLimit = (req, res, bucket) => {
  if (!rateLimited(rateKey(req, bucket))) return false;
  metrics.inc('rateLimitHits');
  json(res, 429, { error: 'Rate limited' });
  return true;
};

/**
 * The reply to a flag, a resolve or a link: a change that is answered on the strength of having been recorded.
 * 200 when the state file has it. 202 with `durable: false` when the save failed, because a restart before the
 * next good save loses what the caller was told, which is what /attest says too. A flag or a resolve is resent
 * safely only with the requestId it was first sent with (see rememberReply): without one, a flag sent twice is
 * two flags, and a resolve sent twice clears another one. A link sets the same value again, so it can be.
 */
const savedReply = (res, durable, body) => {
  if (!durable) metrics.inc('writesNotDurable');
  return json(res, durable ? 200 : 202, durable ? body : { ...body, durable: false });
};

/*
 * The replies to /flag and /flag/resolve sent with a requestId, by credential, so a request sent again after
 * its reply was lost is answered with that reply and changes nothing. Neither is idempotent: a second flag
 * costs the agent two more points, and a second resolve clears another flag. In memory, so a restart forgets
 * them; kept a day, and at most REPLY_MEMORY_SIZE per credential, the oldest going first.
 */
const REPLY_MEMORY_MS = 24 * 3600_000;
const REPLY_MEMORY_SIZE = 1000;
const repliesByCaller = new Map();

/** A requestId as given: undefined when there is none, false when it is not 1 to 128 characters of text. */
const parseRequestId = (v) => (v === undefined || v === null ? undefined
  : typeof v === 'string' && v.length >= 1 && v.length <= 128 ? v : false);

function rememberedReply(caller, key, now = Date.now()) {
  const hit = repliesByCaller.get(caller)?.get(key);
  return hit && now - hit.at < REPLY_MEMORY_MS ? hit.body : null;
}

function rememberReply(caller, key, body, now = Date.now()) {
  let mine = repliesByCaller.get(caller);
  if (!mine) repliesByCaller.set(caller, (mine = new Map()));
  // Oldest first: drop what has expired, and make room.
  for (const [k, v] of mine) {
    if (mine.size < REPLY_MEMORY_SIZE && now - v.at < REPLY_MEMORY_MS) break;
    mine.delete(k);
  }
  mine.set(key, { at: now, body });
}

/** The first reply again, marked as such. Durable as the last save was, which came after the change. */
const replayReply = (res, body) => savedReply(res, getLastPersist().ok, { ...body, replayed: true });

async function handleRequest(req, res) {
  metrics.inc('httpRequests');
  // Only a path-form target whose path is already canonical is answered. See
  // parseRequestTarget for the three ways a raw request line used to get past a proxy's
  // allowlist or end the process.
  const url = parseRequestTarget(req.url, `http://localhost:${cfg.port}`);
  if (!url) {
    metrics.inc('httpBadTargets');
    return json(res, 400, { error: 'bad request target' });
  }
  const { pathname } = url;

  /* HEAD is routed as GET.
   *
   * Without this every HEAD fell through to the catch-all 404, so an uptime monitor
   * probing /health with the default HEAD read a healthy service as down. HTTP also
   * requires HEAD wherever GET is offered.
   *
   * Node suppresses the response body for HEAD by itself, so routing is the whole fix
   * and the handlers below need no special case. Only the read routes see this: the
   * POST routes keep testing req.method directly, so HEAD cannot reach a write.
   */
  const readMethod = req.method === 'HEAD' ? 'GET' : req.method;

  // GET /health — extended for production alerting
  if (readMethod === 'GET' && pathname === '/health') {
    // Never awaited. /health has to answer while the thing it reports on is broken,
    // which is exactly when an unreachable RPC would make it hang.
    const externalState = external.chainState();
    external.refreshChainId(EXTERNAL_RECHECK_MS).catch(() => {});
    const lastEpoch = metrics.get('lastSuccessfulEpochMs');
    const timeSinceLastEpoch = lastEpoch ? Date.now() - lastEpoch : null;
    // A probe up to five seconds old: this route is public and unmetered, and each probe is a
    // synchronous mkdir, write and unlink.
    const storeWritable = isStatePathWritable(5_000);
    // What the last write actually did, beside whether the path looks writable. The
    // probe writes a handful of bytes and deletes them, so it passes while a real state
    // file fails to land for want of space. Unhealthy on a failed persist because the
    // attest path has already taken somebody's word on the strength of it (202, durable: false).
    const persisted = getLastPersist();

    const healthy = storeWritable
      && persisted.ok
      && !scoringIsStale({
        lastEpochMs: lastEpoch, nowMs: Date.now(), uptimeMs: metrics.uptimeSeconds() * 1000, epochMs: cfg.epochMs,
      });

    return json(res, healthy ? 200 : 503, {
      ok: healthy,
      epochMs: cfg.epochMs,
      uptimeSeconds: metrics.uptimeSeconds(),
      lastSuccessfulEpochMs: lastEpoch,
      timeSinceLastEpochMs: timeSinceLastEpoch,
      storeWritable,
      statePersisted: persisted.ok,
      lastPersistMs: persisted.at,
      // 'file', 'fresh', or 'backup' when the state file was unusable and the previous save
      // was used instead, which is a recovery somebody should hear about.
      stateSource: getLoadReport().source,
      // Payment events held against the caps in store.js, and payments the caps refused since start.
      paymentLedger: ledgerStatus(),
      // The agents the registry scan holds, each from its first bond, which are the ones read and scanned for
      // (ADR 0013). Two operators should agree once both have read the same blocks.
      agents: chain.agentCounts(),
      // Held credits a reorganization removed (ADR 0012). Should be 0; the watcher alerts when it grows.
      creditsRemoved: removedCredits(),
      // A checker's: when the divergence watcher last read its list, in ms, or null since this process started.
      ...(cfg.checkerMode ? { watcherSeenMs: watcherSeenAt } : {}),
      // The chain the RPC was last seen on, and the one this oracle was configured for. Null
      // until the first check, and the expected one is null when EXPECTED_CHAIN_ID is unset.
      chainId: seenChainId,
      expectedChainId: cfg.expectedChainId,
      attestCooldownMs: ATTEST_COOLDOWN_MS,
      epochRunning,
      commit: runningCommit(),
      // Whether the ERC-8004 feed is wired at all.
      //
      // externalScore renders as 0 in three unrelated situations: the operator never
      // configured EXTERNAL_*, the agent is not linked to an 8004 id, or it is linked
      // and has no feedback this oracle recognizes. Those call for completely
      // different responses and the score cannot tell them apart, so the first one is
      // answered here instead of being guessed at.
      // 'disabled' | 'configured' | 'unreachable'. The last one used to be invisible:
      // the old check could not distinguish a working feed from one pointed at a dead
      // host, and reported success for both.
      externalFeed: externalState.status,
      // Which chain the feed is really reading. The value that would have caught a
      // stale container holding an RPC for a different chain in one request.
      externalChainId: externalState.chainId,
      // 'disabled' | 'configured'. Reported for the same reason as the external feed:
      // a reader nobody enabled and a reader pointed at the wrong chain both produce no
      // jobs, and only one of those is fine.
      // 'enabled' | 'disabled', and how far it has got. Reported for the same reason
      // the external feed's chain id is: a scanner nobody enabled and a scanner stuck
      // 200,000 blocks behind both produce no new evidence, and only one is fine.
      paymentScan: paymentScanCfg.enabled ? 'enabled' : 'disabled',
      paymentScanBlock: (getPaymentScanState() || {}).lastBlock ?? null,
      // Each payment chain (ADR 0009): its mode and delay, which both operators must share, how far
      // its scan has reached, and what the last scan found; and what held back the last epoch, if
      // anything did. Absent when there are none.
      ...(paymentChainsCfg.chains.length ? {
        paymentChains: paymentChains.publicView(paymentChainsCfg, getPaymentChainScanState, lastPaymentChainScans),
        paymentChainHold: lastEpochHold,
      } : {}),
      jobsFeed: jobs.enabled(jobsCfg) ? 'configured' : 'disabled',
      jobsRegistry: jobsCfg.registry || null,
      jobsChainId,
      // When an unchanged score is proposed again (SCORE_REFRESH_HOURS) and how many proposals an epoch may send
      // (MAX_WRITES_PER_EPOCH), which both operators must share.
      writePolicy: { scoreRefreshHours: cfg.scoreRefresh.seconds / 3600, maxWritesPerEpoch: cfg.maxWritesPerEpoch },
    });
  }

  // GET /metrics — Prometheus text format
  if (readMethod === 'GET' && pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
    return res.end(metrics.toPrometheusText({ evidenceCache: evidenceCache.stats() }));
  }

  // POST /epoch  — trigger a manual run (useful for testing)
  if (req.method === 'POST' && pathname === '/epoch') {
    // Metered before it is authorised, so that guessing at a token is throttled as well.
    if (overLimit(req, res, 'write')) return;
    // Gated: a manual epoch submits on-chain tx's paid from the oracle wallet, so
    // it must not be triggerable by anyone who can reach the port.
    const caller = identifyCaller(req.headers, cfg.credentials);
    if (!caller) return json(res, 401, { error: 'Unauthorized' });
    if (!mayUse(cfg.scopes, caller, 'epoch')) return json(res, 403, { error: 'Forbidden' });
    if (epochRunning) return json(res, 409, { error: 'Epoch already running' });
    runEpoch().catch(err => console.error('[oracle] manual epoch error:', err.message));
    return json(res, 202, { message: 'Epoch started' });
  }

  // OPTIONS /attest: the CORS preflight. A browser posting JSON to another origin sends this
  // first, and sends the POST only if the answer is a 2xx. The proxy in front adds the CORS
  // headers for this path (Caddyfile.oracle.example), but the request fell through to the
  // 404 below, so no page could post an outcome. Nothing is read or written here.
  if (req.method === 'OPTIONS' && pathname === '/attest') {
    res.writeHead(204);
    return res.end();
  }

  // POST /attest  — body: { didHash, success, attester }
  // attester: unique ID for the party submitting the attestation (e.g. client address, API key hash).
  // Used for dedupe/cooldown: the same attester cannot attest the same agent within ATTEST_COOLDOWN_MS.
  if (req.method === 'POST' && pathname === '/attest') {
    if (overLimit(req, res, 'write')) return;
    try {
      const body = await readBody(req, ATTEST_MAX_BODY_SIZE);
      const { success, packetId } = body;

      // An outcome the payer signed (docs/adr/0006-payer-signed-outcomes.md). The signature is
      // the credential, so whoever carries it needs no token and no say in what it records.
      let signedOutcome = null;
      if (body.payerOutcome !== undefined && body.payerOutcome !== null) {
        if (success !== undefined && success !== null) {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: 'give success or payerOutcome, not both', code: 'bad_payer_outcome' });
        }
        if (payerOutcomeCfg.mode === 'off') {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: 'this oracle does not take payer-signed outcomes', code: 'payer_outcomes_off' });
        }
        const parsed = payerOutcome.parse(body.payerOutcome);
        if (!parsed.ok) {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: parsed.error, code: 'bad_payer_outcome' });
        }
        // Negatives wait for a challenge process (ADR 0006, section 5).
        if (parsed.value.outcome === payerOutcome.NOT_DELIVERED && payerOutcomeCfg.mode !== 'both') {
          metrics.inc('attestRejectedOther');
          return json(res, 400, {
            error: 'this oracle takes only "delivered" from payers for now',
            code: 'negative_not_accepted',
          });
        }
        signedOutcome = parsed.value;
      }

      // The chain the payment settled on, which only an outcome the payer signed may name (ADR 0009,
      // section 7). Left out, or naming the scored chain, it is the scored chain.
      const namedChain = payerOutcome.chainIdOf(body.payment?.chainId);
      if (namedChain === undefined) {
        metrics.inc('attestRejectedOther');
        return json(res, 400, { error: 'payment.chainId must be a chain id', code: 'bad_chain_id' });
      }
      const settledOn = namedChain === Number(cfg.expectedChainId) ? null : namedChain;
      let pc = null;
      if (settledOn !== null) {
        if (!signedOutcome) {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: 'payment.chainId goes with a payerOutcome', code: 'bad_chain_id' });
        }
        pc = paymentChainsCfg.byId.get(settledOn) ?? null;
        if (pc?.mode !== 'on') {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: `this oracle does not count payments on chain ${settledOn}`, code: 'payment_chain_off' });
        }
      }

      /* Authorisation depends on what is being claimed, so it is decided after the
       * body is read rather than before.
       *
       * A positive attestation backed by a verified payment carries its own
       * credential and needs no token: that is what lets a counterparty say "this
       * agent did work for me" without asking us for anything. A negative one still
       * needs the token, because it lowers the score directly and the payment proves
       * only that money moved. See mayAttestUnauthenticated.
       *
       * Reading the body before authorising widens the unauthenticated surface to a
       * 1 MB JSON parse, which the rate limit above already bounds.
       */
      const caller = identifyCaller(req.headers, cfg.credentials);
      // A credential restricted to other scopes is refused outright, not treated as a
      // stranger: it presented a token, and what it may do with it is the operator's rule.
      if (caller && !mayUse(cfg.scopes, caller, 'attest')) {
        return json(res, 403, { error: 'Forbidden' });
      }
      if (!signedOutcome && !mayAttestUnauthenticated(success, payments.required(paymentCfg)) && !caller) {
        return json(res, 401, {
          error: 'Unauthorized',
          detail: 'a positive, payment-verified attestation needs no token; anything else does',
        });
      }

      // true, false, or left out. Anything else is refused rather than guessed at: the tally
      // below used to count the string "false" as a success, because it is truthy.
      if (success !== undefined && success !== null && typeof success !== 'boolean') {
        metrics.inc('attestRejectedOther');
        return json(res, 400, { error: 'success must be true, false or omitted' });
      }

      /* What an outcome is worth depends on who reports it.
       *
       * A credential holder is a party this oracle has agreed to hear from: CounterAudit,
       * which audited the work, or the operator's own tooling. Its outcome is recorded.
       *
       * Anyone else holds only a settlement hash, and a settlement hash is public. It proves
       * that money moved to the agent, not that the person naming it paid, and not that the
       * work went well. Taking their `success` at its word let an agent's operator file
       * "success" against every one of its customers' payments before anyone else could, and
       * the first credit for a settlement is final. So a stranger's attestation still records
       * the payment, as evidence of fee volume and tenure, and records no outcome, which is
       * exactly what a payment found by the scan carries. A credential holder can still give
       * that payment its outcome afterwards.
       *
       * `caller` is truthy for a matched credential and in the open mode a loopback bind may
       * run in, where there are no credentials at all.
       */
      const outcome = caller && typeof success === 'boolean' ? success : null;

      let attester = body.attester;
      if (!body.didHash) {
        metrics.inc('attestRejectedOther');
        return json(res, 400, { error: 'didHash required' });
      }
      const didHash = parseDidHash(body.didHash);
      if (!didHash) {
        metrics.inc('attestRejectedOther');
        return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
      }
      // A credential confined to other agents is refused here, as one without the scope is above. The first
      // outcome on a payment is final, so letting it through would let it file ahead of the auditor.
      if (caller && !mayActOn(cfg.agents, caller, didHash)) {
        return json(res, 403, { error: 'Forbidden' });
      }
      // A leg that already holds its payer's outcome is refused before any chain read: the
      // answer cannot change, and otherwise every replay costs this oracle's node the full check.
      if (signedOutcome && typeof body.payment?.txHash === 'string'
        && hasPayerOutcome(didHash, body.payment.txHash, signedOutcome.payer, settledOn)) {
        metrics.inc('attestRejectedPayment');
        return json(res, 409, {
          error: 'the payer has already signed an outcome for this payment',
          code: 'outcome_recorded',
          ...heldOutcomeReply(didHash, body.payment.txHash, signedOutcome, settledOn),
        });
      }
      // A settlement already credited to this agent, offered again with no outcome to add, is refused before any
      // chain read, as the 409 below refuses it after six. Anyone can copy one from /evidence. Both paths credit
      // every qualifying sender of a transaction together (planCredits, verifyPayment), so one live credit means
      // the other legs were credited or refused with it.
      const offeredTx = typeof body.payment?.txHash === 'string' && TX_HASH.test(body.payment.txHash)
        ? body.payment.txHash.toLowerCase() : null;
      if (offeredTx && !signedOutcome && outcome === null && payments.required(paymentCfg)
        && getPaymentEvents(didHash).some((e) => e.chainId == null && e.txHash === offeredTx && e.removedAt == null)) {
        metrics.inc('attestRejectedPayment');
        return json(res, 409, { error: 'this settlement has already been credited', code: 'replayed' });
      }
      // A signature that recovers to someone other than the payer, from a payer with no code to vouch for it, is
      // refused for one read where the checks below take nine. An address with code is asked below, at the block
      // its answer is pinned to (verifySignature), as before.
      if (offeredTx && signedOutcome && payments.required(paymentCfg)) {
        const signedMsg = payerOutcome.message(didHash, offeredTx, signedOutcome);
        if (!payerOutcome.recover(outcomeDomain(settledOn), signedMsg, signedOutcome.signature).valid) {
          let code;
          try {
            code = await (pc ? paymentChains.boundedProvider(paymentChainProviders.get(pc.chainId)) : chain.getProvider())
              .getCode(signedOutcome.payer);
          } catch (err) {
            metrics.inc('paymentRpcErrors');
            console.warn(`[oracle] /attest code read failed for ${didHash}: ${pc ? paymentChains.rpcError(err, pc.rpcUrl).message : err.message}`);
            return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
          }
          if (!code || code === '0x') {
            metrics.inc('attestRejectedOther');
            return json(res, 400, { error: 'the signature is not the payer\'s for this outcome', code: 'bad_signature' });
          }
        }
      }
      // Only needed when payments are off; otherwise it comes from the transfer.
      if (!attester && !payments.required(paymentCfg)) {
        metrics.inc('attestRejectedOther');
        return json(res, 400, { error: 'attester required (unique ID for the attestation source)' });
      }

      // With verification on, the attester is whoever actually paid, taken from the
      // settlement transfer. The `attester` field in the body is ignored: letting a
      // caller name themselves is what made attestations free to manufacture.
      let credited = null;
      // Declared here, not inside the block, because the per-leg self-payment check further
      // down reads it. It was declared inside, so every attestation with verification on
      // threw a ReferenceError at that line and was answered 400: nothing was credited, and
      // no test covered the route.
      let info = null;
      let atPayment = null;
      if (payments.required(paymentCfg)) {
        const txHash = body.payment && body.payment.txHash;
        try {
          info = await chain.getAgentInfo(didHash);
        } catch (err) {
          // The provider's message can carry the RPC URL, key and all, so it is logged
          // here and never sent to a caller who needed no token to get this far.
          metrics.inc('attestRejectedOther');
          console.warn(`[oracle] /attest chain read failed for ${didHash}: ${err.message}`);
          return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
        }
        if (!info || Number(info.registeredAt) === 0) {
          metrics.inc('attestRejectedOther');
          return json(res, 400, { error: 'unknown didHash' });
        }
        try {
          credited = pc
            ? await paymentOnChain(pc, didHash, info, txHash)
            : await payments.verifyPayment(
              { provider: chain.getProvider(), cfg: paymentCfg },
              txHash,
              info.agentAddress
            );
        } catch (err) {
          // An RPC failure is not the caller's fault and must not be recorded as a
          // rejected attestation, or a flaky node would look like abuse.
          const rpc = err.code === 'rpc_error';
          metrics.inc(rpc ? 'paymentRpcErrors' : 'attestRejectedPayment');
          // Only an rpc_error quotes the provider (payments.js wraps its message), so it
          // is the one kept off the wire. The others are this oracle's own words.
          if (rpc) {
            console.warn(`[oracle] /attest payment check failed for ${didHash}: ${err.message}`);
            return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
          }
          // Not a refusal: a carrier should send it again (CounterAudit's outbox ends delivery on a 4xx). On the scored
          // chain too for a block not final yet (ADR 0012), which a carrier that sends as soon as it settles can meet.
          if ((pc && NOT_YET.includes(err.code)) || err.code === 'unconfirmed') {
            return json(res, 503, { error: err.message, code: err.code });
          }
          return json(res, 402, { error: err.message, code: err.code || 'payment_invalid' });
        }
        // Older than pruning keeps. Its record, and the key that refused it a second time, may be gone, so it is
        // refused for its age, before any outcome is filed on it.
        if (tooOldToCredit(credited.settledAt, undefined, didHash)) {
          metrics.inc('attestRejectedPayment');
          return json(res, 402, { error: SETTLEMENT_TOO_OLD, code: 'settlement_too_old' });
        }
        // On a payment chain the agent today: its operators are judged as the scan judges them (admitPayerOutcome),
        // since the chain's blocks are not the registry's.
        try {
          atPayment = pc ? info : await agentAtPayment(didHash, credited);
        } catch (err) {
          metrics.inc('paymentRpcErrors');
          console.warn(`[oracle] /attest chain read failed for ${didHash}: ${err.message}`);
          return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
        }
        if (Number(atPayment.registeredAt) === 0) {
          metrics.inc('attestRejectedPayment');
          return json(res, 402, { error: 'this payment was made before the agent registered', code: 'before_registration' });
        }
        let bond;
        try {
          bond = await bondedByPayment(didHash, credited, atPayment, pc, info);
        } catch (err) {
          metrics.inc('paymentRpcErrors');
          console.warn(`[oracle] /attest chain read failed for ${didHash}: ${err.message}`);
          return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
        }
        if (bond === 'no') {
          metrics.inc('attestRejectedPayment');
          return json(res, 402, { error: BEFORE_BOND, code: 'before_bond' });
        }
        if (bond === 'unread') return json(res, 503, { error: BOND_NOT_SEEN, code: 'bond_not_seen' });
        // A payer-signed outcome is checked on the signer's own leg (admitPayerOutcome), so an
        // operator's larger leg in the same transaction cannot block its customer's outcome.
        if (!signedOutcome && payments.isSelfPayment(credited.payer, atPayment)) {
          metrics.inc('attestRejectedPayment');
          return json(res, 402, {
            error: 'an agent cannot attest itself: the payer is its own operator or agent address',
            code: 'self_payment',
          });
        }
        attester = credited.payer;
      }

      if (signedOutcome) {
        // A packetId beside a payer-signed outcome is taken from whoever carried it, unlike the
        // credentialed path's. It names the CounterAudit packet that sealed this outcome, and it can
        // be checked against the payload served here (payerOutcome.packetIdOf). Whoever posts the
        // outcome first fixes it, as they fix the outcome, and only the payer and those it gave the
        // signature to can do that.
        const r = await admitPayerOutcome({
          didHash, credited, info: atPayment, signed: signedOutcome, packetId: payerOutcome.packetIdOf(packetId), pc,
        }, { client: clientKey(req, isTrustedProxy) });
        metrics.inc(r.metric);
        return json(res, r.status, r.body);
      }

      /* The cooldown throttles strangers. A credential holder reporting on a payment this
       * oracle has just verified is not spamming: the settlement is single-use and cost real
       * money, and the credential is the throttle. Exempting it also stops the cooldown being
       * used as a lock. It is keyed on the payer, anyone can submit a public settlement hash,
       * and an agent's operator could therefore arm it on every customer payment as it
       * happened and keep the auditor's report out indefinitely. With verification off every
       * caller holds a credential, so the cooldown there is untouched.
       */
      const throttled = !(credited && caller);
      if (throttled) {
        const cooldownCheck = checkAttestCooldown(attester, didHash);
        if (!cooldownCheck.allowed) {
          metrics.inc('attestRejectedCooldown');
          const remainingSec = Math.ceil(cooldownCheck.remainingMs / 1000);
          return json(res, 429, {
            error: 'Attestation cooldown active',
            attester,
            didHash,
            remainingSeconds: remainingSec,
            cooldownMs: ATTEST_COOLDOWN_MS,
          });
        }
      }

      // Whether this request put an outcome on a payment. Only meaningful when one was
      // credited; without verification there is no payment to hang an outcome on.
      let outcomeRecorded = false;
      if (credited) {
        // Credit after the cooldown check so a rejected attestation does not burn
        // the receipt; the payer can retry once the cooldown clears.
        // packetId is optional corroboration: an identifier for a tamper-evident,
        // independently timestamped record of the same work, so a verifier can check
        // the payment on chain AND that such a record existed. Validated for shape
        // only — this oracle does not call CounterAudit to confirm it, because an
        // evidence path that depends on someone's SaaS is not evidence.
        //
        // Taken from a credential holder only, for the same reason a stranger's outcome is
        // not: anyone can submit a public settlement hash, and the first credit for it is
        // final. A stranger's packetId let whoever filed first pin any identifier to the
        // payment, and the auditor's own record could never replace it.
        const packet = caller && /^[0-9a-fA-F-]{36}$/.test(String(packetId || '')) ? String(packetId) : null;

        // One event per sender. Two payers can credit one agent in a single transaction,
        // and recording that as a single payment from one of them lost who actually paid,
        // which the per-payer cap, the distinct counterparty count and propagation all
        // read. The scan groups by sender for the same reason, so the two paths now agree
        // about a transaction instead of applying different payer rules to it.
        //
        // The outcome goes on the largest leg alone. An attestation reports on one piece
        // of work, so repeating its boolean per sender would count one job several times
        // in the success ratio. The remaining legs are money that demonstrably moved with
        // nobody reporting on it, which is exactly what `success: null` already means, so
        // they count toward fee volume and tenure and stay out of both sides of the
        // ratio. For a single sender, which is nearly every payment, this is one call
        // with the outcome, as before.
        const legs = credited.legs ?? [{ payer: credited.payer, amount: credited.amount }];
        let anyCredited = false;
        let outcomeConflict = false;
        let outcomeDropped = false;
        for (const [i, leg] of legs.entries()) {
          // Per leg, matching planCredits, which refuses a self-paying sender group and
          // credits the rest of the transaction. Checking only the largest contributor
          // would let an operator's own leg ride along inside a transaction a real
          // customer also paid into, and would put the two intake paths back into
          // disagreement about the same transaction.
          if (payments.isSelfPayment(leg.payer, atPayment)) continue;
          const legOutcome = i === 0 ? outcome : null;
          if (creditPayment(
            didHash, credited.txHash, leg.amount, leg.payer, legOutcome, credited.settledAt, packet,
            credited.blockNumber,
          )) {
            anyCredited = true;
            if (legOutcome !== null) outcomeRecorded = true;
            continue;
          }
          // Credited before. A report with an outcome is not a replay when the earlier
          // credit carried none (the scan, or a stranger's attestation): it is the first
          // outcome this payment has had. An outcome that is already recorded stays.
          if (legOutcome === null) continue;
          const filed = setPaymentOutcome(didHash, credited.txHash, leg.payer, legOutcome, packet);
          if (filed === 'set') { anyCredited = true; outcomeRecorded = true; }
          else if (filed === 'already_set') outcomeConflict = true;
          else if (isDropped(credited.txHash, didHash, leg.payer)) outcomeDropped = true;
        }
        if (!anyCredited) {
          metrics.inc('attestRejectedPayment');
          if (outcomeDropped) return json(res, 409, { error: PAYMENT_DROPPED, code: 'payment_dropped' });
          return outcomeConflict
            ? json(res, 409, { error: 'an outcome has already been recorded for this settlement', code: 'outcome_recorded' })
            : json(res, 409, { error: 'this settlement has already been credited', code: 'replayed' });
        }
        metrics.inc('paymentsVerified');
      }

      // Recorded last, once something has been accepted. These used to be written before the
      // credit was decided, so a refused replay (409) of somebody else's public settlement
      // still armed the payer's cooldown and added to the tally: anyone could lock a payer
      // out of an agent, an hour at a time, by replaying that payer's transaction.
      const att = attestations.get(didHash) ?? { successful: 0, total: 0 };
      att.total++;
      if (outcome === true) att.successful++;
      attestations.set(didHash, att);
      if (throttled) recordAttestation(attester, didHash);
      // Attributed, as a flag is. With several credentials an outcome needs a name beside it, and the outcomes a
      // leaked token filed can then be found. With verification off there is no payment: the tally is the outcome.
      if (outcome !== null && (outcomeRecorded || !credited)) {
        console.log(`[oracle] outcome ${outcome ? 'success' : 'failure'} on ${didHash}${credited ? ` for ${credited.txHash}` : ''} by ${caller}`);
      }
      // Said as it is. A failed save leaves the attestation in memory, to be written by the next save that works,
      // and a restart before then loses it: an attested outcome is on no chain to be found again. Answering 200
      // would tell the submitter it counted for good. 202 says it was taken and is not yet safe, and /health is
      // already unhealthy for the same reason. The submitter must not resend: the payment is credited here.
      // Shared with the writes that arrive with it (saveSoon); the tally is this one's, taken before the wait.
      const tally = { ...att };
      const durable = await saveSoon();
      metrics.inc(durable ? 'attestAccepted' : 'attestAcceptedNotDurable');
      return json(res, durable ? 200 : 202, {
        didHash,
        attester,
        ...tally,
        ...(durable ? {} : { durable: false }),
        ...(credited
          ? { payment: { txHash: credited.txHash, amount: credited.amount.toString() }, outcomeRecorded }
          : {}),
      });
    } catch (err) {
      metrics.inc('attestRejectedOther');
      return answerUncaught(res, err, '/attest');
    }
  }

  // GET /divergence and /divergence/:didHash — where this oracle disagreed with the
  // score pending on chain.
  //
  // Only a checker ever writes these. Public for the same reason /evidence is: the
  // point of running a second operator is that its disagreements are visible to
  // someone other than its own operator. An alert only its author can read is not a
  // check on anything.
  if (readMethod === 'GET' && (pathname === '/divergence' || pathname.startsWith('/divergence/'))) {
    // Its own class: the watcher polls this, and sharing a bucket with the expensive reads
    // let anyone make that poll fail.
    if (overLimit(req, res, 'divergence')) return;
    if (!cfg.checkerMode) {
      // A primary has nothing to say here, and an empty list would read as "checked,
      // no disagreements" rather than "this oracle does not check".
      return json(res, 404, { error: 'not_a_checker', message: 'This oracle does not run in checker mode.' });
    }
    if (pathname === '/divergence') {
      // The watcher names itself (oracle/watcher.js), so /health can say when it last read this list.
      if (String(req.headers['user-agent'] || '').startsWith('sigvara-watcher')) watcherSeenAt = Date.now();
      // Capped. Serialising every agent's full history on an unauthenticated route is
      // CPU and bandwidth an anonymous caller gets to spend 60 times a minute, on the
      // same event loop that serves /attest and runs the epoch timer. Newest first,
      // because a committee acts on what is still inside its challenge window.
      const flat = [];
      for (const [didHash, list] of Object.entries(allDivergences())) {
        for (const e of list) flat.push({ didHash, ...e });
      }
      flat.sort((a, b) => b.at - a.at);
      const recent = flat.slice(0, DIVERGENCE_PAGE);
      return json(res, 200, {
        mode: 'checker',
        tolerance: cfg.divergenceTolerance,
        // So an empty list cannot be read as "checked, found nothing" when the real
        // answer is "this checker's epoch is too long to see proposals before they
        // expire". Silence and not looking are different claims.
        epochHours: cfg.epochMs / 3_600_000,
        challengeWindowHours: lastChallengeWindow === null ? null : lastChallengeWindow / 3600,
        seesProposals: lastChallengeWindow === null ? null : cfg.epochMs < (lastChallengeWindow * 1000) / 2,
        total: flat.length,
        truncated: flat.length > recent.length,
        divergences: recent,
      });
    }
    // Lowercased like every other route: divergences are recorded under the hash as the
    // chain returns it, so a mixed-case query read as "checked, nothing found".
    const didHash = parseDidHash(pathname.slice('/divergence/'.length));
    if (!didHash) {
      return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
    }
    return json(res, 200, {
      mode: 'checker',
      tolerance: cfg.divergenceTolerance,
      didHash,
      divergences: getDivergences(didHash),
    });
  }

  // GET /outcomes?since=<ms>: the payer-signed outcomes this oracle has taken, oldest first, for
  // other operators to import (docs/adr/0006-payer-signed-outcomes.md, section 6) and for anyone
  // to check. Unauthenticated, like /evidence: each one verifies on its own. Served only where
  // publishing is on, because every copy is one the retention policy has to cover.
  if (readMethod === 'GET' && pathname === '/outcomes') {
    if (overLimit(req, res, 'outcomes')) return;
    if (payerOutcomeCfg.mode === 'off' || !payerOutcomeCfg.publish) {
      return json(res, 404, { error: 'not_published', message: 'This oracle does not publish payer-signed outcomes.' });
    }
    const raw = url.searchParams.get('since') ?? '0';
    const since = /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(since)) {
      return json(res, 400, { error: 'since must be a time in milliseconds' });
    }
    const { outcomes, more } = payerOutcomesSince(since, payerOutcome.OUTCOMES_PAGE);
    return json(res, 200, {
      domain: servedDomain(),
      since,
      more,
      // The next page starts after the last acceptedAt here. Each is later than the one before,
      // so none is skipped or repeated.
      next: outcomes.length ? outcomes[outcomes.length - 1].acceptedAt : since,
      outcomes,
    });
  }

  // GET /evidence/:didHash — the payments behind an agent's score, with proofs.
  //
  // Everything here is checkable without trusting this service: each txHash can be
  // read off the chain, and the root can be compared with the one the reputation
  // contract holds. Deliberately unauthenticated, like /score: evidence nobody can
  // fetch is evidence nobody can audit.

  if (readMethod === 'GET' && pathname.startsWith('/evidence/')) {
    // Unauthenticated does not mean unmetered. A cache miss rebuilds a Merkle tree over
    // the agent's payment history, so this is the most expensive thing a stranger can
    // ask for once the read paths are proxied to the public internet. The cache below
    // bounds repeat cost, not first-request cost, and the limiter still matters.
    if (overLimit(req, res, 'evidence')) return;
    // The one stored spelling. The cache is keyed on this, and it used to be keyed on
    // whatever casing the caller sent, so one agent's hash had millions of spellings, each
    // its own cache entry and each a full Merkle rebuild.
    const didHash = parseDidHash(pathname.slice('/evidence/'.length));
    if (!didHash) {
      return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
    }
    // A payer's negative is presented at the chain's clock, as a score presents it, so it starts to count here when it
    // does there. Read only for an agent that holds one; this host's clock, as before, when the chain cannot answer.
    let nowMs = Date.now();
    if (getPaymentEvents(didHash).some(negativeHold.isPayerNegative)) {
      try {
        nowMs = (await chain.getLatestBlockTimestamp({ maxAgeMs: CHAIN_TIME_REUSE_MS })) * 1000;
      } catch { /* this host's clock */ }
    }
    const events = evidenceAt(didHash, paymentChains.cutFor(nowMs, paymentChainsCfg));
    let body;
    if (url.searchParams.has('offset') || url.searchParams.has('limit')) {
      // A page of the body, for a verifier that would rather not take one of 40 MB. Asked for by name, so a caller
      // that asks for neither still gets the whole body, as every client written before pages does.
      const whole = (name, fallback) => {
        const raw = url.searchParams.get(name);
        return raw === null ? fallback : /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
      };
      const offset = whole('offset', 0);
      const limit = whole('limit', EVIDENCE_PAGE_MAX);
      if (!Number.isInteger(offset) || !Number.isInteger(limit) || limit < 1 || limit > EVIDENCE_PAGE_MAX) {
        return json(res, 400, { error: `offset must be a whole number, and limit one from 1 to ${EVIDENCE_PAGE_MAX}` });
      }
      body = await evidencePageBody(didHash, events, offset, limit);
    } else if (events.length === 0) {
      // Not cached: it costs nothing to build, and one stored for every didHash anyone asked about pushed out the
      // bodies worth keeping.
      body = await buildEvidenceBody(didHash, events);
    } else {
      body = await evidenceCache.getAsync(didHash, events, () => buildEvidenceBody(didHash, events));
    }

    // Same bytes a miss would have produced, so a hit is indistinguishable to the
    // caller. json() is not used because it would re-serialize what is already a string.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(body);
  }

  // POST /flag  — body: { didHash }
  if (req.method === 'POST' && pathname === '/flag') {
    if (overLimit(req, res, 'write')) return;
    const caller = identifyCaller(req.headers, cfg.credentials);
    if (!caller) return json(res, 401, { error: 'Unauthorized' });
    if (!mayUse(cfg.scopes, caller, 'flag')) return json(res, 403, { error: 'Forbidden' });
    try {
      // Validated and lower-cased like every other route that writes. A flag keyed on any
      // value at all, an object included, broke every later save of the state file until
      // the process was restarted, and a flag filed under a mixed-case spelling was one
      // no score ever read.
      const body = await readBody(req);
      const didHash = parseDidHash(body.didHash);
      if (!didHash) return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
      if (!mayActOn(cfg.agents, caller, didHash)) return json(res, 403, { error: 'Forbidden' });
      const requestId = parseRequestId(body.requestId);
      if (requestId === false) return json(res, 400, { error: 'requestId must be a string of 1 to 128 characters' });
      const replyKey = requestId && `/flag\n${didHash}\n${requestId}`;
      const earlier = replyKey && rememberedReply(caller, replyKey);
      if (earlier) return replayReply(res, earlier);
      // Kept with the flag, so that /flag/resolve can tell whose it is.
      const raised = addFlag(didHash, Date.now(), caller);
      const durable = persistState();
      metrics.inc('flagsReceived');
      // Attributed. "Someone with the token flagged this agent" stops being an answer
      // once several services hold tokens, and a flag costs an agent real points.
      console.log(`[oracle] flag raised on ${didHash} by ${caller} (now ${raised})`);
      if (replyKey) rememberReply(caller, replyKey, { didHash, flags: raised });
      return savedReply(res, durable, { didHash, flags: raised });
    } catch (err) {
      return answerUncaught(res, err, '/flag');
    }
  }

  // POST /flag/resolve — body: { didHash, count? }
  //
  // The counterpart /flag never had. Flagging was one-way, so a flag raised in error
  // cost two Community points until someone edited the state file by hand. That is
  // tolerable while flags arrive from a person and untenable once a threshold in some
  // other service produces them, which is the direction this is heading.
  //
  // Token-gated like /flag, and for a stronger reason: this one raises a score. It
  // stays off the public proxy entirely.
  //
  // A credential clears only the flags it raised. One `flag` scope covers raising and
  // clearing, so when flags carried no owner, any service that could flag could clear
  // every other's, the operator's included. `admin` clears any flag, and is the only
  // caller that can clear one raised before flags were attributed (store.js, flagRaisers).
  if (req.method === 'POST' && pathname === '/flag/resolve') {
    if (overLimit(req, res, 'write')) return;
    const caller = identifyCaller(req.headers, cfg.credentials);
    if (!caller) return json(res, 401, { error: 'Unauthorized' });
    if (!mayUse(cfg.scopes, caller, 'flag')) return json(res, 403, { error: 'Forbidden' });
    try {
      const body = await readBody(req);
      const didHash = parseDidHash(body.didHash);
      const { count } = body;
      if (!didHash) return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
      if (!mayActOn(cfg.agents, caller, didHash)) return json(res, 403, { error: 'Forbidden' });
      const requestId = parseRequestId(body.requestId);
      if (requestId === false) return json(res, 400, { error: 'requestId must be a string of 1 to 128 characters' });
      const replyKey = requestId && `/flag/resolve\n${didHash}\n${requestId}`;
      const earlier = replyKey && rememberedReply(caller, replyKey);
      if (earlier) return replayReply(res, earlier);

      // With no credentials at all (a loopback run), every caller is the operator.
      const clearsAny = caller === 'admin' || cfg.credentials.size === 0;
      const result = resolveFlags(didHash, count ?? 1, clearsAny ? undefined : caller);
      // Persist only on a real change, so a no-op call does not rewrite the state file.
      let durable = true;
      if (result.resolved > 0) {
        durable = persistState();
        metrics.inc('flagsResolved', result.resolved);
        console.log(`[oracle] ${result.resolved} flag(s) cleared on ${didHash} by ${caller}`);
      }
      if (replyKey) rememberReply(caller, replyKey, { didHash, ...result });
      return savedReply(res, durable, { didHash, ...result });
    } catch (err) {
      return answerUncaught(res, err, '/flag/resolve');
    }
  }

  // POST /link  — body: { didHash, agentId } — link a Sigvara agent to its
  // ERC-8004 identity so its 8004 feedback drives externalScore. Accepted only
  // if the 8004 agent NFT is owned by the same wallet as the Sigvara operator.
  if (req.method === 'POST' && pathname === '/link') {
    if (overLimit(req, res, 'write')) return;
    const caller = identifyCaller(req.headers, cfg.credentials);
    if (!caller) return json(res, 401, { error: 'Unauthorized' });
    if (!mayUse(cfg.scopes, caller, 'link')) return json(res, 403, { error: 'Forbidden' });
    try {
      const body = await readBody(req);
      const didHash = parseDidHash(body.didHash);
      const { agentId } = body;
      if (!didHash) return json(res, 400, { error: 'didHash must be a 32-byte hex string' });
      if (!mayActOn(cfg.agents, caller, didHash)) return json(res, 403, { error: 'Forbidden' });
      if (agentId === undefined || agentId === null) {
        return json(res, 400, { error: 'didHash and agentId required' });
      }
      if (!external.configured()) return json(res, 400, { error: 'external (ERC-8004) registry not configured' });
      let operator;
      try {
        ({ operator } = await chain.getAgentInfo(didHash));
      } catch (err) {
        console.warn(`[oracle] /link chain read failed for ${didHash}: ${err.message}`);
        return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
      }
      // A didHash nobody registered reads with no operator. The ownership check below then failed
      // for that reason alone, and the refusal blamed the 8004 agent's owner.
      if (/^0x0{40}$/i.test(String(operator))) {
        return json(res, 403, { error: 'didHash is not a registered Sigvara agent; refusing to link' });
      }
      let owns;
      try {
        owns = await external.verifyOwnership(String(agentId), operator);
      } catch (err) {
        console.warn(`[oracle] /link registry read failed for ${didHash}: ${err.message}`);
        return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
      }
      if (!owns) {
        return json(res, 403, { error: 'ERC-8004 agent is not owned by this agent\'s Sigvara operator; refusing to link' });
      }
      links.set(didHash, String(agentId));
      const durable = persistState();
      metrics.inc('linksCreated');
      return savedReply(res, durable, { didHash, agentId: String(agentId), operator, linked: true });
    } catch (err) {
      return answerUncaught(res, err, '/link');
    }
  }

  // GET /jobs/<address> — ERC-8183 jobs for one provider. Observation only.
  //
  // Nothing here feeds a score. ERC-8183 is a Draft ERC and has no canonical deployment
  // on Arc, so this exists to watch real traffic before anything is calibrated against
  // it, which is the same order the gating roadmap uses: observe, then enforce.
  const jobsAddress = /^\/jobs\/(0x[0-9a-fA-F]{40})$/.exec(pathname)?.[1];
  if (readMethod === 'GET' && jobsAddress) {
    if (!jobs.enabled(jobsCfg)) {
      // 501, not an empty list. An empty result would read as "this agent has done no
      // jobs", which is the opposite of "nobody has told this oracle where to look".
      return json(res, 501, {
        error: 'jobs reader not configured',
        code: 'jobs_disabled',
        hint: 'set JOBS_REGISTRY_ADDRESS (and JOBS_RPC if the registry is on another chain)',
      });
    }
    if (overLimit(req, res, 'read')) return;
    try {
      const provider = await jobsProviderOrNull();
      const head = await provider.getBlockNumber();
      const requested = Number(url.searchParams.get('fromBlock') ?? NaN);
      const floor = Math.max(0, head - JOBS_MAX_SPAN);
      // Bounded by default and bounded when asked. An unbounded scan from genesis is the
      // most expensive thing a stranger could ask this process to do.
      const from = Number.isFinite(requested)
        ? Math.max(requested, floor)
        : Math.max(jobsCfg.fromBlock, floor);

      const all = await jobs.readJobs({ provider, cfg: jobsCfg }, from, head);
      const { evidence, dropped } = jobs.toEvidence(all, jobsAddress);
      metrics.inc('jobsReads');

      return json(res, 200, {
        provider: jobsAddress,
        registry: jobsCfg.registry,
        chainId: jobsChainId,
        // The window actually scanned, so a caller can tell a quiet agent from a narrow
        // look. Without it "0 jobs" is unreadable.
        window: { fromBlock: from, toBlock: head, truncated: from > jobsCfg.fromBlock },
        counts: {
          jobsSeen: all.length,
          usable: evidence.length,
          dropped: dropped.length,
          successful: evidence.filter((e) => e.success).length,
          independentlyEvaluated: evidence.filter((e) => e.independentEvaluator).length,
        },
        // Named rather than counted, because a job refused for self-evaluation and one
        // that simply expired mean different things about the agent.
        dropped,
        evidence,
        scored: false,
      });
    } catch (err) {
      metrics.inc('jobsErrors');
      console.warn(`[oracle] /jobs read failed for ${jobsAddress}: ${err.message}`);
      return json(res, 502, { error: 'could not read the job registry', code: 'jobs_rpc_error' });
    }
  }

  // GET /badge/<address>.svg — the embeddable score badge.
  const badgeAddress = badge.parseBadgePath(pathname);
  if (readMethod === 'GET' && badgeAddress) {
    metrics.inc('badgeRequests');
    const key = badgeAddress.toLowerCase();
    let state = badgeCache.get(key);

    if (state) {
      metrics.inc('badgeCacheHits');
    } else if (rateLimited(rateKey(req, 'read'))) {
      // The limiter guards the miss path only. One badge in a popular README is a
      // single address fetched by thousands of readers, which the cache absorbs
      // entirely; somebody walking the address space is thousands of addresses that
      // all miss, and that is the traffic worth refusing.
      metrics.inc('rateLimitHits');
      state = { kind: 'unavailable' };
    } else {
      state = await readBadgeState(badgeAddress);
      // An unreadable chain is this oracle's problem and should clear by itself rather
      // than being pinned into the cache for the full five minutes.
      badgeCache.set(key, state, state.kind === 'unavailable' ? 15_000 : 60_000);
    }

    // 200 for every state that renders, including "not registered". An error status
    // here paints a broken image on somebody else's page, which reads as "this
    // protocol is broken" rather than "this address has no agent".
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': state.kind === 'unavailable'
        ? 'public, max-age=15'
        : 'public, max-age=300, stale-while-revalidate=600',
      // The whole point of the endpoint is being loaded from other origins, and a
      // browser enforcing CORP refuses it without this.
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
    });
    return res.end(badge.renderBadge(state));
  }

  // GET /score/:didHash  — preview computed score without writing to chain
  const didHash = parseScorePath(pathname);
  if (readMethod === 'GET' && didHash) {
    // Each call costs several RPC round trips (agent info, payer standing, and the
    // external score when one is linked), so it is metered like the writes despite
    // needing no token.
    if (overLimit(req, res, 'read')) return;
    try {
      // Upstream failures are reported as 502, the way /attest already reports them.
      // A node having a bad minute is not a bad request, and answering 500 told a
      // caller the oracle was broken when the chain was the thing that was unreachable.
      let info;
      try {
        info = await chain.getAgentInfo(didHash);
      } catch (err) {
        metrics.inc('scoreRpcErrors');
        console.warn(`[oracle] /score chain read failed for ${didHash}: ${err.message}`);
        return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
      }
      const { operator, agentAddress, registeredAt, status } = info;
      const att       = attestations.get(didHash) ?? { successful: 0, total: 0 };
      const flagWeight = decayedFlagCount(didHash);
      // Same inputs as the epoch, including counterparty standing AND the chain clock,
      // or this endpoint would serve a number the oracle never proposes. Two operators'
      // /score are compared against each other by hand when a divergence is investigated,
      // so serving a wall-clock number here would reintroduce exactly the difference the
      // epoch path removes, in the place people look to explain it.
      //
      // One extra chain read per request, on an endpoint that already makes several.
      const scoringNowMs = (await chain.getLatestBlockTimestamp({ maxAgeMs: CHAIN_TIME_REUSE_MS })) * 1000;
      const held = evidenceAt(didHash, paymentChains.cutFor(scoringNowMs, paymentChainsCfg));
      const standingsReady = await previewStandingsReady(held, scoringNowMs);
      if (!standingsReady.ready) {
        metrics.inc('scoreStandingsPending');
        res.setHeader('Retry-After', String(standingsReady.retryAfter));
        return json(res, 503, { error: 'payer standings have not been read yet', code: 'standings_pending' });
      }
      const { score: externalScore, agentId: linkedId } =
        await externalScoreOf(didHash, { operator, agentAddress }, scoringNowMs);
      const { measured, scores } = await scoreAt(didHash, { registeredAt, att, flagWeight, externalScore }, scoringNowMs, held);
      return json(res, 200, {
        didHash,
        status,
        scores,
        attestations: att,
        // Present only when payment verification is on. Shows what the score was
        // actually computed from, which is age-weighted and so differs from the
        // raw tally above.
        ...(measured.measuredAttestations ? { weighted: {
          attestations: measured.measuredAttestations,
          distinctPayers: measured.distinctPayers,
          activity: measured.activity,
          trustWeight: paymentCfg.trustWeight,
          halfLifeDays: paymentCfg.halfLifeMs / 86400000,
          maxPerPayer: paymentCfg.maxPerPayer,
        } } : {}),
        // Both: the raw count is what an operator raised, the weight is what the
        // score actually charged for it.
        flags: flagCount(didHash),
        flagWeight: Number(flagWeight.toFixed(4)),
        erc8004AgentId: linkedId,
      });
    } catch (err) {
      // The node could not answer for a payer, after retries. An upstream failure like the one above,
      // not a bug in this oracle.
      if (chain.isTransientReadError(err)) {
        metrics.inc('scoreRpcErrors');
        console.warn(`[oracle] /score chain read failed for ${didHash}: ${err.message}`);
        return json(res, 502, { error: 'could not read the chain', code: 'rpc_error' });
      }
      /* Anything reaching here is a bug or an upstream failure outside the guarded
       * read above, so it is logged in full and reported generically.
       *
       * This endpoint is unauthenticated and public. It used to return err.message
       * verbatim, which hands an anonymous caller whatever an ethers or provider
       * error happens to contain, including upstream URLs. /attest can echo its
       * errors because a bearer token gates it; this cannot.
       */
      metrics.inc('scoreErrors');
      console.error(`[oracle] /score failed for ${didHash}:`, err);
      return json(res, 500, { error: 'could not compute the score' });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

/* A handler that throws must cost one request, not the process.
 *
 * handleRequest is async, and Node ends the process on a rejection nothing handles, so any
 * throw outside a route's own try block was a remote shutdown for anyone who could reach
 * the port; the request-target parser was one, and a single request line was enough. The
 * restart policy brought the container back, and the compose files re-cloned `main` each
 * time (they now fetch a pinned commit). The error is logged with the request line quoted, so a hostile target cannot forge
 * a log line, and the caller is told nothing about it.
 *
 * Node's defaults gave a client 60 s to send its headers and five minutes to send the whole request,
 * and a request still arriving holds what it has sent. Nothing this server accepts needs more than a
 * few seconds to send. These bound receiving only: a slow answer, such as a long /evidence, is not cut.
 */
const server = http.createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
  handleRequest(req, res).catch((err) => {
    metrics.inc('httpHandlerErrors');
    console.error(
      `[oracle] request failed: ${req.method} ${JSON.stringify(String(req.url).slice(0, 200))}: ` +
      `${(err && err.message) || err}`,
    );
    if (res.headersSent) {
      res.destroy();
    } else {
      json(res, 500, { error: 'internal error' });
    }
  });
});

{
  const policyError = adminTokenPolicyError(cfg.host, cfg.credentials);
  if (policyError) {
    console.error(`[oracle] ${policyError}`);
    process.exit(1);
  }
}

server.listen(cfg.port, cfg.host, () => {
  if (!cfg.credentials.size) {
    console.warn('[oracle] WARNING: no write credential is set, so /attest, /flag, and /epoch are UNAUTHENTICATED. Set ORACLE_ADMIN_TOKEN or an ORACLE_TOKEN_<NAME> before exposing this service.');
  }
  console.log(`[oracle] HTTP on ${cfg.host}:${cfg.port}  epoch every ${cfg.epochMs / 3_600_000}h  attest cooldown ${ATTEST_COOLDOWN_MS / 1000}s`);
  // Names only, never the tokens. Revoking a credential means deleting its variable and
  // restarting, so the startup line is where you confirm it actually went.
  console.log(`[oracle] write credentials: ${cfg.credentials.size ? [...cfg.credentials.keys()].join(', ') : 'NONE (writes are unauthenticated)'}`);
  if (cfg.scopes.size) {
    console.log(`[oracle] restricted credentials: ${[...cfg.scopes].map(([n, s]) => `${n}=${[...s].join('+')}`).join(', ')}`);
  }
  if (cfg.agents.size) {
    console.log(`[oracle] credentials confined to agents: ${[...cfg.agents].map(([n, a]) => `${n}=${a.size}`).join(', ')}`);
  }
  // Names only. A short token is a warning, not a refusal: a running deployment may hold
  // one, and refusing at startup would turn a restart into an outage. A new token should
  // be generated, not shortened.
  const weak = weakCredentials(cfg.credentials);
  if (weak.length) {
    console.warn(`[oracle] WARNING: credential(s) ${weak.join(', ')} shorter than ${MIN_TOKEN_LENGTH} characters. Generate a token with: openssl rand -hex 32`);
  }
  if (!process.env.TRUSTED_PROXIES && !['127.0.0.1', 'localhost', '::1'].includes(cfg.host)) {
    console.warn(
      '[oracle] WARNING: TRUSTED_PROXIES is unset and the listener is not loopback-only. Behind a reverse ' +
      'proxy in a container every visitor then shares one rate-limit bucket. Set TRUSTED_PROXIES to the ' +
      'proxy network, for example 172.16.0.0/12.',
    );
  }
  console.log(`[oracle] state path: ${getStatePath()}`);
  // A state file that exists and cannot be used stops the process. It used to log "starting
  // fresh" and carry on, and the next save wrote an empty state over the original. See
  // store.load for what is recovered on the way and what is refused.
  try {
    loadState();
  } catch (err) {
    console.error(`[oracle] ${err.message}`);
    process.exit(1);
  }

  // Resume the log scan where it left off. Without this every restart replays the
  // chain from FROM_BLOCK, which lengthens with every block and eventually exceeds
  // what a public RPC will serve in one burst.
  if (chain.restoreScanState(loadScanState())) {
    console.log(`[oracle] resuming log scan from block ${loadScanState().lastScannedBlock + 1}`);
  }
  // And the reading of reviewers' funding, so a wallet part read is not read again from block 0. The store
  // keeps the reader's own state from here on, so every save holds what has been read and asked for.
  chain.restoreFunderState(getFunderScanState());
  setFunderScanState(chain.getFunderState());

  // Which half of a two-operator setup this process is. Said at boot because the two
  // modes differ in what they will write to the chain, and running the wrong one is
  // otherwise invisible until the epoch after something has already gone out.
  if (cfg.checkerMode) {
    console.log(
      `[oracle] CHECKER mode — audits pending proposals, tolerance ${cfg.divergenceTolerance} points. ` +
      'Proposes only into an empty slot; never overwrites or finalizes a disputed score.',
    );
  }

  // Check once whether didHash can be derived locally instead of fetched. Doing it here
  // rather than lazily means the answer is settled before the first epoch, and the one
  // round trip it costs is paid per process rather than per counterparty.
  chain.verifyDidHashDerivation().then(ok => {
    if (ok) console.log('[oracle] didHash derived locally (verified against the registry)');
  }).catch(() => {});

  // Reported, not enforced. The contract decides; this just means an oracle that
  // cannot propose says so at boot instead of failing quietly once an hour.
  chain.operatorStanding().then(({ enforced, allowed, operatorBond }) => {
    if (!enforced) return;
    if (allowed) {
      console.log(`[oracle] bonded operator check passed (registry ${operatorBond})`);
    } else {
      console.warn(
        `[oracle] WARNING: this wallet is neither an admitted operator in ${operatorBond} nor the signer ` +
        'one has named. Every proposeReputation will revert until its operator has bonded, been admitted ' +
        'and named this wallet with setSigner.'
      );
    }
  }).catch(() => {});
  // Which chain, now and not only at the first epoch, so a wrong one ends the process instead
  // of waiting to be noticed. A node that cannot be reached yet is not a wrong chain: the
  // epochs wait for the answer.
  ensureChain().catch((err) => {
    if (err instanceof chain.ChainMismatchError) {
      console.error(`[oracle] ${err.message}`);
      process.exit(1);
    }
    console.warn(`[oracle] could not check the chain yet (${err.message}); epochs wait until it can be checked`);
  });
  runEpoch().catch(err => console.error('[oracle] startup epoch error:', err.message));
  setInterval(() => runEpoch().catch(err => console.error('[oracle] scheduled epoch error:', err.message)), cfg.epochMs);
});
