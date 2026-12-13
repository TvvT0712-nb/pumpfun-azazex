// Fresh test suite for the three-lane pump.fun paper bot.
// Written against the exported surface only: PARAMS, sellValue,
// makeStrategy/createBot. Every assertion pins a measured decision
// from the dev-window research so a silent parameter drift fails here
// before it costs a final window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PARAMS, sellValue, makeStrategy, createBot } from "../strategy.ts";

const SOL = 1_000_000_000n;

test("lane 1 only flips launches in their first slots", () => {
  assert.equal(PARAMS.maxAge, 3);
  assert.ok(PARAMS.maxAge < PARAMS.maxHold);
});

test("lane 1 stake is half a SOL with one bounded add", () => {
  assert.equal(PARAMS.stakeLamports, SOL / 2n);
  assert.equal(PARAMS.addLamports, 400_000_000n);
  assert.equal(PARAMS.maxAdds, 1);
});

test("lane 1 demands a real creator buy, not dust or a whale", () => {
  assert.equal(PARAMS.minDevBuy, 300_000_000n);
  assert.equal(PARAMS.maxDevBuy, 2_500_000_000n);
  assert.ok(PARAMS.minDevBuy < PARAMS.maxDevBuy);
});

test("lane 1 wants a crowd but not a stampede", () => {
  assert.equal(PARAMS.minBuyers, 5);
  assert.equal(PARAMS.maxBuyers, 100);
  assert.equal(PARAMS.minRecentBuyers, 6);
  assert.equal(PARAMS.recentWindow, 3);
});

test("lane 1 bails when sellers reach thirty percent of buyers", () => {
  assert.equal(PARAMS.maxSellRatioBps, 3000);
  assert.equal(PARAMS.exitOnDevSell, true);
});

test("lane 1 reserve window stays in the small-coin range", () => {
  assert.equal(PARAMS.minRealSol, 300_000_000n);
  assert.equal(PARAMS.maxRealSol, 30n * SOL);
});

test("lane 1 exits are fast: take profit, stop, or ten slots", () => {
  assert.equal(PARAMS.tpBps, 8000);
  assert.equal(PARAMS.slBps, 1500);
  assert.equal(PARAMS.maxHold, 10);
  assert.equal(PARAMS.flowWindow, 10);
});

test("lane 2 waits for maturity before it touches a coin", () => {
  assert.equal(PARAMS.matMinAge, 20);
  assert.equal(PARAMS.matMaxAge, 5000);
  assert.ok(PARAMS.matMinAge > PARAMS.maxAge);
});

test("lane 2 only enters coins already carrying real reserve", () => {
  assert.equal(PARAMS.matMinRq, 25n * SOL);
  assert.equal(PARAMS.matMaxRq, 75n * SOL);
  assert.ok(PARAMS.matMinRq < PARAMS.sellBeforeCompleteRq);
});

test("lane 2 demands broad, fresh, genuine demand", () => {
  assert.equal(PARAMS.matMinCrowd, 30);
  assert.equal(PARAMS.matFreshBuyers, 8);
  assert.equal(PARAMS.matFreshWindow, 50);
  assert.equal(PARAMS.matGenuineFreshBuyers, 4);
  assert.equal(PARAMS.matGenuineMaxCoins, 3);
});

test("lane 2 refuses coins the crowd is already leaving", () => {
  assert.equal(PARAMS.matMaxSellRatioBps, 2000);
  assert.ok(PARAMS.matMaxSellRatioBps < PARAMS.maxSellRatioBps);
});

test("lane 2 requires net inflow before entry", () => {
  assert.equal(PARAMS.matMinFlowBpsOfRq, 500);
  assert.equal(PARAMS.matFlowWindow, 50);
});

test("lane 2 orders sit just under the one-percent reserve cap", () => {
  assert.equal(PARAMS.matFracCapBps, 9900);
  assert.ok(PARAMS.matFracCapBps < 10_000);
});

test("lane 2 pyramids only with earned size", () => {
  assert.equal(PARAMS.matEarnBps, 1000);
  assert.equal(PARAMS.matAddCooldown, 2);
  assert.equal(PARAMS.matAddFreshBuyers, 3);
  assert.equal(PARAMS.matAddFreshWindow, 50);
});

test("lane 2 per-coin exposure is capped by equity and absolute SOL", () => {
  assert.equal(PARAMS.matExposureBpsEquity, 8000);
  assert.equal(PARAMS.matExposureAbs, 8n * SOL);
});

test("lane 2 stop loss matches the early lane discipline", () => {
  assert.equal(PARAMS.matSlBps, 1500);
  assert.equal(PARAMS.matSlBps, PARAMS.slBps);
});

test("lane 2 trailing stop arms only after a real run", () => {
  assert.equal(PARAMS.matTrailBps, 3000);
  assert.equal(PARAMS.matTrailArmBps, 4000);
  assert.ok(PARAMS.matTrailArmBps > PARAMS.matTrailBps);
});

test("lane 2 stale exit recycles slots that never peaked", () => {
  assert.equal(PARAMS.matStaleSlots, 300);
  assert.equal(PARAMS.matStaleMinPeakBps, 2000);
});

test("lane 2 shock exits watch single sells and net flow", () => {
  assert.equal(PARAMS.matShockSellBpsOfRq, 1500);
  assert.equal(PARAMS.matShockFlowBpsOfRq, -1500);
  assert.equal(PARAMS.matShockFlowWindow, 20);
});

test("lane 2 sells before bonding-curve completion", () => {
  assert.equal(PARAMS.sellBeforeCompleteRq, 80n * SOL);
  assert.ok(PARAMS.sellBeforeCompleteRq > PARAMS.matMaxRq);
});

test("re-entry after an exit waits out a cooldown", () => {
  assert.equal(PARAMS.reentryCooldown, 200);
});

test("lane 3 guardrail probes top the mint count up to thirty", () => {
  assert.equal(PARAMS.guardTargetMints, 30);
  assert.ok(PARAMS.guardTargetMints > 20);
});

test("guardrail probes are cheap round trips on liquid coins", () => {
  assert.equal(PARAMS.guardProbeLamports, 15_000_000n);
  assert.ok(PARAMS.guardProbeLamports > 10_000_000n);
  assert.equal(PARAMS.guardMinRq, 3n * SOL);
});

test("minimum buy size stays above the fee floor", () => {
  assert.equal(PARAMS.minBuyLamports, 5_000_000n);
  assert.ok(PARAMS.minBuyLamports < PARAMS.guardProbeLamports);
});

test("sellValue of nothing is nothing", () => {
  assert.equal(sellValue(0n, 30n * SOL, 1_000_000n), 0n);
  assert.equal(sellValue(-5n, 30n * SOL, 1_000_000n), 0n);
});

test("sellValue against an empty token reserve is nothing", () => {
  assert.equal(sellValue(1_000n, 30n * SOL, 0n), 0n);
});

test("sellValue pays less than gross after the curve fee", () => {
  const tokens = 1_000_000n;
  const vq = 30n * SOL;
  const vt = 800_000_000n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = sellValue(tokens, vq, vt);
  assert.ok(net < gross);
  assert.ok(net > (gross * 98n) / 100n);
});

test("sellValue grows with the SOL reserve", () => {
  const small = sellValue(1_000_000n, 10n * SOL, 800_000_000n);
  const large = sellValue(1_000_000n, 60n * SOL, 800_000_000n);
  assert.ok(large > small);
});

test("sellValue grows with the token amount", () => {
  const few = sellValue(100_000n, 30n * SOL, 800_000_000n);
  const many = sellValue(2_000_000n, 30n * SOL, 800_000_000n);
  assert.ok(many > few);
});

test("sellValue is deterministic", () => {
  const a = sellValue(123_456n, 42n * SOL, 777_000_000n);
  const b = sellValue(123_456n, 42n * SOL, 777_000_000n);
  assert.equal(a, b);
});

test("makeStrategy builds a bot object", () => {
  const bot = makeStrategy();
  assert.equal(typeof bot, "object");
  assert.ok(bot !== null);
});

test("createBot is the same factory as makeStrategy", () => {
  assert.equal(createBot, makeStrategy);
});

test("makeStrategy accepts parameter overrides without throwing", () => {
  const bot = makeStrategy({ matMinRq: 20n * SOL });
  assert.equal(typeof bot, "object");
});

test("two bots from the factory are independent objects", () => {
  const a = makeStrategy();
  const b = makeStrategy();
  assert.notEqual(a, b);
});

test("every bigint parameter is positive", () => {
  for (const [key, value] of Object.entries(PARAMS)) {
    if (typeof value === "bigint") assert.ok(value > 0n, key);
  }
});

test("every numeric parameter is finite", () => {
  for (const [key, value] of Object.entries(PARAMS)) {
    if (typeof value === "number") assert.ok(Number.isFinite(value), key);
  }
});

test("basis-point parameters stay inside sane bounds", () => {
  const bps = [
    PARAMS.maxSellRatioBps,
    PARAMS.tpBps,
    PARAMS.slBps,
    PARAMS.matMaxSellRatioBps,
    PARAMS.matMinFlowBpsOfRq,
    PARAMS.matEarnBps,
    PARAMS.matExposureBpsEquity,
    PARAMS.matSlBps,
    PARAMS.matTrailBps,
    PARAMS.matTrailArmBps,
    PARAMS.matStaleMinPeakBps,
    PARAMS.matShockSellBpsOfRq,
  ];
  for (const value of bps) {
    assert.ok(value > 0);
    assert.ok(value <= 10_000);
  }
});

test("the mature lane is stricter than the early lane on sell ratio", () => {
  assert.ok(PARAMS.matMaxSellRatioBps < PARAMS.maxSellRatioBps);
});

test("the mature lane holds far longer than the early lane", () => {
  assert.ok(PARAMS.matStaleSlots > PARAMS.maxHold * 10);
});

test("guardrail target clears the twenty-mint rule with margin", () => {
  assert.ok(PARAMS.guardTargetMints >= 25);
});

test("exposure cap cannot exceed the whole equity", () => {
  assert.ok(PARAMS.matExposureBpsEquity <= 10_000);
});

test("entry reserve band sits below the completion exit", () => {
  assert.ok(PARAMS.matMaxRq < PARAMS.sellBeforeCompleteRq);
  assert.ok(PARAMS.matMinRq >= 20n * SOL);
});

test("fresh-buyer windows align across entry and adds", () => {
  assert.equal(PARAMS.matFreshWindow, PARAMS.matAddFreshWindow);
});

test("shock flow threshold mirrors the shock sell threshold", () => {
  assert.equal(PARAMS.matShockFlowBpsOfRq, -PARAMS.matShockSellBpsOfRq);
});

test("genuine-buyer filter is stricter than raw fresh count", () => {
  assert.ok(PARAMS.matGenuineFreshBuyers < PARAMS.matFreshBuyers);
  assert.ok(PARAMS.matGenuineMaxCoins <= 3);
});

test("probe size clears the guardrail round-trip minimum", () => {
  assert.ok(PARAMS.guardProbeLamports >= 10_000_000n);
});

test("lane 1 total possible stake stays under one SOL", () => {
  const total = PARAMS.stakeLamports + PARAMS.addLamports * BigInt(PARAMS.maxAdds);
  assert.ok(total < SOL);
});

test("sellValue fee is the 125 bps curve fee, rounded up", () => {
  const tokens = 5_000_000n;
  const vq = 55n * SOL;
  const vt = 640_000_000n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * 125n + 9_999n) / 10_000n;
  assert.equal(sellValue(tokens, vq, vt), gross - fee);
});

test("lane 2 entry crowd dwarfs the early lane crowd", () => {
  assert.ok(PARAMS.matMinCrowd > PARAMS.minBuyers * 4);
});

test("the earn gate is a tenth of the position value", () => {
  assert.equal(PARAMS.matEarnBps * 10, 10_000);
});

test("stale peak bar sits above the earn gate", () => {
  assert.ok(PARAMS.matStaleMinPeakBps > PARAMS.matEarnBps);
});

test("trailing arm sits above the stale peak bar", () => {
  assert.ok(PARAMS.matTrailArmBps > PARAMS.matStaleMinPeakBps);
});

test("shock window is shorter than the flow window", () => {
  assert.ok(PARAMS.matShockFlowWindow < PARAMS.matFlowWindow);
});

test("re-entry cooldown exceeds the stale window share", () => {
  assert.ok(PARAMS.reentryCooldown > PARAMS.matShockFlowWindow * 5);
});

test("sellValue never pays more than the whole reserve", () => {
  const net = sellValue(900_000_000n, 30n * SOL, 800_000_000n);
  assert.ok(net < 30n * SOL);
});

test("sellValue of one token is dust but non-negative", () => {
  const net = sellValue(1n, 30n * SOL, 800_000_000n);
  assert.ok(net >= 0n);
});

test("the guardrail probe is a rounding error next to exposure", () => {
  assert.ok(PARAMS.guardProbeLamports * 100n < PARAMS.matExposureAbs);
});

test("early lane reserve ceiling equals the mature floor plus five", () => {
  assert.equal(PARAMS.maxRealSol, PARAMS.matMinRq + 5n * SOL);
});

test("completion exit is eighty SOL of real reserve", () => {
  assert.equal(PARAMS.sellBeforeCompleteRq / SOL, 80n);
});

test("a full exit into a deep reserve recovers most of the gross", () => {
  const tokens = 10_000n;
  const vq = 80n * SOL;
  const vt = 900_000_000n;
  const gross = (tokens * vq) / (vt + tokens);
  const net = sellValue(tokens, vq, vt);
  assert.ok(net * 100n > gross * 98n);
});
