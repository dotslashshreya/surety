// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {CustomRevert} from "@uniswap/v4-core/src/libraries/CustomRevert.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager, SwapParams} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {PoolSwapTest} from "@uniswap/v4-core/src/test/PoolSwapTest.sol";
import {Constants} from "@uniswap/v4-core/test/utils/Constants.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {BaseTest} from "./BaseTest.sol";
import {SuretyHookHarness} from "./SuretyHookHarness.sol";
import {SuretyHook} from "../../src/SuretyHook.sol";
import {SuretyShares} from "../../src/SuretyShares.sol";
import {ScoreLib} from "../../src/libraries/ScoreLib.sol";

abstract contract SuretyBase is BaseTest {
    using StateLibrary for IPoolManager;

    uint24 constant FEE = 3000;
    int24 constant SPACING = 60;
    uint32 constant EPOCH = 30 minutes;

    Currency currency0;
    Currency currency1;
    MockERC20 token0;
    MockERC20 token1;
    PoolKey poolKey;
    PoolId poolId;
    SuretyHookHarness hook;
    SuretyShares shares;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address careful = makeAddr("careful");
    address reckless = makeAddr("reckless");
    address keeper = makeAddr("keeper");

    function defaultConfig() internal pure returns (SuretyHook.Config memory) {
        return SuretyHook.Config({
            epochLength: EPOCH,
            perfFeeBps: 2000,
            reallocBps: 2500,
            bondMultiple: 10,
            settleRewardBps: 500,
            minWidth: 10 * SPACING,
            maxDistance: 1000,
            maxRebalances: 3,
            shortTwapWindow: 5 minutes,
            maxSpotDeviation: 500,
            breakerBps: 500,
            breakerInterval: 12,
            anchorBps: 1000,
            minBond: 1 ether,
            maxSettleReward: 10 ether
        });
    }

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        deployArtifactsAndLabel();
        (currency0, currency1) = deployCurrencyPair();
        token0 = MockERC20(Currency.unwrap(currency0));
        token1 = MockERC20(Currency.unwrap(currency1));
        _deployHook(defaultConfig(), 0x4444);
    }

    /// @dev Deploy a hook with `cfg` at an address carrying the hook's permission flags (`salt` sets the other bits, so
    ///      a test can deploy a second one), start its pool at price 1 and give the users' approvals to it. This
    ///      contract is the hook's initializer, the only address that may create its pool.
    function _deployHook(SuretyHook.Config memory cfg, uint160 salt) internal {
        address flags = _hookAddress(salt);
        deployCodeTo("SuretyHookHarness.sol:SuretyHookHarness", abi.encode(poolManager, cfg, address(this)), flags);
        hook = SuretyHookHarness(flags);
        shares = hook.shares();
        vm.label(flags, "SuretyHook");

        poolKey = PoolKey(currency0, currency1, FEE, SPACING, IHooks(address(hook)));
        poolId = poolKey.toId();
        poolManager.initialize(poolKey, Constants.SQRT_PRICE_1_1);

        address[5] memory users = [alice, bob, careful, reckless, keeper];
        for (uint256 i; i < users.length; i++) {
            if (token0.balanceOf(users[i]) == 0) {
                token0.mint(users[i], 1_000_000 ether);
                token1.mint(users[i], 1_000_000 ether);
            }
            vm.startPrank(users[i]);
            token0.approve(address(hook), type(uint256).max);
            token1.approve(address(hook), type(uint256).max);
            vm.stopPrank();
        }
    }

    /// @dev An address carrying the hook's permission flags in its low bits; `salt` sets the other bits.
    function _hookAddress(uint160 salt) internal pure returns (address) {
        return address(
            uint160(
                Hooks.BEFORE_INITIALIZE_FLAG | Hooks.BEFORE_ADD_LIQUIDITY_FLAG | Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG
                    | Hooks.BEFORE_SWAP_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.BEFORE_DONATE_FLAG
            ) ^ (salt << 144)
        );
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _deposit(address who, uint256 a0, uint256 a1) internal {
        vm.prank(who);
        hook.deposit(a0, a1);
    }

    function _register(address who, uint256 bond, int24 tl, int24 tu) internal {
        vm.startPrank(who);
        hook.registerCurator(bond);
        hook.setRange(tl, tu);
        vm.stopPrank();
    }

    function _warpToEpochEnd() internal {
        vm.warp(hook.epochEnd());
    }

    /// @dev End the current epoch and settle it from `keeper`.
    function _roll() internal {
        _warpToEpochEnd();
        vm.prank(keeper);
        hook.settle();
    }

    /// @dev Settle at or after the epoch's end, holding the price first so that settle()'s spot check passes. The
    ///      hold's first poke scores the epoch.
    function _settleHeld() internal {
        uint256 end = hook.epochEnd();
        if (vm.getBlockTimestamp() < end) vm.warp(end);
        _holdSteady(6 minutes);
        vm.prank(keeper);
        hook.settle();
    }

    /// @dev Standard setup: alice deposits, two curators register, first settlement deploys the capital.
    function _bootstrap() internal {
        _deposit(alice, 100 ether, 100 ether);
        _register(careful, 20 ether, -6000, 6000);
        _register(reckless, 20 ether, -300, 300);
        _roll();
        vm.prank(alice);
        hook.claim(1);
    }

    function _swap(bool zeroForOne, uint256 amountIn) internal {
        swapRouter.swapExactTokensForTokens({
            amountIn: amountIn,
            amountOutMin: 0,
            zeroForOne: zeroForOne,
            poolKey: poolKey,
            hookData: Constants.ZERO_BYTES,
            receiver: address(this),
            deadline: vm.getBlockTimestamp() + 1
        });
    }

    /// @dev v4-core's test swap router, which (unlike the template router) can stop at a price limit.
    function _priceLimitSwapper() internal returns (PoolSwapTest swapper) {
        swapper = new PoolSwapTest(poolManager);
        token0.approve(address(swapper), type(uint256).max);
        token1.approve(address(swapper), type(uint256).max);
    }

    /// @dev Swap until the price is exactly at `tick`. Does nothing if it already is.
    function _swapTo(PoolSwapTest swapper, int24 tick) internal {
        _swapKeyTo(swapper, poolKey, tick);
    }

    /// @dev The same in any pool.
    function _swapKeyTo(PoolSwapTest swapper, PoolKey memory key, int24 tick) internal {
        (uint160 sqrtP,,,) = poolManager.getSlot0(key.toId());
        uint160 limit = TickMath.getSqrtPriceAtTick(tick);
        if (limit == sqrtP) return;
        swapper.swap(
            key,
            SwapParams({zeroForOne: limit < sqrtP, amountSpecified: -1_000_000 ether, sqrtPriceLimitX96: limit}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function _tick() internal view returns (int24 tick) {
        (, tick,,) = poolManager.getSlot0(poolId);
    }

    function _spot() internal view returns (uint160 sqrtP) {
        (sqrtP,,,) = poolManager.getSlot0(poolId);
    }

    /// @dev Hold the current price for `secs`, with a tiny swap every 30 s so the TWAP records it.
    function _hold(uint256 secs) internal {
        uint256 end = vm.getBlockTimestamp() + secs;
        bool dir;
        while (vm.getBlockTimestamp() < end) {
            vm.warp(vm.getBlockTimestamp() + 30);
            _swap(dir, 1e12);
            dir = !dir;
        }
    }

    PoolSwapTest private poker;

    /// @dev Hold the price where it is for `secs`, poking the pool every 30 s with a swap capped one unit of sqrt price
    ///      away, alternately down and up. Each poke runs the hook as a live pool would (the first after an epoch's end
    ///      scores it, and the breaker looks) and records the tick for the TWAP, but can't move the price, however thin
    ///      the vault or far the price from 1. (_hold's 1e12 wei of each token can be worth very different amounts.)
    function _holdSteady(uint256 secs) internal {
        if (address(poker) == address(0)) poker = _priceLimitSwapper();
        uint256 end = vm.getBlockTimestamp() + secs;
        bool down = true;
        while (vm.getBlockTimestamp() < end) {
            vm.warp(vm.getBlockTimestamp() + 30);
            uint160 sqrtP = _spot();
            poker.swap(
                poolKey,
                SwapParams({zeroForOne: down, amountSpecified: -1, sqrtPriceLimitX96: down ? sqrtP - 1 : sqrtP + 1}),
                PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                ""
            );
            down = !down;
        }
    }

    /// @dev What `who`'s vault shares are worth at `sqrtP`.
    function _shareValue(address who, uint160 sqrtP) internal view returns (uint256) {
        return FullMath.mulDiv(hook.navAt(sqrtP), shares.balanceOf(who), shares.totalSupply());
    }

    /// @dev Every address in `who` asks for all its shares back, and the next settlement pays them out. Each must get
    ///      its share of the vault, valued at spot once the epoch has been scored (the hold's first poke scores it, so
    ///      performance fees are already minted), to within a few wei of each token. A batch already waiting is
    ///      settled first.
    function _withdrawAllChecked(address[] memory who) internal {
        uint256 open = hook.openBatch();
        if (open > 1 && !hook.batchAt(open - 1).processed) _settleHeld();
        uint256 id = hook.openBatch();
        uint256[] memory asked = new uint256[](who.length);
        for (uint256 i; i < who.length; i++) {
            asked[i] = shares.balanceOf(who[i]);
            if (asked[i] == 0) continue;
            vm.prank(who[i]);
            hook.requestWithdraw(asked[i]);
        }
        uint256 end = hook.epochEnd();
        if (vm.getBlockTimestamp() < end) vm.warp(end);
        _holdSteady(6 minutes);
        uint160 spot = _spot();
        uint256 nav = hook.navAt(spot);
        uint256 supply = shares.totalSupply();
        uint256 dust = ScoreLib.value(100, 100, spot);
        vm.prank(keeper);
        hook.settle();
        for (uint256 i; i < who.length; i++) {
            if (asked[i] == 0) continue;
            vm.prank(who[i]);
            (, uint256 o0, uint256 o1) = hook.claim(id);
            uint256 owed = FullMath.mulDiv(nav, asked[i], supply);
            assertApproxEqAbs(ScoreLib.value(o0, o1, spot), owed, owed / 1e12 + dust, "paid its share of the vault");
        }
    }

    /// @dev Whether an event with this signature was recorded since vm.recordLogs().
    function _sawEvent(bytes32 sig) internal returns (bool) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == sig) return true;
        }
        return false;
    }

    /// @dev The data of the first event `sig` in `logs` whose second indexed topic is `curator`.
    function _eventFor(Vm.Log[] memory logs, bytes32 sig, address curator)
        internal
        pure
        returns (bool, bytes memory)
    {
        for (uint256 i; i < logs.length; i++) {
            Vm.Log memory l = logs[i];
            if (l.topics.length == 3 && l.topics[0] == sig && l.topics[2] == bytes32(uint256(uint160(curator)))) {
                return (true, l.data);
            }
        }
        return (false, "");
    }

    /// @dev The data of the first event `sig` in `logs`.
    function _eventData(Vm.Log[] memory logs, bytes32 sig) internal pure returns (bool, bytes memory) {
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics.length > 0 && logs[i].topics[0] == sig) return (true, logs[i].data);
        }
        return (false, "");
    }

    /// @dev The exact revert the PoolManager raises when the hook rejects one of its callbacks with `err`.
    function _hookError(bytes4 callback, bytes4 err) internal view returns (bytes memory) {
        return _hookError(address(hook), callback, err);
    }

    /// @dev The same for a hook at `at`.
    function _hookError(address at, bytes4 callback, bytes4 err) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(
            CustomRevert.WrappedError.selector,
            at,
            callback,
            abi.encodeWithSelector(err),
            abi.encodeWithSelector(Hooks.HookCallFailed.selector)
        );
    }

    /// @dev A user holding both tokens but with no approvals given to anyone.
    function _freshUser(string memory name) internal returns (address u) {
        u = makeAddr(name);
        token0.mint(u, 1_000 ether);
        token1.mint(u, 1_000 ether);
    }

    /// @dev Core accounting check: the hook's ERC-6909 claims equal exactly what its books say it holds.
    function _assertClaimsMatch() internal view {
        (uint256 c0, uint256 c1) = hook.accountedClaims();
        assertEq(poolManager.balanceOf(address(hook), currency0.toId()), c0, "claims0 != books");
        assertEq(poolManager.balanceOf(address(hook), currency1.toId()), c1, "claims1 != books");
    }

    // ------------------------------------------------------------------
    // Benchmark guard check, shared by the fuzz and corner tests
    // ------------------------------------------------------------------

    struct GuardSnap {
        bool zeroForOne;
        uint256 held;
        uint256 thin0;
        uint256 thin1;
        uint256 g0;
        uint256 g1;
    }

    /// @dev Before a swap this contract pays for: what the guard check needs.
    function _guardBefore(bool zeroForOne) internal view returns (GuardSnap memory s) {
        s.zeroForOne = zeroForOne;
        s.held = (zeroForOne ? token0 : token1).balanceOf(address(this));
        (, s.thin0, s.thin1) = hook.thinFees();
        (s.g0, s.g1) = poolManager.getFeeGrowthGlobals(poolId);
    }

    /// @dev After it: the benchmark counted the pool's fee growth, or what the same fee (0.3% of what this contract
    ///      paid in) would cause in a pool as deep as the whole vault, whichever is less.
    function _assertGuarded(GuardSnap memory s) internal view {
        uint256 paid = s.held - (s.zeroForOne ? token0 : token1).balanceOf(address(this));
        uint256 fee = (paid * FEE + 1e6 - 1) / 1e6;
        (uint256 depth, uint256 after0, uint256 after1) = hook.thinFees();
        (uint256 h0, uint256 h1) = poolManager.getFeeGrowthGlobals(poolId);
        uint256 grown = s.zeroForOne ? h0 - s.g0 : h1 - s.g1;
        uint256 leftOut = s.zeroForOne ? after0 - s.thin0 : after1 - s.thin1;
        uint256 cap = FullMath.mulDivRoundingUp(fee, 1 << 128, depth);
        assertGt(depth, 0);
        assertGt(grown, 0, "the swap paid a fee");
        assertEq(grown - leftOut, grown < cap ? grown : cap, "the benchmark counts min(growth, cap)");
        assertEq(s.zeroForOne ? after1 - s.thin1 : after0 - s.thin0, 0, "the other token's growth is untouched");
    }
}
