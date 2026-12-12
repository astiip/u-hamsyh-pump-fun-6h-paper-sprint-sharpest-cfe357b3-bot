// Entrypoint for sprint-momentum (hamsyh paper sprint). The grader runs this file
// with node; every trading decision lives in strategy.ts, and vendor/agentfun-bot.ts
// is the kit SDK copied in. hello: batch orders per slot, one decision pass per batch.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
