// Crowd-flip strategy, pump.fun paper sprint (agent-fun/replay/v2).
//
// What the dev window (1,222 coins) taught: price on a bonding curve is a
// deterministic function of net SOL flow (virtual SOL = 30 + real SOL), so
// a coin climbs only while fresh SOL keeps arriving and sinks back toward
// its create price once the crowd stops and the creator starts selling.
// The creator and slot-0 buyers extract from everyone later; the durable
// edge is flipping early: buy in the first few slots, only when a real
// crowd is already forming, sell within ~10 slots into the strength.
// Buying every launch loses (sniper pilot -0.49 SOL); requiring >= 5
// distinct non-creator buyers plus a creator who put >= 0.3 SOL of his
// own in, then pyramiding once while price holds and flow stays
// non-negative, turns the same engine positive (dev +0.80 SOL, 60 round
// trips on 60 mints, drawdown 1.4%, ex-top-3 tail +0.14 SOL, all four
// dev quarters positive). Sizing saturates at the harness's
// 1%-of-real-reserve cap, so stakes above ~0.4-0.5 SOL change nothing.
// Long holds give it all back (maxHold 12 collapses): exits are +80%
// take-profit (a cap on runners in practice; 20-60% all tested worse),
// -15% stop, 10-slot time limit, immediate exit on a creator sell.
//
// Rounds 7-8 reached +0.98 SOL on dev (4 adds, 11-slot hold, no
// creator-sell exit, looser early-sell cap) but stress rejected them:
// on 6 rebuilt copies that config lost on 5 (median -0.85 SOL) and was
// worse than this one on every copy (median -0.19, 3 of 6 negative).
// Bigger, longer exposure only pays when dev winners run unusually long,
// so the knobs below are the stress-best measured, not the dev-best.
//
// Pure function of the batches: no clock, no randomness, no network, no
// model calls. Iteration follows insertion-ordered maps fed by the batch
// stream, so both graded executions produce byte-identical replies.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const TEN_K = 10_000n;
/** Curve fee on every buy and sell: protocol 95 + creator 30 bps. */
const CURVE_FEE_BPS = 125n;

/** Knobs chosen on the dev window; the grid around them is flat
 *  (neighbouring cells within ~0.02 SOL), so nothing rests on one cell. */
export const PARAMS = {
  /** First buy only while the coin is this young (slots since create).
   *  3, not 5: with the still-arriving-crowd filter, age-4/5 entries
   *  are stale leftovers (tail +0.14 -> +0.16, net +0.80 -> +0.82). */
  maxAge: 3,
  /** First-buy target; the 1%-of-real-reserve cap usually binds first. */
  stakeLamports: 500_000_000n,
  /** Size of each add-on buy. */
  addLamports: 400_000_000n,
  /** Add-ons per coin: one. Extra adds raise dev (2/4 adds: +0.86/+0.98)
   *  but degrade every stress copy; the second add alone moved the
   *  stress median from -0.19 to -0.46 SOL. Adds amplify the dumpers
   *  off-window. */
  maxAdds: 1,
  /** Slots an add waits after the previous buy was decided. */
  addDelay: 1,
  /** Add needs price at least this far above the last buy's (bps). */
  addStepBps: 0,
  /** Smallest buy worth the 105,000-lamport tx fee. */
  minBuyLamports: 5_000_000n,
  /** Real SOL reserve window at decision time. */
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  /** Creator's create-slot buys: at least this (skin in the game)... */
  minDevBuy: 300_000_000n,
  /** ...at most this (bought the whole curve = about to dump it). */
  maxDevBuy: 2_500_000_000n,
  /** Distinct non-creator buyers before entry: at least this (a crowd)... */
  minBuyers: 5,
  /** ...at most this (effectively uncapped; bundled launches surface as
   *  a high sell ratio, which the filter below catches). */
  maxBuyers: 100,
  /** Others' sold / bought lamports, bps cap (early dumping = skip).
   *  Relaxing to 5000 admits exactly one dev coin (+0.069 SOL) with no
   *  stress evidence, so the tighter cap ships. */
  maxSellRatioBps: 3000,
  /** Largest single non-creator sell, bps of prior real reserve, cap. */
  maxBigSellBps: 10_000,
  /** Recent-flow window in slots; entry and adds need flow >= the floor. */
  flowWindow: 10,
  minFlowLamports: 0n,
  /** Distinct non-creator buyers in the last recentWindow slots: the
   *  crowd must still be arriving. 6 lifts the ex-top-3 tail from
   *  +0.06 to +0.14 SOL and makes all dev quarters positive; 7+ cliffs
   *  (only slot-0 bursts remain). */
  minRecentBuyers: 6,
  recentWindow: 3,
  /** Exit at this much over cost (bps). */
  tpBps: 8000,
  /** Exit at this much under cost (bps). */
  slBps: 1500,
  /** Exit after this many slots held. An 11th slot helps dev but loses
   *  on stress copies (dump wall ~12 slots after entry on dev, sooner
   *  on rebuilt windows); 12 collapses. */
  maxHold: 10,
  /** Exit the moment the creator sells. Removing it raised dev (+0.03)
   *  but held through creator dumps on stress copies. */
  exitOnDevSell: true,
} as const;

interface RecentTrade {
  atSlot: number;
  buySide: boolean;
  lamports: bigint;
  who: Pubkey;
}

interface CoinTrack {
  mint: Pubkey;
  bornSlot: number;
  maker: Pubkey;
  /** Create-time virtual reserves, the run-up baseline. */
  startVq: bigint;
  startVt: bigint;
  /** Creator's own create-slot buys. */
  makerBought: bigint;
  /** Creator has sold at any point. */
  makerSold: boolean;
  tradeCount: number;
  crowd: Set<Pubkey>;
  totalBought: bigint;
  othersSold: bigint;
  worstSellBps: bigint;
  lastTradeAt: number;
  /** Trades inside the flow window; older ones are dropped. */
  window: RecentTrade[];
  buysPlaced: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuyAt: number;
  /** Never buy again: exited, filtered out for good, or completed. */
  finished: boolean;
  graduated: boolean;
}

interface PositionNote {
  openedAt: number;
  /** Tx fees paid on this position's fills so far. */
  feesPaid: bigint;
  /** Whether the creator had sold before we opened (entry forbids it). */
  makerSoldBeforeOpen: boolean;
}

/** Lamports a sale of `tokens` against (vq, vt) pays after curve fees. */
export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS + TEN_K - 1n) / TEN_K;
  return gross - fee;
}

export function makeStrategy(overrides: Partial<typeof PARAMS> = {}) {
  const cfg = { ...PARAMS, ...overrides };
  // A sweep harness may pass plain JSON numbers for the bigint knobs;
  // mixing number and bigint would throw mid-run, so coerce up front.
  const bigintKeys = [
    'stakeLamports', 'addLamports', 'minBuyLamports', 'minRealSol',
    'maxRealSol', 'minDevBuy', 'maxDevBuy', 'minFlowLamports',
  ] as const;
  for (const key of bigintKeys) {
    const raw = cfg[key] as unknown;
    if (typeof raw === 'number') {
      (cfg as Record<string, unknown>)[key] = BigInt(Math.trunc(raw));
    }
  }

  const tracked = new Map<Pubkey, CoinTrack>();
  const notes = new Map<Pubkey, PositionNote>();
  /** Mints with a sell already in flight; never double-sell them. */
  const sellInFlight = new Set<Pubkey>();

  function ingest(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        tracked.set(ev.mint, {
          mint: ev.mint,
          bornSlot: ev.slot,
          maker: ev.creator,
          startVq: BigInt(ev.virtual_quote_reserves),
          startVt: BigInt(ev.virtual_token_reserves),
          makerBought: 0n,
          makerSold: false,
          tradeCount: 0,
          crowd: new Set(),
          totalBought: 0n,
          othersSold: 0n,
          worstSellBps: 0n,
          lastTradeAt: ev.slot,
          window: [],
          buysPlaced: 0,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuyAt: 0,
          finished: false,
          graduated: false,
        });
      } else if (ev.event === 'TradeEvent') {
        const coin = tracked.get(ev.mint);
        if (coin === undefined) continue;
        const lamports = BigInt(ev.sol_amount);
        coin.tradeCount += 1;
        coin.lastTradeAt = ev.slot;
        coin.window.push({ atSlot: ev.slot, buySide: ev.is_buy, lamports, who: ev.user });
        const byMaker = ev.user === coin.maker;
        if (ev.is_buy) {
          coin.totalBought += lamports;
          if (byMaker && ev.slot === coin.bornSlot) coin.makerBought += lamports;
          else if (!byMaker) coin.crowd.add(ev.user);
        } else if (byMaker) {
          coin.makerSold = true;
        } else {
          coin.othersSold += lamports;
          const reserveBefore = BigInt(ev.real_quote_reserves) + lamports;
          if (reserveBefore > 0n) {
            const share = (lamports * TEN_K) / reserveBefore;
            if (share > coin.worstSellBps) coin.worstSellBps = share;
          }
        }
      } else {
        const coin = tracked.get(ev.mint);
        if (coin !== undefined) {
          coin.graduated = true;
          coin.finished = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold across the flow window. */
  function netFlow(coin: CoinTrack, slot: number): bigint {
    const cutoff = slot - cfg.flowWindow;
    let stale = 0;
    while (stale < coin.window.length && coin.window[stale]!.atSlot <= cutoff) stale++;
    if (stale > 0) coin.window.splice(0, stale);
    let net = 0n;
    for (const trade of coin.window) net += trade.buySide ? trade.lamports : -trade.lamports;
    return net;
  }

  /** Distinct non-creator buyers inside the recent window. */
  function freshCrowd(coin: CoinTrack, slot: number): number {
    const cutoff = slot - cfg.recentWindow;
    const seen = new Set<Pubkey>();
    for (let i = coin.window.length - 1; i >= 0; i--) {
      const trade = coin.window[i]!;
      if (trade.atSlot <= cutoff) break;
      if (trade.buySide && trade.who !== coin.maker) seen.add(trade.who);
    }
    return seen.size;
  }

  function buyPending(state: BotState, mint: Pubkey): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'buy') return true;
    }
    return false;
  }

  function sellPending(state: BotState, mint: Pubkey): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'sell') return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const mark of batch.marks) {
        marks.set(mark.mint, {
          vq: BigInt(mark.virtual_quote_reserves),
          vt: BigInt(mark.virtual_token_reserves),
        });
      }

      // Fold fills in: accumulate tx fees, open a note on a buy fill,
      // clear notes the harness closed itself (client_id starts '_').
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          notes.delete(fill.mint);
          sellInFlight.delete(fill.mint);
          continue;
        }
        const note = notes.get(fill.mint);
        if (fill.status !== 'rejected' && note !== undefined) {
          note.feesPaid += BigInt(fill.tx_fee_lamports);
        }
        if (fill.side === 'buy' && fill.status === 'filled' && note === undefined) {
          notes.set(fill.mint, {
            openedAt: fill.slot,
            feesPaid: BigInt(fill.tx_fee_lamports),
            makerSoldBeforeOpen: tracked.get(fill.mint)?.makerSold ?? false,
          });
        }
      }
      for (const mint of [...sellInFlight]) {
        if (!sellPending(state, mint)) sellInFlight.delete(mint);
      }
      for (const mint of [...notes.keys()]) {
        const gone = !state.positions.has(mint) && !sellInFlight.has(mint) && !buyPending(state, mint);
        if (gone) notes.delete(mint);
      }

      // Exits first: whole-position sells, deterministic order.
      for (const [mint, position] of state.positions) {
        if (orders.length >= orderCap) break;
        if (sellInFlight.has(mint)) continue;
        const coin = tracked.get(mint);
        let note = notes.get(mint);
        if (note === undefined) {
          note = { openedAt: state.slot, feesPaid: txFee, makerSoldBeforeOpen: coin?.makerSold ?? false };
          notes.set(mint, note);
        }
        let mark = marks.get(mint);
        if (mark === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const exitValue = sellValue(position.token_amount, mark.vq, mark.vt) - txFee;
        const costBasis = position.cost_lamports + note.feesPaid;
        let shouldExit = false;
        if (costBasis > 0n) {
          if (exitValue * TEN_K >= costBasis * (TEN_K + BigInt(cfg.tpBps))) shouldExit = true;
          if (exitValue * TEN_K <= costBasis * (TEN_K - BigInt(cfg.slBps))) shouldExit = true;
        }
        if (state.slot - note.openedAt >= cfg.maxHold) shouldExit = true;
        if (coin !== undefined && cfg.exitOnDevSell && coin.makerSold && !note.makerSoldBeforeOpen) {
          shouldExit = true;
        }
        if (!shouldExit) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        sellInFlight.add(mint);
        if (coin !== undefined) coin.finished = true;
      }

      // Entries and adds, in first-seen coin order.
      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const coin of tracked.values()) {
        if (orders.length >= orderCap) break;
        if (coin.finished || coin.graduated) continue;
        const age = state.slot - coin.bornSlot;
        const isAddOn = coin.buysPlaced > 0;
        if (!isAddOn && age > cfg.maxAge) {
          coin.finished = true;
          continue;
        }
        if (age < 0) continue;

        if (isAddOn) {
          // Pyramid into strength only: still holding, price at or above
          // the last buy's, flow non-negative, a slot since that buy.
          if (coin.buysPlaced > cfg.maxAdds) continue;
          if (!state.positions.has(coin.mint)) continue;
          if (sellInFlight.has(coin.mint) || buyPending(state, coin.mint)) continue;
          if (state.slot - coin.lastBuyAt < cfg.addDelay) continue;
          const curve = state.curves.get(coin.mint);
          if (curve === undefined || curve.complete) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          const stepped = vq * coin.lastBuyVt * TEN_K >= coin.lastBuyVq * vt * BigInt(10_000 + cfg.addStepBps);
          if (!stepped) continue;
          if (netFlow(coin, state.slot) < cfg.minFlowLamports) continue;
          const ceiling = state.maxBuyLamports(coin.mint);
          const amount = cfg.addLamports < ceiling ? cfg.addLamports : ceiling;
          if (amount < cfg.minBuyLamports || freeCash < amount + txFee) continue;
          orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          freeCash -= amount + txFee;
          coin.buysPlaced += 1;
          coin.lastBuyVq = vq;
          coin.lastBuyVt = vt;
          coin.lastBuyAt = state.slot;
          continue;
        }

        // First buy, the crowd filter: young, liquid enough for a
        // >= 0.01 SOL round trip, creator-backed, crowded, and not
        // already being dumped by its early buyers.
        if (openCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.makerSold) {
          coin.finished = true;
          continue;
        }
        const realReserve = curve.real_quote_reserves;
        if (realReserve < cfg.minRealSol || realReserve > cfg.maxRealSol) continue;
        if (coin.makerBought < cfg.minDevBuy || coin.makerBought > cfg.maxDevBuy) continue;
        if (coin.tradeCount < 1) continue;
        if (coin.crowd.size < cfg.minBuyers || coin.crowd.size > cfg.maxBuyers) continue;
        if (coin.totalBought > 0n && coin.othersSold * TEN_K > coin.totalBought * BigInt(cfg.maxSellRatioBps)) continue;
        if (coin.worstSellBps > BigInt(cfg.maxBigSellBps)) continue;
        if (netFlow(coin, state.slot) < cfg.minFlowLamports) continue;
        if (freshCrowd(coin, state.slot) < cfg.minRecentBuyers) continue;
        const ceiling = state.maxBuyLamports(coin.mint);
        const amount = cfg.stakeLamports < ceiling ? cfg.stakeLamports : ceiling;
        if (amount < cfg.minBuyLamports) continue;
        if (freeCash < amount + txFee) continue;
        orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        freeCash -= amount + txFee;
        coin.buysPlaced += 1;
        coin.lastBuyVq = curve.virtual_quote_reserves;
        coin.lastBuyVt = curve.virtual_token_reserves;
        coin.lastBuyAt = state.slot;
        openCount += 1;
      }
      return orders;
    },
  };
}

/** Back-compat name used by the test suite. */
export const createBot = makeStrategy;
