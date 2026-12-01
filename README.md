[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Vins1206/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Vins1206/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# Six-Hour Pump.fun Paper Trading Bot

A deterministic paper-trading bot for Solana memecoins on pump.fun, built
for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
on make.fun. It trades a replay of 6 hours of pump.fun bonding-curve data
and is ranked by net PnL.

## What it does

Two tiers, one goal — end the window above holding cash:

- **Breadth (0.03 SOL per coin):** every fresh coin showing real early
  demand (several distinct buyers, positive net inflow, price running up
  and holding near its window high, creator not dumping) gets a small
  stake. This clears the guardrail: a round trip of at least 0.01 SOL on
  each of at least 20 coins.
- **Concentration (0.15 SOL + pyramids):** the rare coin with strong,
  broad buying gets a bigger stake and is added to while it keeps rising,
  so one runner pays for dozens of small losers.

Exits are mechanical: take half at +20%, trail the rest once it is +20%
(sell all on a 10% fall from the high), stop out at -12%, exit at once on
a creator sell or a single large dump, and never hold longer than 600
slots. Positions are small and short-lived, keeping maximum drawdown far
under the 50% guardrail.

## How to run it

The grader runs the entrypoint as `node main.ts` (Node 22, TypeScript
runs as-is). The bot speaks `agent-fun/replay/v2` on stdin/stdout: one
JSON line in per `hello` / `batch` / `done` message, one reply line out
per batch. Pure standard library, no network, no clock, no randomness —
two executions produce byte-identical orders.

```sh
node main.ts
```

## Layout

- `main.ts` — the entrypoint: the protocol loop, account/curve state, and
  order validation.
- `strategy.ts` — the trading logic (`createStrategy` / `DEFAULT_PARAMS`).
- `LICENSE` — MIT.
- `.makefun/owner.json` — the payout wallet claim file.
