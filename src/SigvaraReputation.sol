// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

import "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

import "./InflowGuard.sol";
import "./TimelockedGrants.sol";
import "./SigvaraIdentity.sol";
import "./interfaces/IOperatorSet.sol";

/**
 * @title SigvaraReputation
 * @notice Stores the 6-factor reputation score for each registered agent.
 *
 * All scoring computation happens off-chain in the oracle network. This contract
 * is a verified store: it accepts oracle-proposed score updates and exposes them
 * to on-chain consumers (e.g., agent-to-agent trust checks).
 *
 * Score factors and weights (total: 100):
 *   feeScore        — max 20 — on-chain fee/transaction volume
 *   successScore    — max 15 — attestation-confirmed task completions
 *   ageScore        — max 30 — span of verified paid activity, faded by how long since
 *                              the last of it: min(30, floor(log2(spanDays+1) * 3)) × recency
 *   externalScore   — max 25 — normalized ERC-8004 cross-protocol feedback
 *   communityScore  — max  5 — flag-free community standing
 *   propagationScore — max 5 — inherited trust from high-reputation vouchers
 *
 * Optimistic scoring model:
 *   - The oracle proposes a score via proposeReputation(). A challenge window opens.
 *   - If unchallenged, anyone may call finalizeReputation() once the window elapses.
 *   - During the window, SLASHING_COMMITTEE_ROLE may reject a bad proposal outright.
 *     The committee's challenge is itself the ruling, with no separate
 *     propose-then-arbitrate step. A slash in SigvaraStaking differs: the committee
 *     files it and the admin rules on a dispute.
 *   - A fresh proposal for the same agent replaces any still-pending one and restarts
 *     the window; the previous pending proposal is simply abandoned.
 *
 * Identity binding:
 *   Scores are only meaningful for agents that exist and are not terminated. This
 *   contract therefore reads SigvaraIdentity on every write path. Without that check
 *   a score could be written for a didHash that was never registered, letting anyone
 *   pre-seed a reputation before the real operator claims the DID, and a slashed
 *   agent could be scored back up to 100 after SigvaraStaking had zeroed it.
 *
 * Bond requirement:
 *   An agent must hold minimumStake to be scored at all. Registration costs only gas,
 *   so without this an attacker could stand up identities in bulk, score them, and
 *   never be exposed to a slash, because slashing reverts when there is no stake to
 *   take. The bond is what makes a score accountable, and reputation is where it has
 *   to be enforced: SigvaraStaking cannot refuse a score it never sees.
 *
 * Bonded oracles:
 *   When an operator set is configured, proposing a score requires the caller to be an
 *   admitted, bonded operator in it, on top of holding ORACLE_ROLE. The role says who
 *   is allowed to speak; the bond is what they lose for speaking falsely. Optional,
 *   because the registry is deployed separately and a chain may not have one: with no
 *   operator set configured the role alone governs, which is the single-operator
 *   arrangement this started from.
 *
 *   A proposal remembers who made it, and is finalized only while that proposer still
 *   could make it: it holds ORACLE_ROLE and, with an operator set, is still active in it.
 *   So removing an operator, clearing its signer or revoking the role also ends whatever
 *   that key has pending, without the committee having to reject each proposal in time.
 *   Such a proposal stays in its slot until it is replaced or discarded
 *   (discardStrandedScore), and would finalize again if its proposer were authorized again.
 *
 * Maturity:
 *   A score is earned immediately but becomes spendable only over time. Reads return
 *   the matured value, which climbs toward the earned one at a bounded rate. Without
 *   this, a score built quickly can be used the moment it peaks, which is exactly the
 *   shape of a farm-and-cash-out: accumulate, get trusted, leave. Falls are not
 *   delayed. A drop applies at once, because slowing bad news down would protect the
 *   agent rather than whoever is relying on it.
 */
contract SigvaraReputation is Initializable, TimelockedGrants, UUPSUpgradeable, InflowGuard {
    // -------------------------------------------------------------------------
    // Roles
    // -------------------------------------------------------------------------

    /// Granted to the oracle consensus contract(s) authorized to propose scores.
    bytes32 public constant ORACLE_ROLE = keccak256("ORACLE_ROLE");

    /// Granted to the StakingCore so it can zero scores on slash.
    bytes32 public constant STAKING_CORE_ROLE = keccak256("STAKING_CORE_ROLE");

    /// Same committee that files slashes in SigvaraStaking, granted
    /// here separately since each contract keeps its own independent role registry.
    bytes32 public constant SLASHING_COMMITTEE_ROLE = keccak256("SLASHING_COMMITTEE_ROLE");

    /// Granted to admin/governance timelock for upgrades.
    bytes32 public constant UPGRADER_ROLE = keccak256("UPGRADER_ROLE");

    /// Shortest challenge window the contract will hold. With a window of zero a proposal can
    /// finalize in the block it was made, and rejectReputation refuses once the window has
    /// elapsed, so the committee would have no moment in which to object.
    uint256 public constant MIN_CHALLENGE_WINDOW = 1 hours;

    /// Longest challenge window the contract will hold. A window with no end holds every proposal for good,
    /// and one near the integer limit overflows the sum that dates a proposal, which stops proposals
    /// altogether.
    uint256 public constant MAX_CHALLENGE_WINDOW = 7 days;

    /// Highest maturity rate the contract will hold, in points of score per day. The score runs 0 to 100, so
    /// a rate of 100 already releases all of it in a day, and a higher one adds nothing but the risk of
    /// overflowing the product it is multiplied into.
    uint256 public constant MAX_MATURITY_RATE_PER_DAY = 100;

    // -------------------------------------------------------------------------
    // Score caps (sum to 100)
    //
    // Fee and success were 30 and 25, together 55 of the 100 points. Both are measures
    // of activity, and activity is the one thing a wash ring can manufacture: when an
    // attacker pays its own agent from its own wallets the money comes back, so the
    // volume costs gas and float rather than value. Measured in oracle/adversarial.test.js,
    // a six-wallet ring reached 66/100 with no outside identity and no real trading
    // history, and 51 of those points came from these two factors.
    //
    // The 20 points released move to the two factors that resist structurally. Tenure
    // cannot be bought at any price, only waited out, and the span is measured from
    // first verified payment so idle time banks nothing. External trust requires
    // standing in a registry this protocol does not control and cannot mint.
    //
    // This is a repricing, not a fix. A funded attacker who also acquires an ERC-8004
    // identity still reaches the high seventies under any weighting tried. See
    // docs/whitepaper.md 5.4: the weights bound cheap attacks, and only a slashing
    // path that actually executes bounds expensive ones.
    // -------------------------------------------------------------------------

    uint8 public constant MAX_FEE_SCORE = 20;
    uint8 public constant MAX_SUCCESS_SCORE = 15;
    uint8 public constant MAX_AGE_SCORE = 30;
    uint8 public constant MAX_EXTERNAL_SCORE = 25;
    uint8 public constant MAX_COMMUNITY_SCORE = 5;
    uint8 public constant MAX_PROPAGATION_SCORE = 5;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    struct ReputationData {
        uint8 feeScore;          // max 20
        uint8 successScore;      // max 15
        uint8 ageScore;          // max 30
        uint8 externalScore;     // max 25
        uint8 communityScore;    // max  5
        uint8 propagationScore;  // max  5
        uint256 lastUpdated;     // when the finalized score was proposed, or zeroed by a slash
    }

    struct PendingScore {
        ReputationData data;
        uint256 proposedAt;
        bool exists;
        // Appended, not inserted. ReputationData is nested above and is also stored on
        // its own in `reputations`, so a field added inside it would shift proposedAt
        // and exists here and corrupt every live proposal after an upgrade.
        bytes32 evidenceRoot;
        // Who proposed it, appended after evidenceRoot for the same reason. A proposal that
        // was already pending when this field was added reads address(0) here, and is
        // treated as it was before: live, with nobody to ask.
        address proposer;
        // When it can first be finalized, and the last moment it can still be rejected, fixed at
        // proposal time: the time of the proposal plus the window in force then. Appended for the
        // same reason as the fields above. A proposal that was already pending when this field was
        // added reads zero here, and is judged against the live window, as it always was.
        uint256 finalizableAt;
    }

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------

    mapping(bytes32 => ReputationData) public reputations;
    mapping(bytes32 => PendingScore) public pendingScores;

    /// Seconds a proposed score sits open to challenge before it can be finalized.
    uint256 public challengeWindow;

    /// Source of truth for whether a didHash exists and what state it is in.
    /// Appended after challengeWindow: existing proxies keep their storage layout.
    SigvaraIdentity public identityRegistry;

    /// Points of matured score per day. Appended, like everything after it.
    uint256 public maturityRatePerDay;

    /// Matured score as at `maturedAt`, the anchor reads extrapolate from. `maturedAt` is not
    /// when the score was last finalized: a finalize partway to the next point sets it earlier.
    mapping(bytes32 => uint8) public maturedScore;
    mapping(bytes32 => uint256) public maturedAt;

    /// `operatorChangedAt(bytes32)`. Written out rather than taken from the contract
    /// type because it is an auto-generated mapping getter, which has no `.selector`.
    bytes4 private constant OPERATOR_CHANGED_AT = 0xcd46167a;

    /// Bonded operator registry. Unset means the check is off, which is a deliberate
    /// mode rather than a misconfiguration: the registry is a separate deployment.
    IOperatorSet public operatorBond;

    /// Merkle root of the evidence behind each agent's finalized score.
    ///
    /// A score is computed off-chain from payments the oracle verified, and until now
    /// the only record of which payments those were lived in the oracle's own JSON
    /// file. Anyone wanting to check the arithmetic had to trust that file. The root
    /// commits to the evidence set at proposal time, so a third party can be handed the
    /// leaves, re-verify each payment against the chain itself, and confirm the set is
    /// the one that was actually scored.
    ///
    /// Declared LAST, after operatorBond, because operatorBond is already live on the
    /// Arc testnet proxy. Inserting this above it moved operatorBond down one slot,
    /// where it read zero, and zero is the "bonded-operator check disabled" mode: the
    /// upgrade would have quietly removed the requirement without reverting anything.
    /// Caught by a fork rehearsal: an upgrade replayed against the live Arc proxy
    /// before broadcasting. Those live in test/Verify*.t.sol, which is gitignored
    /// because each one is written for a specific upgrade, needs a live RPC and goes
    /// stale the moment that upgrade ships. So there is no such file in a fresh clone,
    /// and this comment used to name one as though there were. Write the rehearsal,
    /// run it with --fork-url, then let it go.
    ///
    /// Anything added here goes below this line.
    mapping(bytes32 => bytes32) public evidenceRoots;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------

    event ScoreProposed(bytes32 indexed didHash, uint256 proposedAt, bytes32 evidenceRoot);
    event ReputationUpdated(bytes32 indexed didHash, uint8 totalScore, uint256 timestamp, bytes32 evidenceRoot);
    event ScoreRejected(bytes32 indexed didHash, address indexed committee);
    event ReputationZeroed(bytes32 indexed didHash);
    event ChallengeWindowUpdated(uint256 newWindow);
    event IdentityRegistrySet(address indexed identityRegistry);
    event MaturityRateUpdated(uint256 pointsPerDay);
    event OperatorBondSet(address indexed operatorBond);
    /// A pending proposal whose proposer is no longer authorized was deleted by `by`.
    event StrandedScoreDiscarded(bytes32 indexed didHash, address indexed proposer, address by);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------

    error ScoreOutOfRange(string factor, uint8 value, uint8 max);
    error NoScorePending(bytes32 didHash);
    /// proposeIfEmpty found the slot occupied, or discardStrandedScore found a proposal whose
    /// proposer is still authorized. Carries proposedAt so the loser of the
    /// race can tell whose proposal beat it without a second call.
    error ScoreAlreadyPending(bytes32 didHash, uint256 proposedAt);
    error ChallengeWindowActive(bytes32 didHash, uint256 finalizableAt);
    error ChallengeWindowExpired(bytes32 didHash, uint256 expiredAt);
    error IdentityRegistryNotSet();
    error StakeViewNotSet();
    error AgentNotRegistered(bytes32 didHash);
    error AgentSlashed(bytes32 didHash);
    error AgentNotBonded(bytes32 didHash);
    error MaturityRateZero();
    error ChallengeWindowTooShort(uint256 provided, uint256 minimum);
    error ChallengeWindowTooLong(uint256 provided, uint256 maximum);
    error MaturityRateTooHigh(uint256 provided, uint256 maximum);
    error OracleNotBonded(address oracle);
    /// The proposer of a pending score no longer holds ORACLE_ROLE or, when an operator set
    /// is configured, is no longer an active operator in it. Its proposal will not be made
    /// live. A proposal from an authorized proposer replaces it.
    error ProposerNotAuthorized(bytes32 didHash, address proposer);

    // -------------------------------------------------------------------------
    // Constructor / Initializer
    // -------------------------------------------------------------------------

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @param admin           DEFAULT_ADMIN_ROLE + UPGRADER_ROLE. Governance timelock on mainnet.
     * @param oracle          Initial oracle address granted ORACLE_ROLE. Additional oracles
     *                        can be granted via DEFAULT_ADMIN.
     * @param stakingCore     Granted STAKING_CORE_ROLE to zero scores on slash.
     * @param slashingCommittee Granted SLASHING_COMMITTEE_ROLE to reject bad proposals.
     * @param challengeWindow_ Seconds a proposed score can be challenged before finalizing
     *                        (e.g. 3600 = 1 hour, 21600 = 6 hours).
     */
    function initialize(
        address admin,
        address oracle,
        address stakingCore,
        address slashingCommittee,
        uint256 challengeWindow_
    ) external initializer {
        if (challengeWindow_ < MIN_CHALLENGE_WINDOW) {
            revert ChallengeWindowTooShort(challengeWindow_, MIN_CHALLENGE_WINDOW);
        }
        if (challengeWindow_ > MAX_CHALLENGE_WINDOW) {
            revert ChallengeWindowTooLong(challengeWindow_, MAX_CHALLENGE_WINDOW);
        }

        __AccessControl_init();

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(UPGRADER_ROLE, admin);
        // Upgrading is administered by upgraders, not by DEFAULT_ADMIN_ROLE. Otherwise the admin
        // Safe could grant itself the role and upgrade in the next transaction, which makes the
        // timelock that holds UPGRADER_ROLE a delay on the honest path and nothing on a
        // compromised admin.
        _setRoleAdmin(UPGRADER_ROLE, UPGRADER_ROLE);
        // The roles that change an agent's standing or decide a score's fate are granted by upgraders
        // too, so the admin Safe cannot install a holder in the next transaction. It can still revoke
        // one at once (TimelockedGrants). The oracle role stays with the admin: a replacement key has
        // to be enabled in an incident, and it takes no funds.
        _setRoleAdmin(STAKING_CORE_ROLE, UPGRADER_ROLE);
        _setRoleAdmin(SLASHING_COMMITTEE_ROLE, UPGRADER_ROLE);

        if (oracle != address(0)) _grantRole(ORACLE_ROLE, oracle);
        if (stakingCore != address(0)) _grantRole(STAKING_CORE_ROLE, stakingCore);
        if (slashingCommittee != address(0)) _grantRole(SLASHING_COMMITTEE_ROLE, slashingCommittee);

        challengeWindow = challengeWindow_;
    }

    /**
     * @notice Upgrade initializer for proxies deployed before optimistic scoring.
     * @dev    The live proxy already consumed initializer version 1, so the new
     *         initialize() can never run there — without this, challengeWindow would
     *         silently stay 0 after the upgrade, making every proposal instantly
     *         finalizable and rejection impossible. Call via upgradeToAndCall so
     *         upgrade + config are atomic. Admin-gated because on FRESH deployments
     *         version 2 is still unconsumed after initialize(), and this must not be
     *         callable by a stranger.
     */
    function initializeV2(address slashingCommittee, uint256 challengeWindow_)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        reinitializer(2)
    {
        if (challengeWindow_ < MIN_CHALLENGE_WINDOW) {
            revert ChallengeWindowTooShort(challengeWindow_, MIN_CHALLENGE_WINDOW);
        }
        if (challengeWindow_ > MAX_CHALLENGE_WINDOW) {
            revert ChallengeWindowTooLong(challengeWindow_, MAX_CHALLENGE_WINDOW);
        }
        if (slashingCommittee != address(0)) _grantRole(SLASHING_COMMITTEE_ROLE, slashingCommittee);
        challengeWindow = challengeWindow_;
        emit ChallengeWindowUpdated(challengeWindow_);
    }

    /**
     * @notice Points this contract at the identity registry. Required before any score
     *         can be proposed or finalized.
     * @dev    Follows the initializeV2 pattern: the live proxy has already consumed
     *         earlier initializer versions, so call this through upgradeToAndCall to
     *         keep the upgrade and the wiring in one transaction. Fresh deployments
     *         call it straight after initialize(), where version 3 is still unconsumed.
     *
     *         Deliberately fail-closed. If the upgrade lands without this being called,
     *         proposals revert with IdentityRegistryNotSet instead of continuing to
     *         accept unchecked writes, because a silently skipped check is the exact
     *         defect this is fixing.
     */
    function initializeV3(address identityRegistry_)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        reinitializer(3)
    {
        if (identityRegistry_ == address(0)) revert IdentityRegistryNotSet();
        identityRegistry = SigvaraIdentity(identityRegistry_);
        emit IdentityRegistrySet(identityRegistry_);
    }

    // -------------------------------------------------------------------------
    // Write functions
    // -------------------------------------------------------------------------

    /**
     * @notice Oracle proposes a score update for an agent. Opens a challenge window.
     * @dev    Validates each factor against its cap before accepting. Replaces any
     *         still-pending proposal for the same agent and restarts the window —
     *         the newer proposal reflects fresher on-chain state.
     *
     *         That replacement is correct for the primary and dangerous for anyone
     *         else. See proposeIfEmpty.
     */
    function proposeReputation(bytes32 didHash, ReputationData calldata data, bytes32 evidenceRoot)
        external
        onlyRole(ORACLE_ROLE)
        whenInflowsOpen
    {
        _propose(didHash, data, evidenceRoot);
    }

    /**
     * @notice Propose only if no proposal is pending. Reverts instead of replacing one.
     * @dev    Compare-and-swap for `pendingScores`, for operators whose job is to cover
     *         a gap rather than to win an argument.
     *
     *         A checking operator proposes only when the primary has gone quiet, and it
     *         decides that by reading the slot and finding it empty. Between that read
     *         and its transaction landing, the primary can propose. `proposeReputation`
     *         would then overwrite a live proposal, restart its six-hour challenge window,
     *         and record no divergence, because the overwrite path never reaches the
     *         comparison. The checker would be destroying the evidence it exists to
     *         produce, and buying the proposal it replaced another six hours out of the
     *         committee's reach.
     *
     *         Re-reading immediately before writing narrows that window to one round trip.
     *         It cannot close it: there is no atomicity between a view call and the
     *         transaction that follows. Only the contract can check and write in the same
     *         breath, which is what this does.
     *
     *         The primary keeps using `proposeReputation`, because replacing its own
     *         stale proposal with a fresher one is the intended behaviour.
     */
    function proposeIfEmpty(bytes32 didHash, ReputationData calldata data, bytes32 evidenceRoot)
        external
        onlyRole(ORACLE_ROLE)
        whenInflowsOpen
    {
        PendingScore storage existing = pendingScores[didHash];
        // A proposal whose proposer has since lost its authority cannot be finalized, so it
        // is not holding the slot in any way that matters. A checker covering for a primary
        // that was removed has to be able to replace it, and would otherwise be locked out
        // by the very thing the removal was meant to stop.
        if (existing.exists && _proposerStillAuthorized(existing.proposer)) {
            revert ScoreAlreadyPending(didHash, existing.proposedAt);
        }
        _propose(didHash, data, evidenceRoot);
    }

    /// Shared body. Kept private and identical so the two entry points cannot drift:
    /// a cap enforced on one path and not the other would be a hole shaped exactly like
    /// the caller that forgot.
    function _propose(bytes32 didHash, ReputationData calldata data, bytes32 evidenceRoot) private {
        _requireScorable(didHash);
        _requireBondedOracle();

        if (data.feeScore > MAX_FEE_SCORE)               revert ScoreOutOfRange("feeScore", data.feeScore, MAX_FEE_SCORE);
        if (data.successScore > MAX_SUCCESS_SCORE)        revert ScoreOutOfRange("successScore", data.successScore, MAX_SUCCESS_SCORE);
        if (data.ageScore > MAX_AGE_SCORE)                revert ScoreOutOfRange("ageScore", data.ageScore, MAX_AGE_SCORE);
        if (data.externalScore > MAX_EXTERNAL_SCORE)      revert ScoreOutOfRange("externalScore", data.externalScore, MAX_EXTERNAL_SCORE);
        if (data.communityScore > MAX_COMMUNITY_SCORE)    revert ScoreOutOfRange("communityScore", data.communityScore, MAX_COMMUNITY_SCORE);
        if (data.propagationScore > MAX_PROPAGATION_SCORE) revert ScoreOutOfRange("propagationScore", data.propagationScore, MAX_PROPAGATION_SCORE);

        pendingScores[didHash] = PendingScore({
            data: data,
            proposedAt: block.timestamp,
            exists: true,
            evidenceRoot: evidenceRoot,
            proposer: msg.sender,
            finalizableAt: block.timestamp + challengeWindow
        });

        emit ScoreProposed(didHash, block.timestamp, evidenceRoot);
    }

    /**
     * @notice Finalize a proposed score once its challenge window has elapsed unrejected.
     * @dev    Permissionless — execution doesn't depend on any single party's liveness.
     */
    function finalizeReputation(bytes32 didHash) external {
        // Re-checked here, not just at propose time: the agent can be slashed while
        // its proposal sits in the challenge window, and finalize is permissionless.
        _requireScorable(didHash);

        PendingScore storage pending = pendingScores[didHash];
        if (!pending.exists) revert NoScorePending(didHash);

        uint256 finalizableAt = _finalizableAt(pending);
        if (block.timestamp < finalizableAt) revert ChallengeWindowActive(didHash, finalizableAt);

        // Finalization stays permissionless, so nothing is asked of whoever calls it. What
        // is asked is whether the PROPOSER could still have made this proposal. A proposal
        // is that party's claim, and one whose proposer has been removed, unbonded, slashed,
        // had its signer cleared or lost its role is not a claim this contract will make
        // live unreviewed. That is what lets an operator or governance kill a stolen key's
        // pending proposals at once, instead of relying on the committee to reject each one
        // inside its window. The successor replaces it with proposeReputation or proposeIfEmpty.
        if (!_proposerStillAuthorized(pending.proposer)) {
            revert ProposerNotAuthorized(didHash, pending.proposer);
        }

        // Stamp lastUpdated in memory so the struct is written to storage once,
        // and compute the event's total from the same memory copy instead of
        // re-reading the six factors back out of storage.
        // Snapshot what was spendable under the OLD score before overwriting it, and
        // restart the clock from there. Taking the matured value rather than the
        // earned one is the whole point: a jump in the earned score is released from
        // where the agent actually stood, not from where it claimed to be.
        (uint8 anchor, uint256 clock) = _maturity(didHash);

        ReputationData memory data = pending.data;
        // When the score was proposed, not when it was finalized. Anyone can finalize at any time after
        // the window, so the block's time let a caller re-date a score an oracle left behind when it
        // stopped, and keep it passing every limit on how old a score may be.
        data.lastUpdated = pending.proposedAt;
        bytes32 root = pending.evidenceRoot;
        reputations[didHash] = data;
        evidenceRoots[didHash] = root;
        // Clears the flag and leaves the other fields where they are. Everything that reads a
        // pending proposal checks `exists` first, and the next proposal writes every field, so
        // nothing of this one carries into it. Deleting the whole struct earned a refund and then
        // made the next proposal pay about 22,100 gas for each slot it filled from zero, where
        // overwriting a slot that still holds a value costs about 5,000.
        pending.exists = false;

        maturedScore[didHash] = anchor;
        maturedAt[didHash] = clock;

        uint16 total = uint16(data.feeScore)
            + uint16(data.successScore)
            + uint16(data.ageScore)
            + uint16(data.externalScore)
            + uint16(data.communityScore)
            + uint16(data.propagationScore);
        // Each factor is validated at propose time, so total <= 100.
        // forge-lint: disable-next-line(unsafe-typecast)
        emit ReputationUpdated(didHash, uint8(total), block.timestamp, root);
    }

    /**
     * @notice Committee rejects a pending proposal during its challenge window.
     * @dev    The committee's rejection is itself the ruling, with no separate dispute
     *         step. A slash in SigvaraStaking differs: the committee files it and the
     *         admin rules on a dispute.
     *         The agent's existing finalized score is untouched; only the pending
     *         proposal is discarded.
     */
    function rejectReputation(bytes32 didHash) external onlyRole(SLASHING_COMMITTEE_ROLE) {
        PendingScore storage pending = pendingScores[didHash];
        if (!pending.exists) revert NoScorePending(didHash);

        uint256 finalizableAt = _finalizableAt(pending);
        if (block.timestamp >= finalizableAt) revert ChallengeWindowExpired(didHash, finalizableAt);

        delete pendingScores[didHash];

        emit ScoreRejected(didHash, msg.sender);
    }

    /**
     * @notice Delete a pending proposal whose proposer could no longer make it.
     * @dev    Permissionless, like SigvaraStaking.expireSlash. finalizeReputation refuses a
     *         proposal whose proposer has lost ORACLE_ROLE or is no longer an active operator,
     *         but the proposal stays in the slot with no end. If its proposer is authorized
     *         again, by re-admission after a demotion for example, it finalizes, long after the
     *         committee's window to reject it has closed. Discarding it ends it for good. A
     *         proposal whose proposer is still authorized, or one written before proposers were
     *         recorded, is not stranded and is refused. The agent's finalized score is untouched.
     */
    function discardStrandedScore(bytes32 didHash) external {
        PendingScore storage pending = pendingScores[didHash];
        if (!pending.exists) revert NoScorePending(didHash);
        address proposer = pending.proposer;
        if (_proposerStillAuthorized(proposer)) revert ScoreAlreadyPending(didHash, pending.proposedAt);

        delete pendingScores[didHash];

        emit StrandedScoreDiscarded(didHash, proposer, msg.sender);
    }

    /// @dev The end of a proposal's review window: the one it was made under, and not the one now in
    ///      force. Reading the live window let an admin move the end of every proposal already
    ///      pending, shortening the time the committee had to reject a score or letting it finalize
    ///      sooner than anyone expected. SigvaraStaking snapshots its challenge deadline for the same
    ///      reason. A proposal written before finalizableAt existed reads zero and is judged against
    ///      the live window, as it always was.
    function _finalizableAt(PendingScore storage pending) internal view returns (uint256 at) {
        at = pending.finalizableAt;
        if (at == 0) at = pending.proposedAt + challengeWindow;
    }

    /**
     * @notice Zero out an agent's score after a slash. Called by StakingCore.
     * @dev    Sets all scores to 0 and lastUpdated to the time of the slash.
     *         Also clears any pending proposal — a slashed agent's score is terminal.
     */
    function zeroReputation(bytes32 didHash) external onlyRole(STAKING_CORE_ROLE) {
        reputations[didHash] = ReputationData({
            feeScore: 0,
            successScore: 0,
            ageScore: 0,
            externalScore: 0,
            communityScore: 0,
            propagationScore: 0,
            lastUpdated: block.timestamp
        });
        delete pendingScores[didHash];
        delete evidenceRoots[didHash];
        maturedScore[didHash] = 0;
        maturedAt[didHash] = block.timestamp;

        emit ReputationZeroed(didHash);
    }

    /**
     * @notice Sets the rate at which an earned score becomes spendable.
     * @dev    Separate initializer for the same reason as the others: the live proxy
     *         has consumed earlier versions, so this has to run through
     *         upgradeToAndCall. A rate of zero would freeze every score at its anchor
     *         forever, so it is rejected rather than treated as "no maturity".
     */
    function initializeV4(uint256 pointsPerDay)
        external
        onlyRole(DEFAULT_ADMIN_ROLE)
        reinitializer(4)
    {
        if (pointsPerDay == 0) revert MaturityRateZero();
        if (pointsPerDay > MAX_MATURITY_RATE_PER_DAY) {
            revert MaturityRateTooHigh(pointsPerDay, MAX_MATURITY_RATE_PER_DAY);
        }
        maturityRatePerDay = pointsPerDay;
        emit MaturityRateUpdated(pointsPerDay);
    }

    // -------------------------------------------------------------------------
    // Internal
    // -------------------------------------------------------------------------

    /// @dev Checked on the caller when proposing. Finalization stays permissionless, so it
    ///      asks nothing of its caller; it asks about the proposer instead, in
    ///      _proposerStillAuthorized. That strands a departing operator's pending scores
    ///      until a successor replaces them. The alternative is a removed or compromised
    ///      key's proposals going live unreviewed, which is the worse of the two.
    function _requireBondedOracle() internal view {
        IOperatorSet set = operatorBond;
        if (address(set) == address(0)) return;
        if (!set.isActiveOperator(msg.sender)) revert OracleNotBonded(msg.sender);
    }

    /// @dev Whether whoever made a pending proposal could still make it: it holds
    ///      ORACLE_ROLE and, if an operator set is configured, is an active operator in
    ///      it (or the signer of one). The same two conditions proposing requires, asked
    ///      again at finalization and when a checker wants the slot.
    ///
    ///      address(0) is a proposal written before the proposer was recorded. There is
    ///      nobody to ask, so it is live, which is how it behaved when it was made.
    function _proposerStillAuthorized(address proposer) internal view returns (bool) {
        if (proposer == address(0)) return true;
        if (!hasRole(ORACLE_ROLE, proposer)) return false;
        IOperatorSet set = operatorBond;
        return address(set) == address(0) || set.isActiveOperator(proposer);
    }

    /// @dev Rejects writes for a didHash that was never registered, for one whose agent
    ///      has been slashed, and for one that is not bonded. Suspended agents stay
    ///      scorable while they remain bonded: suspension is a normal, reversible
    ///      operator state used during withdrawal, not a verdict.
    ///
    ///      The bond is read through the identity registry's stake view rather than a
    ///      reference of this contract's own, so there is a single wiring point and the
    ///      two registries cannot disagree about what counts as bonded.
    ///
    ///      Queued withdrawals do not count. They remain slashable until claimed, but an
    ///      agent on its way out should stop accruing reputation rather than keep
    ///      earning while it unwinds.
    function _requireScorable(bytes32 didHash) internal view {
        SigvaraIdentity registry = identityRegistry;
        if (address(registry) == address(0)) revert IdentityRegistryNotSet();

        (, SigvaraIdentity.AgentStatus status, uint256 registeredAt) = registry.standingOf(didHash);
        if (registeredAt == 0) revert AgentNotRegistered(didHash);
        if (status == SigvaraIdentity.AgentStatus.Slashed) revert AgentSlashed(didHash);

        IStakeView stakeView = registry.stakeView();
        if (address(stakeView) == address(0)) revert StakeViewNotSet();
        if (!stakeView.hasMinimumStake(didHash)) revert AgentNotBonded(didHash);
    }

    // -------------------------------------------------------------------------
    // Admin
    // -------------------------------------------------------------------------

    /**
     * @notice Point at the bonded operator registry, or pass address(0) to turn the
     *         requirement off.
     * @dev    A plain setter rather than another initializer. Unset is a safe, working
     *         state, so there is nothing that must land atomically with an upgrade;
     *         the other wirings needed initializers precisely because their unset state
     *         was not safe.
     *
     *         Turning this on stops every oracle that has not bonded and been admitted,
     *         so set it after the operators are in the registry, not before.
     *
     *         Held behind UPGRADER_ROLE, the timelock's role, and not the admin role. Passing zero
     *         switches the bonded-operator check off and any other address decides who may score
     *         every agent, so the call is about as consequential as an upgrade and gets the same
     *         notice: it is scheduled on the timelock and executes after its delay.
     */
    function setOperatorBond(address operatorBond_) external onlyRole(UPGRADER_ROLE) {
        operatorBond = IOperatorSet(operatorBond_);
        emit OperatorBondSet(operatorBond_);
    }

    function setMaturityRate(uint256 pointsPerDay) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (pointsPerDay == 0) revert MaturityRateZero();
        if (pointsPerDay > MAX_MATURITY_RATE_PER_DAY) {
            revert MaturityRateTooHigh(pointsPerDay, MAX_MATURITY_RATE_PER_DAY);
        }
        maturityRatePerDay = pointsPerDay;
        emit MaturityRateUpdated(pointsPerDay);
    }

    function setChallengeWindow(uint256 newWindow) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (newWindow < MIN_CHALLENGE_WINDOW) revert ChallengeWindowTooShort(newWindow, MIN_CHALLENGE_WINDOW);
        if (newWindow > MAX_CHALLENGE_WINDOW) revert ChallengeWindowTooLong(newWindow, MAX_CHALLENGE_WINDOW);
        challengeWindow = newWindow;
        emit ChallengeWindowUpdated(newWindow);
    }

    // -------------------------------------------------------------------------
    // View functions
    // -------------------------------------------------------------------------

    function getReputation(bytes32 didHash) external view returns (ReputationData memory) {
        return reputations[didHash];
    }

    function getPendingScore(bytes32 didHash) external view returns (PendingScore memory) {
        return pendingScores[didHash];
    }

    /**
     * @notice The spendable score: what the agent has earned, released over time.
     * @dev    This is what consumers should read, and what meetsThreshold uses. It
     *         climbs from the anchor set at the last finalize toward the earned score
     *         at maturityRatePerDay, and never exceeds it. A fall is immediate.
     *
     *         Extrapolating on read rather than on write means maturity accrues with
     *         wall-clock time even if the oracle stops proposing, so an outage cannot
     *         hold an honest agent below its earned score indefinitely.
     */
    function getTotalScore(bytes32 didHash) public view returns (uint8 spendable) {
        (spendable, ) = _maturity(didHash);
    }

    /**
     * @dev The spendable score, and where a finalize restarts the clock. That is now, unless the score
     *      is partway to the next point, when it is the moment the agent reached this score, so a
     *      finalize keeps the time built up toward that point. Dropping it would make the rate depend
     *      on how often an agent is finalized, and a gap too short to release a point would release
     *      nothing, ever. The time kept rounds down to a whole second, so it can lose a second a
     *      finalize and never gain one. It counts from any sale before now, so the clock stays at or
     *      after that sale.
     */
    function _maturity(bytes32 didHash) internal view returns (uint8 spendable, uint256 clock) {
        uint8 earned = getEarnedScore(didHash);
        // Zero is all an agent with no earned score can spend, and nothing below changes
        // that: `earned <= anchor` holds for any anchor, after a handover or not. Returning
        // here skips the maturity reads and the identity registry call for an agent with
        // no score yet or one a slash has zeroed.
        if (earned == 0) return (0, block.timestamp);

        uint8 anchor = maturedScore[didHash];
        uint256 since = maturedAt[didHash];

        // A handover restarts maturity. The reputation was earned by whoever held the
        // agent before, so a buyer should not get it instantly spendable: that would
        // make aged, scored identities a liquid commodity, which is the farm-and-sell
        // market this is meant to price out. The score itself survives; only the right
        // to spend it is re-earned, over the same window as any other rise.
        //
        // This runs before anything returns a nonzero earned score. It used to sit after
        // `earned <= anchor`, so a score the oracle had finalized again at full maturity,
        // or one that had fallen below its anchor, went to the buyer whole.
        //
        // `>=`, not `>`. Arc timestamps have one second granularity and consecutive blocks
        // can share one, so a sale accepted in the same second as a finalize can have
        // operatorChangedAt == maturedAt. That finalize anchored what the SELLER had
        // matured. A finalize that runs after the sale re-anchors from the restarted value,
        // so treating equality as a handover costs nothing there and closes the other order.
        //
        // Read through a raw staticcall rather than the typed getter. An identity
        // registry deployed before operator transfer existed has no such function, and
        // a typed call to it reverts, taking this view down with it. getTotalScore is
        // what every consumer reads, so a version skew between the two proxies would
        // make every score on the chain unreadable. It degrades to "no handover known"
        // instead, which is the state of the world on a registry that cannot record
        // one. Learned the hard way on Arc testnet.
        address registry = address(identityRegistry);
        if (registry != address(0)) {
            (bool ok, bytes memory ret) = registry.staticcall(
                abi.encodeWithSelector(OPERATOR_CHANGED_AT, didHash)
            );
            if (ok && ret.length == 32) {
                uint256 changed = abi.decode(ret, (uint256));
                if (changed != 0 && changed >= since) {
                    since = changed;
                    anchor = 0;
                }
            }
        }

        // A fall is not delayed, and a score that has fully matured has nothing left to
        // release. Either way the earned score is what is spendable.
        if (earned <= anchor) return (earned, block.timestamp);

        // Before the first finalize there is no anchor to grow from, and a zero
        // timestamp would extrapolate from 1970 and mature everything instantly.
        if (since == 0 || maturityRatePerDay == 0) return (earned, block.timestamp);

        uint256 owed = (block.timestamp - since) * maturityRatePerDay;
        uint256 released = uint256(anchor) + owed / 1 days;
        // Time past full maturity is not kept: a later rise is released from its own finalize.
        if (released >= earned) return (earned, block.timestamp);
        // Safe: released < earned here, and earned is a sum of capped factors that cannot exceed 100.
        // forge-lint: disable-next-line(unsafe-typecast)
        spendable = uint8(released);
        // What is left of the last point, as time. Nothing is chosen by it, so this is no weak PRNG.
        // slither-disable-next-line weak-prng
        clock = block.timestamp - (owed % 1 days) / maturityRatePerDay;
    }

    /**
     * @notice Whether `leaf` is part of the evidence behind this agent's live score.
     * @dev    The leaf is built by the caller from a payment they can check on chain
     *         themselves, so this proves the oracle counted that payment without
     *         anyone having to trust the oracle's records. An agent with no root, or
     *         one whose score predates this, verifies nothing rather than everything.
     */
    function verifyEvidence(bytes32 didHash, bytes32 leaf, bytes32[] calldata proof)
        external
        view
        returns (bool)
    {
        bytes32 root = evidenceRoots[didHash];
        if (root == bytes32(0)) return false;
        // Reads the proof where it lies. verify takes it from memory, so the proof was copied
        // there first, for the same answer.
        return MerkleProof.verifyCalldata(proof, root, leaf);
    }

    /// @notice The score as computed, before maturity is applied. Max 100.
    function getEarnedScore(bytes32 didHash) public view returns (uint8) {
        ReputationData storage rep = reputations[didHash];
        uint16 total = uint16(rep.feeScore)
            + uint16(rep.successScore)
            + uint16(rep.ageScore)
            + uint16(rep.externalScore)
            + uint16(rep.communityScore)
            + uint16(rep.propagationScore);
        // Each factor is validated at propose time, so total <= 100.
        assert(total <= 100);
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(total);
    }

    function meetsThreshold(bytes32 didHash, uint8 threshold) external view returns (bool) {
        return getTotalScore(didHash) >= threshold;
    }

    // -------------------------------------------------------------------------
    // Inflow pause (see InflowGuard)
    // -------------------------------------------------------------------------

    function _checkGuardian() internal view override {
        _checkRole(GUARDIAN_ROLE);
    }

    function _checkGuardianOrAdmin() internal view override {
        if (!hasRole(GUARDIAN_ROLE, msg.sender)) _checkRole(DEFAULT_ADMIN_ROLE);
    }

    // -------------------------------------------------------------------------
    // UUPS upgrade authorization
    // -------------------------------------------------------------------------

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
