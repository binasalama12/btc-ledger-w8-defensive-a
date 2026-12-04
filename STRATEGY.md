# Strategy — Defensive-A

Deliberately near-passive: exactly one trade in the whole window — at step 8 it buys the 8-step momentum leader at the 20% minimum size — sold at +1.5%, -1.5%, or after 16 steps, then BTC forever. The prize needs one filled trade; every extra trade pays fees and risks the drawdown multiplier, so this bot makes one small trade and stops.

## How decisions are made

The bot mirrors its account with the ledger's exact integer arithmetic (pBTC amounts, BigInt quantities, fills at the next candle's open of the same asset with the 0.3% fee, orders lapsing when the asset has no candle at the next step), so position sizes, trailing levels and the drawdown guard are computed on true holdings, never on estimates. It answers every candle line with exactly one decision and is fully deterministic.

## Practice result

Practice window: score 0.9993, final BTC 1.0001, worst drawdown 0.08%, 2 trades.
