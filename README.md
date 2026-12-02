# Surety

**The first LP manager who pays you back when they lose.**

**Live:** [surety-protocol.vercel.app](https://surety-protocol.vercel.app) · [the testnet vault](https://surety-protocol.vercel.app/app)

Surety is a Uniswap v4 hook (UHI11) in which curators manage the hook's liquidity. Each curator posts a bond, and when it underperforms a passive benchmark that bond repays depositors.

- The hook owns all of one pool's liquidity. Each curator manages a separate slice through a guardrailed `setRange`, and can only move liquidity, never swap.
- Every epoch, each slice is scored against a **full-range LP of the same starting value**. The benchmark is computed onchain from the pool's own fee growth, and both sides are marked at the hook's epoch-long TWAP.
- **A thin pool can't inflate the benchmark.** No swap adds more to the benchmark's fees than it would if the pool were at least as deep as the whole vault spread across all prices, so no benchmark is credited more than its capital share of a fee. The pool refuses donations.
- **Enforcement runs inside the first swap after an epoch ends.** That covers scoring, slashing and performance fees, and it is bookkeeping only. Reallocation moves liquidity, so it runs from `settle()`, which anyone can call for a reward paid out of slashed bonds. There is no keeper.
- Settlement never swaps. Liquidity is only added when spot is close to the short TWAP.
- **Drawdown breaker: freeze, never slash.** Mid-epoch, a slice that falls more than 5% below its benchmark (both marked at the 5-minute TWAP, never spot) is pulled out of the pool and parked. The slash still happens at settlement, at the epoch-long TWAP. The frozen curator's benchmark stops earning fees at the freeze, so a wrongful freeze, even one triggered on purpose by a rival, costs it only the fees it missed. A frozen curator gets no capital until it picks a new range. The check is cheap in a quiet market: at most once every 12 s, and the full valuation runs only when spot has moved 20 ticks (about 0.2%) from the TWAP the last full check used, or 5 minutes have passed. After a shock spot stays far from the old TWAP, so full checks keep running until the TWAP catches up: the gate never delays a freeze.
- **Full-range anchor.** 10% of depositor capital always sits in the hook's own full-range position, which is literally the benchmark. It is never frozen, so the pool is never empty and moving the price always costs real money. Without it, a pool whose curators are all frozen (or all narrow) could be pushed to any price for free, and `settle()` would redeploy depositors' money at that price.

## Verify in 30 seconds

Surety is live on Unichain Sepolia. In epoch 4, a 15% drop in the mETH price froze the reckless curator mid-epoch, and when the epoch was scored both curators were slashed from their bonds. With [Foundry](https://book.getfoundry.sh/) installed, this prints the two slashes, decoded:

```bash
cast logs --rpc-url https://sepolia.unichain.org \
  --address 0x2B0a19C35009a68D7fC47F4F9640775A89516AE0 \
  --from-block 69294124 --to-block 69294124 \
  "CuratorSlashed(uint64 indexed epochId, address indexed curator, uint256 amount)"
```

Amounts are in mUSDC (18 decimals, $1 each): the careful curator (`0xA03f…72fe`) lost 3,402.78 and the reckless one (`0x7D79…1F54`) 76,195.16, about 28% of its bond. The command names the exact block because the public RPC refuses log queries spanning more than 1,000 blocks.

The same events in a block explorer:

- [The breaker freezes reckless](https://sepolia.uniscan.xyz/tx/0x20910687f6ca2e3304f8467ef57ae2229dd6409bbbab94168f80062bb74ea49b) (inside an ordinary swap, once the 5-minute TWAP had caught up with the drop)
- [Epoch 4 is scored and both curators are slashed](https://sepolia.uniscan.xyz/tx/0x61d4501bf40d342842ee2262e1d671ace42d15f789cf0921905e555f58b1ea95) (inside the first swap after the epoch ended)
- [`settle()` reallocates and pays its caller 500 mUSDC](https://sepolia.uniscan.xyz/tx/0x39943154b2f17a6e5aa3805b683e698a716f9548a0bf5aa0a85977bf22f09f54) out of the slashed bonds

| Contract (Unichain Sepolia, chain 1301) | Address |
|---|---|
| SuretyHook | [`0x2B0a19C35009a68D7fC47F4F9640775A89516AE0`](https://sepolia.uniscan.xyz/address/0x2B0a19C35009a68D7fC47F4F9640775A89516AE0) |
| SuretyMath (linked library) | `0x191f6666F7249e00F184066D197B177aea9451E4` |
| Vault shares | `0xb907E7e672109F81D783Df47B35d0a7Da6224048` |
| Faucet (1 mETH + 3,000 mUSDC a day) | `0xAa910C4559F93a38dDFC576fcC1c98B07f267eFB` |
| mETH (token0) / mUSDC (token1) | `0x0C2eb2d2CBa2a357E0874B37ed56b428A44C65A1` / `0xA8E8859B9D36B343DFFaBeD9b469449D7fc23258` |
| Uniswap v4 PoolManager | `0x00B036B58a818B1BC34d502D3fE730Db729e62AC` |

All addresses are also in [`deployments/1301.json`](deployments/1301.json).

## Try it yourself: judge runbook

Deposit into the testnet vault with a fresh wallet, settle an epoch and see your shares: about 10 minutes, plus up to 15 for the epoch to end.

1. **Open the vault:** https://surety-protocol.vercel.app/app. The pool shows within a few seconds. Its event history fills in over the next minutes, from the oldest and the newest blocks at once, because the public RPC answers log queries for at most 1,000 blocks each and limits how often. To run the same dashboard locally instead (Node 22.18 or later): `cd frontend && npm install && VITE_CHAIN_ID=1301 npm run dev`, then open http://localhost:5173/app.
2. **Connect a browser wallet** such as MetaMask, then click **Switch to Unichain Sepolia** (chain 1301).
3. **Get a little test ETH for gas.** The [Superchain Faucet](https://console.optimism.io/faucet) gives 0.01 ETH a day on Unichain Sepolia: sign in with an email and link GitHub. A deposit and a claim cost well under 0.001 ETH.
4. **Click Get test tokens:** 1 mETH and 3,000 mUSDC from the faucet contract, once every 24 hours.
5. **Deposit** any amount of either token or both. The dashboard asks you to approve each token, then queues the deposit; the panel says when it joins.
6. **Settle the epoch.** Epochs last 15 minutes. Once one has ended, a **Settle epoch** button appears: anyone can press it, and it pays you a reward out of slashed bonds when there is one. Your deposit is priced at the 5-minute TWAP and turned into shares.
7. **Claim your shares.** The panel shows what they are worth in dollars. **Withdraw all** works the same way: it queues, the next settlement pays it out in kind, and you claim the tokens.

While you wait, the curator cards show each curator's distance from its benchmark and its bond. The event log shows the recorded epoch-4 freeze and slashes from "Verify in 30 seconds", with every settlement since.

## Status

| Milestone | State |
|---|---|
| M1 Vault core: hook-owned liquidity, queued deposit/withdraw | done |
| M2 Curators: bonds, guardrailed `setRange`, exit with bond lock | done |
| M3 TWAP + scoring: accumulator, fee-growth benchmark | done |
| M4 Enforcement + settlement: slash, perf fee, in-swap trigger, reallocation, reward | done |
| M5 Drawdown breaker (freeze, never slash), full-range anchor | done |
| M6 Deposit pricing fix, invariant suite, attack and fuzz tests, gas table, static analysis | done |
| M7 Testnet deploy, curator scripts, frontend, video | testnet live with a recorded freeze and slash; video to come |

## Layout

```
src/SuretyHook.sol          hook + vault + curators + settlement
src/SuretyShares.sol        vault share token (only the hook mints/burns)
src/libraries/TwapLib.sol   tick accumulator + small observation ring
src/libraries/ScoreLib.sol  valuation and the full-range benchmark
src/libraries/SuretyMath.sol  linked library: tick maths, position valuation, benchmark and its guard
                            (keeps SuretyHook under the 24 KB deploy limit)
test/                       see "Tests" below
snapshots/surety-gas.json   gas figures behind the table below
src/demo/                   test tokens (mETH, mUSDC) and their capped faucet
script/                     DeploySurety, RegisterCurator, local.sh, demo.ts (the one-command demo)
bots/                       curator, market and keeper bots (TypeScript + viem); see "Bots" below
frontend/                   the dashboard (Vite + React + wagmi), live from the chain; see "Dashboard"
audit/README.md             Slither results: what was fixed, and why the rest isn't a problem
```

## Benchmark

```
B = V0·√(P1/P0) + L_b·(Δg0·P1 + Δg1) / 2^128,   L_b = V0 / (2·√P0)
```

Δg0 and Δg1 are the changes in `feeGrowthGlobal` over the epoch, less whatever the guard below leaves out. A full-range position's boundary ticks are never crossed, so its fee growth inside equals the change in the global figure. *We measure skill, not market direction.*

**The guard.** Fee growth is counted per unit of liquidity in range. When every curator's range is out of the price, only the anchor (10% of the vault) is in range, so one fee raises growth sharply, and a benchmark priced per unit of growth would be credited several times that fee. So after each swap the hook caps the swap's growth at `fee × 2^128 / L_v`, where `L_v` is the vault's liquidity if all of it were spread full range (set at each settlement), and leaves the rest out. In a deep pool nothing is left out and nothing is written.

Both marks are epoch-long averages, so a sudden price move is charged over two epochs: part in the epoch where it happens, and the rest in the next, even if the price is flat by then.

Rounding always favours depositors: curator value rounds down and the benchmark rounds up. Deposits get shares rounded down, and withdrawals are paid in kind, rounded down.

Queued deposits are priced at the 5-minute TWAP when `settle()` processes them, not at the epoch-long mark. After a late trend the mark overvalues one token, and a one-sided deposit of it would otherwise dilute everyone else.

## Tests

157 contract tests, all passing (`forge test`), with 98% branch, 98% line and 100% function coverage of the hook, share token and libraries. The lines reported as missed are inline assembly, which coverage can't instrument, or calls it misattributes when compiling with `--ir-minimum`; each of them runs in the tests.

| Suite | What it shows |
|---|---|
| `ScoreLib.t.sol` | Benchmark maths against a hand calculation, and fuzzed against a real full-range position at any two prices from e^-10 to e^10 |
| `TwapLib.t.sol` | TWAP rounding, interpolation, the 128-slot ring wrapping around, windows longer than the history; fuzzed: any mean lies between the lowest and highest tick held |
| `SuretyMath.t.sol` | Liquidity sizing fuzzed against Uniswap's `LiquidityAmounts` at any price, range and amounts: the same answer wherever Uniswap's works, never a revert, never more tokens than offered; the price a hair above a range edge |
| `SuretyVault.t.sol` | Vault core, queues, curators, guardrails, capital cap, exit and bond lock |
| `SuretySettlement.t.sol` | TWAP, in-swap enforcement, slashing, performance fees, reallocation, settle reward |
| `SuretyBreaker.t.sol` | Shock alone doesn't freeze (TWAP lag); exact 5% threshold; 12 s throttle; price-movement gate; freeze, then slash, then re-arm; a freeze that lands before `settle()` stays parked; anchor keeps the pool liquid with every curator frozen |
| `SuretyAttacks.t.sol` | Ways to game the benchmark and the vault, each stopped or unprofitable (see below) |
| `SuretyFuzz.t.sol` | Deposit then withdraw never returns more than went in, at price 1 and after a move; any range move is value-neutral; any (tickLower, tickUpper) succeeds or reverts exactly as the guardrails say; every slash is exactly min(shortfall, bond); for any swap, exact-output swaps and partial fills included, the benchmark counts at most the vault-deep cap; `settle()` neither creates nor destroys value; other depositors coming and going never lower your shares' value; a performance fee is worth exactly 20% of the gain; after any random price path a deposit is priced at the 5-minute TWAP; depositors sharing a batch get shares in proportion; the hook's position valuation equals what a real pool pays out, for any range, size and price |
| `SuretyAccess.t.sol` | Failure paths: only the deployer can create the hook's pool, and only one; only the hook can mint, burn or move shares; only the PoolManager can call the hook's callbacks and `unlockCallback`; no liquidity from outside; zero amounts, missing approvals and balances; claiming twice pays once; donations are refused |
| `SuretyFlows.t.sol` | `topUpBond`, exact-output swaps, the last depositor leaving, a freed curator slot reused |
| `SuretyEvents.t.sol` | All 13 events the frontend reads, with their indexed fields and exact data where it's known |
| `SuretyBoundaries.t.sol` | The TWAP ring wrapping inside the hook, one second before epoch end, guardrail limits (centre distance, usable ticks, exact minimum width), the rebalance counter reset, the settle-reward cap, a one-token reserve; a loss exactly equal to the bond, an excess of -1 to +5 wei, the price exactly on a range edge |
| `SuretyCorners.t.sol` | Uniswap's protocol fee switched on; a five-epoch idle gap, scored as if on time; prices near both ends of the tick range; the price a hair inside a range edge; a fee bigger than the vault (reachable only with a fee setting above 100%); an anchor that 1 wei can't fund; the share price before any deposit; a curator frozen on its way out |
| `SuretyInvariant.t.sol` | 11 invariants over 7,680 random actions per run (deposits, withdrawals, claims, swaps, time, range moves, settlements, curator registrations, top-ups, exits, bond claims, and donation attempts, which must all be refused). Any unexpected revert fails the run. After every run, everyone leaves: each holder withdraws every share and gets its share of the vault, and each curator gets its bond back |
| `SuretyGas.t.sol` | The gas table below |
| `Faucet.t.sol` | The test-token faucet's daily cap, that only it can mint, and that mUSDC always sorts as the pool's token1 (so bonds are in dollars), whoever deploys it |
| `SuretyDashboard.t.sol` | Pins the storage slots (curators, epoch fee growth, benchmark guard) and library selectors the dashboard reads |

**Attacks and their tests.** The attacker ends no better off, except in the thin-pool row, where the tests show that the extra slash is less than what the attacker spends to cause it (see Known limitations).

| Attack | Defence | Test |
|---|---|---|
| Wash-trade through your own range | You pay every swap fee and get back at most 20% of the excess; depositors keep the rest | `test_washTrading_curatorEndsPoorer` |
| Push the price at the epoch boundary | Scores use the epoch-long TWAP: a 12 s push moves the score by under 0.5% | `test_boundaryPush_barelyMovesScore_attackerPoorer` |
| Push the price to trip a rival's breaker | The breaker only freezes, and a frozen curator's benchmark stops earning fees at the freeze | `test_griefing_freezeDoesNotCostRivalTheFees_attackerLoses` |
| Deposit only the token a stale price overvalues | Deposits are priced at the 5-minute TWAP at settlement | `test_depositTiming_oneSidedDepositAfterTrendDoesNotPay` |
| Sandwich the reallocation | `settle()` refuses to add liquidity while spot is more than about 5% from the 5-minute TWAP | `test_sandwichReallocation_blockedBySpotGuard` |
| Shrink the share supply to one share, then donate, so the next deposit rounds to zero shares | The pool refuses donations, and 1e6 dead shares are minted with the first deposit | `test_inflation_donationCannotStealDeposit` |
| Trade while every curator is out of range, to inflate their benchmarks and slashes | Each swap counts at most as if the pool were as deep as the whole vault | `test_washTradingInThinPool_addsLessThanItCosts`, `test_washTradingAcrossARangeEdge_addsLessThanItCosts` |
| Empty the pool, then set a fake price for free | The full-range anchor is never frozen, so moving the price always costs real money | `test_allCuratorsFrozen_poolStillHasLiquidity` |
| Create a pool with the hook before the deployer does, between the hook's deployment and its pool's creation, to take the hook | Only the address named at deployment can create the pool, and the hook binds to one pool only | `test_onlyTheDeployerCanCreateThePool`, `test_secondPool_rejected` |

**Heavy run** (`FOUNDRY_PROFILE=ci forge test`, about 7 minutes including the compile, all passing): the 11 invariants checked over 128,000 random calls (512 runs × depth 250), with everyone leaving at the end of each of the 512 runs, and fuzz tests at 10,000 runs (three that replay whole epochs are held at 48 or 64).

**Invariants:**
1. ERC-6909 claims equal the books.
2. The ERC20 balance equals queued deposits plus unclaimed withdrawals.
3. A bond never exceeds what its curator posted less what it took back.
4. The breaker never changes a bond.
5. Settlement happens at most once per epoch.
6. Capital stays within k × bond after reallocation.
7. The epoch clock stays consistent.
8. A frozen slice is out of the pool, and a curator without a slice holds none of the depositors' capital.
9. `settle()` never creates or destroys value: valued at spot, which it can't move, the vault after it is the vault before, plus deposits, minus withdrawals, plus the depositors' part of any slash, to within a few wei.
10. The share price never falls from rounding: checked on every `settle()` that only reallocates, at spot when it pays withdrawals and at the 5-minute TWAP when it takes deposits.
11. A curator's own actions (register, top up, move its range, exit, claim its bond) change nothing outside its own slot, and leave the vault's value unchanged to within rounding.

And after every run, from whatever state it left: everyone can leave, and gets what they are owed.

## Attacks we found and closed

Each was found by testing or review, and each has a test that failed without its fix.

- **Share inflation by donation.** The pool accepted donations, and the vault is its only LP. With the supply shrunk to one share, a donation made the next deposit of 200 tokens mint **zero** shares. Fixed with 1e6 dead shares on the first mint; donations are now refused as well.
- **A freeze undone by `settle()`.** The breaker can trip after an epoch ends but before anyone calls `settle()`. The reallocation then put the frozen slice back into the pool, and the next epoch end dropped that capital out of the vault's books. Found by the invariant suite once it registered, exited and claimed curators. A frozen slice now gets no capital and is never redeployed.
- **Benchmarks inflated through a thin pool.** With both curators' ranges just out of the price, wash trading or a donation added **nine times** its cost to their slashes (seven times when the trades crossed in from a range). The slashes go to depositors, so it paid anyone holding over about 6% of the vault. With the guard the same scenarios give 0.90 and 0.70.
- **A settlement blocked by a price a hair inside a range.** The hook sized liquidity with Uniswap's `LiquidityAmounts`, which works out the liquidity each token could fund and reverts if either figure overflows 128 bits, even though only the smaller one is used. With the price one unit of sqrt price above a curator's lower edge, the token1 figure overflows, so anyone could make `settle()` revert with one price-limited swap just before it. The same happened with ordinary deposits at prices near the ends of the tick range. No funds were at risk, but reallocation and the queued deposits and withdrawals had to wait. Liquidity sizing now saturates instead of reverting and otherwise gives Uniswap's answer. Found by the corner tests.

## Gas

Each figure is the gas of one call, measured cold as in a real transaction. The baseline is the same swap through an identical pool with no hook. The tests run on a harness that adds read-only test helpers to the hook; its longer function table adds well under 100 gas per call compared with the deployed hook. The benchmark guard accounts for about 11,000 gas of each swap.

| Path | Gas | How often |
|---|---|---|
| Swap, no hook (baseline) | 121,167 | — |
| **Swap, breaker check skipped** | **161,771** | almost every swap |
| Swap at the 12 s check, quiet market (gate skips the valuation) | 188,098 | at most once every 12 s |
| Swap that runs the full breaker check | 304,632 | after a move of 0.2% or more, or every 5 minutes |
| Swap that ends an epoch (scoring, slashing, fees) | 587,608 | once per epoch |
| Swap that trips the breaker | 451,736 | rare |
| `settle()` with reallocation | 604,216 | once per epoch, paid from slashed bonds |

## Run it locally

The whole demo in one command, with [Foundry](https://book.getfoundry.sh/), Python 3 and Node 22.18 or later installed (on Windows, Foundry inside WSL):

```bash
node script/demo.ts
```

It starts a local Anvil chain, deploys and seeds Surety on it with `script/local.sh`, starts the dashboard and opens it at http://localhost:5173/app. The first run compiles the contracts and installs the dashboard's packages, which takes a few minutes; later runs take under a minute. Then, in the dashboard's Demo controls, click **Price shock (−15%)**: the breaker freezes the reckless curator. Click **End epoch**: both curators are slashed, the reckless one far more, and capital moves to the careful one. **Reset** goes back to the start. Ctrl+C (or `q`) in the terminal stops everything the command started.

The same steps by hand:

```bash
anvil                # in one terminal: a local chain
script/local.sh      # in another: deploy, register two curators, run the first settlement
```

`script/local.sh` deploys Uniswap v4, the mETH/mUSDC test tokens and their faucet, and the hook at a mined address (its last 14 bits encode its permissions; the `SuretyMath` library is deployed and linked first). It then opens the pool at about 3,000 mUSDC per mETH, seeds about $200,000, registers a careful (wide range) and a reckless (narrow range) curator, fast-forwards past epoch 1 and settles. Addresses are written to `deployments/31337.json`. It uses Anvil's default test accounts, which exist only on a local chain. Then start the bots or the dashboard (both below).

The faucet gives 1 mETH and 3,000 mUSDC per address per day, and only the faucet can mint, so the cap can't be bypassed from a block explorer.

## Bots

`bots/` holds the demo's actors, in TypeScript on viem. Each curator bot moves only its own slice, under its own key.

| Bot | What it does |
|---|---|
| `careful` | Wide range (±3,000 ticks), re-centred when the 5-minute TWAP drifts past 40% of the half-width; re-arms after a freeze |
| `reckless` | Narrowest range allowed (±300 ticks), never rebalanced mid-epoch: deliberately bad and predictable. Sets a new range once after each settlement |
| `market` | Random swaps for volume. It leans back towards its starting price, and adopts a big move made by someone else rather than trading it away |
| `keeper` | Calls `settle()` when an epoch is due |
| `shock` | One scripted price move (default -15%) |

With the local chain from above, and Node 22.18 or newer:

```bash
cd bots && npm install
npm run careful      # each in its own terminal: careful, reckless, keeper, market
npm run shock -- --pct -15
```

A local chain's clock only advances when a block is mined, so keep `market` running alongside `keeper`. `npm run scenario` (on a fresh `anvil` after `script/local.sh`) plays the whole story with assertions: shock, freeze, slash, re-arm. `npm test` runs the unit tests.

On other chains the bots read the Foundry keystores `surety-deployer`, `surety-careful`, `surety-reckless` and `surety-keeper` and ask for each password; keys are decrypted in memory only. Set `RPC_URL`, and `SURETY_KEYSTORE_DIR` if the keystores aren't in `~/.foundry/keystores`. ABIs come from the Foundry build (`npm run generate`), and CI fails if they're out of date.

## Agents as curators

A curator is an address that posts a bond and calls `setRange`. The hook doesn't care whether a person, a script or an AI agent holds the key: the careful and reckless bots above are curators of exactly this kind, and an agent would plug in the same way, with `registerCurator(bond)` and then `setRange(tickLower, tickUpper)` whenever it decides to move its slice.

That is what makes it safe to hand an agent liquidity it doesn't own. However badly it reasons, or if it hallucinates outright:

- **It can only move its own slice.** A curator can't swap, withdraw depositors' capital or touch another curator's slice. All it can do is choose a range, and the hook does the moving.
- **Its ranges are guardrailed.** At least 600 ticks wide, centred within 1,000 ticks of the 5-minute TWAP, at most 3 changes per epoch, and liquidity is added only while spot is near the TWAP.
- **Its capital is capped at 10× its bond.** Whatever it manages is backed by money it posted itself.
- **The breaker cuts it off mid-epoch.** Fall 5% behind the full-range benchmark and its liquidity leaves the pool until the epoch ends.
- **Depositors are repaid from its bond.** Underperformance is slashed from the bond at settlement, and a quarter of the worst performer's capital moves to the best.
- **It can't run off.** On exit, its bond stays locked until a full epoch after its slice is returned.

An agent that does well earns 20% of the value it adds over the benchmark, paid in vault shares. Surety doesn't need to trust the agent's reasoning; it measures the result and makes the agent pay for losses.

## Dashboard

`frontend/` shows the pool live from the chain: for each curator, how far it is behind its benchmark (breaker at 5%, bond used up at 10%) with its bond beside it, a price line with spot and the 5-minute average the breaker reads, a plain-language event log, and the depositor flow.

- **The breaker's own maths.** The gauge is not a JavaScript re-implementation. The page calls the deployed `SuretyMath` library, the code the breaker runs, with each slice's fields, and the fee growth the guard leaves out, read from the hook's storage. `test/SuretyDashboard.t.sol` pins those slots and the library's selectors, and `npm run test:live` checks on a local chain that the page's values match `curatorState` to the wei.
- **Depositor flow:** connect (RainbowKit), switch network, get test ETH and test tokens, deposit, see when the deposit joins, settle the epoch yourself (it pays you the reward when there is one), claim, withdraw.
- **Demo controls** (local chain only): a -15% price shock held while the 5-minute average catches up, end the epoch, a quiet epoch, and reset. They use Anvil's own accounts; the page holds no keys.

```bash
anvil                # terminal 1
script/local.sh      # terminal 2
cd frontend && npm install && npm run dev   # terminal 3: open http://localhost:5173/app, "Use a local test account"
```

Production builds read Unichain Sepolia. Set `VITE_CHAIN_ID` or `VITE_RPC_URL` to change that, and `VITE_WALLETCONNECT_PROJECT_ID` to offer WalletConnect beside browser wallets. `npm test` runs the unit tests (storage decoding, what the screen shows, the depositor steps); CI runs them, the type-check and the production build on every push. On Windows machines where Application Control blocks unsigned native binaries, Rollup's WebAssembly build is used instead (see `overrides` in `frontend/package.json`).

## Build and test

```bash
forge build --sizes   # SuretyHook must stay under 24,576 bytes
forge test
```

Compiling with `via_ir` takes a few minutes. Tests use `vm.getBlockTimestamp()` rather than `block.timestamp`, because via_ir caches the latter across `vm.warp`.

## Static analysis

Slither 0.11.6 on `src/`: 70 findings on the current code, all explained in [audit/README.md](audit/README.md); four found on the first run were fixed. None is exploitable; the two marked High are a known false positive on modulo arithmetic.

## Known limitations

- Losses beyond a curator's bond are not covered. The `k × bond` capital cap keeps the bond meaningful relative to the slice, and the breaker trips at 5%, half the bond's 10% coverage, so only a sudden gap move gets past both.
- `settle()` still adds liquidity anywhere inside a band of about 5% around the 5-minute TWAP, so a sandwich within that band is bounded but not impossible. Moving the price that far against the pool's liquidity, anchor included, costs the attacker fees and price impact.
- The benchmark guard caps what a swap adds at the curators' share of capital, not at zero. Someone holding more than about half the vault could still gain, by at most about 0.9 for each unit of fees spent, by paying fees while every curator is out of range. Those are fees a passive full-range position would really have earned.

Future work: multi-pool support, yield-bearing bonds, governance over parameters. Surety decides who manages the liquidity and makes them accountable, whatever strategy they run, so a curator could just as well run a perp-hedged strategy inside its slice.
