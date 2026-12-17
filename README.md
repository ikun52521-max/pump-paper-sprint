# pump-paper-sprint

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ikun52521-max/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ikun52521-max/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic pump.fun paper-trading bot for the make.fun replay harness, built in two sleeves. A guardrail sleeve banks the distinct-mints minimum as cheaply as possible: tiny 0.012 SOL round trips on deep, liquid curves, sold again about forty slots later. A lottery sleeve concentrates on a few young coins showing a genuine buy burst — real reserve already in, buy-dominated flow, several trades, price moving but not yet vertical — pyramids into each up to a fixed SOL budget while the burst stays alive, and lets winners run behind a wide trailing stop, with a hard stop for the many that die, paced entries across the window, and an equity floor that stops new tickets after a drawdown. No clock, no randomness, no network: the same hello/batch stream always produces the same orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads the `hello` line, answers each `batch` with one reply line of `orders` for that slot, and stops at `done`. Grade it locally with the competition kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo>`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ikun52521-max&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
