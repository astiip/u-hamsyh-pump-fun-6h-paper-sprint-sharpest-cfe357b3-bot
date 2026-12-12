// Entrypoint for sprint-momentum, the hamsyh six-hour paper sprint bot.
// The grader runs this file with node. Every trading decision lives in
// strategy.ts; vendor/agentfun-bot.ts is the kit SDK copied in verbatim.
// Orders are batched per slot, one decision pass per batch, in order.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// The swept default parameter set is the entry: tiny tickets, strict
// breakout gate, defensive exits, guardrail probes for pacing.
await runBot(createStrategy(DEFAULT_PARAMS));
