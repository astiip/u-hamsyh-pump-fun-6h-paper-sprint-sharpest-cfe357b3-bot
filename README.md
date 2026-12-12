# Pump.fun 6h Paper Sprint — sprint-momentum

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/astiip/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/astiip/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A breakout-only paper-trading bot for the pump.fun replay. It waits for
mature curves showing hard, accelerating net inflow, buys a tiny first
ticket with no profit cap so a late runner can ride, and exits
defensively on stops, trailing stops, flow fade, or a big dump. Small
guardrail probes keep the twenty-coin round-trip requirement on pace.
Deterministic: no clock, no dice, no network.

Run the entry with:

    node main.ts

Run the offline dev-window backtest with:

    node tools/backtest.ts <kit dir>

## Why patience

Most fresh bonding curves are bundled launches. The bundle buys first,
the curve prints a beautiful green candle, and then the bundle sells
into whoever chased it. A bot that buys newborn curves is mostly
providing exit liquidity for that pattern.

So this bot refuses to look at a curve until it is at least 1200 slots
old. By then the launch bundle has usually either dumped or revealed
itself, and whatever buying remains is more likely to be real demand
arriving after the fact.

Age alone is not enough, though. Old curves go quiet and stay quiet.
The entry gate therefore also demands that the tape is loud right now,
in the last twenty-four slots, not at some point in the past.

## The entry gate

Every condition below must hold in the same batch before a ticket goes
out. The checks run cheapest-first so quiet curves cost almost nothing.

- Real quote reserves between 1.5 and 50 SOL. Below the floor the curve
  is too thin to exit; above the ceiling the move is already mature
  and the remaining upside rarely pays for the reversal risk.
- Curve age of at least 1200 slots since its CreateEvent.
- At least three buy prints inside the twenty-four-slot window.
- At least four distinct buyer wallets inside the window. One wallet
  wash-trading itself is not a breakout, however green it looks.
- Net inflow of at least twelve SOL inside the window, buys minus
  sells. Gross volume can be faked by churn; net inflow is harder.
- Price up at least fifteen percent across the window. Less than that
  and the tape is noise, not momentum.
- Price up at most one hundred twenty percent across the window. More
  than that and the entry is chasing a vertical candle.
- Latest price still at or above ninety-two percent of the window
  high. A breakout that already rolled over is a trap, not a signal.
- The second half of the window pulls at least as hard as the first
  half, and its net flow is positive. Momentum must be accelerating,
  not merely present earlier and fading now.

## Position sizing

Tickets stay tiny on purpose. The opening buy is 0.02 SOL, the budget
per curve is 1.2 SOL, at most five main positions run at once, and
total main exposure is capped at five SOL.

There is deliberately no realistic profit cap. The take-profit multiple
is set to ten times cost, which in practice means never. The final six
hours may contain exactly one late runner, and the whole point of the
tiny ticket is to be able to ride that runner without flinching.

Pyramiding into winners exists in the code but is switched off in the
swept parameter set. Adding size into strength sounded good and tested
badly, so the path remains only so the sweep tooling can re-enable it
without a rewrite.

Each curve gets at most two entry attempts, with a 150-slot cooldown
after a filled position closes. A curve that stopped us out once gets
one more chance to prove itself, not unlimited revenge trades.

## The exits

Exits run before entries in every batch. Freeing a position slot and
stopping a bleed both matter more than opening anything new.

- Hard stop: exit value below eighty-five percent of cost. Fifteen
  percent is enough room for normal curve noise and no more.
- Trailing stop: once the peak exit value reached ten percent above
  cost, giving back twenty percent from that peak ends the trade.
  Winners are allowed to breathe, but not to round-trip.
- Flow fade: net flow over the last fifteen slots below minus one
  SOL. When the tape that justified entry reverses, believe it.
- Dump: a single sell of five SOL or more on a held curve ends the
  trade immediately, whatever the other numbers say.
- Time stop: held more than three thousand slots without being up
  twenty percent. Capital parked in a dead curve is capital that
  cannot catch the runner.
- Profit cap: ten times cost, present for completeness, expected to
  stay theoretical.

Exit value is estimated honestly: token amount through the bonding
curve formula, minus the curve fee share, minus the transaction fee.
Marking to the last print price would flatter every position and delay
every stop.

Sell orders use maximum slippage tolerance. When an exit rule fires,
leaving matters more than the last few basis points of price, and a
sell rejected for slippage on a dumping curve is the worst outcome.

A second sell is never stacked on top of one already pending, and a
position that disappears with nothing pending stamps its exit slot for
the cooldown. If the opening buy never filled, the entry attempt is
refunded instead of burning one of the two chances.

## Guardrail probes

The replay guardrails demand round trips of at least 0.01 SOL on at
least twenty distinct coins. A picky breakout strategy can easily
finish six hours with beautiful discipline and too few coins.

Probes fix that. The bot tracks filled orders and distinct filled
coins against the share of the pacing window already elapsed. When
either count lags the clock, it spends one 0.01 SOL probe on a liquid
curve it does not already hold, then sells the whole position straight
back the moment the buy lands.

At most one probe runs at a time. Probes avoid curves already filled
when only the coin count is behind, require real reserves comfortably
above the order-size cap, and check that free cash covers the probe
plus two transaction fees before sending anything.

Probes are a cost of doing business, not a profit centre. Keeping them
tiny, singular and strictly round-trip keeps that cost bounded.

## Determinism

The bot reads no clock, rolls no dice and touches no network. Maps
preserve insertion order, batches arrive in slot order, and every
decision is a pure function of the tape seen so far.

Replay the same tape twice and the orders come out byte-identical.
That property is what makes the dev-window sweep numbers meaningful:
a parameter change that moves the result moved it because of the
parameter, not because of timing luck.

Tape memory is trimmed to a little more than the widest window anyone
reads, so six hours of prints cannot grow memory without bound.

## What the sweep found

The first, looser version of this strategy lost about 0.135 SOL on the
dev window. Sweeping parameters against that window, averaged over
several failed-transaction draws, found four changes that mattered:

- Smaller opening tickets, down to 0.02 SOL, so being wrong is cheap.
- A stricter net-inflow bar, up to twelve SOL in twenty-four slots.
- Older curves only, at least 1200 slots before entry is allowed.
- A tighter hard stop, fifteen percent below cost.

Together they cut the dev loss to about 0.08 SOL with guardrails met:
250 fills across 45 coins, 125 round trips, maximum drawdown under one
percent of the paper stake. Without failed transactions the loss is
about 0.079 SOL; at double fees it widens to about 0.138 SOL, which is
the honest sensitivity to report alongside the headline number.

The dev window is not the final window, and a small controlled loss
with uncapped upside is the intended shape: bleed slowly when nothing
runs, be present with a full ticket when something does.

## Files

- main.ts is the entrypoint the grader runs. It wires the default
  parameter set into the kit SDK and nothing else.
- strategy.ts holds every trading decision: the entry gate, sizing,
  exits, probes and pacing, with each parameter documented inline.
- vendor/agentfun-bot.ts is the kit SDK, copied in verbatim.
- tools/backtest.ts replays the strategy on the kit dev window with
  the local engine port and prints net PnL, fills, coins, drawdown
  and reject reasons.
- tools/sim.ts is that local engine port.
- tools/sweep.ts varies parameters against the dev window.

## Parameter reference

- lookback 24 slots: the breakout window.
- netInflowSol 12: net SOL required inside the window.
- minBuyTrades 3 and minBuyWallets 4: breadth of the buying.
- riseFloor 0.15 and riseCeiling 1.2: acceptable window price rise.
- accelFactor 1: late-window net must match or beat early net.
- highShare 0.92: latest price share of the window high.
- rqFloorSol 1.5 and rqCeilingSol 50: real-reserve band.
- minAgeSlots 1200: minimum curve age before entry.
- positionBudgetSol 1.2 and openingBuySol 0.02: ticket sizing.
- addBuySol 0.15: pyramid add size, currently unused.
- dustSol 0.01: orders below this are not worth sending.
- buySlippageBps 1500: buy slippage tolerance.
- stopFraction 0.15: hard stop below cost.
- profitCap 10: take-profit multiple, deliberately unreachable.
- trailFraction 0.2 and trailArmFraction 0.1: trailing stop shape.
- fadeLookback 15 and fadeNetSol -1: flow-fade exit.
- dumpSol 5: single-sell size that forces an exit.
- maxHoldSlots 3000 and holdWhileUp 0.2: the time stop.
- cooldownSlots 150 and maxEntriesPerCurve 2: retry discipline.
- pyramid false: adds into winners are off.
- maxMainPositions 5 and exposureCapSol 5: concurrency limits.
- coinTarget 25, fillTarget 240, paceWindowSecs 14400: pacing aims.
- probeSol 0.01 and maxProbes 1: guardrail probe shape.

Changing any of these without re-running the dev sweep is how the
earlier, looser version lost its extra five hundredths of a SOL.

## Risks and known weaknesses

This strategy will lose slowly in a flat or falling tape. That is the
design, but it deserves to be stated plainly rather than discovered.

- Breakout entries buy strength, so entries cluster near local highs.
  The fifteen percent stop exists because many of them fail at once
  when the whole tape turns, not one at a time.
- Net inflow can be manufactured by a coordinated group of wallets.
  Four distinct buyers raises the cost of faking the signal; it does
  not make faking impossible, and a determined bundle can clear it.
- The age filter throws away every genuine launch that runs in its
  first 1200 slots. Some of the best trades of the window will be
  watched, not taken. The sweep says that trade is worth it; a
  different window might disagree.
- Tiny tickets cap the damage and the glory alike. Even a tenfold
  runner on a 0.02 SOL ticket returns about 0.18 SOL before fees.
  Winning the sprint needs either several runners or one enormous
  one, and the bot cannot manufacture either.
- Probes bleed fees by construction. Each round trip pays the curve
  fee and two transaction fees for the privilege of counting toward
  the guardrail. Pacing keeps that bleed proportional to need.
- Exit estimates use the curve formula at decision time. A batch that
  lands after a dump fills worse than the estimate that triggered it,
  and maximum slippage tolerance accepts that fill rather than
  rejecting it and staying in a collapsing curve.
- The dev window is one tape. Parameters swept on it carry overfit
  risk, which is why the chosen set favours round, defensible numbers
  over the precise optimum the sweep surface offered.
- Failed transactions are part of the replay. The backtest reports
  results with them, without them, and at double fees, because a
  strategy that only works when nothing fails does not work.

None of these weaknesses has a free fix. Each one is the other side of
a deliberate choice documented above, and the parameter reference is
the list of dials available when the final window argues otherwise.
