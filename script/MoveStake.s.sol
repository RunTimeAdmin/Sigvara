// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

import "../src/SigvaraIdentity.sol";
import "../src/SigvaraReputation.sol";
import "../src/SigvaraStaking.sol";

/**
 * @title MoveStake
 * @notice Moves Arc testnet's agent stake from the faucet SVR token to testnet USDC, step 4 of ADR 0015's
 *         rollout (docs/adr/0015-agent-stake-in-usdc.md, section 7). It deploys a new SigvaraStaking on USDC
 *         beside the old one, gives it the roles the old one holds, points the identity registry's stake view
 *         at it, and takes those roles from the old one.
 *
 * Testnet only. Mainnet deploys its registries on USDC from the start (script/Deploy.s.sol). An upgrade
 * cannot make the move: the stake token is set once, in initialize, and the old contract holds every
 * stake in the faucet token.
 *
 * Usage, Arc testnet (docs/operations-runbook.md, "Moving the stake and the operator bond to USDC"):
 *   IDENTITY_ADDRESS=0x... REPUTATION_ADDRESS=0x... OLD_STAKING_ADDRESS=0x... \
 *   STAKE_TOKEN_ADDRESS=0x3600000000000000000000000000000000000000 MINIMUM_STAKE=5000000 \
 *   COMMITTEE_ADDRESS=0x... GUARDIAN_ADDRESS=0x... \
 *     forge script script/MoveStake.s.sol --rpc-url arc_testnet                  # simulate
 *     forge script script/MoveStake.s.sol --rpc-url arc_testnet --broadcast --slow
 *
 * What it sends, each step only when the chain does not already show it done, in an order where
 * stopping after any step leaves the old contract in charge or the new one fully wired:
 *   1. a new SigvaraStaking behind a UUPS proxy, on the stake token, with the old contract's challenge and
 *      unbonding periods, and its initializeV2 used up, as Deploy.s.sol does on a fresh deployment;
 *   2. the committee's SLASHING_COMMITTEE_ROLE and the guardian's GUARDIAN_ROLE on it;
 *   3. STAKING_CORE_ROLE for it on the identity and reputation registries;
 *   4. SigvaraIdentity.setStakeView pointing at it;
 *   5. STAKING_CORE_ROLE revoked from the old contract on both registries, and the committee's
 *      SLASHING_COMMITTEE_ROLE on the old contract, so nothing filed there can change an agent's standing.
 * If a broadcast stops part way, run it again with NEW_STAKING_ADDRESS set to the proxy step 1 made. The
 * script checks that contract against the inputs and sends only what is missing. A run with nothing left
 * to do sends nothing, which is how to check the result afterwards.
 *
 * Two things it cannot check, which the runbook does first:
 *   - Every Pending or Disputed slash on the old contract is settled (src/SigvaraIdentity.sol, setStakeView's
 *     note). The contract keeps one proposal per agent and cannot list them; the keepers' run line can.
 *   - Both oracle operators run a build that follows StakeViewSet (oracle/chain.js, readBondChanges), so
 *     they read every agent's bond again through the new view with no restart.
 *
 * Every agent bonded on the old contract reads as not bonded once step 4 lands, until its operator
 * deposits the new minimum on the new contract. Its status in the identity registry does not change.
 */
contract MoveStake is Script {
    uint256 constant ARC_TESTNET = 5042002;

    /// Arc's USDC, at the same address on testnet and mainnet. 6 decimals.
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;

    /// The minimum stake's floor and ceiling in USDC's 6 decimals: 1 USDC to 1,000,000 USDC. A figure
    /// written in whole USDC (5 for 5 USDC) is under the floor, and one written in 18 decimals is over
    /// the ceiling, so either is refused before anything is sent.
    uint256 constant MINIMUM_STAKE_FLOOR = 1e6;
    uint256 constant MINIMUM_STAKE_CEILING = 1_000_000e6;

    struct Config {
        address deployer;
        SigvaraIdentity identity;
        SigvaraReputation reputation;
        SigvaraStaking oldStaking;
        address stakeToken;
        uint256 minimumStake;
        address committee;
        address guardian;
        /// Zero for a first run. Set, the proxy a stopped run deployed, which this run finishes wiring.
        address newStaking;
    }

    error NotArcTestnet(uint256 chainId);
    error StakeTokenInvalid(address token);
    error MinimumStakeOutOfRange(uint256 value, uint256 floor, uint256 ceiling);
    error RegistriesNotPaired(string what);
    error StakeViewUnexpected(address current);
    error CannotGrantOrRevoke(address target, bytes32 role, address deployer);
    error NotTheCommittee(address committee);
    error NotTheGuardian(address guardian);
    error NewStakingDoesNotMatch(string what);
    error MoveIncomplete(string what);

    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        Config memory c = Config({
            deployer: vm.addr(deployerKey),
            identity: SigvaraIdentity(vm.envAddress("IDENTITY_ADDRESS")),
            reputation: SigvaraReputation(vm.envAddress("REPUTATION_ADDRESS")),
            oldStaking: SigvaraStaking(vm.envAddress("OLD_STAKING_ADDRESS")),
            stakeToken: vm.envAddress("STAKE_TOKEN_ADDRESS"),
            minimumStake: vm.envUint("MINIMUM_STAKE"),
            committee: vm.envAddress("COMMITTEE_ADDRESS"),
            guardian: vm.envAddress("GUARDIAN_ADDRESS"),
            newStaking: vm.envOr("NEW_STAKING_ADDRESS", address(0))
        });
        check(c);
        vm.startBroadcast(deployerKey);
        address staking = _move(c);
        vm.stopBroadcast();
        checkDone(c, staking);
        _log(c, staking);
    }

    /// The refusals, made before anything is sent.
    function check(Config memory c) public view {
        if (block.chainid != ARC_TESTNET) revert NotArcTestnet(block.chainid);
        if (c.stakeToken != ARC_USDC) revert StakeTokenInvalid(c.stakeToken);
        (bool ok, bytes memory ret) = c.stakeToken.staticcall(abi.encodeCall(IERC20Metadata.decimals, ()));
        if (!ok || ret.length != 32 || abi.decode(ret, (uint256)) != 6) revert StakeTokenInvalid(c.stakeToken);
        if (c.minimumStake < MINIMUM_STAKE_FLOOR || c.minimumStake > MINIMUM_STAKE_CEILING) {
            revert MinimumStakeOutOfRange(c.minimumStake, MINIMUM_STAKE_FLOOR, MINIMUM_STAKE_CEILING);
        }

        // The three addresses must be one deployment: the old contract and the reputation registry both
        // name this identity registry, and the old contract names this reputation registry.
        if (address(c.reputation.identityRegistry()) != address(c.identity)) revert RegistriesNotPaired("reputation's identity registry");
        if (address(c.oldStaking.identityRegistry()) != address(c.identity)) revert RegistriesNotPaired("old staking's identity registry");
        if (address(c.oldStaking.reputationRegistry()) != address(c.reputation)) revert RegistriesNotPaired("old staking's reputation registry");

        // The view is the old contract before the move, and only the new one after it.
        address view_ = address(c.identity.stakeView());
        if (view_ != address(c.oldStaking) && (c.newStaking == address(0) || view_ != c.newStaking)) {
            revert StakeViewUnexpected(view_);
        }

        // Named by their roles on the old contract, so a mistyped address is refused here. A run that
        // finishes a stopped one may find the committee's role already moved.
        SigvaraStaking old = c.oldStaking;
        bool committeeOnOld = old.hasRole(old.SLASHING_COMMITTEE_ROLE(), c.committee);
        bool committeeOnNew = c.newStaking != address(0)
            && SigvaraStaking(c.newStaking).hasRole(old.SLASHING_COMMITTEE_ROLE(), c.committee);
        if (!committeeOnOld && !committeeOnNew) revert NotTheCommittee(c.committee);
        if (!old.hasRole(old.GUARDIAN_ROLE(), c.guardian)) revert NotTheGuardian(c.guardian);

        // The deployer must be able to make every change: grant and revoke STAKING_CORE_ROLE on both
        // registries, repoint the view (UPGRADER_ROLE), and revoke the committee's role on the old contract.
        _requireAdminOf(address(c.identity), c.identity.STAKING_CORE_ROLE(), c.deployer);
        _requireAdminOf(address(c.reputation), c.reputation.STAKING_CORE_ROLE(), c.deployer);
        if (!c.identity.hasRole(c.identity.UPGRADER_ROLE(), c.deployer)) {
            revert CannotGrantOrRevoke(address(c.identity), c.identity.UPGRADER_ROLE(), c.deployer);
        }
        if (committeeOnOld) _requireAdminOf(address(old), old.SLASHING_COMMITTEE_ROLE(), c.deployer);

        if (c.newStaking != address(0)) _checkNewStaking(c);
    }

    /// A stopped run's proxy, checked against the inputs before this run finishes wiring it.
    function _checkNewStaking(Config memory c) internal view {
        SigvaraStaking s = SigvaraStaking(c.newStaking);
        if (c.newStaking == address(c.oldStaking)) revert NewStakingDoesNotMatch("it is the old contract");
        if (address(s.identityRegistry()) != address(c.identity)) revert NewStakingDoesNotMatch("identity registry");
        if (address(s.reputationRegistry()) != address(c.reputation)) revert NewStakingDoesNotMatch("reputation registry");
        if (address(s.svrToken()) != c.stakeToken) revert NewStakingDoesNotMatch("stake token");
        if (s.minimumStake() != c.minimumStake) revert NewStakingDoesNotMatch("minimum stake");
        if (s.challengePeriod() != c.oldStaking.challengePeriod()) revert NewStakingDoesNotMatch("challenge period");
        if (s.unbondingPeriod() != c.oldStaking.unbondingPeriod()) revert NewStakingDoesNotMatch("unbonding period");
        if (!s.hasRole(s.DEFAULT_ADMIN_ROLE(), c.deployer) || !s.hasRole(s.UPGRADER_ROLE(), c.deployer)) {
            revert NewStakingDoesNotMatch("the deployer is not its admin and upgrader");
        }
    }

    function _requireAdminOf(address target, bytes32 role, address who) internal view {
        IAccessControl ac = IAccessControl(target);
        if (!ac.hasRole(AccessControlUpgradeable(target).getRoleAdmin(role), who)) {
            revert CannotGrantOrRevoke(target, role, who);
        }
    }

    /// The five steps. Called between startBroadcast and stopBroadcast, so each call is a transaction.
    function _move(Config memory c) internal returns (address) {
        SigvaraStaking old = c.oldStaking;
        SigvaraStaking staking;

        // 1. The new contract.
        if (c.newStaking == address(0)) {
            uint256 unbonding = old.unbondingPeriod();
            SigvaraStaking impl = new SigvaraStaking();
            staking = SigvaraStaking(address(new ERC1967Proxy(
                address(impl),
                abi.encodeCall(SigvaraStaking.initialize, (
                    c.deployer,
                    address(c.identity),
                    address(c.reputation),
                    c.stakeToken,
                    c.minimumStake,
                    old.challengePeriod(),
                    unbonding
                ))
            )));
            // On a fresh proxy initializeV2's version is still unused, so the admin could call it once
            // later with any period. Used up here with the period just set, as Deploy.s.sol does.
            staking.initializeV2(unbonding);
        } else {
            staking = SigvaraStaking(c.newStaking);
        }

        // 2. The committee and the guardian, as on the old contract.
        bytes32 committeeRole = staking.SLASHING_COMMITTEE_ROLE();
        if (!staking.hasRole(committeeRole, c.committee)) staking.grantRole(committeeRole, c.committee);
        bytes32 guardianRole = staking.GUARDIAN_ROLE();
        if (!staking.hasRole(guardianRole, c.guardian)) staking.grantRole(guardianRole, c.guardian);

        // 3. The role every drop, execution and zeroing calls the registries with.
        bytes32 idCore = c.identity.STAKING_CORE_ROLE();
        bytes32 repCore = c.reputation.STAKING_CORE_ROLE();
        if (!c.identity.hasRole(idCore, address(staking))) c.identity.grantRole(idCore, address(staking));
        if (!c.reputation.hasRole(repCore, address(staking))) c.reputation.grantRole(repCore, address(staking));

        // 4. Who counts as bonded.
        if (address(c.identity.stakeView()) != address(staking)) c.identity.setStakeView(address(staking));

        // 5. Nothing filed on the old contract can change an agent's standing.
        if (c.identity.hasRole(idCore, address(old))) c.identity.revokeRole(idCore, address(old));
        if (c.reputation.hasRole(repCore, address(old))) c.reputation.revokeRole(repCore, address(old));
        if (old.hasRole(committeeRole, c.committee)) old.revokeRole(committeeRole, c.committee);

        return address(staking);
    }

    /// The end state, read back. Forge checks it against its own run before it sends anything, and a
    /// second run after the broadcast, with NEW_STAKING_ADDRESS set, checks it against the chain.
    function checkDone(Config memory c, address staking) public view {
        SigvaraStaking s = SigvaraStaking(staking);
        SigvaraStaking old = c.oldStaking;
        if (address(c.identity.stakeView()) != staking) revert MoveIncomplete("the stake view is not the new contract");
        if (address(s.svrToken()) != c.stakeToken) revert MoveIncomplete("the new contract's stake token");
        if (s.minimumStake() != c.minimumStake) revert MoveIncomplete("the new contract's minimum stake");
        if (!c.identity.hasRole(c.identity.STAKING_CORE_ROLE(), staking)) revert MoveIncomplete("identity: STAKING_CORE_ROLE for the new contract");
        if (!c.reputation.hasRole(c.reputation.STAKING_CORE_ROLE(), staking)) revert MoveIncomplete("reputation: STAKING_CORE_ROLE for the new contract");
        if (c.identity.hasRole(c.identity.STAKING_CORE_ROLE(), address(old))) revert MoveIncomplete("identity: STAKING_CORE_ROLE still on the old contract");
        if (c.reputation.hasRole(c.reputation.STAKING_CORE_ROLE(), address(old))) revert MoveIncomplete("reputation: STAKING_CORE_ROLE still on the old contract");
        if (!s.hasRole(s.SLASHING_COMMITTEE_ROLE(), c.committee)) revert MoveIncomplete("the committee on the new contract");
        if (old.hasRole(old.SLASHING_COMMITTEE_ROLE(), c.committee)) revert MoveIncomplete("the committee still on the old contract");
        if (!s.hasRole(s.GUARDIAN_ROLE(), c.guardian)) revert MoveIncomplete("the guardian on the new contract");
    }

    function _log(Config memory c, address staking) internal view {
        console2.log("=== MoveStake ===");
        console2.log("Identity:          ", address(c.identity));
        console2.log("Reputation:        ", address(c.reputation));
        console2.log("Old staking:       ", address(c.oldStaking));
        console2.log("New staking proxy: ", staking);
        console2.log("Stake token:       ", c.stakeToken);
        console2.log("Minimum stake:     ", c.minimumStake);
        console2.log("Challenge period:  ", SigvaraStaking(staking).challengePeriod());
        console2.log("Unbonding period:  ", SigvaraStaking(staking).unbondingPeriod());
        console2.log("Committee:         ", c.committee);
        console2.log("Guardian:          ", c.guardian);
    }
}
