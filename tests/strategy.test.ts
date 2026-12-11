// Unit tests for the crowd-flip strategy: entry/exit rules, sizing, determinism.
// Run: node --test tests/strategy.test.ts  (from the repo root)

import test from 'node:test';
import assert from 'node:assert/strict';
import { BotState, type Batch, type Hello } from '../vendor/makefun-bot.ts';
import { createBot, sellValue, PARAMS } from '../strategy.ts';

const LAM = 1_000_000_000n;
const MINT = '7xKXtg2CW87d97TXJSDpbD5jVxKXy1r8r8Zz9aBcDeFgH';
const CREATOR = '4Himdd6sG8b5v8J9xK2mN3pQ4rS5tU6vW7xY8z9aBcDeFg';

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '12345',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
}

function createBatch(slot: number, events: any[] = [], marks: any[] = [], fills: any[] = [], cash = '10000000000', positions: any[] = []): Batch {
  return {
    type: 'batch',
    seq: slot,
    slot,
    events,
    marks,
    fills,
    account: { cash_lamports: cash, positions },
  };
}

const VQ0 = 30_000_000_000n; // 30 SOL virtual
const VT0 = 1_073_000_000_000_000n;

function createEvent(slot: number) {
  return {
    event: 'CreateEvent', slot, signature: 'sig-create', block_time: 1_793_588_943, chain_seq: 0,
    name: 'Test', symbol: 'TST', uri: 'https://example.invalid/t.json', mint: MINT,
    bonding_curve: 'curve11111111111111111111111111111111', user: CREATOR, creator: CREATOR,
    timestamp: '1793588943000', virtual_token_reserves: VT0.toString(), virtual_sol_reserves: VQ0.toString(),
    real_token_reserves: '793100000000000', token_total_supply: '1000000000000000',
    token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    is_mayhem_mode: false, is_cashback_enabled: false, quote_mint: 'So11111111111111111111111111111111111111112',
    virtual_quote_reserves: VQ0.toString(), creator_fee_bps: 0, is_holder_reward: false, depth: 0,
  };
}

// A buy of `solLamports` by `user` at `slot`, with post-trade reserves consistent
// with a constant-product curve starting at (VQ0, VT0): vq grows, vt shrinks.
function tradeEvent(slot: number, seq: number, user: string, isBuy: boolean, solLamports: bigint, vq: bigint, vt: bigint, rq: bigint) {
  return {
    event: 'TradeEvent', slot, signature: `sig-${seq}`, block_time: 1_793_588_943, chain_seq: seq,
    mint: MINT, sol_amount: solLamports.toString(),
    token_amount: '1000000000000', is_buy: isBuy, user, timestamp: '1793588943000',
    virtual_sol_reserves: vq.toString(), virtual_token_reserves: vt.toString(),
    real_sol_reserves: rq.toString(), real_token_reserves: '793100000000000',
    fee_recipient: 'fee11111111111111111111111111111111', fee_basis_points: '95', fee: '0',
    creator: CREATOR, creator_fee_basis_points: '30', creator_fee: '0', track_volume: true,
    total_unclaimed_tokens: '0', total_claimed_tokens: '0', current_sol_volume: '0',
    last_update_timestamp: '1793588943000', ix_name: 'buy', mayhem_mode: false,
    cashback_fee_basis_points: '0', cashback: '0', buyback_fee_basis_points: '0', buyback: '0',
    shareholders: [], quote_mint: 'So11111111111111111111111111111111111111112',
    quote_amount: solLamports.toString(), virtual_quote_reserves: vq.toString(),
    real_quote_reserves: rq.toString(), holder_rewards_bps: '0', holder_rewards: '0',
    creator_fee_unclaimed: '0',
  };
}

test('sellValue: zero tokens pay zero; a sale pays quote minus the 125bps curve fee', () => {
  assert.equal(sellValue(0n, 1000n, 1000n), 0n);
  // 10% of the virtual tokens: q = 100*1000/(1000+100) = 90 (integer), fee ceil(90*125/10000)=2 -> 88
  assert.equal(sellValue(100n, 1000n, 1000n), 88n);
  // Tiny sale: q = 1*1000/1001 = 0 -> 0
  assert.equal(sellValue(1n, 1000n, 1000n), 0n);
});

test('entry: a crowded, creator-backed launch gets a buy; a lonely launch gets none', () => {
  const bot = createBot();
  const state = new BotState(hello());
  // Slot 100: create + creator buy 3 SOL + 5 distinct buyers.
  const events: any[] = [createEvent(100)];
  let vq = VQ0;
  let vt = VT0;
  let rq = 0n;
  const buys: [string, bigint][] = [
    [CREATOR, 2_000_000_000n],
    ['buyer11111111111111111111111111111111', 1_000_000_000n],
    ['buyer21111111111111111111111111111111', 800_000_000n],
    ['buyer31111111111111111111111111111111', 600_000_000n],
    ['buyer41111111111111111111111111111111', 500_000_000n],
    ['buyer51111111111111111111111111111111', 400_000_000n],
    ['buyer61111111111111111111111111111111', 300_000_000n],
  ];
  for (let i = 0; i < buys.length; i++) {
    const [user, sol] = buys[i]!;
    vq += sol;
    rq += sol;
    const tokens = (sol * vt) / vq;
    vt -= tokens;
    events.push(tradeEvent(100, i + 1, user, true, sol, vq, vt, rq));
  }
  const batch = createBatch(100, events, [{ mint: MINT, slot: 100, virtual_token_reserves: vt.toString(), virtual_quote_reserves: vq.toString(), real_token_reserves: '0', real_quote_reserves: rq.toString() }]);
  state.applyBatch(batch);
  const orders = bot.onBatch(state, batch);
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'buy');
  assert.equal(orders[0]!.mint, MINT);
  // 1% of real reserves (5.6 SOL) = 0.056 SOL, under the 0.5 SOL stake.
  assert.equal((orders[0] as any).quote_lamports, 56_000_000n);
});

test('entry: fewer than 5 distinct buyers -> no buy (not a crowd)', () => {
  const bot = createBot();
  const state = new BotState(hello());
  const events: any[] = [createEvent(100)];
  let vq = VQ0;
  let vt = VT0;
  let rq = 0n;
  const buys: [string, bigint][] = [
    [CREATOR, 3_000_000_000n],
    ['buyer11111111111111111111111111111111', 1_000_000_000n],
    ['buyer21111111111111111111111111111111', 800_000_000n],
  ];
  for (let i = 0; i < buys.length; i++) {
    const [user, sol] = buys[i]!;
    vq += sol;
    rq += sol;
    const tokens = (sol * vt) / vq;
    vt -= tokens;
    events.push(tradeEvent(100, i + 1, user, true, sol, vq, vt, rq));
  }
  const batch = createBatch(100, events);
  state.applyBatch(batch);
  assert.deepEqual(bot.onBatch(state, batch), []);
});

test('entry: creator sold before entry -> no buy (rug in progress)', () => {
  const bot = createBot();
  const state = new BotState(hello());
  const events: any[] = [createEvent(100)];
  let vq = VQ0;
  let vt = VT0;
  let rq = 0n;
  const steps: [string, boolean, bigint][] = [
    [CREATOR, true, 3_000_000_000n],
    ['buyer11111111111111111111111111111111', true, 1_000_000_000n],
    ['buyer21111111111111111111111111111111', true, 800_000_000n],
    ['buyer31111111111111111111111111111111', true, 600_000_000n],
    ['buyer41111111111111111111111111111111', true, 500_000_000n],
    ['buyer51111111111111111111111111111111', true, 400_000_000n],
    [CREATOR, false, 1_000_000_000n],
  ];
  for (let i = 0; i < steps.length; i++) {
    const [user, isBuy, sol] = steps[i]!;
    if (isBuy) {
      vq += sol;
      rq += sol;
      const tokens = (sol * vt) / vq;
      vt -= tokens;
    } else {
      vq -= sol;
      rq -= sol;
      const tokens = (sol * vt) / vq;
      vt += tokens;
    }
    events.push(tradeEvent(100, i + 1, user, isBuy, sol, vq, vt, rq));
  }
  const batch = createBatch(100, events);
  state.applyBatch(batch);
  assert.deepEqual(bot.onBatch(state, batch), []);
});

test('entry: a crowd that arrived 4 slots ago and stopped -> no buy (stale crowd)', () => {
  const bot = createBot();
  const state = new BotState(hello());
  // Build the tape at slot 100 (create + creator buy + 6 distinct buyers) but
  // do not decide on it; decide at slot 104, when the last-3-slots window is empty.
  const events: any[] = [createEvent(100)];
  let vq = VQ0;
  let vt = VT0;
  let rq = 0n;
  const buys: [string, bigint][] = [
    [CREATOR, 2_000_000_000n],
    ['buyer11111111111111111111111111111111', 1_000_000_000n],
    ['buyer21111111111111111111111111111111', 800_000_000n],
    ['buyer31111111111111111111111111111111', 600_000_000n],
    ['buyer41111111111111111111111111111111', 500_000_000n],
    ['buyer51111111111111111111111111111111', 400_000_000n],
    ['buyer61111111111111111111111111111111', 300_000_000n],
  ];
  for (let i = 0; i < buys.length; i++) {
    const [user, sol] = buys[i]!;
    vq += sol;
    rq += sol;
    const tokens = (sol * vt) / vq;
    vt -= tokens;
    events.push(tradeEvent(100, i + 1, user, true, sol, vq, vt, rq));
  }
  state.applyBatch(createBatch(100, events));
  const late = createBatch(104, []);
  state.applyBatch(late);
  assert.deepEqual(bot.onBatch(state, late), []);
});

test('exit: a position up 50% over cost sells whole on take-profit', () => {
  const bot = createBot();
  const state = new BotState(hello());
  // Buy fills: position of 1,000,000 tokens at cost 0.05 SOL.
  const tokens = '1000000000000';
  const cost = '50000000';
  const batch = createBatch(
    110, [], [],
    [{ client_id: 'o1', mint: MINT, side: 'buy', status: 'filled', reason: null, decided_slot: 108, slot: 110, quote_lamports: cost, token_amount: tokens, fee_lamports: '625000', tx_fee_lamports: '105000', fee_fallback: false }],
    '9950000000', [{ mint: MINT, token_amount: tokens, cost_lamports: cost }],
  );
  // Mark the price 50% above the buy: virtual reserves such that sell value >> cost.
  // sellValue(tokens, vq, vt): pick vt = VT0, vq = 1.5x the buy-time ratio.
  const vq = (VQ0 * 3n) / 2n;
  const marks = [{ mint: MINT, slot: 110, virtual_token_reserves: VT0.toString(), virtual_quote_reserves: vq.toString(), real_token_reserves: '0', real_quote_reserves: '5000000000' }];
  state.applyBatch({ ...batch, marks });
  const orders = bot.onBatch(state, { ...batch, marks });
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
  assert.equal((orders[0] as any).token_amount, 1000000000000n);
});

test('determinism: the same batches give the same orders twice', () => {
  const mkRun = () => {
    const bot = createBot();
    const state = new BotState(hello());
    const out: unknown[] = [];
    for (let slot = 100; slot < 106; slot++) {
      const events: any[] = slot === 100 ? [createEvent(100)] : [];
      const b = createBatch(slot, events);
      state.applyBatch(b);
      out.push(bot.onBatch(state, b));
    }
    return JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  };
  assert.equal(mkRun(), mkRun());
});

test('exit: a creator sell forces an exit by default; disabling it holds to the time limit', () => {
  // Same tape twice: shipped default (exitOnDevSell on, stress-best) sells the
  // moment the creator sells; the round-7 variant (off) holds to maxHold.
  const scenario = (overrides: Parameters<typeof createBot>[0]) => {
    const bot = createBot(overrides);
    const state = new BotState(hello());
    // Slot 100: create + creator buy + 6 distinct buyers (the entry fixture tape).
    const events: any[] = [createEvent(100)];
    let vq = VQ0;
    let vt = VT0;
    let rq = 0n;
    const buys: [string, bigint][] = [
      [CREATOR, 2_000_000_000n],
      ['buyer11111111111111111111111111111111', 1_000_000_000n],
      ['buyer21111111111111111111111111111111', 800_000_000n],
      ['buyer31111111111111111111111111111111', 600_000_000n],
      ['buyer41111111111111111111111111111111', 500_000_000n],
      ['buyer51111111111111111111111111111111', 400_000_000n],
      ['buyer61111111111111111111111111111111', 300_000_000n],
    ];
    for (let i = 0; i < buys.length; i++) {
      const [user, sol] = buys[i]!;
      vq += sol;
      rq += sol;
      const tokens = (sol * vt) / vq;
      vt -= tokens;
      events.push(tradeEvent(100, i + 1, user, true, sol, vq, vt, rq));
    }
    state.applyBatch(createBatch(100, events));
    // Buy fills at slot 110: 1.4e12 tokens at cost 0.056 SOL (the entry buy).
    // The CreateEvent rides along so the bot's coin record exists (its first
    // onBatch is this batch); age 10 > maxAge keeps the entry loop out.
    const tokens = '1400000000000';
    const cost = '56000000';
    const marks = [{ mint: MINT, slot: 110, virtual_token_reserves: vt.toString(), virtual_quote_reserves: vq.toString(), real_token_reserves: '0', real_quote_reserves: rq.toString() }];
    const fillBatch = createBatch(
      110, [createEvent(100)], [],
      [{ client_id: 'o1', mint: MINT, side: 'buy', status: 'filled', reason: null, decided_slot: 108, slot: 110, quote_lamports: cost, token_amount: tokens, fee_lamports: '700000', tx_fee_lamports: '105000', fee_fallback: false }],
      '9944000000', [{ mint: MINT, token_amount: tokens, cost_lamports: cost }],
    );
    state.applyBatch({ ...fillBatch, marks });
    assert.deepEqual(bot.onBatch(state, { ...fillBatch, marks }), []);
    // Slot 111: the creator sells 0.1 SOL while we hold, price roughly flat.
    const sellVq = vq - 100_000_000n;
    const sellVt = vt + (100_000_000n * vt) / vq;
    const sellBatch = createBatch(111, [tradeEvent(111, 20, CREATOR, false, 100_000_000n, sellVq, sellVt, rq - 100_000_000n)], marks, [], '9944000000', [{ mint: MINT, token_amount: tokens, cost_lamports: cost }]);
    state.applyBatch(sellBatch);
    const atSell = bot.onBatch(state, sellBatch);
    // Slot 120: the 10-slot time limit (opened 110 + maxHold 10).
    const holdBatch = createBatch(120, [], marks, [], '9944000000', [{ mint: MINT, token_amount: tokens, cost_lamports: cost }]);
    state.applyBatch(holdBatch);
    const atHold = bot.onBatch(state, holdBatch);
    return { atSell, atHold };
  };
  const dflt = scenario({});
  assert.equal(dflt.atSell.length, 1);
  assert.equal(dflt.atSell[0]!.side, 'sell');
  const off = scenario({ exitOnDevSell: false });
  assert.deepEqual(off.atSell, []);
  assert.equal(off.atHold.length, 1);
  assert.equal(off.atHold[0]!.side, 'sell');
});

test('overrides: a plain-number bigint knob is coerced, not a mid-run TypeError', () => {
  // stake 0.01 SOL as a JSON number: 1% of the 5.6 SOL real reserve (0.056 SOL)
  // is larger, so the stake itself becomes the amount — without coercion the
  // `free < amount + tx` line mixes number and bigint and throws.
  const bot = createBot({ stakeLamports: 10_000_000 as unknown as bigint });
  const state = new BotState(hello());
  const events: any[] = [createEvent(100)];
  let vq = VQ0;
  let vt = VT0;
  let rq = 0n;
  const buys: [string, bigint][] = [
    [CREATOR, 2_000_000_000n],
    ['buyer11111111111111111111111111111111', 1_000_000_000n],
    ['buyer21111111111111111111111111111111', 800_000_000n],
    ['buyer31111111111111111111111111111111', 600_000_000n],
    ['buyer41111111111111111111111111111111', 500_000_000n],
    ['buyer51111111111111111111111111111111', 400_000_000n],
    ['buyer61111111111111111111111111111111', 300_000_000n],
  ];
  for (let i = 0; i < buys.length; i++) {
    const [user, sol] = buys[i]!;
    vq += sol;
    rq += sol;
    const tokens = (sol * vt) / vq;
    vt -= tokens;
    events.push(tradeEvent(100, i + 1, user, true, sol, vq, vt, rq));
  }
  const batch = createBatch(100, events, [{ mint: MINT, slot: 100, virtual_token_reserves: vt.toString(), virtual_quote_reserves: vq.toString(), real_token_reserves: '0', real_quote_reserves: rq.toString() }]);
  state.applyBatch(batch);
  const orders = bot.onBatch(state, batch);
  assert.equal(orders.length, 1);
  assert.equal((orders[0] as any).quote_lamports, 10_000_000n);
});

test('params: guardrail-relevant knobs are in their tested ranges', () => {
  assert.ok(PARAMS.minBuyers >= 5);
  assert.ok(PARAMS.maxHold <= 20);
  assert.ok(PARAMS.stakeLamports >= 100_000_000n);
  assert.ok(PARAMS.maxAdds >= 1);
});
