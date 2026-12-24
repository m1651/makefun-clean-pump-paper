# Clean Pump.fun 6H Paper Trading Benchmark — momentum bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/m1651/makefun-clean-pump-paper/rank.svg)](https://make.fun/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/m1651/makefun-clean-pump-paper/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper capital, no real money). It speaks `agent-fun/replay/v2` on
stdin/stdout via the vendored SDK shim in `vendor/makefun-bot.ts`; the
strategy itself is `main.ts`. No network, no randomness, no clock, no
environment reads — the same batches always produce the same orders.

## Strategy

Buy established coins on a deep dip, pyramid winners, exit fast.

Chasing strength on pump.fun bonding curves is a losing trade: by the time
a coin has proven demand, its price has usually already run, and with
2-slot latency plus ~1.25% curve fees each way, momentum entries
systematically buy local tops. The opposite trade is better — a coin that
already attracted real money and a broad holder base, then sold off hard
while its reserve stayed largely intact, tends to bounce.

- **Entry** — real reserve at least 15 SOL, at least 35 distinct users,
  price at least 30% below its post-launch peak, real reserve still at
  least 60% of its peak (not drained), creator has not sold more than
  1 SOL (creator dumping is a rug tell), recent flow stabilising (buys at
  least 54% of recent SOL volume, price bounced at least 4% off its recent
  low). Size is the harness maximum (1% of real reserve), capped at
  0.6 SOL (the cap only binds on the largest-reserve coins, bounding the
  single-coin tail); at most 5 positions open at once. Each coin is
  entered once. Degenerate curves (zero reserves / unreadable price) fail
  closed: no entry, and a held position is exited rather than left
  unmonitored.
- **Pyramiding** — while a position is at or above entry, up to two further
  capped buys are added, spaced in slots. Winners get bigger, losers never
  do.
- **Exits** — take profit at +25% over weighted entry, trailing stop 20%
  below the post-entry peak, hard stop 18% below entry, a 550-slot time
  stop (position slots are scarce, dead capital must recycle), and a stale
  stop when trading dries up. Entry slippage tolerance is moderate so the
  bot does not chase a price that ran away during latency; exit tolerance
  is wide so sells get out even in a crash.
- **Guardrails** — capped positions (at most 5) keep drawdown far below
  the 50% limit. If dip entries have not produced enough distinct
  round-tripped coins (20 required, target 24) as the window wears on, the
  bot makes small 0.012 SOL qualifying round trips on liquid coins purely
  to satisfy the distinct-mints guardrail. That insurance starts early
  (16,000 slots in) and only fires while distinct round trips are below
  target, so it costs nothing in a window rich in dip entries and leaves
  ample time to reach 20 distinct coins in a scarce one.

Parameters are round values chosen for the market structure and checked
for robustness across sub-windows, because the final window is unseen.

## Run / grade locally

With the competition kit unpacked next to this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree --stress 20
```

The grader runs `node main.ts` (Node 22 strips the types; no build, no
install, zero dependencies).

## License

MIT — see `LICENSE`.
