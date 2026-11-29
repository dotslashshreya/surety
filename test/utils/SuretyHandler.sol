// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IUniswapV4Router04} from "hookmate/interfaces/router/IUniswapV4Router04.sol";

import {SuretyHookHarness} from "./SuretyHookHarness.sol";
import {SuretyHook} from "../../src/SuretyHook.sol";
import {SuretyShares} from "../../src/SuretyShares.sol";

/// @notice Random actions against a live Surety pool for the invariant suite. The suite runs with
///         fail_on_revert = true: a call may only revert in the ways listed here, so a change that made swaps, settles
///         or claims start failing turns the run red instead of passing quietly.
contract SuretyHandler is CommonBase, StdUtils, StdCheats {
    SuretyHookHarness public hook;
    SuretyShares public shares;
    IUniswapV4Router04 public router;
    MockERC20 public token0;
    MockERC20 public token1;
    PoolKey public key;

    PoolDonateTest public donor;
    address[2] public depositors;
    address[3] public curatorAddrs; // MAX_CURATORS, so registrations meet full and freed slots

    // Queued requests waiting to be claimed.
    struct Pending {
        address who;
        uint256 batchId;
    }

    Pending[] internal pending;

    // Ghost state
    mapping(uint256 => uint256) public claimed0;
    mapping(uint256 => uint256) public claimed1;
    bool public breakerChangedBond;
    bool public settledTwiceInOneEpoch;
    bool public capBroken;
    uint256 public calls;
    uint256 public settlesOk;
    uint256 public swapsOk;
    uint256 public swapCalls;
    uint256 public claimsOk;
    uint256 public registersOk;
    uint256 public topUpsOk;
    uint256 public exitsOk;
    uint256 public bondClaimsOk;
    uint256 public donationsRefused;
    mapping(address => uint256) public posted; // bond put in: registrations and top-ups
    mapping(address => uint256) public bondClaimed; // bond taken back out

    constructor(
        SuretyHookHarness _hook,
        IUniswapV4Router04 _router,
        MockERC20 _t0,
        MockERC20 _t1,
        PoolKey memory _key,
        address[2] memory _depositors,
        address[3] memory _curators,
        PoolDonateTest _donor
    ) {
        hook = _hook;
        shares = _hook.shares();
        router = _router;
        token0 = _t0;
        token1 = _t1;
        key = _key;
        depositors = _depositors;
        curatorAddrs = _curators;
        donor = _donor;
        for (uint256 i; i < 3; i++) {
            (posted[_curators[i]],,,) = _hook.curatorState(_curators[i]); // bonds posted before the handler existed
        }
        _t0.approve(address(_router), type(uint256).max);
        _t1.approve(address(_router), type(uint256).max);
        _t0.approve(address(_donor), type(uint256).max);
        _t1.approve(address(_donor), type(uint256).max);
    }

    // ---------------------------------------------------------------- actions

    function deposit(uint256 who, uint256 a0, uint256 a1) external {
        calls++;
        address d = depositors[who % 2];
        a0 = bound(a0, 0, 5 ether);
        a1 = bound(a1, 0, 5 ether);
        if (a0 + a1 == 0) return;
        uint256 id = hook.openBatch();
        vm.prank(d);
        hook.deposit(a0, a1);
        pending.push(Pending(d, id));
    }

    function requestWithdraw(uint256 who, uint256 pct) external {
        calls++;
        address d = depositors[who % 2];
        uint256 amount = shares.balanceOf(d) * bound(pct, 1, 50) / 100;
        if (amount == 0) return;
        uint256 id = hook.openBatch();
        vm.prank(d);
        hook.requestWithdraw(amount);
        pending.push(Pending(d, id));
    }

    function claimAll() external {
        calls++;
        uint256 i;
        while (i < pending.length) {
            Pending memory p = pending[i];
            if (!hook.batchAt(p.batchId).processed) {
                i++;
                continue;
            }
            vm.prank(p.who);
            (, uint256 o0, uint256 o1) = hook.claim(p.batchId);
            claimed0[p.batchId] += o0;
            claimed1[p.batchId] += o1;
            claimsOk++;
            pending[i] = pending[pending.length - 1];
            pending.pop();
        }
    }

    function swap(bool zeroForOne, uint256 amount) external {
        calls++;
        swapCalls++;
        amount = bound(amount, 1e9, 3 ether);
        uint64 epochBefore = hook.epochId();
        uint256[3] memory bonds = _bonds();
        try router.swapExactTokensForTokens({
            amountIn: amount,
            amountOutMin: 0,
            zeroForOne: zeroForOne,
            poolKey: key,
            hookData: Constants.ZERO_BYTES,
            receiver: address(this),
            deadline: vm.getBlockTimestamp() + 1
        }) {
            swapsOk++;
            // With no epoch boundary in this swap, only the breaker can have run, and it must never touch a bond.
            if (hook.epochId() == epochBefore) {
                uint256[3] memory afterBonds = _bonds();
                for (uint256 i; i < 3; i++) {
                    if (afterBonds[i] != bonds[i]) breakerChangedBond = true;
                }
            }
        } catch (bytes memory err) {
            _allowOnly(err, new bytes4[](0)); // at these sizes a swap should always succeed
        }
    }

    function warp(uint256 secs) external {
        calls++;
        vm.warp(vm.getBlockTimestamp() + bound(secs, 1, 15 minutes));
    }

    function settle() external {
        calls++;
        try hook.settle() {
            settlesOk++;
            // Right after a successful settle the epoch has just started: a second settle must have nothing to do.
            try hook.settle() {
                settledTwiceInOneEpoch = true;
            } catch (bytes memory err) {
                _allowOnly(err, _errors(SuretyHook.NothingToSettle.selector));
            }
            // Every slice was capped at k × bond at the mark when capital was allocated. Deploying at spot can shift
            // the marked value slightly, hence the 5% allowance.
            uint160 mark = hook.markSqrtPrice();
            for (uint8 i; i < 3; i++) {
                SuretyHook.Curator memory c = hook.curatorAt(i);
                if (c.active && hook.sliceValue(i, mark) > c.bond * 10 * 105 / 100 + 1e6) capBroken = true;
            }
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.NothingToSettle.selector, SuretyHook.SpotDeviation.selector));
        }
    }

    function setRange(uint256 who, int256 centreSteps, uint256 halfSteps) external {
        calls++;
        _setRangeAs(curatorAddrs[who % 3], centreSteps, halfSteps);
    }

    function registerCurator(uint256 who, uint256 bond, int256 centreSteps, uint256 halfSteps) external {
        calls++;
        address c = curatorAddrs[who % 3];
        bond = bound(bond, 1 ether, 30 ether);
        vm.prank(c);
        try hook.registerCurator(bond) {
            registersOk++;
            posted[c] += bond;
            _setRangeAs(c, centreSteps, halfSteps);
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.AlreadyCurator.selector, SuretyHook.CuratorLimit.selector));
        }
    }

    function topUpBond(uint256 who, uint256 amount) external {
        calls++;
        address c = curatorAddrs[who % 3];
        amount = bound(amount, 1, 10 ether);
        vm.prank(c);
        try hook.topUpBond(amount) {
            topUpsOk++;
            posted[c] += amount;
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.NotCurator.selector));
        }
    }

    function exitCurator(uint256 who) external {
        calls++;
        vm.prank(curatorAddrs[who % 3]);
        try hook.exitCurator() {
            exitsOk++;
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.NotCurator.selector));
        }
    }

    function claimBond(uint256 who) external {
        calls++;
        address c = curatorAddrs[who % 3];
        (uint256 bond,,,) = hook.curatorState(c);
        vm.prank(c);
        try hook.claimBond() {
            bondClaimsOk++;
            bondClaimed[c] += bond;
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.BondLocked.selector, SuretyHook.NotCurator.selector));
        }
    }

    /// @dev Donations are refused in every state. One that got through would revert here and fail the run.
    function donate(uint256 a0, uint256 a1) external {
        calls++;
        try donor.donate(key, bound(a0, 0, 5 ether), bound(a1, 0, 5 ether), Constants.ZERO_BYTES) {
            revert("a donation got through");
        } catch (bytes memory err) {
            _allowOnly(err, _errors(CustomRevert.WrappedError.selector));
            donationsRefused++;
        }
    }

    function _setRangeAs(address who, int256 centreSteps, uint256 halfSteps) internal {
        int24 ref = hook.twapTick(5 minutes);
        int24 centre = (ref / 60) * 60 + int24(bound(centreSteps, -10, 10)) * 60;
        int24 half = int24(int256(bound(halfSteps, 5, 60))) * 60;
        vm.prank(who);
        try hook.setRange(centre - half, centre + half) {}
        catch (bytes memory err) {
            _allowOnly(err, _setRangeErrors());
        }
    }

    // ---------------------------------------------------------------- expected reverts

    /// @dev Passes `err` through unless its selector is one of `expected`.
    function _allowOnly(bytes memory err, bytes4[] memory expected) internal pure {
        bytes4 selector = err.length >= 4 ? bytes4(err) : bytes4(0);
        for (uint256 i; i < expected.length; i++) {
            if (selector == expected[i]) return;
        }
        assembly {
            revert(add(err, 32), mload(err))
        }
    }

    function _errors(bytes4 a) internal pure returns (bytes4[] memory list) {
        list = new bytes4[](1);
        list[0] = a;
    }

    function _errors(bytes4 a, bytes4 b) internal pure returns (bytes4[] memory list) {
        list = new bytes4[](2);
        (list[0], list[1]) = (a, b);
    }

    function _setRangeErrors() internal pure returns (bytes4[] memory list) {
        list = new bytes4[](6);
        list[0] = SuretyHook.InvalidRange.selector;
        list[1] = SuretyHook.RangeTooFar.selector;
        list[2] = SuretyHook.TooManyRebalances.selector;
        list[3] = SuretyHook.SpotDeviation.selector;
        list[4] = SuretyHook.CuratorFrozenErr.selector;
        list[5] = SuretyHook.NotCurator.selector;
    }

    // ---------------------------------------------------------------- views

    function _bonds() internal view returns (uint256[3] memory b) {
        for (uint8 i; i < 3; i++) {
            b[i] = hook.curatorAt(i).bond;
        }
    }
}
