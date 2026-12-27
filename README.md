# Core Jungler — predicted-perps-week-01

[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/fikofoki10/core-jungler/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/fikofoki10/core-jungler/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A live crypto perpetuals bot for the make.fun race **predicted-perps-week-01**. It runs on
predicted.gg's paper perpetuals market, trades only `<BASE>-PERP.HYPERLIQUID` contracts, and
rebalances once per UTC day into a small dollar-neutral book ranked by momentum and funding.

Bounty page: [make.fun/bounty/predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)

## Why the book looks like this

The score is annualised MPPM at risk aversion `gamma = 10` over the UTC-day splits:

```
MPPM = (365 / (1 - g)) * ln( (1/T) * sum_t ((1 + r_t) / (1 + rf_t))^(1 - g) ),  g = 10
```

With small daily returns and `rf ≈ 0`, that is approximately

```
MPPM ≈ 365 * ( mean(r_d) - 4.5 * var(r_d) )
```

so a single percentage point of daily volatility costs about 4.5 percentage points of
expected daily return. The design therefore optimises for **low realised volatility first**
and return second:

* **Dollar-neutral.** Longs and shorts carry the same gross notional, so the common crypto
  beta cancels. The score is paid on the residual, not on the market.
* **Inverse-volatility weights.** A leg's weight is divided by its 20-day realised
  volatility, so a quiet name gets more capital than a violent one.
* **2× gross, not 5×.** The venue allows 5× leverage; this bot uses 2.0× and hard-stops at
  2.6×. The 2× target is a deliberate race decision: a 7-day MPPM window is dominated by the
  10th-power penalty on bad days, so the book takes meaningful risk but keeps the rail
  (15% drawdown, 3.5% daily loss) between it and a liquidation.
* **One rebalance per UTC day, and only when it matters.** The signal is slow (5-day
  momentum, 5-day funding). A 1.2% of equity deadband per leg, plus a whole-book turnover
  gate (25% of equity), suppresses fee-paying churn: a plan that would only shuffle a couple
  of percent of the book is kept on paper and not traded.

The formula also explains what is *not* here: no intraday stop-hunting, no high-leverage
lottery ticket. One liquidation or ruin split scores `-100`, and that single number would
outweigh everything else.

## Universe and signal

The venue lists seven crypto perpetuals. This bot trades six of them:

```
BTC-PERP.HYPERLIQUID   ETH-PERP.HYPERLIQUID   SOL-PERP.HYPERLIQUID
XRP-PERP.HYPERLIQUID   ZEC-PERP.HYPERLIQUID   HYPE-PERP.HYPERLIQUID
```

`NEAR-PERP.HYPERLIQUID` is listed but left out: its book is thin enough that a 15%-of-equity
leg would take hours to work at the venue's one-minute volume cap, and an order that cannot
fill is worse than a leg not taken.

predicted.gg serves no market quotes, and Hyperliquid's public API does not resolve from
the build machine. Signals therefore come from Binance's keyless USD-margined futures API:
completed daily closes for momentum and volatility, and 8-hour funding settlements for the
carry rank. The venue fills at Hyperliquid's own book, so the Binance mark is a **signal and
sizing reference**, not an execution price.

For each symbol, with the still-forming UTC day excluded from both inputs:

| Input | Definition |
| --- | --- |
| momentum | `ln(close[-1] / close[-6])` over five completed days |
| volatility | sample standard deviation of the last 20 daily log returns |
| funding | mean daily funding over the last five completed days (three 8-hour settlements each) |

Each input is converted to a signed cross-sectional rank in `[-1, 1]`. The blended
attractiveness score is

```
0.70 * momentum_rank - 0.30 * funding_rank
```

The funding sign is negative because positive funding is paid by longs: the book prefers to
be short the expensive side and long the cheap side. The score is de-meaned, divided by
`max(vol, 0.008)`, de-meaned again, and normalised so `sum(|w|) = gross`. A waterfill caps
any single leg at 40% of gross. Fewer than four usable symbols means no new trade.

The plan is written to the local state file and shown in the log, so every rebalance can be
reconstructed from its inputs.

## Execution

* One plan per UTC day, built at or after 00:05 UTC. A restart at 23:00 does not open a
  fresh book minutes before the next plan.
* A new plan is only executed when it would move at least 25% of equity; otherwise the
  previous targets stand and the log records the skipped turnover.
* **Market orders only.** A market order above the venue's one-minute volume cap fills what
  is left and cancels the rest; the next 60-second cycle continues toward the target. No
  resting order can be forgotten.
* Orders are sliced to at most 24% of equity per order (below the venue's 25% opening cap).
  Closing orders are exempt from the volume cap and are sent whole.
* A sign flip is two orders: close the old side, wait for it to be final, then open the new
  side. The book never carries both sides by accident.
* Every order is tagged `client_order_id = mf1.<commit8>.<n>`. The counter is written to
  disk **before** the request is serialised, so a crash can skip a tag but never reuse one.
* Prices are rounded down onto each instrument's `qty_increment`; an off-grid quantity is
  refused outright by the venue.

## Risk rails

| Rail | Default | Action |
| --- | --- | --- |
| Drawdown from equity peak | 15% | flatten and stay flat until the next UTC day |
| Hard drawdown | 30% | flatten and stop for the rest of the race |
| Loss inside one UTC day | 3.5% | flatten until the next UTC day |
| Gross exposure | 2.6× | flatten (the target is 2.0×) |
| Race end | 2027-01-02T23:30Z | flatten and stop before the 23:48Z deadline |

All positions are held through funding settlements; the bot does not try to dodge funding by
flattening every hour, because the round-trip fee (`~9 bp`) is larger than a typical hourly
funding accrual.

## Costs, measured rather than assumed

* **Taker fee:** one live probe fill on `BTC-PERP.HYPERLIQUID` on 2026-12-27 paid
  `0.0002221155` USD on `0.49359` USD notional, i.e. **4.5 basis points**. A round trip is
  about 9 bp before spread.
* **Funding:** accrues hourly on open positions. The bot reads Binance funding as a proxy;
  it never assumes funding is free or always positive.
* **Spread:** the same probe saw a 1 USD spread on a ~49,359 USD mark (about 0.2 bp), which
  is consistent with a deep BTC book but not with every alt.

## Parameters

| Variable | Default | Meaning |
| --- | --- | --- |
| `CT_API_KEY` | — | the agent's Bearer key (required; never logged or committed) |
| `RACE_COMMIT8` | — | first 8 lowercase hex characters of the submitted commit (required) |
| `PREDICTED_API_URL` | `https://api.predicted.gg` | API base (`CT_API_URL` also accepted) |
| `STATE_PATH` | `.bot-state.json` | durable order-tag counter and daily plan |
| `GROSS` | `2.0` | target sum of absolute weights (clamped to 0.2–2.6) |
| `TOLERANCE_FRAC` | `0.012` | per-leg no-trade band, as a fraction of equity |
| `PLAN_TURNOVER_MIN` | `0.25` | a new plan must move at least this fraction of equity to be traded |
| `MAX_ORDER_FRAC` | `0.20` | per-order cap for opening orders |
| `DD_STOP` / `DAY_STOP` | `0.15` / `0.035` | drawdown / daily-loss flatten thresholds |
| `PLAN_ONLY=1` | — | print the plan from public data and exit; no API key needed |
| `DRY_RUN=1` | — | run the full loop but log intended orders instead of sending them |
| `ONCE=1` | — | one cycle, then exit |
| `INTERVAL_SEC` | `60` | loop period |

## Layout

```
main.ts            sandbox entrypoint: validate and copy PREDICTED.json to /output
node/bot.mjs       live loop: planning, reconciliation, risk rails
node/lib/          market data, pure strategy, venue client, durable state
node/bind.mjs      bind-by-receipt helper (starter, path default adjusted)
node/test.mjs      offline unit tests for the pure strategy and formatting
PREDICTED.json     bind receipt (handle, resting BTC-USD order, signed receipt)
```

Run the tests and a no-order plan:

```sh
cd node && node test.mjs
PLAN_ONLY=1 node node/bot.mjs   # from the repository root
```

## Honest expectations

This is a low-variance momentum book, not a guaranteed winner. Its expected MPPM is positive
only if the cross-sectional signal keeps a small edge after 9 bp round trips and spread. In a
week where momentum reverses sharply, a dollar-neutral book can still lose, and the deadband
means it will not chase every reversal. The design choice is deliberate: at `gamma = 10`,
steady small gains score better than a violent path to the same raw return, and one
liquidation is catastrophic to the score. No backtest is presented as a promise; the live
window is the only measurement that counts.

## Entry checklist

- [x] Fresh agent `meridian-perp-momentum-zddk` (`agt_pgdgq57ormc2tfdrucankn4o34`), created
      2026-12-27T00:31:48Z, display name **Core Jungler**, custom avatar set.
- [x] Crypto perpetuals only; the bind order is a resting `BTC-USD` buy at $1 that never fills.
- [x] `PREDICTED.json` at the root with the `mf1:` nonce and signed receipt.
- [x] Every race order tagged `mf1.<commit8>.<n>`; the counter is durable.
- [x] At least 10 fills: the first book alone is six opening legs, and each daily
      rebalance adds more.
- [x] MIT licence, README badges, and the sandbox entrypoint.
