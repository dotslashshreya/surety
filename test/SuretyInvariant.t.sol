// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {PoolDonateTest} from "@uniswap/v4-core/src/test/PoolDonateTest.sol";

import {SuretyBase} from "./utils/SuretyBase.sol";
import {SuretyHandler} from "./utils/SuretyHandler.sol";
import {SuretyHook} from "../src/SuretyHook.sol";
import {ScoreLib} from "../src/libraries/ScoreLib.sol";

/// @notice M6 invariant suite. A handler fires random deposits, withdrawals, claims, swaps, time warps, range moves,
///         settlements, curator registrations, top-ups, exits, bond claims and donation attempts at a live pool; after every
///         call, these must still hold. After each run, everyone leaves (see afterInvariant).
contract SuretyInvariantTest is SuretyBase {
    SuretyHandler handler;
    address third = makeAddr("third");

    function setUp() public override {
        super.setUp();
        _bootstrap();
        token0.mint(third, 1_000_000 ether);
        token1.mint(third, 1_000_000 ether);
        vm.startPrank(third);
        token0.approve(address(hook), type(uint256).max);
        token1.approve(address(hook), type(uint256).max);
        vm.stopPrank();
        PoolDonateTest donor = new PoolDonateTest(poolManager);
        handler = new SuretyHandler(
            hook, swapRouter, token0, token1, poolKey, [alice, bob], [careful, reckless, third], donor
        );
        token0.mint(address(handler), 1_000_000 ether);
        token1.mint(address(handler), 1_000_000 ether);
        targetContract(address(handler));
    }

    /// 1. The hook's ERC-6909 claims equal exactly what its books say it holds.
    function invariant_claimsEqualBooks() public view {
        _assertClaimsMatch();
    }

    /// 2. The hook's plain ERC20 balance is exactly queued deposits plus withdrawals not yet claimed.
    function invariant_erc20EqualsQueuedAndUnclaimed() public view {
        uint256 e0;
        uint256 e1;
        uint256 last = hook.openBatch();
        for (uint256 id = 1; id <= last; id++) {
            SuretyHook.Batch memory b = hook.batchAt(id);
            if (!b.processed) {
                e0 += b.dep0;
                e1 += b.dep1;
            } else {
                e0 += b.out0 - handler.claimed0(id);
                e1 += b.out1 - handler.claimed1(id);
            }
        }
        // Withdrawal claims round down, so a few wei of dust may stay behind; nothing may ever be missing.
        assertGe(token0.balanceOf(address(hook)), e0, "token0 missing");
        assertGe(token1.balanceOf(address(hook)), e1, "token1 missing");
        assertLe(token0.balanceOf(address(hook)), e0 + 1000, "token0 unaccounted");
        assertLe(token1.balanceOf(address(hook)), e1 + 1000, "token1 unaccounted");
    }

    /// 3. A bond never exceeds what its curator posted less what it took back: outside the curator's own actions only a
    ///    slash changes a bond, and only downwards.
    function invariant_bondNeverExceedsPostedMinusClaimed() public view {
        for (uint256 i; i < 3; i++) {
            address c = handler.curatorAddrs(i);
            (uint256 bond,,,) = hook.curatorState(c);
            assertLe(bond, handler.posted(c) - handler.bondClaimed(c));
        }
    }

    /// 4. The breaker never changes a bond.
    function invariant_breakerNeverTouchesBonds() public view {
        assertFalse(handler.breakerChangedBond());
    }

    /// 5. Settlement happens at most once per epoch.
    function invariant_settleOncePerEpoch() public view {
        assertFalse(handler.settledTwiceInOneEpoch());
    }

    /// 6. After reallocation, every slice is within k × bond.
    function invariant_capitalWithinBondMultiple() public view {
        assertFalse(handler.capBroken());
    }

    /// 7. The epoch clock is consistent.
    function invariant_epochClock() public view {
        assertEq(hook.epochEnd() - hook.epochStart(), EPOCH);
        assertLe(hook.epochStart(), vm.getBlockTimestamp());
    }

    /// 8. A frozen slice is out of the pool, and a curator without a slice holds none of the depositors' capital.
    function invariant_parkedSlicesStayParked() public view {
        for (uint8 i; i < 3; i++) {
            SuretyHook.Curator memory c = hook.curatorAt(i);
            if (c.frozen) assertEq(c.liquidity, 0, "frozen slice in the pool");
            if (!c.active) assertEq(uint256(c.liquidity) + c.idle0 + c.idle1, 0, "capital left with no slice");
        }
    }

    /// 9. settle() never creates or destroys value. Valued at spot, which settle() can't move, the vault after it is the
    ///    vault before, plus deposits, minus withdrawals, plus the depositors' part of any slash, to within rounding
    ///    (100 wei of each token, valued at spot).
    function invariant_settleConservesValue() public view {
        assertFalse(handler.settleValueBroken());
    }

    /// 10. Spec invariant 6: the share price never falls from rounding. Checked on every settle() that only
    ///     reallocates: at spot when it pays withdrawals, at the 5-minute TWAP when it also takes deposits.
    function invariant_sharePriceNeverFallsFromRounding() public view {
        assertFalse(handler.sharePriceFell());
    }

    /// 11. Spec invariant 7: a curator's own actions (register, top up, set its range, exit, claim its bond) change
    ///     nothing outside its own slot, and the vault keeps its value to within rounding.
    function invariant_curatorActionsStayInTheirSlice() public view {
        assertFalse(handler.curatorTouchedOthers(), "touched another slot or the vault's balances");
        assertFalse(handler.curatorChangedValue(), "changed the vault's value");
    }

    /// After every run, from whatever state it left: everyone can leave. Curators exit, every holder (depositors and
    /// curators holding fee shares) withdraws every share and gets its share of the vault, and every curator gets back
    /// what is left of its bond. Nothing is stuck. Also tallies the run, summed over the whole sequence.
    function afterInvariant() external {
        assertGt(handler.calls(), 0, "the handler did something");
        // A random run may pick no swap at all; one that tried and never managed one proves nothing.
        if (handler.swapCalls() > 0) assertGt(handler.swapsOk(), 0, "every swap failed");
        emit log_named_uint("successful settles", handler.settlesOk());
        emit log_named_uint("successful swaps", handler.swapsOk());
        emit log_named_uint("successful claims", handler.claimsOk());
        emit log_named_uint("registrations", handler.registersOk());
        emit log_named_uint("bond top-ups", handler.topUpsOk());
        emit log_named_uint("exits", handler.exitsOk());
        emit log_named_uint("bonds claimed", handler.bondClaimsOk());
        emit log_named_uint("donations refused", handler.donationsRefused());
        emit log_named_uint("settles checked for value", handler.settleChecks());
        emit log_named_uint("largest settle drift (wei)", handler.maxSettleDrift());
        emit log_named_uint("share price checks", handler.sharePriceChecks());
        emit log_named_uint("curator actions checked", handler.curatorChecks());
        _everyoneLeaves();
    }

    function _everyoneLeaves() internal {
        // Two settlements process every request made during the run; then claim them all.
        _settleHeld();
        _settleHeld();
        handler.claimAll();

        uint256[3] memory bonds;
        address[3] memory owners;
        for (uint8 i; i < 3; i++) {
            owners[i] = hook.curatorAt(i).owner;
            if (owners[i] == address(0)) continue;
            vm.prank(owners[i]);
            hook.exitCurator();
        }

        address[] memory holders = new address[](5);
        (holders[0], holders[1], holders[2], holders[3], holders[4]) = (alice, bob, careful, reckless, third);
        // The first round also scores the epoch the curators left in, which may pay them fees in new shares; the
        // second round takes those out, and by then the curators' slices are back with depositors.
        _withdrawAllChecked(holders);
        _withdrawAllChecked(holders);
        for (uint256 i; i < holders.length; i++) {
            assertEq(shares.balanceOf(holders[i]), 0, "every share withdrawn");
        }
        // Splitting a batch's shares between its depositors rounds down, leaving a few shares in the hook. A few wei of
        // value each time, which can be many shares once the share price has fallen.
        uint256 dust = shares.balanceOf(address(hook));
        uint160 spot = _spot();
        assertLe(_shareValue(address(hook), spot), ScoreLib.value(1000, 1000, spot), "only rounding dust unclaimed");
        assertEq(shares.totalSupply(), 1e6 + dust, "only the dead shares are left");

        for (uint8 i; i < 3; i++) {
            if (owners[i] == address(0)) continue;
            bonds[i] = hook.curatorAt(i).bond;
            assertFalse(hook.curatorAt(i).active, "the exiting slice was returned");
            uint256 before = token1.balanceOf(owners[i]);
            vm.prank(owners[i]);
            hook.claimBond();
            assertEq(token1.balanceOf(owners[i]) - before, bonds[i], "got back what is left of the bond");
        }
        _assertClaimsMatch();
    }
}
