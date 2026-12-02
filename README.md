# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/minhvo7332/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/minhvo7332/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Quantile-Fan Momentum v1: a bot that trades NVDAX and TSLAX (tokenized US stocks on Solana) minute by minute on 1-minute on-chain prices, for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty ($100 in USDC).

## Method

Two signals, both scaled by trailing realised volatility (the "quantile fan"):

- **MOM (NVDAX only):** 60-min log return above 1.1x the 60-min realised vol, with 60-min vol at least 0.2% and no sharp 15-min drop. TSLAX momentum is excluded by evidence: it loses standalone on the dev window.
- **DIP:** 15-min log return below -2.0x the 15-min realised vol while the 60-min return is still positive — a pullback inside an uptrend, not a falling knife.

Scale-in: up to 4 legs per symbol, each 12.5% of equity (50% target / 4 legs), at most one new leg per bar, momentum legs at least 15 bars apart. Exits per leg: take profit +2.0%, stop loss -0.6%, trailing stop 0.9% below the leg's peak value, max hold 240 bars, 10-bar cooldown per symbol after any exit.

QQQX/SPYX are not traded: their 60-min realised vol sits below the ~0.42% round-trip cost, so no 1-minute signal can clear costs there.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see the kit's `sdk/makefun-bars.ts`, vendored byte-identical under `vendor/`). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## Dev-window result (kit grade-local, process driver)

See `BUILD_LOG.md` for the full log. Backtest (exact fill model): net PnL +$18.07, 37 trades, max drawdown 0.7% on the dev window 2026-12-01 04:00 → 2026-12-02 04:00 UTC — clears the dev gate (PnL > 0) and the 20-trade / 25%-DD bar.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vtp8qmbj&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
