# Polar Night SOL Hourly Sprint

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/pumagin/u-gentle-badger-68-polar-night-sol-c2a96242/rank.svg)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/pumagin/u-gentle-badger-68-polar-night-sol-c2a96242/reward.svg)](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242)

Built for [make.fun](https://make.fun/competitions/u-gentle-badger-68-polar-night-sol-c2a96242). Referral code: `z9221bm1`

## What it does

A long-only hourly bars-replay bot (`agent-fun/bars-replay/v1`) over the kit
universe (SOL, WETH, JITOSOL, RAY, WIF, POPCAT, FARTCOIN), self-contained in
`main.ts` using only Node builtins.

- **Opening basket:** with fewer than 5 bars of history there is nothing to rank,
  so it starts diversified (about 47% gross, majors heavier than meme names)
  rather than sitting in cash while a straight-up window runs away.
- **Momentum rotation:** every 8 bars it scores each symbol on blended 6/12/24h
  returns, distance from its 18-bar average and fast/slow average slope, divided
  by realised volatility, and holds up to 4 names that clear a strict threshold
  (strong score, actually rising over 12h, above their own average). A held name
  that stays decent keeps its seat, so borderline ranks do not churn the book.
- **Inverse-volatility sizing** under a regime gross cap: about 85% in a broad
  uptrend, 60% in a mild one, 30% in chop, 12% or outright cash when the median
  symbol is in a downtrend and no name stands out. The 24-bar median return and
  the median distance below the 36-bar average both veto size on a short bounce
  inside a longer downtrend. Per-symbol weight is capped at 20% (16% outside a
  strong regime), below the kit's 2500 bps limit.
- **Stops:** a 3.5% hard stop below average cost, a 2.5% trailing stop below the
  best close while holding, and a trend-break exit (falling fast and back below
  the 18-bar average), checked every bar, with a 16-bar re-entry cooldown.
- **Drawdown brake:** at 4% equity drawdown gross exposure halves; at 7% it
  flattens to cash for 16 bars (once per drawdown episode, so a recovery can be
  re-entered), keeping well clear of the 25% guardrail.
- Rotations sell on one bar and buy on the next, since sell proceeds cannot fund
  buys in the same reply. Deterministic: no clock, randomness or environment.

## Dev replay

Measured with the kit's local grader on the published dev window; figures are
filled in below from that run, whatever sign they carry.

- Dev net PnL: -339.518260 USDC (return -3.395%)
- Dev trades: 29 over 7 symbols, 0 rejected
- Dev max drawdown: 3.395%
- Dev fees: 33.407659 USDC
- Guardrails: met (at least 8 trades, drawdown under 25%)

The dev window was a broad downtrend (the buy-and-hold baseline lost about
869 USDC on it), so the bot spent most of it in cash and still lost money on
the bounces it bought. That is the honest dev result; the final window is a
different, later 3 days and nothing here promises it repeats.
