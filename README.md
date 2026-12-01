# Graduation Ride 50 — 6-Hour Solana Memecoin Paper-Trading Bot

![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mfahmiq/solana-sprint-6h/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mfahmiq/solana-sprint-6h/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for the [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) on make.fun. A `main.ts` bot (Node 22) that trades 10 SOL of paper money on a 6-hour replay of Solana memecoin bonding-curve data. Places go by net PnL in SOL, best first; the prize needs a net PnL above holding cash.

## Strategy — ride the graduation, don't chase the push

A graduation pays a fixed ~14.7x from the create price, but the run to completion happens inside **one slot** for ~75% of completers: a coordinated push of escalating buys that takes a curve from ~5 to 85 SOL of real reserves in a single 400 ms slot. With 2 slots of latency a bot can never chase that push — it must already be holding when it happens.

Completion odds rise steeply with real SOL (~5% at 3 SOL, ~21% at 20 SOL, ~46% at 40 SOL, ~54% at 45 SOL, ~74% at 60 SOL), while the upside left shrinks (from 45 SOL the median completer still runs ~2.2x to its peak; from 60 SOL only ~1.1x). The **45–75 SOL band** is the sweet spot: better-than-even completion odds with real upside left. Completers that cross 45 SOL essentially never dip below entry afterwards, while non-completers crater — so the trade is: buy the band, take profit fast on runners, cut fakes at −10%.

**Rules:** buy once real SOL sits in [45, 75] *and* the last-100-slot tape shows a live, broad-based rise (net +1 SOL inflow, ≥3 buy trades from ≥5 distinct buyers, price up but ≤+150%, within 3% of the window high). First buy 0.2 SOL, pyramid 0.1 SOL into strength only, up to 0.4 SOL per coin. Exit whole on +40% take-profit, −10% stop, a −20% trailing stop armed at +8%, or 3,600 slots held. One entry per coin, 300-slot cooldown. A 0.02 SOL probe round-trip filler keeps the run above the 20-coin guardrail.

## How it was chosen

42 candidate strategies (graduation rides, momentum, mean reversion, launch sniping, broad spray-and-hold, breakouts, velocity, hybrids) were run through the kit's local replay engine on the full 24-hour dev window plus seven overlapping 6-hour windows, ranked by the brief's own criteria in weight order: guardrails first (≥20 coins with a ≥0.01 SOL round trip, max drawdown ≤50%), then net PnL, then robustness (positive 6-hour windows, PnL at 2× fees). On that panel this entry was the only candidate with a positive full-window PnL in the local sim and a positive 6-hour window; everything else (including the house momentum pilot at −9.4 SOL / 95% drawdown) lost. The official grader scores it −0.074 SOL on the dev window (see below) — within the failed-tx noise of the sim's +0.007 — and it remains the best-scoring candidate on the criteria above.

## Local verification (kit dev window)

Official kit grader (`grade-local`, process driver, two executions reproduced
byte for byte — deterministic):

| Metric | Value |
|---|---|
| Net PnL (full 24 h dev window) | **−0.0740 SOL** (90% interval −1.16…+0.95 SOL) |
| Net PnL at 2× fees | −0.3405 SOL |
| Fills / coins / round trips | 192 / 52 / 82, win rate 14.6% |
| Max drawdown | 6.6% (guardrail: ≤50%) |
| Guardrails | **met** — 52 coins hold a round trip ≥0.01 SOL, drawdown ok |
| Curve + tx fees | 0.2499 SOL + 0.0204 SOL |

The local sim port scored the same strategy at +0.007 SOL on the same window;
the ~0.08 SOL gap is the failed-transaction draw (2% of txs fail at random:
the sim saw 3 failed, the grader 2, on different orders) plus fee edge
cases — the strategy's PnL is concentrated (top 3 coins = 43% of gains), so
one fill flipping changes the total. On the tournament panel (seven
overlapping 6-hour windows, same sim) this was still the best candidate:
the only one with a positive full-window PnL and a positive 6-hour window
(best +0.091 SOL), lowest drawdown of any graduation rider, 51 qualifying
coins. No candidate showed a robust edge on the dev window — the final 6-hour
window is a fresh sample, and this bot is the one with the best combination
of low bleed (6.6% max drawdown) and completion upside (it held 7 of the
dev window's 35 completers).

Run it yourself with the kit's grader (process driver):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the bot (Node 22, TypeScript run as-is; no dependencies beyond the vendored SDK)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, byte-identical, as the baselines ship it
- `LICENSE` — MIT

No secrets, no network, no environment variables: everything the bot runs is in this repository. Deterministic by construction (no clock, no randomness, no I/O), so the two graded executions produce byte-identical action logs.
