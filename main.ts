// MOONLIT LEDGER entrypoint: three-lane pump.fun paper bot.
// Lane 1 flips crowded launches, lane 2 pyramids earned size into
// mature momentum, lane 3 tops up the mint guardrail. All decisions
// live in strategy.ts; this file only wires the bot to the harness.
import { runBot } from "./vendor/makefun-bot.ts";
import { makeStrategy } from "./strategy.ts";

const bot = makeStrategy();
await runBot(bot);
