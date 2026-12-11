// Crowd-flip entry for "Pump.fun Paper Sprint" (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Wire contract: the harness speaks JSON lines on stdin (one hello, then one
// batch per slot, then done) and expects exactly one reply line per batch on
// stdout. The strategy is a pure function of those batches — no clock, no
// randomness, no network, no model calls — so the two graded executions
// produce byte-identical replies. Diagnostics, if any, go to stderr, never
// stdout: stdout carries replies only.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
