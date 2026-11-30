// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {StdCheats} from "forge-std/StdCheats.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {IUniswapV4Router04} from "hookmate/interfaces/router/IUniswapV4Router04.sol";

import {SuretyHookHarness} from "./SuretyHookHarness.sol";
import {SuretyHook} from "../../src/SuretyHook.sol";
import {SuretyShares} from "../../src/SuretyShares.sol";
import {ScoreLib} from "../../src/libraries/ScoreLib.sol";

/// @notice Random actions against a live Surety pool for the invariant suite. The suite runs with
///         fail_on_revert = true: a call may only revert in the ways listed here, so a change that made swaps, settles
///         or claims start failing turns the run red instead of passing quietly.
contract SuretyHandler is CommonBase, StdUtils, StdCheats {
    using StateLibrary for IPoolManager;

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
    bool public curatorTouchedOthers; // a curator's action changed something outside its own slot
    bool public curatorChangedValue; // ...or changed the vault's value by more than rounding
    bool public settleValueBroken; // settle() created or destroyed value
    bool public sharePriceFell; // settle() lowered the share price beyond rounding
    uint256 public maxSettleDrift; // largest gap seen between the vault after a settle and what it should hold, in wei
    uint256 public settleChecks;
    uint256 public sharePriceChecks;
    uint256 public curatorChecks;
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

    /// @dev Matches the suite's config: the share of each slash set aside to reward settle() callers.
    uint256 internal constant SETTLE_REWARD_BPS = 500;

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
        SettleSnap memory s = _snapSettle();
        try hook.settle() {
            settlesOk++;
            _checkSettle(s);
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
        VaultSnap memory s = _snapVault();
        vm.prank(c);
        try hook.registerCurator(bond) {
            registersOk++;
            posted[c] += bond;
            _checkCuratorAction(c, s);
            _setRangeAs(c, centreSteps, halfSteps);
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.AlreadyCurator.selector, SuretyHook.CuratorLimit.selector));
        }
    }

    function topUpBond(uint256 who, uint256 amount) external {
        calls++;
        address c = curatorAddrs[who % 3];
        amount = bound(amount, 1, 10 ether);
        VaultSnap memory s = _snapVault();
        vm.prank(c);
        try hook.topUpBond(amount) {
            topUpsOk++;
            posted[c] += amount;
            _checkCuratorAction(c, s);
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.NotCurator.selector));
        }
    }

    function exitCurator(uint256 who) external {
        calls++;
        address c = curatorAddrs[who % 3];
        VaultSnap memory s = _snapVault();
        vm.prank(c);
        try hook.exitCurator() {
            exitsOk++;
            _checkCuratorAction(c, s);
        } catch (bytes memory err) {
            _allowOnly(err, _errors(SuretyHook.NotCurator.selector));
        }
    }

    function claimBond(uint256 who) external {
        calls++;
        address c = curatorAddrs[who % 3];
        (uint256 bond,,,) = hook.curatorState(c);
        VaultSnap memory s = _snapVault();
        vm.prank(c);
        try hook.claimBond() {
            bondClaimsOk++;
            bondClaimed[c] += bond;
            _checkCuratorAction(c, s);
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
        VaultSnap memory s = _snapVault();
        vm.prank(who);
        try hook.setRange(centre - half, centre + half) {
            _checkCuratorAction(who, s);
        } catch (bytes memory err) {
            _allowOnly(err, _setRangeErrors());
        }
    }

    // ---------------------------------------------------------------- spec invariant 7: curators stay in their slice

    struct VaultSnap {
        address[3] owners;
        bytes32[3] slots;
        uint256 reserve0;
        uint256 reserve1;
        uint256 rewardPool;
        uint128 anchor;
        uint256 nav;
    }

    function _snapVault() internal view returns (VaultSnap memory s) {
        for (uint8 i; i < 3; i++) {
            SuretyHook.Curator memory c = hook.curatorAt(i);
            s.owners[i] = c.owner;
            s.slots[i] = keccak256(abi.encode(c));
        }
        s.reserve0 = hook.reserve0();
        s.reserve1 = hook.reserve1();
        s.rewardPool = hook.rewardPool();
        s.anchor = hook.anchorLiquidity();
        s.nav = hook.navAt(_spot());
    }

    /// @dev A curator's own action (register, top up, set its range, exit, claim its bond) leaves every other slot,
    ///      the reserve, the anchor and the reward pool exactly as they were. Valued at spot, the vault keeps its value:
    ///      moving a range pulls the slice out and puts it back at the same price, losing a few wei of each token to
    ///      rounding at most (worth more than a few wei of token1 when token0 is dear, hence valued at spot).
    function _checkCuratorAction(address who, VaultSnap memory s) internal {
        curatorChecks++;
        for (uint8 i; i < 3; i++) {
            SuretyHook.Curator memory c = hook.curatorAt(i);
            if (s.owners[i] == who || c.owner == who) continue;
            if (keccak256(abi.encode(c)) != s.slots[i]) curatorTouchedOthers = true;
        }
        if (
            hook.reserve0() != s.reserve0 || hook.reserve1() != s.reserve1 || hook.rewardPool() != s.rewardPool
                || hook.anchorLiquidity() != s.anchor
        ) curatorTouchedOthers = true;
        uint160 spot = _spot();
        uint256 nav = hook.navAt(spot);
        if (nav > s.nav || nav + ScoreLib.value(10, 10, spot) < s.nav) curatorChangedValue = true;
    }

    // ---------------------------------------------------------------- settle: value conservation and share price

    struct SettleSnap {
        uint160 spot;
        uint160 px; // the 5-minute TWAP price deposits will be priced at
        uint256 nav;
        uint256 navPx;
        uint256 supply;
        uint256[3] bonds;
        uint256 openBatch;
        bool batchWaiting; // the batch before the open one was closed by scoring and awaits this settle
        bool scores; // the epoch is due, so this settle scores it as well
    }

    function _snapSettle() internal view returns (SettleSnap memory s) {
        s.spot = _spot();
        s.px = TickMath.getSqrtPriceAtTick(hook.twapTick(5 minutes));
        s.nav = hook.navAt(s.spot);
        s.navPx = hook.navAt(s.px);
        s.supply = shares.totalSupply();
        s.bonds = _bonds();
        s.openBatch = hook.openBatch();
        s.batchWaiting = s.openBatch > 1 && !hook.batchAt(s.openBatch - 1).processed;
        s.scores = vm.getBlockTimestamp() >= hook.epochEnd();
    }

    /// @dev settle() never trades, so spot is the same before and after it, and at spot nothing it does creates or
    ///      destroys value: it removes and adds liquidity at that price and pays withdrawals in kind. So the vault after
    ///      is the vault before, plus deposits, minus withdrawals, plus the depositors' part of any slash, to within
    ///      rounding: 100 wei of each token, valued at spot (1 wei of token0 is worth thousands of wei of token1 when
    ///      the random walk has taken the price into the thousands).
    ///      Spec invariant 6 on top: when settle() only reallocates, the share price never falls beyond rounding.
    function _checkSettle(SettleSnap memory s) internal {
        settleChecks++;
        uint160 spot = _spot();
        if (spot != s.spot) settleValueBroken = true;
        uint256 dust = ScoreLib.value(100, 100, spot);

        // The batch this settle processed, if any: the one waiting, or the open one, closed by this settle's scoring.
        SuretyHook.Batch memory b = hook.batchAt(s.batchWaiting ? s.openBatch - 1 : s.openBatch);
        uint256 expected = s.nav;
        if (b.processed) expected += ScoreLib.value(b.dep0, b.dep1, spot);
        uint256[3] memory bonds = _bonds();
        for (uint256 i; i < 3; i++) {
            uint256 slash = s.bonds[i] - bonds[i];
            expected += slash - slash * SETTLE_REWARD_BPS / 10_000; // the rest funds settle rewards
        }
        if (b.processed) expected -= ScoreLib.value(b.out0, b.out1, spot);
        uint256 nav = hook.navAt(spot);
        uint256 drift = nav > expected ? nav - expected : expected - nav;
        if (drift > maxSettleDrift) maxSettleDrift = drift;
        if (drift > dust) settleValueBroken = true;

        if (s.scores) return; // scoring moves value on purpose: slashes in, fees out as new shares
        uint256 supply = shares.totalSupply();
        if (!b.processed || b.dep0 + b.dep1 == 0) {
            // Only withdrawals, paid in kind and rounded down, and capital moved at spot: the price per share at spot
            // can't fall.
            sharePriceChecks++;
            if ((nav + dust) * s.supply < s.nav * supply) sharePriceFell = true;
        } else if (TickMath.getTickAtSqrtPrice(spot) == TickMath.getTickAtSqrtPrice(b.sqrtPrice)) {
            // Deposits are priced at the 5-minute TWAP, so compare at that price. Spot is within a tick of it: what is
            // added or removed at spot is then worth the same at the TWAP to within about 1e-7 (the curvature of the
            // narrowest range over one tick), hence the 1e-6 allowance.
            sharePriceChecks++;
            uint256 navPx = hook.navAt(b.sqrtPrice) + ScoreLib.value(100, 100, b.sqrtPrice);
            if (navPx * s.supply * 1e6 < s.navPx * supply * (1e6 - 1)) sharePriceFell = true;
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

    function _spot() internal view returns (uint160 sqrtP) {
        (sqrtP,,,) = hook.poolManager().getSlot0(key.toId());
    }
}
