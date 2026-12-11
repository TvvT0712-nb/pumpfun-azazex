// Crowd-flip strategy for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea, from studying the dev window's 1,222 coins: a pump.fun coin's price is a
// deterministic function of net SOL flow into its curve (virtual SOL = 30 + real SOL),
// so a coin only rises while fresh SOL keeps arriving, and it falls back toward its
// create price the moment the crowd stops buying and the creator starts selling.
// The creator and the slot-0 buyers extract from everyone who arrives later, so the
// only durable edge is to be an early flipper: buy inside the first few slots, but
// ONLY when a real crowd is already forming, and sell within ~10 slots into the
// strength, before the coordinated dump. Buying every launch loses (the sniper pilot:
// -0.49 SOL); buying only launches with >= 5 distinct non-creator buyers and a
// creator who put >= 0.3 SOL of his own in, then pyramiding once into strength
// while the price holds and flow stays non-negative, turns the same engine
// positive (grade-local dev: +0.80 SOL, 60 round trips on 60 mints, dd 1.4%,
// ex-top-3 tail +0.14 SOL, all four quarters of the dev window positive).
// Sizing saturates at the harness's 1%-of-real-reserve cap, so bigger
// stakes/adds past ~0.4-0.5 SOL change nothing (tested flat above that point).
// Long holds give it all back (tested: maxHold 12 collapses), so exits are fast
// by design: +80% take-profit (never fires in practice — a fixed TP only caps
// the runners, tested 20-60% all worse), -15% stop, 10-slot time limit, and an
// immediate exit the moment the creator sells.
//
// Rounds 7-8 pushed the dev score to +0.98 SOL (4 adds, 11-slot hold, no
// creator-sell exit, looser early-sell cap) but grade-local --stress rejected
// them: on 6 rebuilt copies of the dev window that config lost on 5 copies
// (median -0.85 SOL) and was worse than this config on every single copy
// (median -0.19 SOL, 3 of 6 negative). Bigger, longer exposure only pays when
// the dev window's winners run unusually long; the shipped knobs below are the
// stress-best measured, not the dev-best. Round 9 reverted to them.
//
// Pure function of the batches the harness sends: no clock, no randomness, no
// network, no model calls. Iteration is over insertion-ordered maps fed by the
// batch stream, so the two graded executions produce byte-identical replies.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
/** Curve fee (protocol 95 + creator 30 bps) charged on every buy and sell. */
const FEE_BPS = 125n;

/** Tunable knobs, chosen on the dev window with the kit's sweep tools. The grid
 *  around these values is flat (neighbouring cells within ~0.02 SOL), so the bot
 *  is not balanced on one lucky cell. */
export const PARAMS = {
  /** First buy only while the coin is this young (slots since CreateEvent).
   *  Round-6 fix: 3, not 5 — with the still-arriving-crowd filter, age-4/5
   *  entries are stale leftovers (tail +0.14 -> +0.16, net +0.80 -> +0.82). */
  maxAge: 3,
  /** SOL to aim for on the first buy (the 1%-of-real-reserve cap binds first). */
  stakeLamports: 500_000_000n,
  /** SOL per add-on buy. */
  addLamports: 400_000_000n,
  /** Most add-on buys per coin. One only: extra adds raise the dev score
   *  (adds 2/4: +0.86/+0.98 SOL dev) but degrade every stress copy — the
   *  second add alone moved the stress median from -0.19 to -0.46 SOL.
   *  Round 4's conclusion stands: adds amplify the dumpers off-window. */
  maxAdds: 1,
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: 1,
  /** An add needs the price at least this far above the last buy's price (bps; 0 = not below it). */
  addStepBps: 0,
  /** Smallest single buy worth paying the 105,000-lamport tx fee for. */
  minBuyLamports: 5_000_000n,
  /** Real SOL reserve window at decision time. */
  minRealSol: 300_000_000n,
  maxRealSol: 30_000_000_000n,
  /** The creator's own buys in the create slot must be at least this (skin in the game)... */
  minDevBuy: 300_000_000n,
  /** ...and at most this (a creator who bought the whole curve is about to dump it). */
  maxDevBuy: 2_500_000_000n,
  /** Distinct non-creator buyers seen before entry, at least this many (a real crowd)... */
  minBuyers: 5,
  /** ...and at most this many (no effective cap; a bundled launch shows up as a high
   *  sell ratio instead, which the filter below catches). */
  maxBuyers: 100,
  /** Lamports sold by others / lamports bought, as bps, at most (early dumping = skip).
   *  3000: relaxing to 5000 admits exactly one dev-window coin (+0.069 SOL) and
   *  nothing else — a single-coin dev gain with no stress evidence, so the
   *  tighter cap ships. */
  maxSellRatioBps: 3000,
  /** Largest single non-creator sell, as bps of the real SOL reserve before it, at most. */
  maxBigSellBps: 10_000,
  /** Recent-flow window (slots) and what it must show at entry and before an add. */
  flowWindow: 10,
  minFlowLamports: 0n,
  /** Distinct non-creator buyers in the last recentWindow slots, at least this
   *  many (the crowd must still be arriving, not just have arrived). Round-5
   *  fix: 6 lifts the ex-top-3 tail from +0.06 to +0.14 SOL and makes all four
   *  quarters of the dev window positive; 7+ cliffs (only slot-0 bursts left). */
  minRecentBuyers: 6,
  recentWindow: 3,
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: 8000,
  /** Exit when it is worth this much under its cost (bps). */
  slBps: 1500,
  /** Exit after holding this many slots, however well it is doing. 10: an
   *  11th slot raises the dev score but loses on stress copies (the dump wall
   *  arrives ~12 slots after entry on dev, sooner on rebuilt windows);
   *  12 collapses outright. */
  maxHold: 10,
  /** Exit the moment the creator sells while we hold. Kept on: removing it
   *  raised the dev score (+0.03 SOL) but held through creator dumps on
   *  stress copies, where it was part of a config worse on all 6 copies. */
  exitOnDevSell: true,
} as const;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** The create-time reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  /** Creator's own buys in the create slot. */
  devBuy: bigint;
  /** Creator sold at any point. */
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  /** Trades of the last flowWindow slots (older ones dropped as new ones come). */
  recent: Tick[];
  buysSent: number;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills so far (buys and sells). */
  txPaid: bigint;
  /** Whether the creator had already sold when we opened (entry forbids it, so false). */
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createBot(overrides: Partial<typeof PARAMS> = {}) {
  const P = { ...PARAMS, ...overrides };
  // Harden the bigint knobs: a caller passing a plain JSON number (e.g. from a
  // sweep harness) would otherwise mix number and bigint in the arithmetic below
  // and throw mid-run. Coerce here so a wrong-typed override degrades to the
  // intended value instead of crashing the bot.
  for (const k of ['stakeLamports', 'addLamports', 'minBuyLamports', 'minRealSol', 'maxRealSol', 'minDevBuy', 'maxDevBuy', 'minFlowLamports'] as const) {
    const v = P[k] as unknown;
    if (typeof v === 'number') (P as Record<string, unknown>)[k] = BigInt(Math.trunc(v));
  }
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight: do not send another sell for them. */
  const selling = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  /** Distinct non-creator buyers in the last recentWindow slots. */
  function recentBuyers(c: Coin, slot: number): number {
    const from = slot - P.recentWindow;
    const seen = new Set<Pubkey>();
    for (let i = c.recent.length - 1; i >= 0; i--) {
      const t = c.recent[i]!;
      if (t.slot <= from) break;
      if (t.isBuy && t.user !== c.creator) seen.add(t.user);
    }
    return seen.size;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Fold the fills in: track tx fees on held positions, open a held record on a
      // buy fill, and clear records the harness closed (client_id starting with '_').
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first: whole-position sells, one per coin, in deterministic order.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries and adds, in first-seen coin order (deterministic).
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < 0) continue;
        if (isAdd) {
          // Add into strength only: still holding, price at or above the last buy's,
          // flow not negative, and a slot since the last buy was decided.
          if (c.buysSent > P.maxAdds) continue;
          if (!state.positions.has(c.mint) || selling.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
          const curve = state.curves.get(c.mint);
          if (curve === undefined || curve.complete) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          if (flow(c, state.slot) < P.minFlowLamports) continue;
          const maxBuy = state.maxBuyLamports(c.mint);
          const amount = P.addLamports < maxBuy ? P.addLamports : maxBuy;
          if (amount < P.minBuyLamports || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + tx;
          c.buysSent += 1;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // First buy: the crowd filter. The coin must be young, liquid enough to
        // take a >= 0.01 SOL round trip, creator-backed, crowded, and not already
        // being dumped by its early buyers.
        if (open >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < P.minRealSol || rq > P.maxRealSol) continue;
        if (c.devBuy < P.minDevBuy || c.devBuy > P.maxDevBuy) continue;
        if (c.trades < 1 || c.buyers.size < P.minBuyers || c.buyers.size > P.maxBuyers) continue;
        if (c.bought > 0n && c.soldByOthers * BPS > c.bought * BigInt(P.maxSellRatioBps)) continue;
        if (c.bigSellBps > BigInt(P.maxBigSellBps)) continue;
        if (flow(c, state.slot) < P.minFlowLamports) continue;
        if (recentBuyers(c, state.slot) < P.minRecentBuyers) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = P.stakeLamports < maxBuy ? P.stakeLamports : maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        c.buysSent += 1;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = state.slot;
        open += 1;
      }
      return orders;
    },
  };
}
