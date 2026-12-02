// Checks the dashboard's reading against the contract on a running local chain. Skipped in normal test runs:
// start anvil, run script/local.sh, then `npm run test:live`.
import { createPublicClient, http } from "viem";
import { describe, expect, it } from "vitest";

import { suretyHookAbi } from "../../../bots/src/generated.ts";
import type { Deployment } from "./config";
import { createHistory } from "./events";
import { mathLibrary } from "./library";
import { readPool } from "./reader";
import { behindOf, buildView } from "../model/view";

const files = import.meta.glob<Deployment>("../../../deployments/31337.json", { eager: true, import: "default" });
const d = Object.values(files)[0];

describe.runIf(import.meta.env.MODE === "live")("against a local chain", () => {
  const client = createPublicClient({ transport: http("http://127.0.0.1:8545", { batch: true }) });

  it("values each slice exactly as the hook does", async () => {
    const s = await readPool(client, d);
    expect(s.curators.length).toBeGreaterThan(0);
    const math = mathLibrary(client, d.suretyMath, s.blockNumber);
    for (const c of s.curators.filter((c) => c.active)) {
      // curatorState reports capital at the epoch mark: the same storage and library call must give the same wei.
      const [bond, capital, lastExcess, frozen] = await client.readContract({
        address: d.hook,
        abi: suretyHookAbi,
        functionName: "curatorState",
        args: [c.owner],
        blockNumber: s.blockNumber,
      });
      const mine =
        c.liquidity > 0n
          ? await math.livePositionValue({
              poolManager: d.poolManager,
              poolId: s.poolId,
              owner: d.hook,
              tickLower: c.tickLower,
              tickUpper: c.tickUpper,
              salt: c.slot,
              extra0: c.idle0,
              extra1: c.idle1,
              sqrtP: s.markSqrtPrice,
            })
          : await math.looseValue(s.markSqrtPrice, c.idle0, c.idle1);
      expect(mine).toBe(capital);
      expect(c.bond).toBe(bond);
      expect(c.lastExcess).toBe(lastExcess);
      expect(c.frozen).toBe(frozen);
    }
  });

  it("builds a view from the snapshot and the event history", async () => {
    const s = await readPool(client, d);
    const store = createHistory(client, d);
    await store.sync(s.poolId);
    const history = await store.loaded();
    expect(history.complete).toBe(true);
    expect(history.ticks.length).toBeGreaterThan(0);
    const view = buildView(s, history, d, s.blockTime);
    expect(view.price).toBeGreaterThan(1000);
    expect(view.vaultUsd).toBeGreaterThan(100_000);
    for (const c of view.curators) expect(c.bondStart).toBeGreaterThan(0);
    console.log(
      s.curators.map((c) => ({ owner: c.owner.slice(0, 6), behind: behindOf(c), frozen: c.frozen })),
      view.feed.slice(0, 5).map((f) => f.text),
    );
  });
});
