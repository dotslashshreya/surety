// Pure price and range maths, in the same units the contracts use. Prices are shown as mUSDC per mETH, whichever
// token order the deployment ended up with.

/** mUSDC per mETH at a pool tick. Both tokens have 18 decimals, so no decimal shift is needed. */
export function priceAtTick(tick: number, methIsToken0: boolean): number {
  return Math.pow(1.0001, methIsToken0 ? tick : -tick);
}

export interface Range {
  lower: number;
  upper: number;
}

/** A range of `halfWidth` ticks each side of `tick`, with the centre rounded down to the tick spacing. */
export function centredRange(tick: number, halfWidth: number, spacing: number): Range {
  const centre = Math.floor(tick / spacing) * spacing;
  return { lower: centre - halfWidth, upper: centre + halfWidth };
}

/** Least output to accept: the input at the spot price, less `tolerance` for the fee and price impact. */
export function minAmountOut(amountIn: bigint, buyingMeth: boolean, price: number, tolerance: number): bigint {
  const rate = buyingMeth ? 1 / price : price;
  const keep = BigInt(Math.floor((1 - tolerance) * 1e6));
  const scaledRate = BigInt(Math.floor(rate * 1e12));
  return (amountIn * scaledRate * keep) / 10n ** 18n;
}

/** A dollar amount as token wei: 1 mUSDC is $1, mETH is worth `price` dollars. */
export function usdToWei(usdAmount: number, isMeth: boolean, price: number): bigint {
  const tokens = isMeth ? usdAmount / price : usdAmount;
  return BigInt(Math.round(tokens * 1e6)) * 10n ** 12n;
}

/** A value in token1 wei as dollars. token1 is mUSDC when mETH is token0, otherwise mETH. */
export function token1ToUsd(amount: bigint, methIsToken0: boolean, price: number): number {
  const tokens = Number(amount / 10n ** 12n) / 1e6;
  return methIsToken0 ? tokens : tokens * price;
}

export function usd(value: number): string {
  return `$${Math.round(value).toLocaleString("en-US")}`;
}
