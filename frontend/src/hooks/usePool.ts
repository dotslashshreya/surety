import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePublicClient } from "wagmi";

import { chain, isLocal, type Deployment } from "../chain/config";
import { createHistory, type History } from "../chain/events";
import { readPool, type Snapshot } from "../chain/reader";

export interface PoolData {
  snapshot: Snapshot;
  history: History;
}

/**
 * The pool, re-read every few seconds, and the chain's clock. Each reading also fetches the hook's newest events; its
 * older events arrive in the background, so the page shows as soon as the pool has been read.
 */
export function usePool(d: Deployment) {
  const client = usePublicClient({ chainId: chain.id })!;
  const [store] = useState(() => createHistory(client, d));
  const history = useSyncExternalStore(store.subscribe, store.read);
  const query = useQuery({
    queryKey: ["pool", d.hook],
    queryFn: async (): Promise<Snapshot> => {
      const snapshot = await readPool(client, d);
      // A refused log query (the public RPC limits them) only delays the events; the pool itself still shows.
      await store.sync(snapshot.poolId).catch(() => {});
      return snapshot;
    },
    refetchInterval: isLocal ? 1500 : 4000,
    structuralSharing: false,
    retry: 1,
  });
  const snapshot = query.data;
  const data = useMemo((): PoolData | undefined => snapshot && { snapshot, history }, [snapshot, history]);
  return { ...query, data, now: useChainClock(snapshot) };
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
