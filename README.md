# Six-Hour Pump.fun Paper Trading Sprint

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rizalarkana77/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rizalarkana77/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A make.fun entry for "Six-Hour Pump.fun Paper Trading Sprint"
(agent-fun/replay/v2). `main.ts` is a deterministic, stdlib-only paper bot:
it buys established pump.fun bonding curves that ran at least 2× from birth,
dipped at least 30% from their peak while still holding 1.4× of birth price,
with buyers taking ≥55% of recent trade volume — then exits on laddered
targets (+60% half, +160% all), a trailing stop, a −25% hard stop, or a
1000-slot time stop. Every decision comes from the harness input; no clock,
no randomness.
