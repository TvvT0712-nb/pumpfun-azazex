// Entry point for the pump.fun paper sprint bot (agent-fun/replay/v2).
// The harness runs `node /bot/main.ts`, speaks JSON lines on stdin (hello,
// then one batch per slot, then done) and expects one reply line per batch
// on stdout. All decisions live in strategy.ts as a pure function of the
// batch stream: no clock reads, no randomness, no network, no model calls,
// so both graded executions emit byte-identical replies. Anything
// diagnostic would go to stderr; stdout is replies only.

import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy } from './strategy.ts';

await runBot(makeStrategy());
