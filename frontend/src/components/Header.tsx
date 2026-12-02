import { isLocal } from "../chain/config";
import { clock, countdown, usd, usdCents } from "../model/format";
import type { PoolView } from "../model/view";
import { PriceTrace } from "./PriceTrace";

export function Header({ view, now }: { view: PoolView; now: number }) {
  return (
    <header className="masthead">
      <div className="brand">
        <h1>The vault</h1>
        <p className="pitch">
          Curators run its liquidity with their own bonds on the line. Live from{" "}
          {isLocal ? "a local Anvil chain" : "Unichain Sepolia"}, with test tokens that have no value.
        </p>
      </div>
      <dl className="readouts">
        <div className="price-readout">
          <dt>mETH price</dt>
          <dd>
            {usd(view.price)}
            <PriceTrace view={view} />
          </dd>
        </div>
        <div>
          <dt>Epoch {view.reallocPending ? view.epochId - 1 : view.epochId}</dt>
          <dd>
            {view.ended || view.reallocPending ? (
              <>Ended, waiting to be settled</>
            ) : (
              <>
                Ends {clock(view.epochEnd)} <span className="muted">in {countdown(view.epochEnd - now)}</span>
              </>
            )}
          </dd>
        </div>
        <div>
          <dt>Share price</dt>
          <dd>{usdCents(view.sharePriceUsd)}</dd>
        </div>
        <div>
          <dt>In the vault</dt>
          <dd>{usd(view.vaultUsd)}</dd>
        </div>
      </dl>
    </header>
  );
}
