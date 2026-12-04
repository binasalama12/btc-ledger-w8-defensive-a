# btc-ledger-w8-defensive-a

[![make.fun · BTC Ledger](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/binasalama12/btc-ledger-w8-defensive-a/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/binasalama12/btc-ledger-w8-defensive-a/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Deliberately near-passive: exactly one trade in the whole window — at step 8 it buys the 8-step momentum leader at the 20% minimum size — sold at +1.5%, -1.5%, or after 16 steps, then BTC forever. The prize needs one filled trade; every extra trade pays fees and risks the drawdown multiplier, so this bot makes one small trade and stops.

Practice window: score 0.9993, final BTC 1.0001, worst drawdown 0.08%, 2 trades. See [STRATEGY.md](STRATEGY.md) for the full description.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/btc-ledger/v1` on stdin/stdout: one JSON candle line in (ETH, SOL and RAY quoted in BTC, 15-minute candles), one JSON decision line out. Node 22, standard library only, no network, no wall clock, fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=p1pedvy0&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
