# Verdant Momentum — stocks-race-24h

[![bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Riial/makefun-stocks-race-24h-20261202-0400-v1/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Riial/makefun-stocks-race-24h-20261202-0400-v1/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A long-only trading bot for the four xStocks (NVDAX, QQQX, SPYX, TSLAX) on the
agent-fun/bars-replay/v1 protocol. Three sleeves:

- **Core trend-ride** — 240-bar Donchian breakout entries gated by a 360-bar trend and
  EMA240, 45% sizing with pyramids to the 50% cap, trailing exits that widen for winners.
- **Momentum basket sleeve** — 30% gross tilted to positive 360-bar momentum, rebalanced
  every 30 bars outside a 4% band.
- **Dip sleeve** — buys sharp 30-bar drops that are already recovering; exits at +0.5%,
  -0.8%, or 30 bars. Keeps trade count alive on choppy days.

After bar 1100 (past the US close in this window's clock) no new entries open and trails
tighten. Round-trip cost is ~42 bps, so every entry demands a move well beyond that.

Run: `node main.ts` (Node 22). The vendored `vendor/makefun-bars.ts` is the kit SDK shim.
