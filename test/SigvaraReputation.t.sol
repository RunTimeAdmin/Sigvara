// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "./helpers/RegistrationHelper.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import "@openzeppelin/contracts/access/IAccessControl.sol";
import "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import "../src/SigvaraIdentity.sol";
import "../src/SigvaraReputation.sol";

/// Stands in for SigvaraStaking. These are reputation unit tests, so the bond
/// answer is set directly rather than built up through a real stake.
contract RepStakeViewMock is IStakeView {
    bool public bonded = true;
    function set(bool v) external { bonded = v; }
    function hasMinimumStake(bytes32) external view returns (bool) { return bonded; }
}

/// Stands in for SigvaraOracleBond.
contract OperatorSetMock is IOperatorSet {
    mapping(address => bool) public active;
    function set(address who, bool v) external { active[who] = v; }
    function isActiveOperator(address who) external view returns (bool) { return active[who]; }
}

/// An identity registry with no operatorChangedAt, as before operator transfer existed: it
/// answers what the bond and scorability checks read, and nothing else.
contract LegacyIdentityMock {
    IStakeView public stakeView;
    address private op;

    constructor(address stakeView_, address operator_) {
        stakeView = IStakeView(stakeView_);
        op = operator_;
    }

    function standingOf(bytes32) external view returns (address, SigvaraIdentity.AgentStatus, uint256) {
        return (op, SigvaraIdentity.AgentStatus.Active, 1);
    }
}

contract SigvaraReputationTest is Test, RegistrationHelper {
    SigvaraReputation rep;
    SigvaraIdentity identity;
    RepStakeViewMock stakeView;

    address admin     = makeAddr("admin");
    address oracle    = makeAddr("oracle");
    address staking   = makeAddr("staking");
    address committee = makeAddr("committee");
    address stranger  = makeAddr("stranger");
    address operator  = makeAddr("operator");
    uint256 agentPk;

    // Reputation now rejects writes for a didHash the identity registry does not
    // know, so this has to be a really registered agent rather than a bare hash.
    bytes32 DID;
    uint256 constant CHALLENGE_WINDOW = 1 hours;

    // Read from the contract rather than written out, so a reweight of the caps does
    // not silently turn this from "the maximum score" into "some score". The factor
    // weights have moved once already: fee and success were 30 and 25 against tenure's
    // 20 and external's 15, which put 55 of the 100 points on the two inputs a wash
    // ring can manufacture. Filled in setUp because rep does not exist yet here.
    SigvaraReputation.ReputationData maxScore;

    function setUp() public {
        (, agentPk) = makeAddrAndKey("agent");
        identity = SigvaraIdentity(address(new ERC1967Proxy(
            address(new SigvaraIdentity()),
            abi.encodeCall(SigvaraIdentity.initialize, (admin, address(0)))
        )));
        DID = registerSigned(identity, operator, agentPk, bytes32(uint256(0xdeadbeef)));

        stakeView = new RepStakeViewMock();
        vm.prank(admin);
        identity.initializeV2(address(stakeView));

        SigvaraReputation impl = new SigvaraReputation();
        bytes memory init = abi.encodeCall(
            SigvaraReputation.initialize,
            (admin, oracle, staking, committee, CHALLENGE_WINDOW)
        );
        rep = SigvaraReputation(address(new ERC1967Proxy(address(impl), init)));
        vm.prank(admin);
        rep.initializeV3(address(identity));

        maxScore = SigvaraReputation.ReputationData({
            feeScore: rep.MAX_FEE_SCORE(),
            successScore: rep.MAX_SUCCESS_SCORE(),
            ageScore: rep.MAX_AGE_SCORE(),
            externalScore: rep.MAX_EXTERNAL_SCORE(),
            communityScore: rep.MAX_COMMUNITY_SCORE(),
            propagationScore: rep.MAX_PROPAGATION_SCORE(),
            lastUpdated: 0
        });
        assertEq(
            uint256(maxScore.feeScore) + maxScore.successScore + maxScore.ageScore
                + maxScore.externalScore + maxScore.communityScore + maxScore.propagationScore,
            100,
            "score caps must sum to 100"
        );
    }

    // Propose then warp past the challenge window and finalize — the common path
    // used by tests that just need a score live on-chain.
    function _proposeAndFinalize(bytes32 didHash, SigvaraReputation.ReputationData memory data) internal {
        vm.prank(oracle);
        rep.proposeReputation(didHash, data, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(didHash);
    }

    // -------------------------------------------------------------------------
    // proposeReputation
    // -------------------------------------------------------------------------

    function test_proposeReputation_success() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertTrue(pending.exists);
        assertEq(pending.data.feeScore, rep.MAX_FEE_SCORE());
        assertEq(pending.proposedAt, block.timestamp);

        // Not live yet — still zero until finalized.
        assertEq(rep.getTotalScore(DID), 0);
    }

    function test_proposeReputation_reverts_notOracle() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                stranger,
                rep.ORACLE_ROLE()
            )
        );
        vm.prank(stranger);
        rep.proposeReputation(DID, maxScore, bytes32(0));
    }

    function test_proposeReputation_replacesExistingPending() public {
        vm.startPrank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        SigvaraReputation.ReputationData memory lower = maxScore;
        lower.feeScore = 10;
        vm.warp(block.timestamp + 10);
        rep.proposeReputation(DID, lower, bytes32(0));
        vm.stopPrank();

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertEq(pending.data.feeScore, 10);
        assertEq(pending.proposedAt, block.timestamp);
    }

    function test_proposeReputation_reverts_feeScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_FEE_SCORE();
        bad.feeScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "feeScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    function test_proposeReputation_reverts_successScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_SUCCESS_SCORE();
        bad.successScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "successScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    function test_proposeReputation_reverts_ageScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_AGE_SCORE();
        bad.ageScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "ageScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    function test_proposeReputation_reverts_externalScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_EXTERNAL_SCORE();
        bad.externalScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "externalScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    function test_proposeReputation_reverts_communityScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_COMMUNITY_SCORE();
        bad.communityScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "communityScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    function test_proposeReputation_reverts_propagationScoreOverMax() public {
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_PROPAGATION_SCORE();
        bad.propagationScore = max + 1;
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "propagationScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeReputation(DID, bad, bytes32(0));
    }

    // -------------------------------------------------------------------------
    // proposeIfEmpty — compare-and-swap for the pending slot
    // -------------------------------------------------------------------------
    //
    // A checking operator proposes only when the primary has gone quiet, deciding that by
    // reading the slot and finding it empty. Between that read and its transaction
    // landing, the primary can propose. proposeReputation would replace it, restart the
    // six-hour window, and record no divergence — the checker destroying the evidence it
    // exists to produce. These pin the fix.

    function test_proposeIfEmpty_writesIntoAnEmptySlot() public {
        vm.prank(oracle);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertTrue(pending.exists, "nothing was written");
        assertEq(pending.proposedAt, block.timestamp);
        assertEq(pending.data.feeScore, rep.MAX_FEE_SCORE());
    }

    function test_proposeIfEmpty_revertsRatherThanReplacingALiveProposal() public {
        // The primary gets there first.
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(uint256(0xAAAA)));
        uint256 primaryProposedAt = block.timestamp;

        // Time passes inside the challenge window, then the checker's tx lands.
        vm.warp(block.timestamp + 1 hours);

        SigvaraReputation.ReputationData memory lower = maxScore;
        lower.feeScore = 1;

        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreAlreadyPending.selector, DID, primaryProposedAt)
        );
        vm.prank(oracle);
        rep.proposeIfEmpty(DID, lower, bytes32(uint256(0xBBBB)));

        // The primary's proposal is untouched, and crucially its window did not restart.
        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertEq(pending.proposedAt, primaryProposedAt, "challenge window was restarted");
        assertEq(pending.data.feeScore, rep.MAX_FEE_SCORE(), "live proposal was overwritten");
        assertEq(pending.evidenceRoot, bytes32(uint256(0xAAAA)), "evidence root was replaced");
    }

    function test_proposeIfEmpty_worksAgainOnceTheSlotIsFinalized() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);

        // Finalizing clears the slot's `exists` flag, so cover is possible again.
        vm.prank(oracle);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists);
    }

    function test_proposeIfEmpty_worksAgainAfterACommitteeRejection() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.prank(committee);
        rep.rejectReputation(DID);

        vm.prank(oracle);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists, "a rejected slot must be coverable");
    }

    function test_proposeIfEmpty_enforcesTheSameCapsAsProposeReputation() public {
        // The two entry points share a private body precisely so they cannot drift. A cap
        // enforced on one path and not the other is a hole shaped like the caller that
        // forgot to check.
        SigvaraReputation.ReputationData memory bad = maxScore;
        uint8 max = rep.MAX_FEE_SCORE();
        bad.feeScore = max + 1;

        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ScoreOutOfRange.selector, "feeScore", max + 1, max)
        );
        vm.prank(oracle);
        rep.proposeIfEmpty(DID, bad, bytes32(0));
    }

    function test_proposeIfEmpty_reverts_notOracle() public {
        vm.expectRevert();
        vm.prank(makeAddr("stranger"));
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
    }

    // -------------------------------------------------------------------------
    // finalizeReputation
    // -------------------------------------------------------------------------

    function test_finalizeReputation_success() public {
        _proposeAndFinalize(DID, maxScore);

        SigvaraReputation.ReputationData memory stored = rep.getReputation(DID);
        assertEq(stored.feeScore, rep.MAX_FEE_SCORE());
        assertEq(stored.successScore, rep.MAX_SUCCESS_SCORE());
        assertEq(stored.ageScore, rep.MAX_AGE_SCORE());
        assertEq(stored.externalScore, rep.MAX_EXTERNAL_SCORE());
        assertEq(stored.communityScore, 5);
        assertEq(stored.propagationScore, 5);

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertFalse(pending.exists);
    }

    function test_finalizeReputation_reverts_beforeWindowElapsed() public {
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.expectRevert(
            abi.encodeWithSelector(
                SigvaraReputation.ChallengeWindowActive.selector,
                DID,
                proposedAt + CHALLENGE_WINDOW
            )
        );
        rep.finalizeReputation(DID);
    }

    function test_finalizeReputation_reverts_noPending() public {
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID)
        );
        rep.finalizeReputation(DID);
    }

    function test_finalizeReputation_callableByAnyone() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);

        vm.prank(stranger);
        rep.finalizeReputation(DID);

        assertEq(rep.getTotalScore(DID), 100);
    }

    // A finalize clears only the proposal's `exists` flag. The rest stays in the slot for the next
    // proposal to overwrite, which costs less than filling zeroed storage. These pin that nothing
    // acts on what is left, that none of it carries into the next proposal, and what it saves.

    function test_finalizeReputation_leavesNothingPendingToActOn() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, keccak256("evidence"));
        vm.warp(t0 + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertFalse(pending.exists, "the proposal is still pending");
        assertEq(pending.proposedAt, t0, "the rest of the proposal stays for the next one to overwrite");

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID));
        rep.finalizeReputation(DID);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID));
        vm.prank(committee);
        rep.rejectReputation(DID);

        // With its proposer's role gone, the proposal would be a stranded one if it still counted.
        _revokeOracle(oracle);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID));
        vm.prank(stranger);
        rep.discardStrandedScore(DID);
    }

    function test_finalizeReputation_theNextProposalCarriesNothingOver() public {
        SigvaraReputation.ReputationData memory first = maxScore;
        first.lastUpdated = 12_345;
        vm.prank(oracle);
        rep.proposeReputation(DID, first, keccak256("first"));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);

        // Another oracle, a day later and under another window, sends zeros wherever the first
        // proposal had a value, so a field left over from the first would show through.
        address checker = makeAddr("checker");
        _grantOracle(checker);
        vm.prank(admin);
        rep.setChallengeWindow(2 hours);
        vm.warp(block.timestamp + 1 days);
        SigvaraReputation.ReputationData memory second;
        vm.prank(checker);
        rep.proposeIfEmpty(DID, second, bytes32(0));

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertTrue(pending.exists);
        assertEq(pending.proposer, checker, "proposer");
        assertEq(pending.proposedAt, block.timestamp, "proposedAt");
        assertEq(pending.finalizableAt, block.timestamp + 2 hours, "finalizableAt");
        assertEq(pending.evidenceRoot, bytes32(0), "evidenceRoot");
        assertEq(keccak256(abi.encode(pending.data)), keccak256(abi.encode(second)), "factors and lastUpdated");
    }

    /// Measured with each call a transaction of its own, as on chain. Inside one transaction every
    /// slot would already be warm, and each write would be priced against the value the test began
    /// with. On 15 November 2026 the next proposal used 227,155 gas when a finalize deleted the slot
    /// and 121,755 with the slot kept; the bound sits between the two.
    /// forge-config: default.isolate = true
    /// forge-config: ci.isolate = true
    function test_finalizeReputation_theNextProposalOverwritesRatherThanRefills() public {
        SigvaraReputation.ReputationData memory data = maxScore;
        // The oracle stamps the time it scored, so lastUpdated holds a value like the other fields.
        data.lastUpdated = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, data, keccak256("first"));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);

        data.feeScore -= 1;
        data.lastUpdated = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, data, keccak256("second"));
        uint256 used = vm.lastCallGas().gasTotalUsed;
        assertLt(used, 140_000, "the next proposal filled zeroed slots again");
    }

    /// A finalize asks the identity registry for the three fields it uses (standingOf), never for the whole
    /// record (getIdentity), whose agent address and Ed25519 key were two cold storage reads it threw away. On
    /// 15 November 2026 a finalize measured on its own used 177,137 gas with getIdentity and 172,236 with
    /// standingOf. Checked by the calls made rather than by gas, which CI's toolchain counts differently.
    function test_finalizeReputation_readsOnlyTheStanding() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, keccak256("evidence"));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        vm.expectCall(address(identity), abi.encodeWithSelector(SigvaraIdentity.getIdentity.selector), 0);
        vm.expectCall(address(identity), abi.encodeCall(SigvaraIdentity.standingOf, (DID)));
        rep.finalizeReputation(DID);
    }

    // -------------------------------------------------------------------------
    // rejectReputation
    // -------------------------------------------------------------------------

    function test_rejectReputation_success() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.prank(committee);
        rep.rejectReputation(DID);

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertFalse(pending.exists);
        // Existing finalized score (none yet) is untouched — still zero, not the rejected proposal.
        assertEq(rep.getTotalScore(DID), 0);
    }

    function test_rejectReputation_doesNotAffectExistingFinalizedScore() public {
        _proposeAndFinalize(DID, maxScore);

        SigvaraReputation.ReputationData memory lower = maxScore;
        lower.feeScore = 5;
        vm.prank(oracle);
        rep.proposeReputation(DID, lower, bytes32(0));

        vm.prank(committee);
        rep.rejectReputation(DID);

        assertEq(rep.getTotalScore(DID), 100);
    }

    function test_rejectReputation_reverts_notCommittee() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                stranger,
                rep.SLASHING_COMMITTEE_ROLE()
            )
        );
        vm.prank(stranger);
        rep.rejectReputation(DID);
    }

    function test_rejectReputation_reverts_noPending() public {
        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID)
        );
        vm.prank(committee);
        rep.rejectReputation(DID);
    }

    function test_rejectReputation_reverts_afterWindowExpired() public {
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                SigvaraReputation.ChallengeWindowExpired.selector,
                DID,
                proposedAt + CHALLENGE_WINDOW
            )
        );
        vm.prank(committee);
        rep.rejectReputation(DID);
    }

    // -------------------------------------------------------------------------
    // getTotalScore
    // -------------------------------------------------------------------------

    function test_getTotalScore_maxIs100() public {
        _proposeAndFinalize(DID, maxScore);
        assertEq(rep.getTotalScore(DID), 100);
    }

    function test_getTotalScore_zeroBeforeFirstUpdate() public view {
        assertEq(rep.getTotalScore(DID), 0);
    }

    function testFuzz_getTotalScore_neverExceeds100(
        uint8 fee,
        uint8 success,
        uint8 age,
        uint8 ext,
        uint8 community,
        uint8 propagation
    ) public {
        fee         = uint8(bound(fee, 0, rep.MAX_FEE_SCORE()));
        success     = uint8(bound(success, 0, rep.MAX_SUCCESS_SCORE()));
        age         = uint8(bound(age, 0, rep.MAX_AGE_SCORE()));
        ext         = uint8(bound(ext, 0, rep.MAX_EXTERNAL_SCORE()));
        community   = uint8(bound(community, 0, rep.MAX_COMMUNITY_SCORE()));
        propagation = uint8(bound(propagation, 0, rep.MAX_PROPAGATION_SCORE()));

        SigvaraReputation.ReputationData memory data = SigvaraReputation.ReputationData({
            feeScore: fee,
            successScore: success,
            ageScore: age,
            externalScore: ext,
            communityScore: community,
            propagationScore: propagation,
            lastUpdated: 0
        });

        _proposeAndFinalize(DID, data);

        assertLe(rep.getTotalScore(DID), 100);
    }

    // -------------------------------------------------------------------------
    // zeroReputation
    // -------------------------------------------------------------------------

    function test_zeroReputation_clearsAllScores() public {
        _proposeAndFinalize(DID, maxScore);
        assertEq(rep.getTotalScore(DID), 100);

        vm.prank(staking);
        rep.zeroReputation(DID);

        assertEq(rep.getTotalScore(DID), 0);
    }

    function test_zeroReputation_clearsPendingProposal() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.prank(staking);
        rep.zeroReputation(DID);

        SigvaraReputation.PendingScore memory pending = rep.getPendingScore(DID);
        assertFalse(pending.exists);
    }

    function test_zeroReputation_reverts_notStaking() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                stranger,
                rep.STAKING_CORE_ROLE()
            )
        );
        vm.prank(stranger);
        rep.zeroReputation(DID);
    }

    // -------------------------------------------------------------------------
    // meetsThreshold
    // -------------------------------------------------------------------------

    function test_meetsThreshold_trueAbove() public {
        _proposeAndFinalize(DID, maxScore);
        assertTrue(rep.meetsThreshold(DID, 60));
        assertTrue(rep.meetsThreshold(DID, 100));
    }

    function test_meetsThreshold_falseBelow() public view {
        assertFalse(rep.meetsThreshold(DID, 1));
    }

    // -------------------------------------------------------------------------
    // setChallengeWindow
    // -------------------------------------------------------------------------

    function test_setChallengeWindow_success() public {
        vm.prank(admin);
        rep.setChallengeWindow(2 hours);
        assertEq(rep.challengeWindow(), 2 hours);
    }

    function test_setChallengeWindow_reverts_notAdmin() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                stranger,
                bytes32(0) // DEFAULT_ADMIN_ROLE
            )
        );
        vm.prank(stranger);
        rep.setChallengeWindow(2 hours);
    }

    // A window of zero lets a proposal finalize in the block it was made, and the committee's
    // rejection is refused in that same block, so nobody can object. The floor keeps a window
    // open in all three places the window is set.

    function test_challengeWindow_setterRefusesBelowTheFloor() public {
        uint256 floor = rep.MIN_CHALLENGE_WINDOW();
        assertEq(floor, 1 hours);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooShort.selector, 0, floor));
        vm.prank(admin);
        rep.setChallengeWindow(0);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooShort.selector, floor - 1, floor));
        vm.prank(admin);
        rep.setChallengeWindow(floor - 1);

        assertEq(rep.challengeWindow(), CHALLENGE_WINDOW, "unchanged after the refusals");
    }

    function test_challengeWindow_setterAcceptsTheFloor() public {
        uint256 floor = rep.MIN_CHALLENGE_WINDOW();
        vm.prank(admin);
        rep.setChallengeWindow(floor);
        assertEq(rep.challengeWindow(), 1 hours);
    }

    function test_challengeWindow_initializeRefusesBelowTheFloor() public {
        address impl = address(new SigvaraReputation());

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooShort.selector, 0, 1 hours));
        new ERC1967Proxy(impl, abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, 0)));

        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooShort.selector, 1 hours - 1, 1 hours)
        );
        new ERC1967Proxy(
            impl,
            abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, 1 hours - 1))
        );
    }

    function test_challengeWindow_initializeV2RefusesBelowTheFloor() public {
        // A proxy that has run initialize and still has version 2 open, as a fresh deployment does.
        SigvaraReputation fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, CHALLENGE_WINDOW))
        )));

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooShort.selector, 0, 1 hours));
        vm.prank(admin);
        fresh.initializeV2(committee, 0);

        // A refused call did not use the version up.
        vm.prank(admin);
        fresh.initializeV2(committee, 1 hours);
        assertEq(fresh.challengeWindow(), 1 hours);
    }

    // A window with no end holds every proposal for good, and one near the integer limit made the sum that
    // dates a proposal overflow, which stopped proposals altogether. The ceiling keeps it to a number of
    // days, in all three places the window is set.

    function test_challengeWindow_ceilingIsPinned() public view {
        assertEq(rep.MAX_CHALLENGE_WINDOW(), 7 days);
    }

    function test_challengeWindow_setterRefusesAboveTheCeiling() public {
        uint256 ceiling = rep.MAX_CHALLENGE_WINDOW();

        vm.prank(admin);
        rep.setChallengeWindow(ceiling);
        assertEq(rep.challengeWindow(), ceiling);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooLong.selector, ceiling + 1, ceiling));
        vm.prank(admin);
        rep.setChallengeWindow(ceiling + 1);

        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooLong.selector, type(uint256).max, ceiling)
        );
        vm.prank(admin);
        rep.setChallengeWindow(type(uint256).max);
        assertEq(rep.challengeWindow(), ceiling, "unchanged after the refusals");
    }

    function test_challengeWindow_initializeRefusesAboveTheCeiling() public {
        address impl = address(new SigvaraReputation());
        uint256 ceiling = rep.MAX_CHALLENGE_WINDOW();

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooLong.selector, ceiling + 1, ceiling));
        new ERC1967Proxy(
            impl,
            abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, ceiling + 1))
        );

        SigvaraReputation atCeiling = SigvaraReputation(address(new ERC1967Proxy(
            impl,
            abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, ceiling))
        )));
        assertEq(atCeiling.challengeWindow(), ceiling);
    }

    function test_challengeWindow_initializeV2RefusesAboveTheCeiling() public {
        SigvaraReputation fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(SigvaraReputation.initialize, (admin, oracle, staking, committee, CHALLENGE_WINDOW))
        )));
        uint256 ceiling = fresh.MAX_CHALLENGE_WINDOW();

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ChallengeWindowTooLong.selector, ceiling + 1, ceiling));
        vm.prank(admin);
        fresh.initializeV2(committee, ceiling + 1);

        // A refused call did not use the version up.
        vm.prank(admin);
        fresh.initializeV2(committee, ceiling);
        assertEq(fresh.challengeWindow(), ceiling);
    }

    /// A proposal made under the longest window dates itself without overflow and finalizes once it has run.
    function test_challengeWindow_aProposalAtTheCeilingFinalizesAfterIt() public {
        uint256 ceiling = rep.MAX_CHALLENGE_WINDOW(); // read before the prank, which an external call would use up
        vm.prank(admin);
        rep.setChallengeWindow(ceiling);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.warp(block.timestamp + 7 days - 1);
        vm.expectRevert();
        rep.finalizeReputation(DID);

        vm.warp(block.timestamp + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 100);
    }

    // -------------------------------------------------------------------------
    // Upgrade safety
    // -------------------------------------------------------------------------

    function test_storageLayout_reputationsMappingPinnedToSlot0() public {
        _proposeAndFinalize(DID, maxScore);

        // reputations must stay at slot 0 — the original proxy layout was deployed with
        // this layout. New variables go after challengeWindow (slot 2), never
        // above the mappings. The six uint8 factors pack into the struct's first
        // slot in declaration order.
        bytes32 repSlot = keccak256(abi.encode(DID, uint256(0)));
        uint256 packed = uint256(vm.load(address(rep), repSlot));
        uint256 expected = uint256(maxScore.feeScore)
            | (uint256(maxScore.successScore) << 8)
            | (uint256(maxScore.ageScore) << 16)
            | (uint256(maxScore.externalScore) << 24)
            | (uint256(maxScore.communityScore) << 32)
            | (uint256(maxScore.propagationScore) << 40);
        assertEq(packed, expected);
    }

    /**
     * Pins every storage variable to its literal slot.
     *
     * The test above only pinned slot 0, and the convention was carried in a comment
     * saying new variables go at the end. A comment does not fail a build: `evidenceRoots`
     * was declared above `operatorBond`, which on a live proxy moved operatorBond down a
     * slot to read zero. Zero is the "bonded-operator check disabled" mode, so the upgrade
     * would have silently removed the requirement while every existing test passed.
     *
     * The unit tests could not catch it because they upgrade from the current source to
     * the current source, so both sides share whatever layout is in the file. Only a fork
     * against the deployed bytecode noticed. This makes the layout explicit instead, so an
     * insertion breaks here rather than on chain.
     *
     * If you add a variable: append it to the contract, add a line here, and never
     * renumber. If this test fails after a deliberate append, the append was not at the end.
     */
    function test_storageLayout_allSlotsPinned() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.startPrank(admin);
        rep.setChallengeWindow(3 hours);
        rep.setMaturityRate(7);
        rep.setOperatorBond(address(set));
        vm.stopPrank();

        assertEq(uint256(vm.load(address(rep), bytes32(uint256(2)))), 3 hours,
            "slot 2 is challengeWindow");
        assertEq(address(uint160(uint256(vm.load(address(rep), bytes32(uint256(3)))))),
            address(rep.identityRegistry()), "slot 3 is identityRegistry");
        assertEq(uint256(vm.load(address(rep), bytes32(uint256(4)))), 7,
            "slot 4 is maturityRatePerDay");
        assertEq(address(uint160(uint256(vm.load(address(rep), bytes32(uint256(7)))))),
            address(set), "slot 7 is operatorBond");

        // Mappings: the declared slot is the hashing seed, so probe a written key.
        bytes32 root = keccak256("evidence");
        vm.prank(admin);
        rep.setOperatorBond(address(0)); // let the plain oracle propose
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, root);
        vm.warp(block.timestamp + 3 hours + 1);
        rep.finalizeReputation(DID);

        assertEq(uint8(uint256(vm.load(address(rep), keccak256(abi.encode(DID, uint256(5)))))),
            rep.maturedScore(DID), "slot 5 is maturedScore");
        assertEq(uint256(vm.load(address(rep), keccak256(abi.encode(DID, uint256(6))))),
            rep.maturedAt(DID), "slot 6 is maturedAt");
        assertEq(vm.load(address(rep), keccak256(abi.encode(DID, uint256(8)))), root,
            "slot 8 is evidenceRoots");
    }

    /**
     * PendingScore lives in a mapping, so a field only has to go at the end of the struct to
     * leave every proposal already pending where it was. `proposer` is the sixth slot and
     * `finalizableAt` the seventh: the struct's data takes two, then proposedAt, exists and
     * evidenceRoot one each. A proposal stored before a field existed reads zero there.
     */
    function test_storageLayout_pendingScoreFieldsPinned() public {
        // Foundry starts the clock at 1, which is also what `exists` stores, so with the default
        // timestamp swapping proposedAt and exists would pass this test. A mutation run found
        // that. Any timestamp other than 1 tells the two slots apart.
        vm.warp(1_700_000_123);
        bytes32 root = keccak256("evidence");
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, root);

        uint256 base = uint256(keccak256(abi.encode(DID, uint256(1)))); // pendingScores is slot 1
        assertEq(uint256(vm.load(address(rep), bytes32(base + 2))), block.timestamp, "proposedAt");
        assertEq(uint256(vm.load(address(rep), bytes32(base + 3))), 1, "exists");
        assertEq(vm.load(address(rep), bytes32(base + 4)), root, "evidenceRoot");
        assertEq(
            address(uint160(uint256(vm.load(address(rep), bytes32(base + 5))))), oracle,
            "proposer"
        );
        assertEq(
            uint256(vm.load(address(rep), bytes32(base + 6))), block.timestamp + CHALLENGE_WINDOW,
            "finalizableAt, appended last"
        );
    }

    // -------------------------------------------------------------------------
    // The window is fixed when a score is proposed
    // -------------------------------------------------------------------------

    /// Staking snapshots its challenge deadline for a reason: reading the live window at the end let an
    /// admin shorten an in-flight window to nothing. A proposal's review period is a promise made when it
    /// was proposed, so changing the window afterwards moves neither end of it.
    function test_theWindowIsFixedWhenAScoreIsProposed_shorteningDoesNotHurryAProposal() public {
        vm.prank(admin);
        rep.setChallengeWindow(3 hours);
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.prank(admin);
        rep.setChallengeWindow(1 hours); // the floor

        vm.warp(proposedAt + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ChallengeWindowActive.selector, DID, proposedAt + 3 hours
        ));
        rep.finalizeReputation(DID);

        vm.warp(proposedAt + 3 hours);
        rep.finalizeReputation(DID);
        assertEq(rep.getTotalScore(DID), 100);
    }

    function test_theWindowIsFixedWhenAScoreIsProposed_lengtheningDoesNotHoldOneBack() public {
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.prank(admin);
        rep.setChallengeWindow(7 days);

        vm.warp(proposedAt + CHALLENGE_WINDOW);
        rep.finalizeReputation(DID);
        assertEq(rep.getTotalScore(DID), 100);
    }

    /// The committee's side of the same promise. It can reject until the window the proposal was made
    /// under ends: not for less time because the window was shortened, and not for more because it was
    /// lengthened.
    function test_theWindowIsFixedWhenAScoreIsProposed_rejectionKeepsItsOriginalEnd() public {
        vm.prank(admin);
        rep.setChallengeWindow(3 hours);
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.prank(admin);
        rep.setChallengeWindow(1 hours);

        vm.warp(proposedAt + 2 hours); // past the live window, inside the one it was proposed under
        vm.prank(committee);
        rep.rejectReputation(DID);
        assertFalse(rep.getPendingScore(DID).exists);

        // And a proposal made under a short window cannot be rejected for longer once it is lengthened.
        proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.prank(admin);
        rep.setChallengeWindow(7 days);
        vm.warp(proposedAt + 1 hours);
        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ChallengeWindowExpired.selector, DID, proposedAt + 1 hours
        ));
        vm.prank(committee);
        rep.rejectReputation(DID);
    }

    function test_getPendingScore_reportsTheFixedEnd() public {
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertEq(rep.getPendingScore(DID).finalizableAt, proposedAt + CHALLENGE_WINDOW);
    }

    /// A proposal that was pending when the field was added reads zero there, and is treated as it was
    /// before: against the window now in force.
    function test_aProposalFromBeforeTheFieldExistedUsesTheLiveWindow() public {
        uint256 proposedAt = block.timestamp;
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        uint256 base = uint256(keccak256(abi.encode(DID, uint256(1)))); // pendingScores is slot 1
        vm.store(address(rep), bytes32(base + 6), bytes32(0)); // as written before finalizableAt existed

        vm.prank(admin);
        rep.setChallengeWindow(2 hours);
        vm.warp(proposedAt + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ChallengeWindowActive.selector, DID, proposedAt + 2 hours
        ));
        rep.finalizeReputation(DID);

        vm.warp(proposedAt + 2 hours);
        rep.finalizeReputation(DID);
    }

    function test_initializeV2_grantsCommitteeAndSetsWindow_onceOnly() public {
        // Deliberately not the shared proxy: setUp() runs initializeV3 on that one,
        // which consumes initializer version 3 and puts version 2 permanently out of
        // reach. This mirrors a proxy that has been upgraded for optimistic scoring
        // but not yet bound to the identity registry.
        SigvaraReputation fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(
                SigvaraReputation.initialize,
                (admin, oracle, staking, committee, CHALLENGE_WINDOW)
            )
        )));

        address newCommittee = makeAddr("newCommittee");
        vm.prank(admin);
        fresh.initializeV2(newCommittee, 2 hours);

        assertEq(fresh.challengeWindow(), 2 hours);
        assertTrue(fresh.hasRole(fresh.SLASHING_COMMITTEE_ROLE(), newCommittee));

        vm.expectRevert(abi.encodeWithSignature("InvalidInitialization()"));
        vm.prank(admin);
        fresh.initializeV2(newCommittee, 3 hours);
    }

    /// initializeV3 is the wiring step. It must not be reachable twice, and a zero
    /// address must not be accepted, since either would leave the check unenforced.
    function test_initializeV3_onceOnly_andRejectsZero() public {
        SigvaraReputation fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(
                SigvaraReputation.initialize,
                (admin, oracle, staking, committee, CHALLENGE_WINDOW)
            )
        )));

        vm.expectRevert(SigvaraReputation.IdentityRegistryNotSet.selector);
        vm.prank(admin);
        fresh.initializeV3(address(0));

        vm.prank(admin);
        fresh.initializeV3(address(identity));
        assertEq(address(fresh.identityRegistry()), address(identity));

        vm.expectRevert(abi.encodeWithSignature("InvalidInitialization()"));
        vm.prank(admin);
        fresh.initializeV3(address(identity));
    }

    /// The whole point of the binding: a didHash the registry has never seen cannot
    /// be given a score. Without this, anyone could pre-seed a reputation for a DID
    /// before its real operator registers it.
    function test_proposeReputation_reverts_unregisteredDid() public {
        bytes32 ghost = keccak256("did:sigvara:5042002:0xnever-registered");
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.AgentNotRegistered.selector, ghost));
        vm.prank(oracle);
        rep.proposeReputation(ghost, maxScore, bytes32(0));
    }

    // -------------------------------------------------------------------------
    // maturity
    // -------------------------------------------------------------------------

    /// Enables maturity at `rate` points/day and finalizes `maxScore` for DID.
    function _finalizeWithMaturity(uint256 rate) internal {
        vm.prank(admin);
        rep.initializeV4(rate);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
    }

    /// The farm-and-cash-out shape: build a score fast, spend it at the peak. The
    /// earned score is available immediately; the spendable one is not.
    function test_maturity_scoreIsNotSpendableImmediately() public {
        _finalizeWithMaturity(4);

        assertEq(rep.getEarnedScore(DID), 100, "earned in full");
        assertEq(rep.getTotalScore(DID), 0, "none of it spendable yet");
        assertFalse(rep.meetsThreshold(DID, 1), "thresholds use the matured score");
    }

    function test_maturity_releasesAtTheConfiguredRate() public {
        _finalizeWithMaturity(4);

        vm.warp(block.timestamp + 1 days);
        assertEq(rep.getTotalScore(DID), 4);

        vm.warp(block.timestamp + 9 days);
        assertEq(rep.getTotalScore(DID), 40);
    }

    function test_maturity_stopsAtTheEarnedScore() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 365 days);
        assertEq(rep.getTotalScore(DID), 100, "never overshoots what was earned");
    }

    /// Maturity accrues with wall-clock time, not with oracle activity, so an oracle
    /// outage cannot pin an honest agent below the score it earned.
    function test_maturity_accruesWithoutFurtherFinalizations() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20);
    }

    /// Proposes the same perfect score again and finalizes it `gap` seconds later.
    function _finalizeAfter(uint256 gap) internal {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + gap);
        rep.finalizeReputation(DID);
    }

    /// A finalize every seven hours, which a six-hour window and hourly epochs give, has to release
    /// what the same time releases with no finalize at all. Each one threw away the fraction of a
    /// point built up since the last, so four points a day came out as 3.4.
    function test_maturity_finalizingKeepsTheFractionBuiltUp() public {
        _finalizeWithMaturity(4);
        for (uint256 i = 0; i < 6; i++) _finalizeAfter(7 hours);
        assertEq(rep.getTotalScore(DID), 7, "42 hours at 4 a day");
    }

    /// A gap shorter than one point released nothing, so a score finalized that often never matured
    /// at all. The one-hour window Deploy.s.sol allows, with hourly epochs, does that at 4 a day.
    function test_maturity_finalizingFasterThanAPointStillReleases() public {
        _finalizeWithMaturity(4);
        for (uint256 i = 0; i < 24; i++) _finalizeAfter(2 hours);
        assertEq(rep.getTotalScore(DID), 8, "two days at 4 a day");
    }

    /// How often an agent is finalized does not change how fast it matures, and a finalize never
    /// moves what is spendable. The carried time rounds down to a whole second, so each finalize can
    /// cost up to a second, and never gives one.
    function testFuzz_maturity_finalizingDoesNotChangeTheRate(uint256 rate, uint256 gap, uint256 count) public {
        rate = bound(rate, 1, 100);
        gap = bound(gap, CHALLENGE_WINDOW, 3 days);
        count = bound(count, 1, 30);
        _finalizeWithMaturity(rate);

        for (uint256 i = 0; i < count; i++) {
            vm.prank(oracle);
            rep.proposeReputation(DID, maxScore, bytes32(0));
            vm.warp(block.timestamp + gap);
            uint256 before = rep.getTotalScore(DID);
            rep.finalizeReputation(DID);
            assertEq(rep.getTotalScore(DID), before, "a finalize moved what is spendable");
        }

        uint256 spendable = rep.getTotalScore(DID);
        uint256 most = (gap * count * rate) / 1 days;
        uint256 least = ((gap * count - count) * rate) / 1 days;
        assertLe(spendable, most > 100 ? 100 : most, "released faster than the rate");
        assertGe(spendable, least > 100 ? 100 : least, "lost more than a second a finalize");
    }

    /// Time past the point a score has fully matured is not banked. A later rise is released from
    /// its own finalize, or waiting at a low score would buy a jump.
    function test_maturity_noTimeIsCarriedPastFullMaturity() public {
        SigvaraReputation.ReputationData memory low = maxScore;
        low.feeScore = 0; low.successScore = 0; low.ageScore = 0;
        low.externalScore = 0; low.propagationScore = 0; // leaves communityScore 5
        vm.prank(admin);
        rep.initializeV4(4);
        _proposeAndFinalize(DID, low);
        vm.warp(block.timestamp + 2 days);
        assertEq(rep.getTotalScore(DID), 5, "matured in full, with time to spare");

        _proposeAndFinalize(DID, maxScore);
        assertEq(rep.maturedAt(DID), block.timestamp, "the clock starts at this finalize");
        assertEq(rep.getTotalScore(DID), 5, "no jump from the time spent at the low score");
        vm.warp(block.timestamp + 6 hours - 1);
        assertEq(rep.getTotalScore(DID), 5);
        vm.warp(block.timestamp + 1);
        assertEq(rep.getTotalScore(DID), 6);
    }

    /// The carried time counts from a sale that came before the finalize, and stays after it. A clock
    /// reaching back past the sale would make the sale look newer than the finalize, and zero the buyer.
    function test_maturity_aCarriedClockNeverReachesBackPastASale() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 20 days);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _sellTo(makeAddr("buyer"));
        uint256 sold = block.timestamp;
        assertEq(rep.getTotalScore(DID), 0, "the buyer starts from nothing");

        vm.warp(sold + 7 hours);
        rep.finalizeReputation(DID);
        assertEq(rep.maturedScore(DID), 1, "seven hours since the sale");
        assertEq(rep.maturedAt(DID), sold + 6 hours, "the odd hour is kept");
        assertEq(rep.getTotalScore(DID), 1, "not zeroed by the sale again");

        vm.warp(sold + 12 hours);
        assertEq(rep.getTotalScore(DID), 2, "the odd hour counts toward the next point");
    }

    /// A finalize too soon after a sale to release a point keeps the sale as its clock. Equal to the
    /// handover, so it reads as one, and from the same zero.
    function test_maturity_aFinalizeBeforeTheFirstPointAfterASaleLosesNothing() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 20 days);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _sellTo(makeAddr("buyer"));
        uint256 sold = block.timestamp;

        vm.warp(sold + 2 hours);
        rep.finalizeReputation(DID);
        assertEq(rep.maturedScore(DID), 0);
        assertEq(rep.maturedAt(DID), sold, "two hours kept");
        assertEq(rep.getTotalScore(DID), 0);

        vm.warp(sold + 6 hours);
        assertEq(rep.getTotalScore(DID), 1, "six hours since the sale, one point");
    }

    /// A sale after a finalize restarts maturity, however far back that finalize's clock was carried.
    function test_maturity_aSaleAfterACarriedFinalizeStillRestarts() public {
        _finalizeWithMaturity(4);
        _finalizeAfter(7 hours);
        assertEq(rep.getTotalScore(DID), 1);
        assertLt(rep.maturedAt(DID), block.timestamp, "the clock was carried");

        vm.warp(block.timestamp + 30 minutes);
        _sellTo(makeAddr("buyer"));
        assertEq(rep.getTotalScore(DID), 0, "the buyer starts from nothing");
        vm.warp(block.timestamp + 6 hours);
        assertEq(rep.getTotalScore(DID), 1, "and gets nothing from the carried time");
    }

    /// A fall is not delayed. Slowing bad news would protect the agent rather than
    /// whoever is relying on it.
    function test_maturity_dropsApplyImmediately() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);
        assertEq(rep.getTotalScore(DID), 100);

        SigvaraReputation.ReputationData memory low = maxScore;
        low.feeScore = 0; low.successScore = 0; low.ageScore = 0;
        low.externalScore = 0; low.propagationScore = 0; // leaves communityScore 5
        vm.prank(oracle);
        rep.proposeReputation(DID, low, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);

        assertEq(rep.getTotalScore(DID), 5, "the drop is visible at once");
    }

    /// A later rise is released from where the agent actually stood, not from the
    /// number it had claimed, so a score cannot be reset high by churning proposals.
    function test_maturity_anchorsOnTheMaturedValueNotTheEarnedOne() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 2 days);
        assertEq(rep.getTotalScore(DID), 8);

        // Re-finalize the same perfect score. If the anchor took the earned value,
        // this would jump to 100.
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        uint256 atFinalize = rep.getTotalScore(DID);
        rep.finalizeReputation(DID);

        assertEq(rep.getTotalScore(DID), atFinalize, "no jump from re-finalizing");
        assertLt(rep.getTotalScore(DID), 100);
    }

    /// A slash zeroes the score. The anchor has to go with it, or the agent would
    /// climb back out on its own the moment anything was proposed again.
    function test_maturity_slashResetsTheAnchor() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);
        assertEq(rep.getTotalScore(DID), 100);

        vm.prank(staking);
        rep.zeroReputation(DID);

        assertEq(rep.getTotalScore(DID), 0);
        assertEq(rep.maturedScore(DID), 0, "anchor cleared");
        vm.warp(block.timestamp + 365 days);
        assertEq(rep.getTotalScore(DID), 0, "stays at zero without a new score");
    }

    /// The farm-and-sell market: build an aged, scored identity and sell it. The
    /// buyer inherits the score, but not the right to spend it straight away.
    function test_maturity_restartsWhenTheAgentChangesHands() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);
        assertEq(rep.getTotalScore(DID), 100, "seller has matured it fully");

        address buyer = makeAddr("buyer");
        vm.prank(operator);
        identity.offerOperatorTransfer(DID, buyer);
        vm.prank(buyer);
        identity.acceptOperatorTransfer(DID);

        assertEq(rep.getEarnedScore(DID), 100, "the record survives the sale");
        assertEq(rep.getTotalScore(DID), 0, "but none of it is spendable yet");

        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20, "the buyer re-earns the right to spend it");
    }

    function _sellTo(address buyer) internal {
        vm.prank(operator);
        identity.offerOperatorTransfer(DID, buyer);
        vm.prank(buyer);
        identity.acceptOperatorTransfer(DID);
    }

    /// The seller lets the score mature and the oracle finalizes it again, which anchors the
    /// stored value at the full score. A sale after that has to restart maturity all the same:
    /// that anchor was earned by the seller, and a read that returned the earned score before
    /// it looked for a handover handed the whole thing to the buyer.
    function test_maturity_restartsOnAHandoverAfterAFinalizeAtFullMaturity() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);
        _proposeAndFinalize(DID, maxScore);
        assertEq(rep.maturedScore(DID), 100, "the re-finalize anchored the full score");
        assertEq(rep.getTotalScore(DID), 100, "the seller holds all of it");

        // A later second than the finalize, so only the order of the checks is under test.
        vm.warp(block.timestamp + 1 hours);
        _sellTo(makeAddr("buyer"));

        assertEq(rep.getEarnedScore(DID), 100, "the record survives the sale");
        assertEq(rep.getTotalScore(DID), 0, "none of it is spendable by the buyer yet");

        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20, "the buyer re-earns it at the normal rate");
    }

    /// The same shortcut served a score that had fallen below its anchor: a fall applies at
    /// once, and the buyer still has to re-earn what is left rather than inherit it.
    function test_maturity_restartsOnAHandoverAfterAScoreFellBelowTheAnchor() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);

        SigvaraReputation.ReputationData memory low = maxScore;
        low.feeScore = 0; low.successScore = 0; low.ageScore = 0;
        low.externalScore = 0; low.propagationScore = 0; // leaves communityScore 5
        _proposeAndFinalize(DID, low);
        assertEq(rep.getTotalScore(DID), 5, "the seller sees the fall at once");

        vm.warp(block.timestamp + 1 hours);
        _sellTo(makeAddr("buyer"));

        assertEq(rep.getTotalScore(DID), 0, "the buyer starts from nothing");
        vm.warp(block.timestamp + 1 days);
        assertEq(rep.getTotalScore(DID), 4);
        vm.warp(block.timestamp + 1 days);
        assertEq(rep.getTotalScore(DID), 5, "and stops at what was earned");
    }

    /// Arc timestamps have one second granularity and consecutive blocks can share one. A sale
    /// accepted in the same second as a finalize can have operatorChangedAt == maturedAt, which a
    /// strict comparison read as "no handover since the anchor was set", so the buyer kept
    /// the anchor the seller had matured.
    function test_maturity_restartsWhenTheSaleSharesTheFinalizeTimestamp() public {
        _finalizeWithMaturity(4);
        // Twenty days and six hours in all, a whole number of points, so nothing is carried.
        vm.warp(block.timestamp + 20 days + 6 hours - CHALLENGE_WINDOW - 1);

        address buyer = makeAddr("buyer");
        vm.prank(operator);
        identity.offerOperatorTransfer(DID, buyer);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertGt(rep.maturedScore(DID), 0, "the finalize anchored what the seller had matured");

        vm.prank(buyer);
        identity.acceptOperatorTransfer(DID);
        assertEq(identity.operatorChangedAt(DID), rep.maturedAt(DID), "the same second");

        assertEq(rep.getTotalScore(DID), 0, "the buyer still starts from nothing");
        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20);
    }

    /// The same sale, partway to a point: the clock is carried back, so it sits before the sale.
    function test_maturity_restartsWhenTheSaleSharesACarriedFinalize() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 20 days);

        address buyer = makeAddr("buyer");
        vm.prank(operator);
        identity.offerOperatorTransfer(DID, buyer);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertLt(rep.maturedAt(DID), block.timestamp, "the clock was carried");

        vm.prank(buyer);
        identity.acceptOperatorTransfer(DID);

        assertEq(rep.getTotalScore(DID), 0, "the buyer still starts from nothing");
        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20);
    }

    /// A sale followed by a finalize in the same second: the finalize runs after the transfer, so
    /// it anchors the restarted value, and the stored anchor and the handover agree.
    function test_maturity_aFinalizeInTheSameSecondAsTheSaleAnchorsTheRestartedValue() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 20 days);

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        address buyer = makeAddr("buyer");
        vm.prank(operator);
        identity.offerOperatorTransfer(DID, buyer);
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        vm.prank(buyer);
        identity.acceptOperatorTransfer(DID);
        rep.finalizeReputation(DID);

        assertEq(rep.maturedScore(DID), 0, "anchored after the sale, so from nothing");
        assertEq(rep.getTotalScore(DID), 0);
        vm.warp(block.timestamp + 5 days);
        assertEq(rep.getTotalScore(DID), 20);
    }

    /// A hardcoded selector that drifts would not fail loudly: the staticcall would
    /// simply miss, the branch would be skipped, and maturity would silently stop
    /// restarting on a handover. I got this constant wrong once already.
    function test_maturity_operatorChangedAtSelectorIsCorrect() public pure {
        assertEq(bytes4(keccak256("operatorChangedAt(bytes32)")), bytes4(0xcd46167a));
    }

    /// An agent with no earned score has nothing to spend whoever holds it, so a read of one
    /// returns before it asks the identity registry about a handover. On 7 December 2026 a
    /// read of an unscored agent, measured on its own, used 25,640 gas with that call and
    /// 8,188 without. Checked by the calls made rather than by gas, which CI's toolchain
    /// counts differently.
    function test_maturity_anUnscoredAgentSkipsTheHandoverRead() public {
        vm.expectCall(address(identity), abi.encodeWithSelector(identity.operatorChangedAt.selector), 0);
        assertEq(rep.getTotalScore(DID), 0);
        assertFalse(rep.meetsThreshold(DID, 1));
    }

    /// The same for a score a slash has zeroed. The sale before it means the skipped read
    /// would have found a handover, and the answer is zero either way.
    function test_maturity_aZeroedScoreSkipsTheHandoverRead() public {
        _finalizeWithMaturity(4);
        vm.warp(block.timestamp + 25 days);
        _sellTo(makeAddr("buyer"));
        vm.prank(staking);
        rep.zeroReputation(DID);

        vm.expectCall(address(identity), abi.encodeWithSelector(identity.operatorChangedAt.selector), 0);
        assertEq(rep.getTotalScore(DID), 0);
    }

    /// An identity registry from before operator transfer has no operatorChangedAt.
    /// getTotalScore is what every consumer reads, so it must degrade rather than
    /// revert when the two proxies are a version apart. This is the exact failure
    /// that took every score on Arc testnet unreadable.
    function test_maturity_survivesAnOlderIdentityRegistry() public {
        LegacyIdentityMock legacy = new LegacyIdentityMock(address(stakeView), operator);

        SigvaraReputation old = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(
                SigvaraReputation.initialize,
                (admin, oracle, staking, committee, CHALLENGE_WINDOW)
            )
        )));
        vm.startPrank(admin);
        old.initializeV3(address(legacy));
        old.initializeV4(4);
        vm.stopPrank();

        vm.prank(oracle);
        old.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        old.finalizeReputation(DID);

        // Would revert here if the typed getter were still used.
        assertEq(old.getEarnedScore(DID), 100);
        assertEq(old.getTotalScore(DID), 0, "matures from zero, no revert");

        vm.warp(block.timestamp + 3 days);
        assertEq(old.getTotalScore(DID), 12, "keeps maturing against a legacy registry");
    }

    // -------------------------------------------------------------------------
    // evidence commitments
    // -------------------------------------------------------------------------

    // Fixture produced by oracle/merkle.js over three payments. The point of pinning it
    // here is cross-implementation: the JS builds the tree, this checks the contract
    // accepts it. A mismatch in leaf encoding, pair ordering or odd-node handling would
    // pass both sides' own tests and fail only in production.
    //
    // Generated by scripts/check-evidence-fixture.mjs, which holds the three payments and
    // runs as a gate. These were four bare hashes with no record of the inputs, so nobody
    // could regenerate them or tell whether a leaf-format change had invalidated them.
    // Rerun that script with --write after a deliberate format change.
    bytes32 constant EV_ROOT  = 0x451c84f85bd641fa21b4ff72cc97793d70258dcd313619ea295b1726d9fde77b;
    bytes32 constant EV_LEAF0 = 0xaf246e3218af3bbced1bfe7bd7fbb749c46d3204c7ccba8336bbd2dc2cc35eac;
    bytes32 constant EV_LEAF1 = 0xa751e3a8b1b3e848976c2ea4db10561b891d6a063f046781ace7a9736c63cb3e;
    bytes32 constant EV_LEAF2 = 0x113b7fe4c7051bace5d163eef6eba3b2e609d8e104a5f8e723b57430419a5347;

    function _proof0() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = EV_LEAF1;
        p[1] = EV_LEAF2;
    }

    function _proof2() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](1);
        p[0] = 0xa657482e440e73b86cc967dc7c6b45463fc97d879bffa11be705d6d13742cfc6;
    }

    function _finalizeWithRoot(bytes32 root) internal {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, root);
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
    }

    /// The whole point: a third party holding a payment can prove the oracle counted
    /// it, without being given or having to trust the oracle's records.
    function test_evidence_provesAPaymentWasCounted() public {
        _finalizeWithRoot(EV_ROOT);

        assertEq(rep.evidenceRoots(DID), EV_ROOT);
        assertTrue(rep.verifyEvidence(DID, EV_LEAF0, _proof0()), "first leaf is in the set");
        assertTrue(rep.verifyEvidence(DID, EV_LEAF2, _proof2()), "odd leaf is too");
    }

    /// A payment the oracle did not count cannot be made to verify.
    function test_evidence_rejectsALeafThatIsNotInTheSet() public {
        _finalizeWithRoot(EV_ROOT);
        assertFalse(rep.verifyEvidence(DID, keccak256("invented"), _proof0()));
    }

    /// Proofs do not carry between agents, so evidence cannot be borrowed.
    function test_evidence_isScopedToTheAgent() public {
        _finalizeWithRoot(EV_ROOT);
        bytes32 other = keccak256("did:sigvara:5042002:0xsomebodyelse");
        assertFalse(rep.verifyEvidence(other, EV_LEAF0, _proof0()));
    }

    /// An agent with no committed evidence verifies nothing rather than everything.
    function test_evidence_noRootVerifiesNothing() public {
        _finalizeWithRoot(bytes32(0));
        assertEq(rep.evidenceRoots(DID), bytes32(0));
        assertFalse(rep.verifyEvidence(DID, EV_LEAF0, _proof0()));
    }

    /// The root travels with the score it belongs to and only lands on finalization.
    function test_evidence_rootIsHeldOnThePendingProposal() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, EV_ROOT);

        assertEq(rep.getPendingScore(DID).evidenceRoot, EV_ROOT, "held with the proposal");
        assertEq(rep.evidenceRoots(DID), bytes32(0), "not live until finalized");

        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.evidenceRoots(DID), EV_ROOT);
    }

    /// A slash clears the evidence with the score. Leaving it would let a terminated
    /// agent keep proving the record that got it slashed.
    function test_evidence_clearedOnSlash() public {
        _finalizeWithRoot(EV_ROOT);
        vm.prank(staking);
        rep.zeroReputation(DID);
        assertEq(rep.evidenceRoots(DID), bytes32(0));
        assertFalse(rep.verifyEvidence(DID, EV_LEAF0, _proof0()));
    }

    /// verifyEvidence reads the proof from calldata, and MerkleProof.verify, which it called before,
    /// copies it into memory first. They have to agree on every proof: a genuine one, the same proof
    /// with any one hash changed, and the same proof offered for another leaf.
    function testFuzz_evidence_sameVerdictAsTheMemoryVerify(bytes32 leaf, bytes32[] memory hashes, uint256 position)
        public
    {
        // At most sixteen hashes, the depth of a tree of 65,536 payments.
        bytes32[] memory proof = new bytes32[](hashes.length < 16 ? hashes.length : 16);
        for (uint256 i = 0; i < proof.length; i++) proof[i] = hashes[i];
        bytes32 root = MerkleProof.processProof(proof, leaf);
        vm.assume(root != bytes32(0)); // a zero root verifies nothing, by design
        _finalizeWithRoot(root);

        assertTrue(rep.verifyEvidence(DID, leaf, proof), "a genuine proof verifies");
        assertEq(rep.verifyEvidence(DID, leaf, proof), MerkleProof.verify(proof, root, leaf), "genuine");

        bytes32 otherLeaf = keccak256(abi.encode(leaf));
        assertFalse(rep.verifyEvidence(DID, otherLeaf, proof), "another leaf does not verify");
        assertEq(
            rep.verifyEvidence(DID, otherLeaf, proof), MerkleProof.verify(proof, root, otherLeaf), "another leaf"
        );

        if (proof.length > 0) {
            proof[position % proof.length] ^= bytes32(uint256(1));
            assertFalse(rep.verifyEvidence(DID, leaf, proof), "a changed hash does not verify");
            assertEq(rep.verifyEvidence(DID, leaf, proof), MerkleProof.verify(proof, root, leaf), "a changed hash");
        }
    }

    /// An eleven-hash proof, the depth of a tree of 2,048 payments, checked in a call of its own. On
    /// 15 November 2026 the check used 10,654 gas with the proof copied into memory for
    /// MerkleProof.verify and 10,411 with verifyCalldata reading it in place; the bound sits between
    /// the two.
    /// forge-config: default.isolate = true
    /// forge-config: ci.isolate = true
    function test_gas_verifyEvidenceReadsTheProofInPlace() public {
        bytes32 leaf = keccak256("payment");
        bytes32[] memory proof = new bytes32[](11);
        for (uint256 i = 0; i < proof.length; i++) proof[i] = keccak256(abi.encode("sibling", i));
        _finalizeWithRoot(MerkleProof.processProof(proof, leaf));

        bool verified = rep.verifyEvidence(DID, leaf, proof);
        uint256 used = vm.lastCallGas().gasTotalUsed;
        assertTrue(verified, "the proof is genuine");
        assertLt(used, 10_530, "the proof is copied into memory again");
    }

    function test_maturity_rateOfZeroIsRejected() public {
        vm.expectRevert(SigvaraReputation.MaturityRateZero.selector);
        vm.prank(admin);
        rep.initializeV4(0);
    }

    /// The score is 0 to 100, so a rate of 100 a day already releases all of it in a day, and any higher
    /// rate is the same thing with a risk of overflowing the product it is multiplied into. The ceiling
    /// is that rate, in every place the rate is set.
    function test_maturityRate_ceilingIsPinned() public view {
        assertEq(rep.MAX_MATURITY_RATE_PER_DAY(), 100);
    }

    function test_maturityRate_setterRefusesAboveTheCeiling() public {
        uint256 ceiling = rep.MAX_MATURITY_RATE_PER_DAY();
        vm.prank(admin);
        rep.initializeV4(4);

        vm.prank(admin);
        rep.setMaturityRate(ceiling);
        assertEq(rep.maturityRatePerDay(), ceiling);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.MaturityRateTooHigh.selector, ceiling + 1, ceiling));
        vm.prank(admin);
        rep.setMaturityRate(ceiling + 1);

        vm.expectRevert(
            abi.encodeWithSelector(SigvaraReputation.MaturityRateTooHigh.selector, type(uint256).max, ceiling)
        );
        vm.prank(admin);
        rep.setMaturityRate(type(uint256).max);
        assertEq(rep.maturityRatePerDay(), ceiling, "unchanged after the refusals");
    }

    function test_maturityRate_initializeV4RefusesAboveTheCeiling() public {
        uint256 ceiling = rep.MAX_MATURITY_RATE_PER_DAY();
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.MaturityRateTooHigh.selector, ceiling + 1, ceiling));
        vm.prank(admin);
        rep.initializeV4(ceiling + 1);

        // A refused call did not use the version up.
        vm.prank(admin);
        rep.initializeV4(ceiling);
        assertEq(rep.maturityRatePerDay(), ceiling);
    }

    /// At the highest rate, whenever the score is read, the read neither reverts nor overshoots: a whole
    /// score is spendable after a day and a century later it is still the score that was earned.
    function test_maturityRate_atTheCeilingTheReadNeverRevertsOrOvershoots() public {
        _finalizeWithMaturity(rep.MAX_MATURITY_RATE_PER_DAY());
        assertEq(rep.getTotalScore(DID), 0, "none of it at the moment of finalizing");

        vm.warp(block.timestamp + 1 days);
        assertEq(rep.getTotalScore(DID), 100);

        vm.warp(block.timestamp + 100 * 365 days);
        assertEq(rep.getTotalScore(DID), 100);
    }

    function test_maturity_setMaturityRate_onlyAdmin() public {
        vm.prank(admin);
        rep.initializeV4(4);
        vm.expectRevert();
        vm.prank(stranger);
        rep.setMaturityRate(10);
    }

    // -------------------------------------------------------------------------
    // bonded oracles
    // -------------------------------------------------------------------------

    /// With no operator set configured the role alone governs, which is the
    /// single-operator arrangement this protocol started from.
    function test_operatorBond_unsetMeansTheCheckIsOff() public {
        assertEq(address(rep.operatorBond()), address(0));
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists);
    }

    /// Holding ORACLE_ROLE is no longer enough. The role says who may speak; the bond
    /// is what they lose for speaking falsely.
    function test_operatorBond_roleAloneIsNotEnoughOnceSet() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));

        assertTrue(rep.hasRole(rep.ORACLE_ROLE(), oracle), "still has the role");
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.OracleNotBonded.selector, oracle));
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
    }

    function test_operatorBond_admittedOperatorCanPropose() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists);
    }

    /// Bonding does not grant the right to speak on its own, or anyone able to post a
    /// bond could write scores.
    function test_operatorBond_bondWithoutTheRoleIsStillRefused() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(stranger, true);

        vm.expectRevert();
        vm.prank(stranger);
        rep.proposeReputation(DID, maxScore, bytes32(0));
    }

    /// A proposer that has left the operator set no longer has its proposals made live.
    ///
    /// This replaces the earlier rule, which kept an exiting operator's scores finalizable
    /// so that leaving could not strand them. The same rule meant a removed or compromised
    /// key's proposals went live unreviewed unless the committee rejected each one inside
    /// its window. A successor replaces what is stranded, with a proposal of its own.
    function test_operatorBond_finalizeRefusesAProposerThatHasLeft() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        set.set(oracle, false); // ejected, or unbonded, mid-window
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ProposerNotAuthorized.selector, DID, oracle));
        rep.finalizeReputation(DID);

        assertEq(rep.getEarnedScore(DID), 0, "nothing went live");
        assertTrue(rep.getPendingScore(DID).exists, "and the proposal is left where it is");
    }

    // -------------------------------------------------------------------------
    // The proposer is recorded, and asked about again at finalization
    // -------------------------------------------------------------------------

    // The role is read before the prank: `vm.prank` applies to the next call, and an argument
    // that is itself a call would use it up.
    function _grantOracle(address who) internal {
        bytes32 role = rep.ORACLE_ROLE();
        vm.prank(admin);
        rep.grantRole(role, who);
    }

    function _revokeOracle(address who) internal {
        bytes32 role = rep.ORACLE_ROLE();
        vm.prank(admin);
        rep.revokeRole(role, who);
    }

    function _active(OperatorSetMock set, address who) internal {
        _grantOracle(who);
        set.set(who, true);
    }

    function test_proposer_isRecordedOnBothEntryPoints() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertEq(rep.getPendingScore(DID).proposer, oracle);

        address checker = makeAddr("checker");
        _grantOracle(checker);
        // Replace through the compare-and-swap path once the first is gone.
        vm.prank(committee);
        rep.rejectReputation(DID);
        vm.prank(checker);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
        assertEq(rep.getPendingScore(DID).proposer, checker);
    }

    /// The proposer's role is revoked after it proposes a perfect score. Finalizing used to
    /// make that score live anyway; it is refused now.
    function test_finalize_refusesWhenTheProposersRoleIsRevoked() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.startPrank(admin);
        rep.revokeRole(rep.ORACLE_ROLE(), oracle);
        vm.stopPrank();

        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ProposerNotAuthorized.selector, DID, oracle));
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 0);
    }

    function test_finalize_stillWorksWhileTheProposerIsAuthorized() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 100);
    }

    /// Holding the role alone is not enough once an operator set is configured, and the
    /// operator set alone is not enough either: both are asked at finalization, as they
    /// are when proposing.
    function test_finalize_needsTheRoleAndTheOperatorSet() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);

        _revokeOracle(oracle);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ProposerNotAuthorized.selector, DID, oracle));
        rep.finalizeReputation(DID);

        _grantOracle(oracle);
        rep.finalizeReputation(DID); // restored: both hold again
        assertEq(rep.getEarnedScore(DID), 100);
    }

    /// Before the window has run, the error is still the window's. The proposer check comes
    /// after it, so nobody reads "not authorized" for a proposal that was never finalizable.
    function test_finalize_windowErrorComesFirst() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _revokeOracle(oracle);

        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ChallengeWindowActive.selector, DID, block.timestamp + CHALLENGE_WINDOW
        ));
        rep.finalizeReputation(DID);
    }

    /// A proposal written before the proposer was recorded has address(0) in that slot and
    /// has to keep finalizing, or the first upgrade would strand everything pending.
    function test_finalize_legacyProposalWithNoProposerStillFinalizes() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _clearProposerSlot(DID);
        assertEq(rep.getPendingScore(DID).proposer, address(0), "now reads as a legacy proposal");

        _revokeOracle(oracle); // nobody to ask, so this changes nothing
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 100);
    }

    function _clearProposerSlot(bytes32 did) internal {
        bytes32 base = keccak256(abi.encode(did, uint256(1))); // pendingScores is slot 1
        vm.store(address(rep), bytes32(uint256(base) + 5), bytes32(0));
    }

    /// A proposal whose proposer has lost its authority does not hold the slot. A checker
    /// covering for a removed primary replaces it through the compare-and-swap path.
    function test_proposeIfEmpty_replacesADeadProposal() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        address checker = makeAddr("checker");
        _active(set, checker);
        set.set(oracle, false); // the primary is removed

        vm.prank(checker);
        rep.proposeIfEmpty(DID, maxScore, bytes32(uint256(7)));
        SigvaraReputation.PendingScore memory p = rep.getPendingScore(DID);
        assertEq(p.proposer, checker);
        assertEq(p.evidenceRoot, bytes32(uint256(7)));

        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 100);
    }

    function test_proposeIfEmpty_stillRefusesALiveProposal() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        address checker = makeAddr("checker");
        _active(set, checker);
        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ScoreAlreadyPending.selector, DID, block.timestamp
        ));
        vm.prank(checker);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
    }

    /// With nobody to ask, a legacy proposal counts as live, which is how it behaved.
    function test_proposeIfEmpty_legacyProposalHoldsTheSlot() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _clearProposerSlot(DID);
        _revokeOracle(oracle);

        address checker = makeAddr("checker");
        _grantOracle(checker);
        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ScoreAlreadyPending.selector, DID, block.timestamp
        ));
        vm.prank(checker);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
    }

    /// Nothing to discard.
    function test_discardStrandedScore_reverts_whenNothingIsPending() public {
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID));
        vm.prank(stranger);
        rep.discardStrandedScore(DID);
    }

    /// A legacy proposal has nobody to ask, counts as live, and is not discarded.
    function test_discardStrandedScore_leavesALegacyProposalAlone() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _clearProposerSlot(DID);
        _revokeOracle(oracle);

        vm.expectRevert(abi.encodeWithSelector(
            SigvaraReputation.ScoreAlreadyPending.selector, DID, block.timestamp
        ));
        vm.prank(stranger);
        rep.discardStrandedScore(DID);
    }

    /// With no operator set the role alone decides: a proposal whose proposer lost the role is
    /// stranded, and anyone may discard it, inside its window or after.
    function test_discardStrandedScore_deadByRole() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _revokeOracle(oracle);

        vm.prank(stranger);
        rep.discardStrandedScore(DID);
        assertFalse(rep.getPendingScore(DID).exists);

        _grantOracle(oracle);
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.NoScorePending.selector, DID));
        rep.finalizeReputation(DID);
    }

    /// With no operator set, the role alone decides, for the slot as for finalization.
    function test_proposeIfEmpty_deadByRoleWithNoOperatorSet() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        address checker = makeAddr("checker");
        vm.startPrank(admin);
        rep.grantRole(rep.ORACLE_ROLE(), checker);
        rep.revokeRole(rep.ORACLE_ROLE(), oracle);
        vm.stopPrank();

        vm.prank(checker);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
        assertEq(rep.getPendingScore(DID).proposer, checker);
    }

    /// The ordinary replacing entry point needs no such rule: it always replaces.
    function test_proposeReputation_replacesADeadProposalAndTheNewOneFinalizes() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        set.set(oracle, true);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        set.set(oracle, false);

        address successor = makeAddr("successor");
        _active(set, successor);
        SigvaraReputation.ReputationData memory modest = _score(10, 5, 10, 0, 2, 0);
        vm.prank(successor);
        rep.proposeReputation(DID, modest, bytes32(0));

        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 27, "the successor's number, not the stranded one");
    }

    /// The committee's route is untouched: it can still reject a dead proposal inside its window.
    function test_reject_stillWorksOnADeadProposal() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        _revokeOracle(oracle);

        vm.prank(committee);
        rep.rejectReputation(DID);
        assertFalse(rep.getPendingScore(DID).exists);
    }

    function _score(uint8 fee, uint8 success, uint8 age, uint8 ext, uint8 community, uint8 prop)
        internal
        pure
        returns (SigvaraReputation.ReputationData memory)
    {
        return SigvaraReputation.ReputationData({
            feeScore: fee,
            successScore: success,
            ageScore: age,
            externalScore: ext,
            communityScore: community,
            propagationScore: prop,
            lastUpdated: 0
        });
    }

    function test_operatorBond_canBeTurnedBackOff() public {
        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));
        vm.prank(admin);
        rep.setOperatorBond(address(0));

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists);
    }

    function test_operatorBond_onlyAdminCanSetIt() public {
        vm.expectRevert();
        vm.prank(stranger);
        rep.setOperatorBond(address(1));
    }

    /// Passing zero switches the bonded-operator check off, and any other address decides who may
    /// score every agent. Either changes the protocol about as much as an upgrade, so it takes the
    /// same key: UPGRADER_ROLE, which the timelock holds. The admin role alone is not enough.
    function test_operatorBond_needsTheUpgraderRoleNotJustAdmin() public {
        address adminOnly = makeAddr("adminOnly");
        bytes32 adminRole = rep.DEFAULT_ADMIN_ROLE();
        vm.prank(admin);
        rep.grantRole(adminRole, adminOnly);
        assertFalse(rep.hasRole(rep.UPGRADER_ROLE(), adminOnly));

        OperatorSetMock set = new OperatorSetMock();
        vm.prank(admin);
        rep.setOperatorBond(address(set));

        bytes32 upgraderRole = rep.UPGRADER_ROLE();
        vm.expectRevert(abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, adminOnly, upgraderRole
        ));
        vm.prank(adminOnly);
        rep.setOperatorBond(address(0));

        OperatorSetMock other = new OperatorSetMock();
        vm.expectRevert(abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, adminOnly, upgraderRole
        ));
        vm.prank(adminOnly);
        rep.setOperatorBond(address(other));

        assertEq(address(rep.operatorBond()), address(set), "unchanged after the refusals");
    }

    function test_operatorBond_worksForAnUpgrader() public {
        address upgrader = makeAddr("upgraderOnly");
        bytes32 upgraderRole = rep.UPGRADER_ROLE();
        vm.prank(admin);
        rep.grantRole(upgraderRole, upgrader);

        OperatorSetMock set = new OperatorSetMock();
        vm.expectEmit(address(rep));
        emit SigvaraReputation.OperatorBondSet(address(set));
        vm.prank(upgrader);
        rep.setOperatorBond(address(set));
        assertEq(address(rep.operatorBond()), address(set));

        vm.prank(upgrader);
        rep.setOperatorBond(address(0));
        assertEq(address(rep.operatorBond()), address(0));
    }

    /// Registration costs only gas, so an unbonded agent must not be scoreable. It
    /// also cannot be slashed, since slashing needs stake to take, which is what made
    /// bulk identity creation the cheapest attack on the score.
    function test_proposeReputation_reverts_whenAgentIsNotBonded() public {
        stakeView.set(false);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.AgentNotBonded.selector, DID));
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
    }

    /// The bond has to hold for the whole optimistic window, not just at proposal.
    /// Otherwise an agent could be scored, withdraw, and have the score finalized
    /// after the collateral was gone.
    function test_finalizeReputation_reverts_whenBondIsWithdrawnMidWindow() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        stakeView.set(false);
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);

        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.AgentNotBonded.selector, DID));
        rep.finalizeReputation(DID);
    }

    /// Suspension is a normal, reversible operator state used during withdrawal.
    /// It must not stop an agent being scored, or self-suspending would be a way to
    /// freeze a score in place.
    function test_proposeReputation_allowsSuspendedAgent() public {
        vm.prank(operator);
        identity.updateStatus(DID, SigvaraIdentity.AgentStatus.Suspended);

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertTrue(rep.getPendingScore(DID).exists);
    }

    function test_initializeV2_reverts_notAdmin() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                stranger,
                bytes32(0) // DEFAULT_ADMIN_ROLE
            )
        );
        vm.prank(stranger);
        rep.initializeV2(stranger, 0);
    }

    // -------------------------------------------------------------------------
    // Scoring path: wiring guards, boundaries and events
    // -------------------------------------------------------------------------

    function _freshRep(address identityRegistry_) internal returns (SigvaraReputation fresh) {
        fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(
                SigvaraReputation.initialize,
                (admin, oracle, staking, committee, CHALLENGE_WINDOW)
            )
        )));
        if (identityRegistry_ != address(0)) {
            vm.prank(admin);
            fresh.initializeV3(identityRegistry_);
        }
    }

    /// Fail-closed until initializeV3 has wired the identity registry.
    function test_propose_reverts_identityRegistryNotSet() public {
        SigvaraReputation fresh = _freshRep(address(0));
        vm.expectRevert(SigvaraReputation.IdentityRegistryNotSet.selector);
        vm.prank(oracle);
        fresh.proposeReputation(DID, maxScore, bytes32(0));

        vm.expectRevert(SigvaraReputation.IdentityRegistryNotSet.selector);
        fresh.finalizeReputation(DID);
    }

    /// An identity registry with no stake view cannot vouch for a bond, so nothing is scorable.
    function test_propose_reverts_stakeViewNotSet() public {
        SigvaraIdentity bare = SigvaraIdentity(address(new ERC1967Proxy(
            address(new SigvaraIdentity()),
            abi.encodeCall(SigvaraIdentity.initialize, (admin, address(0)))
        )));
        (, uint256 pk) = makeAddrAndKey("bare-agent");
        bytes32 did = registerSigned(bare, operator, pk, bytes32(uint256(0xbeef)));
        SigvaraReputation fresh = _freshRep(address(bare));

        vm.expectRevert(SigvaraReputation.StakeViewNotSet.selector);
        vm.prank(oracle);
        fresh.proposeReputation(did, maxScore, bytes32(0));
    }

    function test_proposeIfEmpty_reverts_whenAgentIsNotBonded() public {
        stakeView.set(false);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.AgentNotBonded.selector, DID));
        vm.prank(oracle);
        rep.proposeIfEmpty(DID, maxScore, bytes32(0));
    }

    function test_propose_emitsScoreProposedWithRoot() public {
        bytes32 root = keccak256("root");
        vm.expectEmit(address(rep));
        emit SigvaraReputation.ScoreProposed(DID, block.timestamp, root);
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, root);
        assertEq(rep.getPendingScore(DID).evidenceRoot, root);
    }

    /// Every factor exactly at its cap is accepted; the caps are inclusive.
    function test_propose_acceptsEveryFactorAtItsCap() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        assertEq(rep.getPendingScore(DID).data.propagationScore, rep.MAX_PROPAGATION_SCORE());
    }

    function test_finalize_succeedsAtExactWindowEnd() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.warp(t0 + CHALLENGE_WINDOW);
        rep.finalizeReputation(DID);
        assertEq(rep.getEarnedScore(DID), 100);
    }

    function test_reject_succeedsOneSecondBeforeWindowEnd() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.warp(t0 + CHALLENGE_WINDOW - 1);
        vm.prank(committee);
        rep.rejectReputation(DID);
        assertFalse(rep.getPendingScore(DID).exists);
    }

    /// At every instant exactly one of reject and finalize is open. Finalize opens at the
    /// last second of the window, so reject has to close there. If both were open at once,
    /// a committee rejection and a finalization would both be valid in the same block and
    /// the outcome would depend on transaction order.
    function test_reject_revertsAtTheExactMomentFinalizeOpens() public {
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));

        vm.warp(t0 + CHALLENGE_WINDOW);

        vm.expectRevert(
            abi.encodeWithSelector(
                SigvaraReputation.ChallengeWindowExpired.selector,
                DID,
                t0 + CHALLENGE_WINDOW
            )
        );
        vm.prank(committee);
        rep.rejectReputation(DID);

        rep.finalizeReputation(DID); // open at this same instant
        assertEq(rep.getEarnedScore(DID), 100);
    }

    function test_reject_emitsScoreRejected() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.expectEmit(address(rep));
        emit SigvaraReputation.ScoreRejected(DID, committee);
        vm.prank(committee);
        rep.rejectReputation(DID);
    }

    /// Finalize copies the proposal, dates it from the proposal, moves the root and emits the total.
    function test_finalize_writesDataRootAndEvent() public {
        SigvaraReputation.ReputationData memory data = SigvaraReputation.ReputationData({
            feeScore: 3, successScore: 7, ageScore: 11, externalScore: 2,
            communityScore: 1, propagationScore: 4, lastUpdated: 12345
        });
        bytes32 root = keccak256("evidence");
        uint256 t0 = vm.getBlockTimestamp();
        vm.prank(oracle);
        rep.proposeReputation(DID, data, root);

        uint256 t1 = t0 + CHALLENGE_WINDOW + 1;
        vm.warp(t1);
        vm.expectEmit(address(rep));
        emit SigvaraReputation.ReputationUpdated(DID, 28, t1, root);
        rep.finalizeReputation(DID);

        SigvaraReputation.ReputationData memory stored = rep.getReputation(DID);
        assertEq(stored.feeScore, 3);
        assertEq(stored.successScore, 7);
        assertEq(stored.ageScore, 11);
        assertEq(stored.externalScore, 2);
        assertEq(stored.communityScore, 1);
        assertEq(stored.propagationScore, 4);
        assertEq(stored.lastUpdated, t0, "oracle-supplied lastUpdated is overwritten");
        assertEq(rep.evidenceRoots(DID), root);
        assertEq(rep.getEarnedScore(DID), 28);
        assertEq(rep.getTotalScore(DID), 28, "no maturity rate: spendable equals earned");
        assertFalse(rep.getPendingScore(DID).exists);
    }

    /// A later finalize replaces the evidence root, including with zero.
    function test_finalize_replacesTheEvidenceRoot() public {
        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, keccak256("first"));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.evidenceRoots(DID), keccak256("first"));

        vm.prank(oracle);
        rep.proposeReputation(DID, maxScore, bytes32(0));
        vm.warp(block.timestamp + CHALLENGE_WINDOW + 1);
        rep.finalizeReputation(DID);
        assertEq(rep.evidenceRoots(DID), bytes32(0));
    }

    function test_zeroReputation_emitsAndStampsTime() public {
        _proposeAndFinalize(DID, maxScore);
        vm.expectEmit(address(rep));
        emit SigvaraReputation.ReputationZeroed(DID);
        uint256 t = vm.getBlockTimestamp();
        vm.prank(staking);
        rep.zeroReputation(DID);
        assertEq(rep.getReputation(DID).lastUpdated, t);
        assertEq(rep.maturedScore(DID), 0);
        assertEq(rep.maturedAt(DID), t);
    }

    function testFuzz_meetsThreshold_matchesTotalScore(uint8 fee, uint8 threshold) public {
        fee = uint8(bound(fee, 0, rep.MAX_FEE_SCORE()));
        SigvaraReputation.ReputationData memory data;
        data.feeScore = fee;
        _proposeAndFinalize(DID, data);
        assertEq(rep.meetsThreshold(DID, threshold), fee >= threshold);
    }

    // -------------------------------------------------------------------------
    // initializeV4 and upgrade authorization
    // -------------------------------------------------------------------------

    function test_initializeV4_setsRate_onceOnly() public {
        vm.expectEmit(address(rep));
        emit SigvaraReputation.MaturityRateUpdated(7);
        vm.prank(admin);
        rep.initializeV4(7);
        assertEq(rep.maturityRatePerDay(), 7);

        vm.expectRevert(abi.encodeWithSignature("InvalidInitialization()"));
        vm.prank(admin);
        rep.initializeV4(8);
    }

    function test_initializeV4_reverts_notAdmin() public {
        vm.expectRevert(abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, bytes32(0)
        ));
        vm.prank(stranger);
        rep.initializeV4(4);
    }

    function test_setMaturityRate_updatesRate() public {
        vm.prank(admin);
        rep.setMaturityRate(9);
        assertEq(rep.maturityRatePerDay(), 9);
    }

    /// A rate of zero freezes every score at its anchor for good, and the initializer
    /// already refuses it. The setter is the other way in, so it has to refuse it too.
    function test_setMaturityRate_rejectsZero() public {
        vm.prank(admin);
        rep.initializeV4(4);

        vm.expectRevert(SigvaraReputation.MaturityRateZero.selector);
        vm.prank(admin);
        rep.setMaturityRate(0);

        assertEq(rep.maturityRatePerDay(), 4, "the rate is unchanged");
    }

    function test_upgrade_notUpgrader_reverts() public {
        address newImpl = address(new SigvaraReputation());
        bytes32 role = rep.UPGRADER_ROLE();
        vm.expectRevert(abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, role
        ));
        vm.prank(stranger);
        rep.upgradeToAndCall(newImpl, "");
    }

    function test_initialize_zeroRoleHolders_grantNothing() public {
        SigvaraReputation fresh = SigvaraReputation(address(new ERC1967Proxy(
            address(new SigvaraReputation()),
            abi.encodeCall(
                SigvaraReputation.initialize, (admin, address(0), address(0), address(0), CHALLENGE_WINDOW)
            )
        )));
        assertFalse(fresh.hasRole(fresh.ORACLE_ROLE(), address(0)));
        assertFalse(fresh.hasRole(fresh.STAKING_CORE_ROLE(), address(0)));
        assertFalse(fresh.hasRole(fresh.SLASHING_COMMITTEE_ROLE(), address(0)));
        assertTrue(fresh.hasRole(fresh.UPGRADER_ROLE(), admin));
    }
}
