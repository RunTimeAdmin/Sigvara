// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "../script/MoveStake.s.sol";
import "../src/SigvaraOracleBond.sol";

/// Stands in for Arc's USDC at its address. Arc's own token moves balances through the chain's native
/// balance, which a local fork cannot run: there its balanceOf answers but a transfer reverts. 6 decimals,
/// as Arc's. The real token was checked end to end on the live chain in the 1 December rehearsal
/// (docs/usdc-rehearsal.md); this test checks the move's wiring against the live deployment.
contract ForkUsdc is ERC20 {
    constructor() ERC20("USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }
}

/// A token that answers 18 decimals, for the refusal of anything but USDC's 6.
contract ForkToken18 is ERC20 {
    constructor() ERC20("T18", "T18") {}
}

/// run(), as a given deployer and with its inputs given rather than read from the environment.
contract MoveStake_Harness is MoveStake {
    function moveAs(Config memory c) external returns (address staking) {
        check(c);
        vm.startBroadcast(c.deployer);
        staking = _move(c);
        vm.stopBroadcast();
        checkDone(c, staking);
    }
}

/**
 * Rehearsal for script/MoveStake.s.sol and for the operator bond's switch (ADR 0015, section 7, step 4,
 * and ADR 0016, section 7, step 5), against a fork of the live Arc testnet:
 *
 *   forge test --match-path test/MoveStakeFork.t.sol --fork-url https://rpc.testnet.arc.io -vv
 *
 * Without a fork every test skips. Each runs as the live deployer, committee and operators, by address.
 */
contract MoveStakeForkTest is Test {
    uint256 constant ARC_TESTNET = 5042002;

    address constant IDENTITY = 0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd;
    address constant REPUTATION = 0x6603C96275e85F724Cdf74666b399365e4cA29ed;
    address constant OLD_STAKING = 0xA69d62B2a6774D21A2c15d5d83b27277eD31d35B;
    address constant OLD_BOND = 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171;
    address constant SVR = 0x41De2D6D55318e197a00E8f5B496eA2790e23E6c;
    address constant USDC = 0x3600000000000000000000000000000000000000;

    address constant DEPLOYER = 0x18CBcE50390f5f6ebe4E20Fc17833F25c8D94811;
    address constant COMMITTEE = 0x045D6C1d8404297F13596061388f6598fA94a5b7;
    address constant GUARDIAN = 0x32036497e50BdACbd8117558e06888F065DeD899;
    address constant PRIMARY = 0x6352B8FFBc3Bdd182512Ce59Ef69d1b155Fb3943;
    address constant CHECKER = 0x989aabd69631f81A6B2c8Ce508C32aa219EC172D;

    /// Batch 1's solo agent: Active, with 1,000 faucet SVR on the old contract, and the agent
    /// SigvaraValidator answers for through ERC-8004 agent 897766.
    bytes32 constant AGENT = 0xb015ce41101a978a5b5a87596092d006aa4714b64271e003d23bdba531a2f557;

    /// ADR 0015's mainnet minimum, 5 USDC, and a testnet operator bond of 50 USDC: two and a half of the
    /// faucet's 20 USDC claims, as 25,000 SVR was two and a half days of SVR claims.
    uint256 constant MINIMUM = 5e6;
    uint256 constant BOND = 50e6;

    SigvaraIdentity constant identity = SigvaraIdentity(IDENTITY);
    SigvaraReputation constant reputation = SigvaraReputation(REPUTATION);
    SigvaraStaking constant old = SigvaraStaking(OLD_STAKING);

    MoveStake_Harness internal h;

    modifier onlyArcFork() {
        if (block.chainid != ARC_TESTNET) {
            emit log("SKIP: needs --fork-url https://rpc.testnet.arc.io");
            vm.skip(true);
        }
        _;
    }

    function setUp() public {
        if (block.chainid != ARC_TESTNET) return;
        vm.etch(USDC, address(new ForkUsdc()).code);
        h = new MoveStake_Harness();
    }

    function _config() internal pure returns (MoveStake.Config memory) {
        return MoveStake.Config({
            deployer: DEPLOYER,
            identity: identity,
            reputation: reputation,
            oldStaking: old,
            stakeToken: USDC,
            minimumStake: MINIMUM,
            committee: COMMITTEE,
            guardian: GUARDIAN,
            newStaking: address(0)
        });
    }

    /// The agent's operator deposits `amount` USDC on `staking`.
    function _deposit(address staking, bytes32 didHash, uint256 amount) internal {
        (address operator,,) = identity.standingOf(didHash);
        deal(USDC, operator, amount);
        vm.startPrank(operator);
        IERC20(USDC).approve(staking, amount);
        SigvaraStaking(staking).depositStake(didHash, amount);
        vm.stopPrank();
    }

    function _status(bytes32 didHash) internal view returns (SigvaraIdentity.AgentStatus status) {
        (, status,) = identity.standingOf(didHash);
    }

    // -------------------------------------------------------------------------
    // The move
    // -------------------------------------------------------------------------

    function test_before_theOldContractIsTheViewAndHoldsTheRoles() public onlyArcFork {
        assertEq(address(identity.stakeView()), OLD_STAKING);
        assertTrue(identity.hasRole(identity.STAKING_CORE_ROLE(), OLD_STAKING));
        assertTrue(reputation.hasRole(reputation.STAKING_CORE_ROLE(), OLD_STAKING));
        assertTrue(old.hasRole(old.SLASHING_COMMITTEE_ROLE(), COMMITTEE));
        assertTrue(old.hasMinimumStake(AGENT), "the agent is bonded on the old contract");
        assertEq(uint8(_status(AGENT)), uint8(SigvaraIdentity.AgentStatus.Active));
    }

    function test_theMoveRewiresStakingAndNothingElse() public onlyArcFork {
        address operatorBond = address(reputation.operatorBond());

        SigvaraStaking s = SigvaraStaking(h.moveAs(_config()));

        assertEq(address(identity.stakeView()), address(s));
        assertEq(address(s.svrToken()), USDC);
        assertEq(s.minimumStake(), MINIMUM);
        assertEq(s.challengePeriod(), old.challengePeriod());
        assertEq(s.unbondingPeriod(), old.unbondingPeriod());
        assertEq(address(s.identityRegistry()), IDENTITY);
        assertEq(address(s.reputationRegistry()), REPUTATION);
        // initializeV2 is used up, so nobody can set an unbonding period around its setter's floor later.
        vm.prank(DEPLOYER);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        s.initializeV2(1 days);

        assertTrue(s.hasRole(s.DEFAULT_ADMIN_ROLE(), DEPLOYER));
        assertTrue(s.hasRole(s.UPGRADER_ROLE(), DEPLOYER));
        assertTrue(s.hasRole(s.SLASHING_COMMITTEE_ROLE(), COMMITTEE));
        assertTrue(s.hasRole(s.GUARDIAN_ROLE(), GUARDIAN));
        assertTrue(identity.hasRole(identity.STAKING_CORE_ROLE(), address(s)));
        assertTrue(reputation.hasRole(reputation.STAKING_CORE_ROLE(), address(s)));

        assertFalse(identity.hasRole(identity.STAKING_CORE_ROLE(), OLD_STAKING));
        assertFalse(reputation.hasRole(reputation.STAKING_CORE_ROLE(), OLD_STAKING));
        assertFalse(old.hasRole(old.SLASHING_COMMITTEE_ROLE(), COMMITTEE));

        // What the move does not touch: the operator bond, the oracles, the committee on reputation.
        assertEq(address(reputation.operatorBond()), operatorBond);
        assertTrue(reputation.hasRole(reputation.ORACLE_ROLE(), PRIMARY));
        assertTrue(reputation.hasRole(reputation.ORACLE_ROLE(), CHECKER));
        assertTrue(reputation.hasRole(reputation.SLASHING_COMMITTEE_ROLE(), COMMITTEE));
        assertTrue(old.hasRole(old.GUARDIAN_ROLE(), GUARDIAN), "the old contract keeps its guardian");
    }

    function test_afterTheMove_anAgentBondedOnlyOnTheOldContractIsNotBonded() public onlyArcFork {
        SigvaraStaking s = SigvaraStaking(h.moveAs(_config()));

        assertFalse(s.hasMinimumStake(AGENT));
        assertTrue(old.hasMinimumStake(AGENT), "its faucet SVR is still on the old contract");
        assertEq(uint8(_status(AGENT)), uint8(SigvaraIdentity.AgentStatus.Active), "its status does not change");

        // So no score can be proposed or finalized for it until it bonds again.
        vm.prank(PRIMARY);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.AgentNotBonded.selector, AGENT));
        reputation.proposeReputation(AGENT, _data(), keccak256("unbonded"));
    }

    function test_afterTheMove_anAgentBondsAgainInUsdc() public onlyArcFork {
        SigvaraStaking s = SigvaraStaking(h.moveAs(_config()));

        _deposit(address(s), AGENT, MINIMUM - 1);
        assertFalse(s.hasMinimumStake(AGENT), "one unit short of 5 USDC");
        _deposit(address(s), AGENT, 1);
        assertTrue(s.hasMinimumStake(AGENT), "5 USDC, in 6 decimals");
        assertEq(IERC20(USDC).balanceOf(address(s)), MINIMUM);

        vm.prank(PRIMARY);
        reputation.proposeReputation(AGENT, _data(), keccak256("bonded again"));
    }

    function test_afterTheMove_aSlashFiledOnTheNewContractSettles() public onlyArcFork {
        SigvaraStaking s = SigvaraStaking(h.moveAs(_config()));
        _deposit(address(s), AGENT, MINIMUM);

        vm.prank(COMMITTEE);
        s.initiateSlash(AGENT, makeAddr("victim"), bytes("fork rehearsal"));
        vm.warp(block.timestamp + s.challengePeriod() + 1);
        s.executeSlash(AGENT);

        // Both calls back into the registries need STAKING_CORE_ROLE, which the move gave it.
        assertEq(uint8(_status(AGENT)), uint8(SigvaraIdentity.AgentStatus.Slashed));
        assertEq(reputation.getTotalScore(AGENT), 0);
    }

    function test_afterTheMove_theOldContractCannotChangeAnyonesStanding() public onlyArcFork {
        h.moveAs(_config());
        bytes32 committeeRole = old.SLASHING_COMMITTEE_ROLE();
        address victim = makeAddr("victim");

        vm.prank(COMMITTEE);
        vm.expectRevert(abi.encodeWithSelector(
            IAccessControl.AccessControlUnauthorizedAccount.selector, COMMITTEE, committeeRole
        ));
        old.initiateSlash(AGENT, victim, bytes("old"));
    }

    function test_afterTheMove_theOldMinimumStaysLockedWhileTheAgentIsActive() public onlyArcFork {
        h.moveAs(_config());
        uint256 stake = old.getStake(AGENT);
        uint256 oldMinimum = old.minimumStake();
        (address operator,,) = identity.standingOf(AGENT);

        // The old contract still asks for its own minimum before an Active agent may leave.
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(SigvaraStaking.InsufficientStake.selector, AGENT, 0, oldMinimum));
        old.initiateWithdrawal(AGENT, stake);
    }

    function test_aStoppedMoveIsFinishedByASecondRun_andAThirdSendsNothing() public onlyArcFork {
        // What a broadcast that stopped after step 1 leaves behind: the new contract, wired to nothing.
        vm.startPrank(DEPLOYER);
        SigvaraStaking impl = new SigvaraStaking();
        SigvaraStaking s = SigvaraStaking(address(new ERC1967Proxy(
            address(impl),
            abi.encodeCall(SigvaraStaking.initialize, (
                DEPLOYER, IDENTITY, REPUTATION, USDC, MINIMUM, old.challengePeriod(), old.unbondingPeriod()
            ))
        )));
        s.initializeV2(old.unbondingPeriod());
        vm.stopPrank();

        MoveStake.Config memory c = _config();
        c.newStaking = address(s);
        assertEq(h.moveAs(c), address(s));
        assertEq(address(identity.stakeView()), address(s));

        vm.recordLogs();
        h.moveAs(c);
        assertEq(vm.getRecordedLogs().length, 0, "a finished move sends nothing");
    }

    // -------------------------------------------------------------------------
    // The refusals, before anything is sent
    // -------------------------------------------------------------------------

    function test_refuses_anotherChain() public onlyArcFork {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(MoveStake.NotArcTestnet.selector, 5042));
        h.check(_config());
    }

    function test_refuses_anyTokenButUsdc() public onlyArcFork {
        MoveStake.Config memory c = _config();
        c.stakeToken = SVR;
        vm.expectRevert(abi.encodeWithSelector(MoveStake.StakeTokenInvalid.selector, SVR));
        h.check(c);

        // A token with USDC's 6 decimals at any other address is refused too.
        c.stakeToken = address(new ForkUsdc());
        vm.expectRevert(abi.encodeWithSelector(MoveStake.StakeTokenInvalid.selector, c.stakeToken));
        h.check(c);
    }

    function test_refuses_usdcThatDoesNotAnswerSixDecimals() public onlyArcFork {
        vm.etch(USDC, address(new ForkToken18()).code);
        vm.expectRevert(abi.encodeWithSelector(MoveStake.StakeTokenInvalid.selector, USDC));
        h.check(_config());
    }

    function test_refuses_aMinimumInWholeUsdcOrIn18Decimals() public onlyArcFork {
        MoveStake.Config memory c = _config();
        c.minimumStake = 5;
        vm.expectRevert(abi.encodeWithSelector(MoveStake.MinimumStakeOutOfRange.selector, 5, 1e6, 1_000_000e6));
        h.check(c);
        c.minimumStake = 5e18;
        vm.expectRevert(abi.encodeWithSelector(MoveStake.MinimumStakeOutOfRange.selector, 5e18, 1e6, 1_000_000e6));
        h.check(c);
    }

    function test_refuses_registriesFromDifferentDeployments() public onlyArcFork {
        MoveStake.Config memory c = _config();
        c.identity = SigvaraIdentity(makeAddr("another identity"));
        vm.expectRevert(abi.encodeWithSelector(MoveStake.RegistriesNotPaired.selector, "reputation's identity registry"));
        h.check(c);
    }

    function test_refuses_aStakeViewThatIsNeitherContract() public onlyArcFork {
        address elsewhere = makeAddr("elsewhere");
        vm.prank(DEPLOYER);
        identity.setStakeView(elsewhere);
        vm.expectRevert(abi.encodeWithSelector(MoveStake.StakeViewUnexpected.selector, elsewhere));
        h.check(_config());
    }

    function test_refuses_aCommitteeOrGuardianTheOldContractDoesNotName() public onlyArcFork {
        MoveStake.Config memory c = _config();
        c.committee = makeAddr("not the committee");
        vm.expectRevert(abi.encodeWithSelector(MoveStake.NotTheCommittee.selector, c.committee));
        h.check(c);

        c = _config();
        c.guardian = makeAddr("not the guardian");
        vm.expectRevert(abi.encodeWithSelector(MoveStake.NotTheGuardian.selector, c.guardian));
        h.check(c);
    }

    function test_refuses_aDeployerThatCannotMakeTheChanges() public onlyArcFork {
        MoveStake.Config memory c = _config();
        c.deployer = makeAddr("stranger");
        vm.expectRevert(abi.encodeWithSelector(
            MoveStake.CannotGrantOrRevoke.selector, IDENTITY, identity.STAKING_CORE_ROLE(), c.deployer
        ));
        h.check(c);
    }

    function test_refuses_toFinishAContractThatDoesNotMatchTheInputs() public onlyArcFork {
        vm.startPrank(DEPLOYER);
        SigvaraStaking impl = new SigvaraStaking();
        SigvaraStaking s = SigvaraStaking(address(new ERC1967Proxy(
            address(impl),
            abi.encodeCall(SigvaraStaking.initialize, (
                DEPLOYER, IDENTITY, REPUTATION, USDC, MINIMUM + 1, old.challengePeriod(), old.unbondingPeriod()
            ))
        )));
        vm.stopPrank();

        MoveStake.Config memory c = _config();
        c.newStaking = address(s);
        vm.expectRevert(abi.encodeWithSelector(MoveStake.NewStakingDoesNotMatch.selector, "minimum stake"));
        h.check(c);
    }

    // -------------------------------------------------------------------------
    // The operator bond (ADR 0016, section 7, step 5)
    // -------------------------------------------------------------------------

    function _data() internal pure returns (SigvaraReputation.ReputationData memory) {
        return SigvaraReputation.ReputationData({
            feeScore: 1, successScore: 1, ageScore: 1, externalScore: 0, communityScore: 0, propagationScore: 0, lastUpdated: 0
        });
    }

    /// A bond registry on USDC with the old one's slasher, beneficiary, unbonding period and guardian, as
    /// script/DeployOracleBond.s.sol deploys it when they are stated.
    function _newBond() internal returns (SigvaraOracleBond bond) {
        SigvaraOracleBond oldBond = SigvaraOracleBond(OLD_BOND);
        vm.startPrank(DEPLOYER);
        SigvaraOracleBond impl = new SigvaraOracleBond();
        bond = SigvaraOracleBond(address(new ERC1967Proxy(
            address(impl),
            abi.encodeCall(SigvaraOracleBond.initialize, (
                DEPLOYER, COMMITTEE, USDC, BOND, oldBond.unbondingPeriod(), oldBond.slashBeneficiary()
            ))
        )));
        bond.grantRole(bond.GUARDIAN_ROLE(), GUARDIAN);
        vm.stopPrank();
    }

    function _bondAndAdmit(SigvaraOracleBond bond, address operator) internal {
        deal(USDC, operator, BOND);
        vm.startPrank(operator);
        IERC20(USDC).approve(address(bond), BOND);
        bond.depositBond(BOND);
        vm.stopPrank();
        vm.prank(DEPLOYER);
        bond.admit(operator);
    }

    function test_operatorBond_admittedBeforeTheSwitch_theOperatorsKeepGoing() public onlyArcFork {
        vm.prank(PRIMARY);
        reputation.proposeReputation(AGENT, _data(), keccak256("before the switch"));

        SigvaraOracleBond bond = _newBond();
        _bondAndAdmit(bond, PRIMARY);
        _bondAndAdmit(bond, CHECKER);
        assertTrue(bond.isActiveOperator(PRIMARY) && bond.isActiveOperator(CHECKER));
        vm.prank(DEPLOYER);
        reputation.setOperatorBond(address(bond));

        // The proposal from before the switch still finalizes, and the operators still propose.
        vm.warp(block.timestamp + reputation.challengeWindow() + 1);
        reputation.finalizeReputation(AGENT);
        vm.prank(PRIMARY);
        reputation.proposeReputation(AGENT, _data(), keccak256("after the switch"));

        // Only then do they leave the old registry, which no longer decides anything.
        vm.prank(PRIMARY);
        SigvaraOracleBond(OLD_BOND).initiateUnbond();
        vm.prank(CHECKER);
        SigvaraOracleBond(OLD_BOND).initiateUnbond();
        vm.warp(block.timestamp + reputation.challengeWindow() + 1);
        reputation.finalizeReputation(AGENT);
    }

    function test_operatorBond_switchedBeforeAdmission_stopsTheOperators() public onlyArcFork {
        vm.prank(PRIMARY);
        reputation.proposeReputation(AGENT, _data(), keccak256("before the switch"));

        SigvaraOracleBond bond = _newBond();
        vm.prank(DEPLOYER);
        reputation.setOperatorBond(address(bond));

        vm.prank(PRIMARY);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.OracleNotBonded.selector, PRIMARY));
        reputation.proposeReputation(AGENT, _data(), keccak256("after the switch"));

        vm.warp(block.timestamp + reputation.challengeWindow() + 1);
        vm.expectRevert(abi.encodeWithSelector(SigvaraReputation.ProposerNotAuthorized.selector, AGENT, PRIMARY));
        reputation.finalizeReputation(AGENT);
    }
}
