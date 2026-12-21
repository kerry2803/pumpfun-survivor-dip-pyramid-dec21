# Survivor Dip-Pyramid — Pump.fun 6H Paper Sprint (Dec 21)

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/kerry2803/pumpfun-survivor-dip-pyramid-dec21/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/kerry2803/pumpfun-survivor-dip-pyramid-dec21/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
on [make.fun](https://make.fun). Paper money only; no real funds are traded.

## Strategy

A deterministic multi-sleeve bot for the `pumpfun-replay` / `pumpfun-forward-6h`
template (10 SOL paper capital, ranked by net PnL):

- **Survivor sleeve (main size):** curves that still hold at least ~30 SOL of real
  reserve after pulling back 29–58% from their recent (2,500-slot) high, with
  buyers still stepping in. Positions are built as a dip-pyramid: later tranches
  are added only at deeper dip steps below the first entry, hard-capped per coin.
- **Mid sleeve (small):** older curves with 12–28 SOL reserve dipping 30–50%,
  at most two open.
- **Probe sleeve (tiny):** minimum-cost round trips paced by elapsed block time
  so the run clears the ≥20 distinct-coin guardrail early.

Exits are take-profit, a trailing stop once up, a hard stop, a creator-dump exit,
or a time limit. An equity drawdown throttle halves new size past ~9% drawdown
and stops new risk past ~16%. Parameters sit in the middle of a flat region of a
dev-window sweep, not at its peak.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node ≥ 22.18), speaks agent-fun/replay/v2 on stdin/stdout.
- `strategy.ts` — the strategy; a pure function of the batch stream.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.

No network, no clock, no randomness, no secrets: two executions on the same
window produce byte-identical action logs.
