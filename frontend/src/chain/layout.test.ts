import { numberToHex } from "viem";
import { describe, expect, it } from "vitest";

import { curatorSlots, decodeCurator } from "./layout";
import { LIVE_SELECTOR } from "./library";

const OWNER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const word = (x: bigint) => numberToHex(BigInt.asUintN(256, x), { size: 32 });

/** Pack fields the way Solidity does: from the low end of the word. test/SuretyDashboard.t.sol checks the real thing. */
function pack(...fields: [bigint, number][]): bigint {
  let out = 0n;
  let offset = 0;
  for (const [value, bits] of fields) {
    out |= BigInt.asUintN(bits, value) << BigInt(offset);
    offset += bits;
  }
  return out;
}

describe("curator storage", () => {
  it("is nine slots per curator, starting at slot 138", () => {
    expect(curatorSlots(0)[0]).toBe(138n);
    expect(curatorSlots(1)).toEqual([147n, 148n, 149n, 150n, 151n, 152n, 153n, 154n, 155n]);
    expect(curatorSlots(2)[8]).toBe(164n);
  });

  it("decodes the packed fields, including negative ticks and a negative excess", () => {
    const words = [
      pack([BigInt(OWNER), 160], [1n, 8], [0n, 8], [1n, 8], [0n, 8], [-83_400n, 24], [-77_400n, 24], [2n, 8]),
      pack([7n, 64], [5n, 64], [123_456_789n, 128]),
      111n,
      222n,
      333n,
      444n,
      -555n,
      666n,
      777n,
    ].map(word);
    expect(decodeCurator(words)).toEqual({
      owner: OWNER,
      active: true,
      exiting: false,
      frozen: true,
      needsRearm: false,
      tickLower: -83_400,
      tickUpper: -77_400,
      liquidity: 123_456_789n,
      bond: 111n,
      idle0: 222n,
      idle1: 333n,
      v0: 444n,
      lastExcess: -555n,
      fg0Freeze: 666n,
      fg1Freeze: 777n,
    });
  });

  it("decodes an empty slot as no curator, and refuses the wrong number of words", () => {
    const empty = decodeCurator(Array.from({ length: 9 }, () => word(0n)));
    expect(BigInt(empty.owner)).toBe(0n);
    expect(() => decodeCurator([word(0n)])).toThrow("nine");
  });
});

describe("the library call", () => {
  it("uses the selector the compiled SuretyMath has for livePositionValue", () => {
    expect(LIVE_SELECTOR).toBe("0x574ac779"); // `forge inspect SuretyMath methodIdentifiers`
  });
});
