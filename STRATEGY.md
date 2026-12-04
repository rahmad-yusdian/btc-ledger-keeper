# STRATEGY.md — BTC Ledger keeper

## Idea

Keep the most BTC while giving back the least. The score is
`final BTC × (1 − worst drawdown)`, so a bot that rides every wiggle pays the
0.3% fee on each trade and digs its own drawdown, while a bot that never trades
keeps 1 BTC but ranks below every entry that traded. This bot trades rarely,
only on confirmed trends, and defends the equity peak hard.

## Signals (per asset: ETH, SOL, RAY, each quoted in BTC)

- **EMA-8 / EMA-32 crossover of the close.** Enter only when the fast EMA is
  above the slow EMA *and* the close is above the fast EMA, after at least 32
  closes so the slow EMA is warmed up.
- **Exit** when the fast EMA falls below the slow EMA, or the close trails 3%
  below the highest close since entry (trailing stop), or total equity falls
  0.25% below its peak (equity drawdown guard — sells every position).
- **Position size:** buy 20% of total holdings per entry, one position per
  asset at most; sell 100% on exit.

## Ledger

The bot simulates its own ledger exactly, in integer pBTC arithmetic: BTC
balance, positions, pending orders, the 0.3% fee, and the floor rules from
RULES.txt. An order decided on a line fills at the open of that asset's next
candle; if the next line for the asset is later than one step, the order was
rejected (no candle) and nothing changes. Total holdings E is the balance plus
every position valued at its latest close, and the equity peak is tracked
against E. A buy is only placed when its spend fits the free balance after
other pending buys.

## Determinism

No randomness, no clock, no network, no I/O besides stdin/stdout. Every
decision is a pure function of the candles seen so far, so the two grading
runs always agree. An unreadable line is answered with a hold.

## What it does not do

No leverage, no shorting, no volume (the feed always sends `"0"`), no
cross-asset hedging beyond the per-asset signals and the shared equity guard.
