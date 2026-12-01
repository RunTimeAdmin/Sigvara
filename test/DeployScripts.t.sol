// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/governance/TimelockController.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";

import "../script/Deploy.s.sol";
import "../script/DeployEpochFees.s.sol";
import "../script/DeployOracleBond.s.sol";
import "../src/SigvaraStaking.sol";
import "../src/SigvaraOracleBond.sol";

contract Token18 is ERC20 {
    constructor() ERC20("Sigvara", "SVR") {}
}

contract Token6 is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}
    function decimals() public pure override returns (uint8) { return 6; }
}

/// Answers every call with nothing, like a permissive fallback or an account with delegated code.
contract SilentContract {
    fallback() external {}
}

/// Has code and no fallback, so a call to any function it lacks reverts.
contract NoFallback {}

contract Deploy_Harness is Deploy {
    function checkToken(address t) external view { _checkMainnetStakeToken(t); }
    function checkPeriods(uint256 a, uint256 b, uint256 c) external view { _checkMainnetPeriods(a, b, c); }
    function checkMinimumStake(uint256 m) external view { _checkMainnetMinimumStake(m); }
    function checkGuardian(address d, address o, address c, address g) external view {
        _checkMainnetGuardian(d, o, c, g);
    }
    function floors() external pure returns (uint256, uint256, uint256) {
        return (MIN_CHALLENGE_PERIOD, MIN_UNBONDING_PERIOD, MIN_CHALLENGE_WINDOW);
    }
    function checkMaturityRate(uint256 r) external view { _checkMainnetMaturityRate(r); }
    function firstBlock(string memory path) external view returns (uint256) { return _firstBlock(path); }
    function minimumStakeTarget() external pure returns (uint256) { return MAINNET_MINIMUM_STAKE; }
    function minimumStakeCeiling() external pure returns (uint256) { return MAINNET_MINIMUM_STAKE_CEILING; }
    function ceilings() external pure returns (uint256, uint256, uint256, uint256) {
        return (MAX_CHALLENGE_PERIOD, MAX_UNBONDING_PERIOD, MAX_CHALLENGE_WINDOW, MAX_MATURITY_RATE_PER_DAY);
    }
}

contract DeployOracleBond_Harness is DeployOracleBond {
    function checkBondAmount(uint256 a) external view { _checkMainnetBondAmount(a); }
    function checkUnbonding(uint256 u) external view { _checkMainnetUnbonding(u); }
    function checkGuardian(address d, address s, address g) external view { _checkMainnetGuardian(d, s, g); }
    function checkRoles(address d, address s, address ben) external view { _checkRoleSeparation(d, s, ben); }
    function checkTreasury(address d, address t) external view { _checkMainnetTreasury(d, t); }
    function floor() external pure returns (uint256) { return MIN_UNBONDING; }
    function ceiling() external pure returns (uint256) { return MAX_UNBONDING; }
    function bondTarget() external pure returns (uint256) { return MAINNET_BOND_AMOUNT; }
    function bondCeiling() external pure returns (uint256) { return MAINNET_BOND_CEILING; }
    function checkBondToken(address t) external view { _checkMainnetBondToken(t); }
}

contract DeployEpochFees_Harness is DeployEpochFees {
    function checkRoles(address d, address o, address p) external view { _checkRoleSeparation(d, o, p); }
    function checkBond(address b) external view { _checkOperatorBond(b); }
}

/**
 * The guards the deploy scripts apply on Arc mainnet. Each exists because the script did
 * the wrong thing there without complaint: deployed the faucet token when SVR_ADDRESS was
 * unset, accepted a bond token with the wrong decimals, left a reinitializer open, and let
 * the reward pool and the oracle default to the deployer.
 */
contract DeployScriptGuardsTest is Test {
    Deploy_Harness h;
    DeployEpochFees_Harness f;
    DeployOracleBond_Harness b;

    address deployer = makeAddr("deployer");
    address oracle = makeAddr("oracle");
    address pool = makeAddr("pool");

    function setUp() public {
        h = new Deploy_Harness();
        f = new DeployEpochFees_Harness();
        b = new DeployOracleBond_Harness();
    }

    // ---- the stake token (docs/adr/0015-agent-stake-in-usdc.md)

    address constant USDC = 0x3600000000000000000000000000000000000000;

    function test_mainnet_refusesAnUnsetStakeToken() public {
        vm.chainId(5042);
        vm.expectRevert(Deploy.StakeTokenNotSet.selector);
        h.checkToken(address(0));
    }

    /// The stake token is fixed at initialize and the mainnet minimum is written for USDC's 6 decimals, so
    /// only Arc's USDC is accepted: not SVR, not another 6-decimal token, not an account or a contract.
    function test_mainnet_refusesAnyTokenButArcUsdc() public {
        vm.chainId(5042);
        address[4] memory others = [makeAddr("eoa"), address(new Token18()), address(new Token6()), address(h)];
        for (uint256 i = 0; i < others.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, others[i]));
            h.checkToken(others[i]);
        }
    }

    /// USDC's address is refused unless it answers as a 6-decimal token: with no code there, with code that
    /// reverts, with code that answers nothing (a try/catch cannot catch a return value that does not decode,
    /// and a test account with delegated code on Arc mainnet behaves this way), or with 18 decimals.
    function test_mainnet_refusesArcUsdcThatDoesNotAnswerAsSixDecimals() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, USDC));
        h.checkToken(USDC);

        vm.etch(USDC, address(new NoFallback()).code);
        vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, USDC));
        h.checkToken(USDC);

        vm.etch(USDC, address(new SilentContract()).code);
        vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, USDC));
        h.checkToken(USDC);

        vm.etch(USDC, address(new Token18()).code);
        vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, USDC));
        h.checkToken(USDC);
    }

    function test_mainnet_acceptsArcUsdc() public {
        vm.chainId(5042);
        vm.etch(USDC, address(new Token6()).code);
        h.checkToken(USDC);
    }

    function test_testnet_stillAcceptsAnUnsetStakeTokenAndAnyToken() public {
        vm.chainId(5042002);
        h.checkToken(address(0));
        h.checkToken(address(new Token18()));
        h.checkToken(address(new Token6()));
    }

    // ---- the periods

    function test_mainnet_refusesAChallengePeriodUnderTheFloor() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.PeriodBelowFloor.selector, "CHALLENGE_PERIOD", 2 days, 3 days));
        h.checkPeriods(2 days, 21 days, 6 hours);
    }

    function test_mainnet_refusesAnUnbondingPeriodUnderTheFloor() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.PeriodBelowFloor.selector, "UNBONDING_PERIOD", 0, 1 days));
        h.checkPeriods(7 days, 0, 6 hours);
    }

    function test_mainnet_refusesAScoreWindowUnderTheFloor() public {
        vm.chainId(5042);
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.PeriodBelowFloor.selector, "SCORE_CHALLENGE_WINDOW", 0, 1 hours)
        );
        h.checkPeriods(7 days, 21 days, 0);

        vm.expectRevert(
            abi.encodeWithSelector(Deploy.PeriodBelowFloor.selector, "SCORE_CHALLENGE_WINDOW", 1 hours - 1, 1 hours)
        );
        h.checkPeriods(7 days, 21 days, 1 hours - 1);
    }

    /// The unbonding floor (1 day) sits under the challenge floor (3 days), and the unbonding period must be
    /// the longer, so on mainnet the least unbonding period accepted is the challenge floor plus a second.
    function test_mainnet_acceptsTheFloorsThemselves() public {
        vm.chainId(5042);
        h.checkPeriods(3 days, 3 days + 1, 1 hours);
    }

    /// Staking's setters refuse an unbonding period that is not longer than the challenge period; its
    /// initializers do not, so the script holds a mainnet deployment to the setters' rule.
    function test_mainnet_refusesUnbondingThatIsNotLongerThanTheChallenge() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnbondingNotAfterChallenge.selector, 7 days, 7 days));
        h.checkPeriods(7 days, 7 days, 6 hours);
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnbondingNotAfterChallenge.selector, 3 days, 10 days));
        h.checkPeriods(10 days, 3 days, 6 hours);
        h.checkPeriods(7 days, 7 days + 1, 6 hours);
    }

    function test_testnet_stillAcceptsShortPeriods() public {
        vm.chainId(5042002);
        h.checkPeriods(1 hours, 0, 0);
    }

    /// The script cannot read the contracts' constants before the contracts exist, so it
    /// carries copies. This is what stops them drifting.
    function test_floorsMatchTheContracts() public {
        SigvaraStaking s = new SigvaraStaking();
        (uint256 challenge, uint256 unbonding, uint256 window) = h.floors();
        assertEq(challenge, s.MIN_CHALLENGE_PERIOD());
        assertEq(unbonding, s.MIN_UNBONDING_PERIOD());
        assertEq(window, new SigvaraReputation().MIN_CHALLENGE_WINDOW());
        assertEq(b.floor(), new SigvaraOracleBond().MIN_UNBONDING_PERIOD());
    }

    // ---- the ceilings

    /// The contracts refuse a period above their ceiling themselves, in the initializers and the setters,
    /// but that reverts the whole transaction with the contract's error. On mainnet the script names the
    /// variable first.
    function test_mainnet_refusesAPeriodAboveTheCeiling() public {
        vm.chainId(5042);
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.AboveCeiling.selector, "CHALLENGE_PERIOD", 10 days + 1, 10 days)
        );
        h.checkPeriods(10 days + 1, 21 days, 6 hours);

        vm.expectRevert(
            abi.encodeWithSelector(Deploy.AboveCeiling.selector, "UNBONDING_PERIOD", 90 days + 1, 90 days)
        );
        h.checkPeriods(7 days, 90 days + 1, 6 hours);

        vm.expectRevert(
            abi.encodeWithSelector(Deploy.AboveCeiling.selector, "SCORE_CHALLENGE_WINDOW", 7 days + 1, 7 days)
        );
        h.checkPeriods(7 days, 21 days, 7 days + 1);

        vm.expectRevert(
            abi.encodeWithSelector(Deploy.AboveCeiling.selector, "CHALLENGE_PERIOD", type(uint256).max, 10 days)
        );
        h.checkPeriods(type(uint256).max, 21 days, 6 hours);
    }

    function test_mainnet_acceptsTheCeilingsThemselves() public {
        vm.chainId(5042);
        h.checkPeriods(10 days, 90 days, 7 days);
    }

    function test_mainnet_refusesAMaturityRateAboveTheCeiling() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.AboveCeiling.selector, "MATURITY_RATE_PER_DAY", 101, 100));
        h.checkMaturityRate(101);
        vm.expectRevert(
            abi.encodeWithSelector(Deploy.AboveCeiling.selector, "MATURITY_RATE_PER_DAY", type(uint256).max, 100)
        );
        h.checkMaturityRate(type(uint256).max);

        h.checkMaturityRate(100);
        h.checkMaturityRate(4);
    }

    function test_oracleBond_mainnet_refusesAnUnbondingPeriodAboveTheCeiling() public {
        vm.chainId(5042);
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.AboveCeiling.selector, "ORACLE_UNBONDING", 90 days + 1, 90 days)
        );
        b.checkUnbonding(90 days + 1);
        b.checkUnbonding(90 days);
    }

    /// The launch targets are written in three places: the scripts, the post-deploy checks and
    /// docs/token.md. scripts/check-docs.mjs reads all three and fails when they differ, and this pins the
    /// script constants to the figures themselves.
    function test_theLaunchTargetsAreTheDocumentedOnes() public view {
        assertEq(h.minimumStakeTarget(), 5e6);
        assertEq(h.minimumStakeCeiling(), 1_000_000e6);
        assertEq(b.bondTarget(), 1_000e6);
        assertEq(b.bondCeiling(), 1_000_000e6);
    }

    /// Like the floors, the script carries copies of the ceilings, and this is what stops them drifting.
    function test_ceilingsMatchTheContracts() public {
        (uint256 challenge, uint256 unbonding, uint256 window, uint256 rate) = h.ceilings();
        assertEq(challenge, new SigvaraStaking().MAX_CHALLENGE_PERIOD());
        assertEq(unbonding, new SigvaraStaking().MAX_UNBONDING_PERIOD());
        assertEq(window, new SigvaraReputation().MAX_CHALLENGE_WINDOW());
        assertEq(rate, new SigvaraReputation().MAX_MATURITY_RATE_PER_DAY());
        assertEq(b.ceiling(), new SigvaraOracleBond().MAX_UNBONDING_PERIOD());
    }

    function test_oracleBond_mainnet_refusesAnUnbondingPeriodUnderTheFloor() public {
        vm.chainId(5042);
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.PeriodBelowFloor.selector, "ORACLE_UNBONDING", 0, 1 days)
        );
        b.checkUnbonding(0);

        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.PeriodBelowFloor.selector, "ORACLE_UNBONDING", 1 days - 1, 1 days)
        );
        b.checkUnbonding(1 days - 1);
    }

    function test_oracleBond_mainnet_acceptsTheUnbondingFloor() public {
        vm.chainId(5042);
        b.checkUnbonding(1 days);
    }

    function test_oracleBond_testnet_stillAcceptsAShortUnbonding() public {
        vm.chainId(5042002);
        b.checkUnbonding(0);
    }

    // ---- the amounts

    /// A forgotten variable gives a valid number and a very different deployment, so on mainnet
    /// the default is refused and the figure has to be stated.
    function test_mainnet_refusesTheDefaultMinimumStake() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(Deploy.DefaultAmountOnMainnet.selector, "MINIMUM_STAKE", 1_000e18));
        h.checkMinimumStake(1_000e18);
    }

    function test_mainnet_acceptsAStatedMinimumStake() public {
        vm.chainId(5042);
        h.checkMinimumStake(5e6);
    }

    /// The published launch figures (docs/token.md) are minimums on mainnet. Refusing only the testnet default
    /// stopped a forgotten variable, and let a nominal figure that was not the default through: a minimum
    /// stake of one token, which is the whole security budget of an agent's bond.
    function test_mainnet_refusesAMinimumStakeUnderTheTarget() public {
        vm.chainId(5042);
        uint256 target = 5e6;
        uint256[5] memory low = [uint256(0), 1, 1e6, 4e6, target - 1];
        for (uint256 i = 0; i < low.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(Deploy.BelowMainnetTarget.selector, "MINIMUM_STAKE", low[i], target));
            h.checkMinimumStake(low[i]);
        }
        h.checkMinimumStake(target);
        h.checkMinimumStake(target + 1);
        h.checkMinimumStake(1_000e6);
    }

    /// The launch figure is in USDC's 6 decimals. Written in 18 by mistake it would ask every agent for a
    /// trillion times as much, so a figure above the ceiling is refused. The ceiling itself is not.
    function test_mainnet_refusesAMinimumStakeWrittenInEighteenDecimals() public {
        vm.chainId(5042);
        uint256 ceiling = 1_000_000e6;
        uint256[4] memory high = [uint256(5e18), 10_000e18, 1e18, ceiling + 1];
        for (uint256 i = 0; i < high.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(Deploy.AboveCeiling.selector, "MINIMUM_STAKE", high[i], ceiling));
            h.checkMinimumStake(high[i]);
        }
        h.checkMinimumStake(ceiling);
    }

    function test_testnet_stillAcceptsAnyMinimumStake() public {
        vm.chainId(5042002);
        h.checkMinimumStake(1);
        h.checkMinimumStake(1_000e18);
        h.checkMinimumStake(10_000e18);
    }

    function test_testnet_stillAcceptsTheDefaultMinimumStake() public {
        vm.chainId(5042002);
        h.checkMinimumStake(1_000e18);
    }

    function test_oracleBond_mainnet_refusesTheDefaultBondAmount() public {
        vm.chainId(5042);
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.DefaultAmountOnMainnet.selector, "ORACLE_BOND_AMOUNT", 1_000e18)
        );
        b.checkBondAmount(1_000e18);
    }

    function test_oracleBond_mainnet_acceptsAStatedBondAmount() public {
        vm.chainId(5042);
        b.checkBondAmount(1_000e6);
    }

    /// The bond is what a corrupt oracle can lose, so a nominal figure that is not the testnet default
    /// weakens the deterrent exactly as the default would.
    function test_oracleBond_mainnet_refusesABondUnderTheTarget() public {
        vm.chainId(5042);
        uint256 target = 1_000e6;
        uint256[5] memory low = [uint256(0), 1, 25e6, 999e6, target - 1];
        for (uint256 i = 0; i < low.length; i++) {
            vm.expectRevert(
                abi.encodeWithSelector(DeployOracleBond.BelowMainnetTarget.selector, "ORACLE_BOND_AMOUNT", low[i], target)
            );
            b.checkBondAmount(low[i]);
        }
        b.checkBondAmount(target);
        b.checkBondAmount(target + 1);
        b.checkBondAmount(100_000e6);
    }

    /// The launch bond is in USDC's 6 decimals. Written in 18 by mistake it would ask every operator for a
    /// trillion times as much, so a figure above the ceiling is refused. The ceiling itself is not.
    function test_oracleBond_mainnet_refusesABondWrittenInEighteenDecimals() public {
        vm.chainId(5042);
        uint256 ceiling = 1_000_000e6;
        uint256[4] memory high = [uint256(2_500_000e18), 1_000e18 + 1, 1e18, ceiling + 1];
        for (uint256 i = 0; i < high.length; i++) {
            vm.expectRevert(
                abi.encodeWithSelector(DeployOracleBond.AboveCeiling.selector, "ORACLE_BOND_AMOUNT", high[i], ceiling)
            );
            b.checkBondAmount(high[i]);
        }
        b.checkBondAmount(ceiling);
    }

    // ---- the bond token (docs/adr/0016-operator-bond-in-usdc.md)

    function test_oracleBond_mainnet_refusesAnUnsetBondToken() public {
        vm.chainId(5042);
        vm.expectRevert(DeployOracleBond.BondTokenNotSet.selector);
        b.checkBondToken(address(0));
    }

    /// Only Arc's USDC: not SVR, not another 6-decimal token, not an account or a contract.
    function test_oracleBond_mainnet_refusesAnyBondTokenButArcUsdc() public {
        vm.chainId(5042);
        address[4] memory others = [makeAddr("eoa"), address(new Token18()), address(new Token6()), address(b)];
        for (uint256 i = 0; i < others.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.BondTokenInvalid.selector, others[i]));
            b.checkBondToken(others[i]);
        }
    }

    /// USDC's address is refused unless it answers as a 6-decimal token: with no code there, with code that
    /// reverts, with code that answers nothing, or with 18 decimals.
    function test_oracleBond_mainnet_refusesArcUsdcThatDoesNotAnswerAsSixDecimals() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.BondTokenInvalid.selector, USDC));
        b.checkBondToken(USDC);
        address[3] memory codes = [address(new NoFallback()), address(new SilentContract()), address(new Token18())];
        for (uint256 i = 0; i < codes.length; i++) {
            vm.etch(USDC, codes[i].code);
            vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.BondTokenInvalid.selector, USDC));
            b.checkBondToken(USDC);
        }
    }

    function test_oracleBond_mainnet_acceptsArcUsdc() public {
        vm.chainId(5042);
        vm.etch(USDC, address(new Token6()).code);
        b.checkBondToken(USDC);
    }

    function test_oracleBond_testnet_stillAcceptsAnyBondToken() public {
        vm.chainId(5042002);
        b.checkBondToken(address(0));
        b.checkBondToken(address(new Token18()));
        b.checkBondToken(address(new Token6()));
    }

    function test_oracleBond_testnet_stillAcceptsAnyBondAmount() public {
        vm.chainId(5042002);
        b.checkBondAmount(1);
        b.checkBondAmount(25_000e18);
    }

    function test_oracleBond_testnet_stillAcceptsTheDefaultBondAmount() public {
        vm.chainId(5042002);
        b.checkBondAmount(1_000e18);
    }

    // ---- the pause guardian

    /// The guardian is the only fast response to a live bug, since the other one is an upgrade 48
    /// hours away. A mainnet deployment without one is refused, and so is one where the guardian is a
    /// key that already holds a role, because then the key that can stop inflows is not a separate one.
    function test_mainnet_refusesAnUnsetGuardian() public {
        vm.chainId(5042);
        address committee = makeAddr("committee");
        vm.expectRevert(Deploy.GuardianNotSet.selector);
        h.checkGuardian(deployer, oracle, committee, address(0));
    }

    function test_mainnet_refusesAGuardianThatHoldsAnotherRole() public {
        vm.chainId(5042);
        address committee = makeAddr("committee");
        address[3] memory same = [deployer, oracle, committee];
        for (uint256 i = 0; i < 3; i++) {
            vm.expectRevert(abi.encodeWithSelector(Deploy.GuardianNotSeparated.selector, same[i]));
            h.checkGuardian(deployer, oracle, committee, same[i]);
        }
    }

    function test_mainnet_acceptsASeparateGuardian() public {
        vm.chainId(5042);
        h.checkGuardian(deployer, oracle, makeAddr("committee"), makeAddr("guardian"));
    }

    function test_testnet_stillAcceptsNoGuardian() public {
        vm.chainId(5042002);
        h.checkGuardian(deployer, oracle, makeAddr("committee"), address(0));
        h.checkGuardian(deployer, oracle, makeAddr("committee"), deployer);
    }

    function test_oracleBond_mainnet_refusesAnUnsetOrUnseparatedGuardian() public {
        vm.chainId(5042);
        address slasher = makeAddr("slasher");
        vm.expectRevert(DeployOracleBond.GuardianNotSet.selector);
        b.checkGuardian(deployer, slasher, address(0));

        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.GuardianNotSeparated.selector, deployer));
        b.checkGuardian(deployer, slasher, deployer);
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.GuardianNotSeparated.selector, slasher));
        b.checkGuardian(deployer, slasher, slasher);

        b.checkGuardian(deployer, slasher, makeAddr("guardian"));
    }

    function test_oracleBond_testnet_stillAcceptsNoGuardian() public {
        vm.chainId(5042002);
        b.checkGuardian(deployer, makeAddr("slasher"), address(0));
    }

    // ---- the block the role replay starts from

    /// scripts/check-role-holders.mjs replays the role events from the artifact's deployBlock, and a grant made
    /// before that block is never seen. The script now records the block it started at instead of leaving a person
    /// to type one in, and a later run over the same artifact cannot move it forward.
    function test_deployBlock_isTheBlockTheScriptStartsAt_andNeverMovesForward() public {
        string memory file = "deployments/deploy-block-test.json";
        // A run that failed part way leaves the file behind, and the first check below is about there being none.
        if (vm.exists(file)) vm.removeFile(file);
        vm.roll(1_000);
        assertEq(h.firstBlock(file), 1_000, "no artifact yet");

        vm.writeFile(file, '{"chainId":1,"deployBlock":600}');
        assertEq(h.firstBlock(file), 600, "an earlier block stays");

        vm.writeFile(file, '{"chainId":1,"deployBlock":1500}');
        assertEq(h.firstBlock(file), 1_000, "a later one gives way to the earlier head");

        vm.writeFile(file, '{"chainId":1}');
        assertEq(h.firstBlock(file), 1_000, "an artifact without one gets the head");

        vm.removeFile(file);
    }

    // ---- the bond's slasher and payee

    /// The contract refuses a slasher that is also the beneficiary, so the script says so before anything
    /// is sent, on every chain, naming the pair. That includes the defaults, which name the deployer for
    /// both.
    function test_oracleBond_refusesASlasherThatIsTheBeneficiary() public {
        address both = makeAddr("both");
        uint256[2] memory chains = [uint256(5042), uint256(5042002)];
        for (uint256 i = 0; i < chains.length; i++) {
            vm.chainId(chains[i]);
            vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.SlasherIsBeneficiary.selector, both));
            b.checkRoles(deployer, both, both);

            vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.SlasherIsBeneficiary.selector, deployer));
            b.checkRoles(deployer, deployer, deployer);
        }
    }

    function test_oracleBond_mainnet_stillRefusesTheDeployerInEitherRole() public {
        vm.chainId(5042);
        address slasher = makeAddr("slasher");
        address treasury = makeAddr("treasury");
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.RolesNotSeparated.selector, deployer, deployer, treasury));
        b.checkRoles(deployer, deployer, treasury);
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.RolesNotSeparated.selector, deployer, slasher, deployer));
        b.checkRoles(deployer, slasher, deployer);
        b.checkRoles(deployer, slasher, treasury);
    }

    function test_oracleBond_testnet_stillOnlyWarnsAboutTheDeployerInOneRole() public {
        vm.chainId(5042002);
        b.checkRoles(deployer, deployer, makeAddr("treasury"));
        b.checkRoles(deployer, makeAddr("slasher"), deployer);
    }

    // ---- the treasury, which receives slashed bonds

    /// As PHASE=deploy-treasury in script/SplitAuthority.s.sol builds it, with a chosen delay and proposer.
    function _timelock(uint256 delay, address proposer, address admin) internal returns (address) {
        address[] memory proposers = new address[](1);
        proposers[0] = proposer;
        address[] memory executors = new address[](1);
        return address(new TimelockController(delay, proposers, executors, admin));
    }

    /// A plain account as treasury is one key that can spend every slashed bond at once. Refused on mainnet,
    /// and so is a contract that does not answer as a timelock.
    function test_oracleBond_mainnet_refusesATreasuryThatIsNotATimelock() public {
        vm.chainId(5042);
        address eoa = makeAddr("treasury");
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.TreasuryNotATimelock.selector, eoa));
        b.checkTreasury(deployer, eoa);
        address silent = address(new SilentContract());
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.TreasuryNotATimelock.selector, silent));
        b.checkTreasury(deployer, silent);
    }

    /// The treasury waits as long as an upgrade does. 24 hours, a common suggestion, is refused.
    function test_oracleBond_mainnet_refusesATreasuryUnder48Hours() public {
        vm.chainId(5042);
        address t = _timelock(24 hours, makeAddr("safe"), address(0));
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.TreasuryDelayTooShort.selector, t, 24 hours, 48 hours));
        b.checkTreasury(deployer, t);
    }

    /// A deployer that can propose payments, or rewrite the timelock's roles, makes the delay its own to waive.
    function test_oracleBond_mainnet_refusesATreasuryTheDeployerControls() public {
        vm.chainId(5042);
        address proposedTo = _timelock(48 hours, deployer, address(0));
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.TreasuryAnswersToTheDeployer.selector, proposedTo));
        b.checkTreasury(deployer, proposedTo);
        address administered = _timelock(48 hours, makeAddr("safe"), deployer);
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.TreasuryAnswersToTheDeployer.selector, administered));
        b.checkTreasury(deployer, administered);
    }

    function test_oracleBond_mainnet_acceptsATreasuryTimelock() public {
        vm.chainId(5042);
        b.checkTreasury(deployer, _timelock(48 hours, makeAddr("safe"), address(0)));
    }

    function test_oracleBond_testnet_stillAcceptsAPlainTreasury() public {
        vm.chainId(5042002);
        b.checkTreasury(deployer, makeAddr("treasury"));
    }

    // ---- EpochFees roles

    function test_epochFees_mainnet_refusesTheDeployerAsOracle() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(DeployEpochFees.RolesNotSeparated.selector, deployer, deployer, pool));
        f.checkRoles(deployer, deployer, pool);
    }

    function test_epochFees_mainnet_refusesTheDeployerAsRewardPool() public {
        vm.chainId(5042);
        vm.expectRevert(abi.encodeWithSelector(DeployEpochFees.RolesNotSeparated.selector, deployer, oracle, deployer));
        f.checkRoles(deployer, oracle, deployer);
    }

    function test_epochFees_mainnet_acceptsSeparatedRoles() public {
        vm.chainId(5042);
        f.checkRoles(deployer, oracle, pool);
    }

    function test_epochFees_testnet_stillWarnsOnly() public {
        vm.chainId(5042002);
        f.checkRoles(deployer, deployer, deployer);
    }

    /// On mainnet the right to charge follows the operator's bond. With no registry it would
    /// follow the role alone, and removing an operator would leave a second contract's role
    /// to be remembered.
    function test_epochFees_mainnet_refusesAMissingOperatorBond() public {
        vm.chainId(5042);
        vm.expectRevert(DeployEpochFees.OperatorBondNotSet.selector);
        f.checkBond(address(0));
    }

    function test_epochFees_mainnet_acceptsAnOperatorBond() public {
        vm.chainId(5042);
        f.checkBond(makeAddr("bond"));
    }

    function test_epochFees_testnet_warnsOnlyWithoutAnOperatorBond() public {
        vm.chainId(5042002);
        f.checkBond(address(0));
    }
}

/**
 * The scripts run end to end, under mainnet rules. Environment variables are process-wide,
 * so everything that sets them lives in one test and sets all of them every time.
 */
contract DeployScriptRunTest is Test {
    // Anvil's first test key. Public, valueless, and only ever used inside this test.
    uint256 constant KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    address constant USDC = 0x3600000000000000000000000000000000000000;

    function _env(address stakeToken, address oracle, address committee, uint256 unbonding) internal {
        vm.setEnv("DEPLOYER_PRIVATE_KEY", vm.toString(bytes32(KEY)));
        vm.setEnv("STAKE_TOKEN_ADDRESS", stakeToken == address(0) ? "" : vm.toString(stakeToken));
        vm.setEnv("SVR_ADDRESS", "");
        vm.setEnv("ORACLE_ADDRESS", oracle == address(0) ? "" : vm.toString(oracle));
        vm.setEnv("COMMITTEE_ADDRESS", committee == address(0) ? "" : vm.toString(committee));
        vm.setEnv("UNBONDING_PERIOD", vm.toString(unbonding));
        vm.setEnv("CHALLENGE_PERIOD", "");
        vm.setEnv("SCORE_CHALLENGE_WINDOW", "");
        vm.setEnv("MINIMUM_STAKE", "");
        vm.setEnv("MATURITY_RATE_PER_DAY", "");
        vm.setEnv("GUARDIAN_ADDRESS", "");
    }

    /// The proxy that emitted UnbondingPeriodUpdated, which only initializeV2 and the setter
    /// emit. Deploy.run does not return its addresses, and the artifact is not written in a
    /// test.
    function _stakingFrom(Vm.Log[] memory logs) internal pure returns (address staking, uint256 period, uint256 n) {
        bytes32 sig = keccak256("UnbondingPeriodUpdated(uint256)");
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == sig) {
                staking = logs[i].emitter;
                period = abi.decode(logs[i].data, (uint256));
                n++;
            }
        }
    }

    function _emitterOf(Vm.Log[] memory logs, bytes32 topic0) internal pure returns (address emitter) {
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == topic0) emitter = logs[i].emitter;
        }
    }

    function test_deployAndEpochFeesRunUnderMainnetRules() public {
        address deployer = vm.addr(KEY);
        address oracle = makeAddr("oracle");
        address committee = makeAddr("committee");
        address pool = makeAddr("pool");
        address svr = address(new Token18());

        // Arc's USDC, as the mainnet stake token: a 6-decimal token at its address.
        vm.chainId(5042);
        vm.etch(USDC, address(new Token6()).code);

        // Mainnet with the stake token unset: refused, not the faucet token.
        _env(address(0), oracle, committee, 21 days);
        Deploy d = new Deploy();
        vm.expectRevert(Deploy.StakeTokenNotSet.selector);
        d.run();

        // Mainnet with SVR as the stake token: refused, the stake is USDC (docs/adr/0015).
        _env(svr, oracle, committee, 21 days);
        vm.expectRevert(abi.encodeWithSelector(Deploy.StakeTokenInvalid.selector, svr));
        d.run();

        // Mainnet with an unbonding period under the floor: refused.
        _env(USDC, oracle, committee, 0);
        vm.expectRevert(abi.encodeWithSelector(Deploy.PeriodBelowFloor.selector, "UNBONDING_PERIOD", 0, 1 days));
        d.run();

        // Mainnet with MINIMUM_STAKE left unset, which means the testnet default: refused, the
        // figure has to be stated.
        _env(USDC, oracle, committee, 21 days);
        vm.expectRevert(abi.encodeWithSelector(Deploy.DefaultAmountOnMainnet.selector, "MINIMUM_STAKE", 1_000e18));
        d.run();

        // A stated minimum stake and no guardian: refused, since there would be no way to pause.
        _env(USDC, oracle, committee, 21 days);
        vm.setEnv("MINIMUM_STAKE", vm.toString(uint256(5e6)));
        vm.expectRevert(Deploy.GuardianNotSet.selector);
        d.run();

        // A guardian that is also the oracle: refused, since the key that can stop inflows would
        // not be a separate one.
        vm.setEnv("GUARDIAN_ADDRESS", vm.toString(oracle));
        vm.expectRevert(abi.encodeWithSelector(Deploy.GuardianNotSeparated.selector, oracle));
        d.run();

        // Mainnet, valid inputs: runs, and uses up staking's initializeV2 with the period. SVR_ADDRESS is set
        // too, and a mainnet run does not read it.
        vm.setEnv("GUARDIAN_ADDRESS", vm.toString(makeAddr("guardian")));
        vm.setEnv("SVR_ADDRESS", vm.toString(svr));
        vm.recordLogs();
        d.run();
        (address staking, uint256 period, uint256 n) = _stakingFrom(vm.getRecordedLogs());
        assertEq(n, 1, "initializeV2 should have run exactly once");
        assertEq(period, 21 days);
        assertEq(SigvaraStaking(staking).unbondingPeriod(), 21 days);
        assertEq(SigvaraStaking(staking).minimumStake(), 5e6, "the stated minimum stake is the one used");
        assertEq(address(SigvaraStaking(staking).svrToken()), USDC, "the stake token is Arc's USDC");
        assertEq(d.svrToken(), address(0), "a mainnet run neither reads SVR_ADDRESS nor deploys an SVR token");

        // The guardian holds its role on the three registries the script deploys, and no other key does.
        {
            bytes32 guardianRole = keccak256("GUARDIAN_ROLE");
            address guardian = makeAddr("guardian");
            address identityProxy = address(SigvaraStaking(staking).identityRegistry());
            address reputationProxy = address(SigvaraStaking(staking).reputationRegistry());
            assertTrue(SigvaraStaking(staking).hasRole(guardianRole, guardian));
            assertTrue(SigvaraIdentity(identityProxy).hasRole(guardianRole, guardian));
            assertTrue(SigvaraReputation(reputationProxy).hasRole(guardianRole, guardian));
            assertFalse(SigvaraStaking(staking).hasRole(guardianRole, oracle), "the oracle is not a guardian");
            assertFalse(SigvaraStaking(staking).hasRole(guardianRole, committee), "nor is the committee");
        }

        // The admin can no longer call it with another value, which is the point. A value that
        // would pass the floor, so that only the used-up version can be the reason for the revert.
        vm.prank(deployer);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        SigvaraStaking(staking).initializeV2(30 days);

        // Testnet: a stake token that is not an address is refused rather than read as unset.
        vm.chainId(5042002);
        _env(address(0), oracle, committee, 21 days);
        vm.setEnv("STAKE_TOKEN_ADDRESS", "0xnot-an-address");
        vm.expectRevert();
        d.run();

        // Testnet: an unset token still means the faucet token, and initializeV2 is used up there too.
        vm.chainId(5042002);
        _env(address(0), oracle, committee, 21 days);
        vm.recordLogs();
        d.run();
        (staking, period, n) = _stakingFrom(vm.getRecordedLogs());
        assertEq(n, 1);
        assertEq(period, 21 days);
        assertTrue(d.svrToken() != address(0), "the faucet token was deployed");
        assertEq(address(SigvaraStaking(staking).svrToken()), d.svrToken(), "and staking holds it");

        // Testnet with SVR_ADDRESS and no stake token: staking holds that SVR token, and it is the one recorded.
        _env(address(0), oracle, committee, 21 days);
        vm.setEnv("SVR_ADDRESS", vm.toString(svr));
        vm.recordLogs();
        d.run();
        (staking,,) = _stakingFrom(vm.getRecordedLogs());
        assertEq(address(SigvaraStaking(staking).svrToken()), svr, "staking holds the SVR token named");
        assertEq(d.svrToken(), svr, "and it is the one recorded");

        // Testnet with a stake token named, as the rehearsal of the mainnet deploy runs: staking holds that
        // token, and no faucet token is deployed for it.
        address rehearsalToken = address(new Token6());
        _env(rehearsalToken, oracle, committee, 21 days);
        vm.setEnv("MINIMUM_STAKE", vm.toString(uint256(5e6)));
        vm.recordLogs();
        d.run();
        (staking,,) = _stakingFrom(vm.getRecordedLogs());
        assertEq(address(SigvaraStaking(staking).svrToken()), rehearsalToken, "the named stake token is held");
        assertEq(d.svrToken(), address(0), "no faucet token without need");

        // A scope of its own, so its locals are gone before the bond registry's section, which reads the
        // earliest ones again (the function is near the stack limit).
        {
            // EpochFees on mainnet: refused, whatever the inputs. The module is left out of launch
            // (docs/adr/0005), so even separated roles and a bond registry, which used to deploy, are
            // turned away.
            DeployEpochFees e = new DeployEpochFees();
            address bond = makeAddr("bond");
            vm.chainId(5042);
            vm.setEnv("SVR_ADDRESS", vm.toString(svr));
            vm.setEnv("IDENTITY_ADDRESS", vm.toString(makeAddr("identity")));
            vm.setEnv("EPOCH_FEE", "");
            vm.setEnv("ORACLE_ADDRESS", vm.toString(oracle));
            vm.setEnv("REWARD_POOL", vm.toString(pool));
            vm.setEnv("OPERATOR_BOND", vm.toString(bond));
            vm.setEnv("EPOCH_LENGTH", "");
            vm.expectRevert(DeployEpochFees.EpochFeesDeferredOnMainnet.selector);
            e.run();

            // Testnet still deploys it, and sets the epoch length and the registry, which are not
            // part of initialize.
            vm.chainId(5042002);
            vm.recordLogs();
            e.run();
            address fees = _emitterOf(vm.getRecordedLogs(), keccak256("EpochLengthUpdated(uint256)"));
            assertTrue(fees != address(0), "the epoch length was set");
            assertEq(SigvaraEpochFees(fees).epochLength(), 1 days, "the default is one day");
            assertEq(address(SigvaraEpochFees(fees).operatorBond()), bond);

            // And an explicit epoch length is used.
            vm.setEnv("EPOCH_LENGTH", "21600");
            vm.recordLogs();
            e.run();
            fees = _emitterOf(vm.getRecordedLogs(), keccak256("EpochLengthUpdated(uint256)"));
            assertEq(SigvaraEpochFees(fees).epochLength(), 6 hours);
        }

        // OracleBond on mainnet: the bond token must be Arc's USDC (docs/adr/0016), so an unset one and SVR are
        // refused, even with SVR_ADDRESS set.
        vm.chainId(5042);
        DeployOracleBond ob = new DeployOracleBond();
        vm.setEnv("SLASHER_ADDRESS", vm.toString(makeAddr("slasher")));
        vm.setEnv("SLASH_BENEFICIARY", vm.toString(makeAddr("beneficiary")));
        vm.setEnv("ORACLE_BOND_AMOUNT", "");
        vm.setEnv("ORACLE_UNBONDING", "");
        vm.setEnv("BOND_TOKEN_ADDRESS", "");
        vm.expectRevert(DeployOracleBond.BondTokenNotSet.selector);
        ob.run();
        vm.setEnv("BOND_TOKEN_ADDRESS", vm.toString(svr));
        vm.expectRevert(abi.encodeWithSelector(DeployOracleBond.BondTokenInvalid.selector, svr));
        ob.run();

        // With USDC as the bond token: the default bond amount is refused, a stated one deploys.
        vm.setEnv("BOND_TOKEN_ADDRESS", vm.toString(USDC));
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.DefaultAmountOnMainnet.selector, "ORACLE_BOND_AMOUNT", 1_000e18)
        );
        ob.run();

        // A stated bond amount with an unbonding period under the floor: refused, by name.
        vm.setEnv("ORACLE_BOND_AMOUNT", vm.toString(uint256(1_000e6)));
        vm.setEnv("ORACLE_UNBONDING", "3600");
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.PeriodBelowFloor.selector, "ORACLE_UNBONDING", 3600, 1 days)
        );
        ob.run();
        vm.setEnv("ORACLE_UNBONDING", "");

        // Valid amounts and no guardian: refused.
        vm.setEnv("GUARDIAN_ADDRESS", "");
        vm.expectRevert(DeployOracleBond.GuardianNotSet.selector);
        ob.run();

        vm.setEnv("GUARDIAN_ADDRESS", vm.toString(makeAddr("guardian")));

        // Everything valid except a plain account as the treasury: refused.
        vm.expectRevert(
            abi.encodeWithSelector(DeployOracleBond.TreasuryNotATimelock.selector, makeAddr("beneficiary"))
        );
        ob.run();

        // The treasury as a timelock the Safe drives: deploys, and slashed bonds go to it.
        address[] memory proposers = new address[](1);
        proposers[0] = makeAddr("safe");
        address treasury = address(new TimelockController(48 hours, proposers, new address[](1), address(0)));
        vm.setEnv("SLASH_BENEFICIARY", vm.toString(treasury));
        vm.recordLogs();
        ob.run();
        address obProxy = _emitterOf(vm.getRecordedLogs(), keccak256("RoleGranted(bytes32,address,address)"));
        assertTrue(obProxy != address(0), "the bond registry was deployed");
        assertEq(SigvaraOracleBond(obProxy).bondAmount(), 1_000e6, "the stated bond amount is the one used");
        assertEq(address(SigvaraOracleBond(obProxy).svr()), USDC, "the bond token is Arc's USDC");
        assertTrue(
            SigvaraOracleBond(obProxy).hasRole(keccak256("GUARDIAN_ROLE"), makeAddr("guardian")),
            "the guardian can pause new bonds"
        );
        assertEq(SigvaraOracleBond(obProxy).slashBeneficiary(), treasury, "slashed bonds go to the treasury timelock");

        // Testnet: a bond token that is not an address is refused rather than read as unset.
        vm.chainId(5042002);
        vm.setEnv("BOND_TOKEN_ADDRESS", "0xnot-an-address");
        vm.expectRevert();
        ob.run();

        // Testnet with no bond token named: the registry holds the SVR token from SVR_ADDRESS, as it always has.
        vm.chainId(5042002);
        vm.setEnv("BOND_TOKEN_ADDRESS", "");
        vm.setEnv("SVR_ADDRESS", vm.toString(svr));
        vm.setEnv("ORACLE_BOND_AMOUNT", "");
        vm.recordLogs();
        ob.run();
        obProxy = _emitterOf(vm.getRecordedLogs(), keccak256("RoleGranted(bytes32,address,address)"));
        assertEq(address(SigvaraOracleBond(obProxy).svr()), svr, "off mainnet the SVR token, unless one is named");

        // Testnet with a bond token named, as the rehearsal of the mainnet deploy runs: the registry holds it.
        vm.setEnv("BOND_TOKEN_ADDRESS", vm.toString(rehearsalToken));
        vm.setEnv("ORACLE_BOND_AMOUNT", vm.toString(uint256(1_000e6)));
        vm.recordLogs();
        ob.run();
        obProxy = _emitterOf(vm.getRecordedLogs(), keccak256("RoleGranted(bytes32,address,address)"));
        assertEq(address(SigvaraOracleBond(obProxy).svr()), rehearsalToken, "the named bond token is held");

        // Leave the process environment as found, except DEPLOYER_PRIVATE_KEY. forge runs test
        // contracts in parallel threads of one process, and test/SplitAuthority.t.sol sets that
        // variable to this same public key. Clearing it here could land in the middle of that
        // test and make its script fail to parse an empty key. Left set, it is harmless: both
        // tests set it again before every script run, and it is a published anvil key.
        vm.setEnv("OPERATOR_BOND", "");
        vm.setEnv("EPOCH_LENGTH", "");
        vm.setEnv("SVR_ADDRESS", "");
        vm.setEnv("STAKE_TOKEN_ADDRESS", "");
        vm.setEnv("BOND_TOKEN_ADDRESS", "");
        vm.setEnv("ORACLE_ADDRESS", "");
        vm.setEnv("COMMITTEE_ADDRESS", "");
        vm.setEnv("UNBONDING_PERIOD", "");
        vm.setEnv("IDENTITY_ADDRESS", "");
        vm.setEnv("REWARD_POOL", "");
        vm.setEnv("MINIMUM_STAKE", "");
        vm.setEnv("ORACLE_BOND_AMOUNT", "");
        vm.setEnv("ORACLE_UNBONDING", "");
        vm.setEnv("SLASHER_ADDRESS", "");
        vm.setEnv("SLASH_BENEFICIARY", "");
        vm.setEnv("GUARDIAN_ADDRESS", "");
    }
}
