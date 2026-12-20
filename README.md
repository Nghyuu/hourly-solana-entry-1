# Hourly Solana Trading Bot Sprint — regime-switched basket bot

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Nghyuu/hourly-solana-entry-1/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Nghyuu/hourly-solana-entry-1/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

An automated hourly trading bot for the make.fun
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b).
It trades $10,000 of paper money across seven Solana assets (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars under the
`agent-fun/bars-replay/v1` line protocol: the harness sends `hello`, then one
`batch` of bars per hour, and the bot replies with `orders` that fill at the
next bar's open. Nothing is traded for real.

## Strategy

The seven assets are highly correlated, and every order pays a 10 bps fee,
5 bps modelled slippage, plus constant-product price impact against pool
depth — so rotating between assets on hourly signals mostly buys costs.
Instead the bot switches **gross exposure** slowly and holds a diversified
basket while invested:

- **Basket**: all seven assets, near-equal weights with a mild liquidity lean
  (SOL/WETH/JITOSOL heaviest), tilted modestly
  toward assets with stronger risk-adjusted 8/16/32 h momentum and
  EMA(8)/EMA(24) trend, each position capped under the 25% max-weight rule.
  Assets in a confirmed downtrend drop out of the basket.
- **Risk budget**: gross exposure follows market breadth (share of assets in
  an uptrend), the median 16/32 h trend, SOL's own trend, realised
  volatility, and an equity drawdown guard. It moves in limited steps at
  8-bar rebalances — near-fully invested in a broad uptrend, mostly cash in
  a downtrend, faster to de-risk when the regime collapses than to re-risk.
- **Starter basket**: partial size on the first tradable bar, so the bot
  participates if the window runs away immediately; the regime system then
  scales exposure up or down. Between rebalances only severe per-asset
  stops fire.
- **Fee-aware**: wide rebalance bands, a minimum trade size, and buys
  limited to cash on hand (sell proceeds from the same reply do not fund
  buys, per the protocol). Deterministic: no clock, randomness, environment,
  file, or network access — the same bars always produce the same orders.

## Run

Requires Node 22.18 or newer (the grader runs Node 22.23.4), no dependencies:

```sh
node main.ts
```

The bot reads newline-delimited JSON (`hello`, `batch`, `done`) on stdin and
writes one `reply` line per batch on stdout, echoing the batch `seq`.

## Practice score (dev window)

Measured with a local replay simulator built from the kit's dev bars
(next-bar-open fills, 10 bps fee, 5 bps slippage, pool-depth impact,
end-of-window flatten), since Docker is unavailable for `grade-local` here.
The dev window is 136 hourly bars in a broad downtrend; the final window is
72 hourly bars recorded after entries close.

| Run | Final equity | Return | Trades | Max drawdown |
| --- | ---: | ---: | ---: | ---: |
| This bot (full 136-bar dev window) | $9,568.69 | −4.31% | 46 | 4.33% |
| Buy-and-hold, equal weight all 7 | $9,135.23 | −8.65% | 7 | — |
| Buy-and-hold SOL only | $9,101.60 | −8.98% | 1 | — |
| Hold cash | $10,000.00 | 0.00% | 0 | 0.00% |

Over the nine overlapping 72-bar sub-windows of the dev data (the final
window's length), the bot averaged −1.42% against −2.87% for equal-weight
buy-and-hold and beat it in 7 of 9. On synthetic seeded regime paths
(up / down / chop / V / flat, 72 bars), it beat buy-and-hold in 54 of 96
runs with +1.63% average excess — strongly ahead in downtrends and chop,
behind in a steady strong uptrend, where holding the full equal-weight
basket from bar one is hard to beat after costs. No orders were rejected in
any local run, and two identical runs produced byte-identical order flow.

## License

MIT — see [LICENSE](LICENSE).
