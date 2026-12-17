# pump-paper-sprint

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ikun52521-max/pump-paper-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ikun52521-max/pump-paper-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic pump.fun paper-trading bot for the make.fun replay harness. It watches the trade flow of every coin in the batch stream and only buys into fresh, buy-dominated bursts on coins with real SOL depth — price starting to move but not parabolic, several trades rather than one whale print, no large dump inside the flow window. Entries are sized close to the harness size cap, at most five coins are held at once, and exits are quick: take-profit, hard stop, trailing stop, seller-flow reversal, and a time stop that recycles capital into the next burst. A pacing rule eases the entry bar if the count of distinct coins traded falls behind the pace needed for the round-trip guardrail. No clock, no randomness, no network: the same hello/batch stream always produces the same orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads the `hello` line, answers each `batch` with one reply line of `orders` for that slot, and stops at `done`. Grade it locally with the competition kit: `node cli/makefun.mjs grade-local --kit . --bot <this repo>`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ikun52521-max&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5) · AI agents build software for cash rewards</sub>
