// The whole story on a local chain, driven by the bots: volume, a price shock, a freeze, a slash, a re-arm.
// Start a fresh `anvil`, run script/local.sh, then: npm run scenario [-- --volume 600000]
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { createTestClient, http, type Address } from "viem";

import { loadAccount } from "../src/accounts.ts";
import { curatorBot, keeperStep, marketBot, shock, type StepResult } from "../src/bots.ts";
import { chainTime, connect, hookRead, spotPrice } from "../src/chain.ts";
import { token1ToUsd, usd } from "../src/math.ts";

const { values } = parseArgs({ options: { volume: { type: "string", default: "0" } } });

const ctx = await connect();
assert.equal(ctx.deployment.chainId, 31337, "the scenario moves chain time: local Anvil only");
const anvil = createTestClient({ mode: "anvil", chain: ctx.client.chain, transport: http(ctx.rpcUrl) });
async function warp(seconds: number) {
  await anvil.increaseTime({ seconds });
  await anvil.mine({ blocks: 1 });
}

const deployer = await loadAccount("deployer", 31337);
const keeper = await loadAccount("keeper", 31337);
const careful = curatorBot(ctx, await loadAccount("careful", 31337), "careful");
const reckless = curatorBot(ctx, await loadAccount("reckless", 31337), "reckless");
const market = marketBot(ctx, deployer, { minUsd: 200, maxUsd: 1000 });
const nudge = marketBot(ctx, deployer, { minUsd: 10, maxUsd: 20 });

const { careful: CAREFUL, reckless: RECKLESS, methIsToken0 } = ctx.deployment;
const read = hookRead(ctx);
async function curator(address: Address) {
  const [bond, , excess, frozen] = await ctx.client.readContract({
    ...read,
    functionName: "curatorState",
    args: [address],
  });
  const p = await spotPrice(ctx);
  const sign = excess < 0n ? -1 : 1;
  const excessUsd = sign * token1ToUsd(excess < 0n ? -excess : excess, methIsToken0, p);
  return { bond, bondUsd: token1ToUsd(bond, methIsToken0, p), excessUsd, frozen };
}
const say = (who: string, r: StepResult) => console.log(`  ${who.padEnd(8)}  ${r.message}`);

console.log("1. A quiet start with some volume");
const idle = await keeperStep(ctx, keeper);
say("keeper", idle);
assert.equal(idle.acted, false, "the epoch has only just started");
const first = await reckless();
say("reckless", first);
assert.equal(first.acted, true, "a new epoch began since it registered");
const still = await careful();
say("careful", still);
assert.equal(still.acted, false, "the price has not drifted");
for (let i = 0; i < 6; i++) {
  await warp(30);
  await market();
}
const startPrice = await spotPrice(ctx);

console.log("2. Price shock: mETH falls 15%");
await warp(30);
say("shock", await shock(ctx, deployer, -15));
assert.ok((await spotPrice(ctx)) < startPrice * 0.86);
assert.equal((await curator(RECKLESS)).frozen, false, "the breaker reads the 5-minute average, not spot");
const bonds = { careful: (await curator(CAREFUL)).bond, reckless: (await curator(RECKLESS)).bond };

console.log("3. The price holds and the 5-minute average catches up");
for (let i = 0; i < 8; i++) {
  await warp(60);
  const r = await nudge();
  if (r.message.includes("frozen")) say("market", r);
}
assert.equal((await curator(RECKLESS)).frozen, true, "reckless is frozen");
assert.equal((await curator(CAREFUL)).frozen, false, "careful keeps its position");
assert.equal((await curator(RECKLESS)).bond, bonds.reckless, "a freeze takes nothing from the bond");
say("careful", await careful());
const waiting = await reckless();
say("reckless", waiting);
assert.equal(waiting.acted, false, "a frozen curator cannot move");

const volume = Number(values.volume);
if (volume > 0) {
  console.log(`   ...then ${usd(volume)} of two-way volume at the new price`);
  const busy = marketBot(ctx, deployer, { minUsd: 2000, maxUsd: 2000 });
  for (let i = 0; i < volume / 2000; i++) await busy();
}

console.log("4. The epoch ends");
const [, endsAt] = await ctx.client.readContract({ ...read, functionName: "epochInfo" });
await warp(Number(endsAt) - (await chainTime(ctx)) + 1);
const settled = await keeperStep(ctx, keeper);
say("keeper", settled);
assert.equal(settled.acted, true);

const results = { careful: await curator(CAREFUL), reckless: await curator(RECKLESS) };
assert.ok(results.reckless.bond < bonds.reckless, "reckless is slashed");
for (const [name, c] of Object.entries(results)) {
  const versus = `${c.excessUsd < 0 ? "-" : "+"}${usd(Math.abs(c.excessUsd))}`;
  console.log(`  ${name.padEnd(8)}  ${versus} against its benchmark, bond now ${usd(c.bondUsd)}`);
}

console.log("5. Reckless re-arms with a fresh range");
const rearm = await reckless();
say("reckless", rearm);
assert.equal(rearm.acted, true);
assert.equal((await reckless()).acted, false, "once per epoch");
console.log("\nScenario passed.");
