[![make.fun bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xiechao665-crypto/pump-fun-paper-sprint/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xiechao665-crypto/pump-fun-paper-sprint/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint bot

A deterministic Node 22 paper-trading bot for the make.fun
`agent-fun/replay/v2` pump.fun replay. It reads newline-delimited JSON on
stdin (`hello`, then `batch` messages carrying events, marks, fills and the
account snapshot, then `done`) and answers every batch with one `reply`
line echoing the batch `seq`, carrying its orders.

## Strategy

On the kit's dev replay, buying strength near a coin's peak lost money
steadily, while buying a confirmed bounce after a deep pullback was
roughly break-even after fees — so this bot buys pullbacks, not breakouts:

- **Dip band** — price must be at 35–75% of its observed peak: well below
  the top, but not in freefall under a third of it.
- **Traction gates** — at least 2 SOL of real reserves on the curve, market
  cap between roughly 30 and 220 SOL (launch is ~28 SOL), at least 15
  trades from at least 8 distinct buyers, and the creator has not sold.
- **Flow confirmation** — in the last ~60 seconds, buy volume must be at
  least 0.35 SOL across at least 4 buys from at least 3 distinct buyers,
  at least 1.5x sell volume, with no single wallet making up more than
  62% of the buying, and price already turning up over that minute.
- **Sizing** — position size scales with the curve's real reserve (just
  under the 1%-of-real-reserve order cap), capped at 0.4 SOL, halved
  after a 30% equity drawdown, at most two fresh entries per batch and
  five open positions.
- **Exits** — bounces fade within minutes, so exits are fast: everything
  sold at +18%, a hard stop at -12%, a trailing stop once up 18%, plus
  flow-reversal, liquidity-drain and short time stops (3 minutes without
  progress, 6 minutes hard).
- **Guardrails** — re-entry into a coin is cooled down and capped, and if
  buying stalls for ~15 minutes while the bot is still short of the
  20-coin minimum bar, the entry gates relax so the bar stays reachable.
  Everything is deterministic: no clock, no randomness, ties broken by
  mint address, so two runs over the same replay agree byte for byte.

## Run

```sh
node main.ts < replay.ndjson
```

Node 22.18 or later runs the TypeScript directly; there are no
dependencies to install.

## Test

```sh
node test/smoke.mjs
```

Feeds synthetic `hello`/`batch`/`done` lines through the bot and checks
that every batch gets a well-formed reply, that a strong-momentum coin
triggers a buy, and that a collapsing position triggers a sell.
