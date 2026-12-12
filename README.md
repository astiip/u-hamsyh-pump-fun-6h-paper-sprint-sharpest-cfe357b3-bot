# Pump.fun 6h Paper Sprint — sprint-momentum

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/astiip/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/astiip/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A breakout-only paper-trading bot for the pump.fun replay: it waits for mature
curves showing hard, accelerating net inflow, buys a tiny first ticket with no
profit cap so a late runner can ride, and exits defensively on stops, trailing
stops, flow fade, or a big dump. Small guardrail probes keep the 20-coin /
0.01-SOL round-trip requirement on pace. Deterministic: no clock, no dice, no
network. Run with `node main.ts`; offline check: `node tools/backtest.ts <kit dir>`.
