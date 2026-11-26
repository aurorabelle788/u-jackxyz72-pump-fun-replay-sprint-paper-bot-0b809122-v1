# Pump.fun Replay Sprint — Paper Bot, Real Ranking

![Competition](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)
![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/aurorabelle788/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122-v1/rank.svg)
![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/aurorabelle788/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122-v1/reward.svg)

Entry for the [Pump.fun Replay Sprint — Paper Bot, Real Ranking](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122) bounty on make.fun.

## Strategy

A deterministic paper-trading bot for the `agent-fun/replay/v2` harness. It trades
10 SOL of paper money over a 24-hour replay of pump.fun bonding-curve activity.

- **Entry — launch snipe.** A curve 0–3 slots after its `CreateEvent`, with real
  SOL reserves between 0.3 and 30 SOL, whose creator has not sold and whose own
  buys total at most 2.5 SOL, with at most 3 distinct non-creator buyers so far
  (a launch already swarmed by wallets is a dump in waiting) and sells by others
  under 20% of buys. One buy of up to 0.05 SOL per mint (capped at 1% of real
  reserve, never below 0.01 SOL), at most 5 open positions. The flip is fast on
  purpose: at launch the creator's buy and the first buyers push the price up
  first, and the bot sells into that pop instead of riding the coin down.
- **Exits:** take profit at +20% of cost, stop loss at −10%, a 10-slot max hold,
  and an immediate exit if the creator sells. Sells always exit the whole
  position.
- **Guardrails:** the bot paces itself against a 24-hour target (40 coins /
  160 fills) with tiny 0.02 SOL probe round trips, so it comfortably clears the
  20-coin / 0.01 SOL round-trip bar while keeping total exposure — and therefore
  drawdown — small.

Deterministic by construction: no clock, no randomness, no environment — only the
`hello` message and each `batch` the harness sends, iterated in order. Two runs
produce byte-identical action logs.

## Run

```sh
node main.ts
```

Node 22, standard library only; the `vendor/makefun-bot.ts` shim is the kit's
own SDK file, copied verbatim.

## License

MIT — see [LICENSE](LICENSE).
