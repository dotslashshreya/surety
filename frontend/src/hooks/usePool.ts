import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { usePublicClient } from "wagmi";

import { chain, isLocal, type Deployment } from "../chain/config";
import { createHistory, type History } from "../chain/events";
import { readPool, type Snapshot } from "../chain/reader";

export interface PoolData {
  snapshot: Snapshot;
  history: History;
}

/** The pool, re-read every few seconds, and the chain's clock. */
export function usePool(d: Deployment) {
  const client = usePublicClient({ chainId: chain.id })!;
  const history = useRef<ReturnType<typeof createHistory> | null>(null);
  const query = useQuery({
    queryKey: ["pool", d.hook],
    queryFn: async (): Promise<PoolData> => {
      const snapshot = await readPool(client, d);
      history.current ??= createHistory(client, d, snapshot.poolId);
      const h = await history.current.sync();
      return { snapshot, history: { events: [...h.events], ticks: [...h.ticks] } };
    },
    refetchInterval: isLocal ? 1500 : 4000,
    structuralSharing: false,
    retry: 1,
  });
  return { ...query, now: useChainClock(query.data?.snapshot) };
}

/**
 * Chain time in seconds: the latest block's time plus the real time since that block was first seen. An idle local
 * chain keeps ticking this way, and the demo's time jumps show up as soon as they are mined.
 */
function useChainClock(snapshot: Snapshot | undefined): number {
  const seen = useRef({ block: -1n, time: 0, at: 0 });
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);
  if (snapshot && snapshot.blockNumber !== seen.current.block) {
    seen.current = { block: snapshot.blockNumber, time: snapshot.blockTime, at: Date.now() };
  }
  if (seen.current.block < 0n) return Date.now() / 1000;
  return seen.current.time + (Date.now() - seen.current.at) / 1000;
}
