# Pump.fun 6H Paper Sprint (Dec 24 Alpha) — Fresh-Launch Momentum Scalper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Auuuaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=entry)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/Auuuaa/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=entry)

A deterministic `pumpfun-replay/v2` bot (JSON lines on stdin/stdout, `main.ts`
at the repo root, Node stdlib only, no network, no randomness, no wall-clock
decisions). It replies with exactly one `{"type":"reply","seq":...,"orders":[...]}`
line per batch and exits 0 on `done`/EOF. Malformed or partial fields never
crash it.

## Strategy: fresh-launch momentum scalper

- **Universe:** young bonding curves only — created within roughly the last
  6,000 slots — with a real SOL reserve between 3 and 140 SOL (liquid enough
  to exit, not yet a mature curve). Completed/graduated curves are never
  bought and are exited immediately if held.
- **Entry signal:** accelerating buy flow. Over the last 150 slots the curve
  needs net buy flow of at least 0.8 SOL, at least 4 unique buyer wallets, no
  single wallet above 45% of buy volume, buy share of at least 65%, and net
  flow that is not collapsing versus the prior 150-slot window. Price must be
  climbing in a controlled way (recent momentum between -2% and +35%, and no
  more than 2.2x since birth), so already-parabolic curves and single-print
  pumps are skipped.
- **Sizing:** small score-scaled stakes of 0.05–0.15 SOL, always clamped by
  the hello caps (`max_open_positions`, `max_orders_per_batch`,
  `max_order_bps_of_real_reserve`) and by available cash with a small buffer.
  One entry per mint, ever.
- **Exits:** +18% take-profit, -12% stop-loss, a trailing stop once up 12%
  (exit on a 6% give-back from the peak), a 900-slot time stop (450 slots if
  still weak), immediate exit on strong net-sell flow reversal, and a full
  flatten once slot progress passes 50,000 of the ~54,000-slot 6h window.
  New risk stops after 46,000 slots of progress.
- **Breadth pacing (compliance):** the bot tracks distinct coins with filled
  buys against slot progress (front-loaded). Whenever it falls behind the
  pace needed for 24 distinct coins, it fires tiny 0.025 SOL probe
  round-trips on the deepest-reserve untouched curves with no dominant sell
  pressure and no price crash, exiting on the next batch after the fill (or
  sooner on ±4%). Probe count per batch scales with how far behind pace the
  distinct-coin count is, so sparse-batch replays still clear the bar. That clears the >=20 distinct-coin, >=0.01 SOL round-trip bar
  while risking only curve fees on the probes, and keeps drawdown far from
  the 50% limit since at most a handful of small positions are ever open.
