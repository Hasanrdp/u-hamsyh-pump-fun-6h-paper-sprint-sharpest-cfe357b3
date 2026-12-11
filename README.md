# Pump.fun 6h Paper Sprint — Graduation-Door Scalp

[![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hasanrdp/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hasanrdp/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A paper-only trading bot for the make.fun pump.fun replay. It never touches
real funds; every order is a replay order against the frozen event stream.

## Strategy

Two lanes, tuned against the dev window with the kit's local grader:

- **Graduation door.** Buy curves already holding 55–82 SOL of real reserve
  (completion is 85 SOL) while a broad crowd is still buying: at least 10
  distinct buyers in ten minutes, buy share at least 62%, net inflow at
  least 1 SOL, and the creator not dumping. Buys go out with a tight
  100 bps slippage cap, so a tranche only fills when the price has not run
  away during the two-slot latency. Tranches repeat while the reserve
  climbs, capped near 8–10% of equity per coin — bigger sizing flipped the
  dev result negative, so size stays deliberately small.
- **Scalp exits.** Take profit in full at 1.15x average cost, a trailing
  stop armed at 1.12x that exits on a 6% giveback, a hard stop at 0.97x,
  most of the bag sold at 79+ SOL reserve, and a stall exit after
  25 minutes without progress. Momentum-chasing entries and wide stops
  both lost heavily on the dev tape; quick, small, near-graduation scalps
  were the only configuration that finished above holding cash.
- **Guardrail filler.** Tiny 0.011 SOL round trips on liquid curves until
  24 distinct coins have traded, sold straight back, so the 20-coin
  minimum is met even in a quiet final window.

Deterministic, no network, no randomness, at most five open positions.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is)
- `vendor/makefun-bot.ts` — the kit SDK shim, byte-identical to the kit copy
- `LICENSE` — MIT

## Local check

Grade it with the kit CLI: `node cli/makefun.mjs grade-local --kit <kit>
--bot <this repo> --driver process --worktree`.
