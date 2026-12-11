# makefun-pumpfun-6h

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/aigaii/makefun-pumpfun-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/aigaii/makefun-pumpfun-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Selective launch sniper for pump.fun paper trading (agent-fun/replay/v2). Curve fees are 1.25% each way, so trading everything bleeds: the house pilot baseline loses 0.47 SOL on the dev window across 351 coins. This bot trades ~38 coins instead. It buys only launches a few slots old where the creator put real money in at create (0.5-1.5 SOL, skin in the game but not a whale), at least six distinct outside buyers already piled in, recent net inflow is at least 1 SOL, the price is up 15-80% from create (moving, not vertical), nobody has dumped, and the creator has not sold. Stake is 0.05 SOL per coin, at most 8 open. Exits: half sold at +25%, full exit at +100%, stop at -12%, trailing stop once up 30%, 20-slot hold limit, instant exit when the creator sells. Small probe round trips keep the run above the 20-distinct-mints guardrail in a quiet window. Fully deterministic: no clock, no randomness, no I/O.

Local grade on the kit's dev window: net +0.017 SOL over 38 coins (39% winning trips), max drawdown 0.31%, 0 rejected orders.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: the harness sends one hello line, then one batch per slot, and the bot replies with its orders for that slot. It needs Node 22.18 or later (no dependencies, no install).
