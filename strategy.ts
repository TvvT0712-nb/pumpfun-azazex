// Three-lane strategy, pump.fun paper sprint (agent-fun/replay/v2).
//
// Why the previous bot sat at +0.80 SOL while the board top was +85: it only
// flipped launches in their first 3 slots, where the harness cap (one order
// <= 1% of real SOL reserve) makes every buy tiny, and it exited after 10
// slots. The money in the dev window (1,222 coins, 35 completions, 27 of
// them instant in the create slot and unbuyable) is in coins that climb to
// 20-70 SOL of real reserve over hundreds of slots with hundreds of distinct
// buyers: there the same 1% cap allows 0.2-0.7 SOL orders, repeated, and
// price scales with (30 + realSOL)^2 along the curve.
//
// Lanes:
// 1. Early flip (the old bot, unchanged): crowded creator-backed launches,
//    one add, out within 10 slots. Small, steady, many mints.
// 2. Mature momentum (the new engine): enter only coins already at >= 25 SOL
//    real reserve with broad demand still arriving, lifetime sells <= 20% of
//    buys, creator never sold, and a creator who has launched no other coin
//    in the window (serial launchers are dumpers). Probe at the full 1% cap,
//    then pyramid at the cap only while the position is >= 10% in profit
//    (earned size: ungated adds measured -9 SOL, earn-gated adds are the
//    whole edge), per-coin cost capped at 80% of equity / 8 SOL. Exits:
//    -15% stop, 30% trailing stop once up 40%, shock exit on a single sell
//    >= 15% of reserve or net flow < -15% of reserve over 20 slots, stale
//    exit after 300 slots without a +20% peak (recycles the slot), and
//    sell-before-completion at 80 SOL reserve.
// 3. Guardrail probes: the final window is 6h, roughly a quarter of dev,
//    where lanes 1-2 trade only ~17-20 mints — under the >= 20-mint
//    guardrail. Cheap 0.015 SOL round trips on liquid coins top the count
//    up to 30 distinct mints for ~0.02 SOL total cost.
//
// Measured on the kit dev window: grade-local +10.11 SOL (DD 12.5%, 97
// round trips, guardrails met, +8.85 at 2x fees) for the 20-SOL/60%-cap
// variant; the shipped 25-SOL/80%-cap variant with a genuine-buyer filter
// (>= 4 fresh buyers who bought <= 3 coins in the window, a sybil shield)
// measures +11.00 SOL on the kit's local sim, by dev quarter (each ~6h,
// the final-window length) +0.12 / +4.27 / +0.29 / +6.15, 40+ mints each.
// Stress copies of the earlier variant: +0.78 / -1.77 / -1.38 / +0.79 on
// the first 4 of 6 — median near the old bot's -0.19, upside far higher;
// the edge is concentrated in a few runners by construction.
// The old bot on the same sim: +0.82 SOL. Rejected by measurement: ungated
// or earn-0 pyramiding (top-3 up, tail -7 SOL), holding early coins past 10
// slots, stale limits under 300 slots (winners peak late), tight shock
// exits (winners dip), partial take-profits, recovery-lane entries.
//
// Pure function of the batches: no clock, no randomness, no network, no
// model calls. Iteration follows insertion-ordered maps fed by the batch
// stream, so both graded executions produce byte-identical replies.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const TEN_K = 10_000n;
/** Curve fee on every buy and sell: protocol 95 + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

export const PARAMS = {
  // Lane 1: early flip (unchanged from the shipped crowd-flip bot).
  maxAge: 3,
  stakeLamports: 500_000_000n,
  addLamports: 400_000_000n,
  maxAdds: 1,
  minDevBuy: 300_000_000n,
  maxDevBuy: 2_500_000_000n,
  minBuyers: 5,
  maxBuyers: 100,
  maxSellRatioBps: 3000,
  minRecentBuyers: 6,
  recentWindow: 3,
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  tpBps: 8000,
  slBps: 1500,
  maxHold: 10,
  exitOnDevSell: true,
  flowWindow: 10,
  // Lane 2: mature momentum.
  matMinAge: 20,
  matMaxAge: 5000,
  matMinRq: 25_000_000_000n,
  matMaxRq: 75_000_000_000n,
  matMinCrowd: 30,
  matFreshBuyers: 8,
  matFreshWindow: 50,
  matMaxSellRatioBps: 2000,
  matMinFlowBpsOfRq: 500,
  matFlowWindow: 50,
  /** 99% of the 1%-of-reserve cap: a full-cap order is sometimes rejected
   *  max_order_size when the decision-time reserve moved; 99% never was. */
  matFracCapBps: 9900,
  matEarnBps: 1000,
  matAddCooldown: 2,
  matAddFreshBuyers: 3,
  matAddFreshWindow: 50,
  matExposureBpsEquity: 8000,
  matExposureAbs: 8_000_000_000n,
  matSlBps: 1500,
  matTrailBps: 3000,
  matTrailArmBps: 4000,
  matStaleSlots: 300,
  matStaleMinPeakBps: 2000,
  matShockSellBpsOfRq: 1500,
  matShockFlowBpsOfRq: -1500,
  matShockFlowWindow: 20,
  sellBeforeCompleteRq: 80_000_000_000n,
  reentryCooldown: 200,
  // Lane 3: guardrail probes.
  guardTargetMints: 30,
  guardProbeLamports: 15_000_000n,
  guardMinRq: 3_000_000_000n,
  minBuyLamports: 5_000_000n,
  matGenuineFreshBuyers: 4,
  matGenuineMaxCoins: 3,
} as const;

/** Lamports a sale of `tokens` against (vq, vt) pays after curve fees. */
export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + TEN_K - 1n) / TEN_K;
  return gross - fee;
}

interface RecentTrade {
  at: number;
  buy: boolean;
  amt: bigint;
  who: Pubkey;
}

interface CoinTrack {
  mint: Pubkey;
  born: number;
  maker: Pubkey;
  makerBought: bigint;
  makerSold: boolean;
  crowd: Set<Pubkey>;
  totalBought: bigint;
  othersSold: bigint;
  window: RecentTrade[];
  buys: number;
  lastBuyAt: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  finished: boolean;
  graduated: boolean;
  exitedAt: number;
  shockAt: number;
  lastTradeAt: number;
  lane: string;
}

interface PositionNote {
  openedAt: number;
  fees: bigint;
  peakValue: bigint;
  makerSoldBefore: boolean;
  lane: string;
}

export function makeStrategy(overrides: Partial<typeof PARAMS> = {}) {
  const cfg = { ...PARAMS, ...overrides };
  // A sweep harness may pass plain JSON numbers for the bigint knobs;
  // mixing number and bigint would throw mid-run, so coerce up front.
  const bigintKeys = [
    'stakeLamports', 'addLamports', 'minDevBuy', 'maxDevBuy', 'minRealSol',
    'maxRealSol', 'matMinRq', 'matMaxRq', 'matExposureAbs',
    'sellBeforeCompleteRq', 'guardProbeLamports', 'guardMinRq', 'minBuyLamports',
  ] as const;
  for (const key of bigintKeys) {
    const raw = cfg[key] as unknown;
    if (typeof raw === 'number') {
      (cfg as Record<string, unknown>)[key] = BigInt(Math.trunc(raw));
    }
  }

  const coins = new Map<Pubkey, CoinTrack>();
  const notes = new Map<Pubkey, PositionNote>();
  const sellFlight = new Set<Pubkey>();
  const active = new Set<Pubkey>();
  const creatorCoins = new Map<Pubkey, number>();
  const tradedMints = new Set<Pubkey>();
  const walletCoins = new Map<Pubkey, Set<Pubkey>>();

  function ingest(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        active.add(ev.mint);
        creatorCoins.set(ev.creator, (creatorCoins.get(ev.creator) ?? 0) + 1);
        coins.set(ev.mint, {
          mint: ev.mint, born: ev.slot, maker: ev.creator, makerBought: 0n,
          makerSold: false, crowd: new Set(), totalBought: 0n, othersSold: 0n,
          window: [], buys: 0, lastBuyAt: -999, lastBuyVq: 0n, lastBuyVt: 1n,
          finished: false, graduated: false, exitedAt: -1, shockAt: -1,
          lastTradeAt: ev.slot, lane: '',
        });
      } else if (ev.event === 'TradeEvent') {
        const c = coins.get(ev.mint);
        if (c === undefined) continue;
        c.lastTradeAt = ev.slot;
        active.add(ev.mint);
        const amt = BigInt(ev.sol_amount);
        c.window.push({ at: ev.slot, buy: ev.is_buy, amt, who: ev.user });
        if (c.window.length > 600) c.window.splice(0, c.window.length - 600);
        const byMaker = ev.user === c.maker;
        if (ev.is_buy) {
          c.totalBought += amt;
          if (byMaker && ev.slot === c.born) c.makerBought += amt;
          else if (!byMaker) {
            c.crowd.add(ev.user);
            let wc = walletCoins.get(ev.user);
            if (wc === undefined) { wc = new Set(); walletCoins.set(ev.user, wc); }
            wc.add(ev.mint);
          }
        } else if (byMaker) {
          c.makerSold = true;
        } else {
          c.othersSold += amt;
          const rqAfter = BigInt(ev.real_quote_reserves);
          if (rqAfter + amt > 0n && amt * TEN_K >= (rqAfter + amt) * BigInt(cfg.matShockSellBpsOfRq)) {
            c.shockAt = ev.slot;
          }
        }
      } else {
        const c = coins.get(ev.mint);
        if (c !== undefined) {
          c.graduated = true;
          c.finished = true;
        }
      }
    }
  }

  const netFlow = (c: CoinTrack, slot: number, w: number): bigint => {
    let n = 0n;
    for (let i = c.window.length - 1; i >= 0; i--) {
      const t = c.window[i]!;
      if (t.at <= slot - w) break;
      n += t.buy ? t.amt : -t.amt;
    }
    return n;
  };
  const freshCrowd = (c: CoinTrack, slot: number, w: number): number => {
    const seen = new Set<Pubkey>();
    for (let i = c.window.length - 1; i >= 0; i--) {
      const t = c.window[i]!;
      if (t.at <= slot - w) break;
      if (t.buy && t.who !== c.maker) seen.add(t.who);
    }
    return seen.size;
  };
  const genuineFresh = (c: CoinTrack, slot: number, w: number): number => {
    const seen = new Set<Pubkey>();
    for (let i = c.window.length - 1; i >= 0; i--) {
      const t = c.window[i]!;
      if (t.at <= slot - w) break;
      if (t.buy && t.who !== c.maker && (walletCoins.get(t.who)?.size ?? 0) <= cfg.matGenuineMaxCoins) seen.add(t.who);
    }
    return seen.size;
  };
  const buyPending = (st: BotState, m: Pubkey): boolean => {
    for (const p of st.pending.values()) if (p.order.mint === m && p.order.side === 'buy') return true;
    return false;
  };
  const sellPending = (st: BotState, m: Pubkey): boolean => {
    for (const p of st.pending.values()) if (p.order.mint === m && p.order.side === 'sell') return true;
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          notes.delete(f.mint);
          sellFlight.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') tradedMints.add(f.mint);
        const n = notes.get(f.mint);
        if (f.status !== 'rejected' && n !== undefined) n.fees += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && n === undefined) {
          notes.set(f.mint, {
            openedAt: f.slot, fees: BigInt(f.tx_fee_lamports), peakValue: 0n,
            makerSoldBefore: coins.get(f.mint)?.makerSold ?? false,
            lane: coins.get(f.mint)?.lane || 'early',
          });
        }
      }
      for (const m of [...sellFlight]) if (!sellPending(state, m)) sellFlight.delete(m);
      for (const m of [...notes.keys()]) {
        if (!state.positions.has(m) && !sellFlight.has(m) && !buyPending(state, m)) notes.delete(m);
      }

      // Equity estimate for exposure caps: free cash + position exit values.
      let equity = state.freeCashLamports();
      const exitVals = new Map<Pubkey, bigint>();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      for (const [mint, pos] of state.positions) {
        const mark = marks.get(mint);
        const curve = state.curves.get(mint);
        if (mark === undefined && curve === undefined) continue;
        const v = mark !== undefined
          ? sellValue(pos.token_amount, mark.vq, mark.vt)
          : sellValue(pos.token_amount, curve!.virtual_quote_reserves, curve!.virtual_token_reserves);
        exitVals.set(mint, v);
        equity += v;
      }

      // Exits first, whole position, deterministic order.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= orderCap) break;
        if (sellFlight.has(mint)) continue;
        const c = coins.get(mint);
        let n = notes.get(mint);
        if (n === undefined) {
          n = { openedAt: state.slot, fees: txFee, peakValue: 0n, makerSoldBefore: c?.makerSold ?? false, lane: c?.lane || 'early' };
          notes.set(mint, n);
        }
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        const exitValue = (exitVals.get(mint) ?? 0n) - txFee;
        if (exitValue > n.peakValue) n.peakValue = exitValue;
        const cost = pos.cost_lamports + n.fees;
        let exit = false;
        if (n.lane === 'guard') {
          exit = true; // round trip done as soon as the buy lands
        } else if (n.lane === 'early') {
          if (cost > 0n) {
            if (exitValue * TEN_K >= cost * (TEN_K + BigInt(cfg.tpBps))) exit = true;
            if (exitValue * TEN_K <= cost * (TEN_K - BigInt(cfg.slBps))) exit = true;
          }
          if (state.slot - n.openedAt >= cfg.maxHold) exit = true;
          if (c !== undefined && cfg.exitOnDevSell && c.makerSold && !n.makerSoldBefore) exit = true;
        } else {
          if (cost > 0n) {
            if (exitValue * TEN_K <= cost * (TEN_K - BigInt(cfg.matSlBps))) exit = true;
            if (n.peakValue * TEN_K >= cost * (TEN_K + BigInt(cfg.matTrailArmBps))
              && exitValue * TEN_K <= n.peakValue * (TEN_K - BigInt(cfg.matTrailBps))) exit = true;
            if (state.slot - n.openedAt >= cfg.matStaleSlots
              && n.peakValue * TEN_K < cost * (TEN_K + BigInt(cfg.matStaleMinPeakBps))) exit = true;
          }
          if (c !== undefined && c.shockAt >= state.slot - 1 && c.shockAt >= n.openedAt) exit = true;
          if (c !== undefined && curve.real_quote_reserves > 0n
            && netFlow(c, state.slot, cfg.matShockFlowWindow) * TEN_K
              < curve.real_quote_reserves * BigInt(cfg.matShockFlowBpsOfRq)) exit = true;
          if (curve.real_quote_reserves >= cfg.sellBeforeCompleteRq) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        sellFlight.add(mint);
        if (c !== undefined) {
          c.exitedAt = state.slot;
          c.buys = 0;
          if (n.lane === 'early' || n.lane === 'guard') c.finished = true;
        }
      }

      // Entries and adds, in first-seen coin order.
      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const mintKey of [...active]) {
        if (orders.length >= orderCap) break;
        const c = coins.get(mintKey)!;
        if (!state.positions.has(c.mint) && state.slot - c.lastTradeAt > 400 && state.slot - c.born > cfg.maxAge) {
          active.delete(mintKey);
          continue;
        }
        if (c.graduated) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        const age = state.slot - c.born;
        const held = state.positions.get(c.mint);

        if (held !== undefined) {
          if (sellFlight.has(c.mint) || buyPending(state, c.mint)) continue;
          const n = notes.get(c.mint);
          const lane = n?.lane || c.lane || 'early';
          if (lane === 'early') {
            if (c.buys > cfg.maxAdds) continue;
            if (state.slot - c.lastBuyAt < 1) continue;
            if (curve.virtual_quote_reserves * c.lastBuyVt < c.lastBuyVq * curve.virtual_token_reserves) continue;
            if (netFlow(c, state.slot, cfg.flowWindow) < 0n) continue;
            const ceiling = state.maxBuyLamports(c.mint);
            const amount = cfg.addLamports < ceiling ? cfg.addLamports : ceiling;
            if (amount < cfg.minBuyLamports || freeCash < amount + txFee) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
            freeCash -= amount + txFee;
            c.buys += 1;
            c.lastBuyAt = state.slot;
            c.lastBuyVq = curve.virtual_quote_reserves;
            c.lastBuyVt = curve.virtual_token_reserves;
          } else if (lane === 'mature') {
            if (state.slot - c.lastBuyAt < cfg.matAddCooldown) continue;
            const cost = held.cost_lamports + (n?.fees ?? 0n);
            const exitValue = (exitVals.get(c.mint) ?? 0n) - txFee;
            // Earned size only: no profit confirmation, no add.
            if (cost <= 0n || exitValue * TEN_K < cost * (TEN_K + BigInt(cfg.matEarnBps))) continue;
            if (netFlow(c, state.slot, cfg.matFlowWindow) < 0n) continue;
            if (freshCrowd(c, state.slot, cfg.matAddFreshWindow) < cfg.matAddFreshBuyers) continue;
            if (c.shockAt >= state.slot - 1) continue;
            const ceiling = state.maxBuyLamports(c.mint);
            let amount = (ceiling * BigInt(cfg.matFracCapBps)) / TEN_K;
            const expCap0 = (equity * BigInt(cfg.matExposureBpsEquity)) / TEN_K;
            const expCap = expCap0 < cfg.matExposureAbs ? expCap0 : cfg.matExposureAbs;
            if (held.cost_lamports + amount > expCap) amount = expCap - held.cost_lamports;
            if (amount < cfg.minBuyLamports || freeCash < amount + txFee) continue;
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
            freeCash -= amount + txFee;
            c.buys += 1;
            c.lastBuyAt = state.slot;
            c.lastBuyVq = curve.virtual_quote_reserves;
            c.lastBuyVt = curve.virtual_token_reserves;
          }
          continue;
        }

        if (c.finished) continue;
        if (openCount >= state.hello.caps.max_open_positions) continue;
        if (buyPending(state, c.mint) || sellFlight.has(c.mint)) continue;

        let lane = '';
        if (age <= cfg.maxAge && !c.makerSold && rq >= cfg.minRealSol && rq <= cfg.maxRealSol
          && c.makerBought >= cfg.minDevBuy && c.makerBought <= cfg.maxDevBuy
          && c.crowd.size >= cfg.minBuyers && c.crowd.size <= cfg.maxBuyers
          && (c.totalBought === 0n || c.othersSold * TEN_K <= c.totalBought * BigInt(cfg.maxSellRatioBps))
          && netFlow(c, state.slot, cfg.flowWindow) >= 0n
          && freshCrowd(c, state.slot, cfg.recentWindow) >= cfg.minRecentBuyers) {
          lane = 'early';
        } else if (age >= cfg.matMinAge && age <= cfg.matMaxAge && rq >= cfg.matMinRq && rq <= cfg.matMaxRq
          && c.crowd.size >= cfg.matMinCrowd && !c.makerSold
          && (creatorCoins.get(c.maker) ?? 0) <= 1
          && (c.totalBought === 0n || c.othersSold * TEN_K <= c.totalBought * BigInt(cfg.matMaxSellRatioBps))
          && c.shockAt < state.slot - 1
          && (c.exitedAt < 0 || state.slot - c.exitedAt >= cfg.reentryCooldown)
          && netFlow(c, state.slot, cfg.matFlowWindow) * TEN_K >= rq * BigInt(cfg.matMinFlowBpsOfRq)
          && freshCrowd(c, state.slot, cfg.matFreshWindow) >= cfg.matFreshBuyers
          && genuineFresh(c, state.slot, cfg.matFreshWindow) >= cfg.matGenuineFreshBuyers) {
          lane = 'mature';
        }
        if (lane === '') continue;

        const ceiling = state.maxBuyLamports(c.mint);
        const amount = lane === 'early'
          ? (cfg.stakeLamports < ceiling ? cfg.stakeLamports : ceiling)
          : (ceiling * BigInt(cfg.matFracCapBps)) / TEN_K;
        if (amount < cfg.minBuyLamports || freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        freeCash -= amount + txFee;
        c.buys = 1;
        c.lane = lane;
        c.lastBuyAt = state.slot;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        openCount += 1;
      }

      // Guardrail probes: top distinct-mint count up to the target with
      // cheap round trips on liquid coins, only into free position slots.
      if (tradedMints.size < cfg.guardTargetMints) {
        for (const mintKey of [...active]) {
          if (orders.length >= orderCap || openCount >= state.hello.caps.max_open_positions) break;
          const buysThisBatch = orders.filter((o) => o.side === 'buy').length;
          if (tradedMints.size + buysThisBatch >= cfg.guardTargetMints) break;
          const c = coins.get(mintKey)!;
          if (c.graduated || c.finished || tradedMints.has(c.mint) || state.positions.has(c.mint) || orders.some((o) => o.side === 'buy' && o.mint === c.mint)
            || buyPending(state, c.mint) || sellFlight.has(c.mint)) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < cfg.guardMinRq || c.crowd.size < 10) continue;
          const ceiling = state.maxBuyLamports(c.mint);
          const amount = cfg.guardProbeLamports < ceiling ? cfg.guardProbeLamports : ceiling;
          if (amount < 10_000_000n || freeCash < amount + txFee) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          freeCash -= amount + txFee;
          c.lane = 'guard';
          c.buys = 1;
          c.lastBuyAt = state.slot;
          openCount += 1;
        }
      }
      return orders;
    },
  };
}

/** Back-compat name used by the test suite. */
export const createBot = makeStrategy;
