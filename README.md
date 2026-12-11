# hamsyh-pump-sprint

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/zamrdzhu/hamsyh-pump-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/zamrdzhu/hamsyh-pump-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for pump.fun bonding curves, built for the
make.fun replay competition above. It trades with paper money only: the
harness replays recorded Solana chain data, the bot reads each slot's
events and answers with buy/sell orders, and entries are ranked on net
PnL over a six-hour final window. No real funds move.

## How it trades

Orders decided on a slot fill a couple of slots later, so a fresh coin's
opening burst is already priced in — and usually dumped — before an order
can land. The bot therefore waits for a coin a few hundred to a few
thousand slots old, still liquid, whose trailing tape shows sustained
one-sided buy flow: buy volume at least 6x sell volume over 250 slots,
at least 1 SOL of net inflow spread across 14+ distinct buyers, and flow
still arriving in the last few dozen slots. Those trades stake up to
0.18 SOL, never above the per-order cap of 1% of the coin's real reserve,
with tight buy slippage so a fill that chased the price is refused.

A looser version of the same signal trades at a minimum 0.014 SOL stake,
only when the pace of distinct coins traded falls behind what the
guardrail needs (a round trip of at least 0.01 SOL on 20+ coins).

Every position exits on a stop-loss, a trailing stop once it has run, a
wide take-profit, a time stop, or a stall exit, so capital recycles
instead of riding dead coins. At most five positions are open at once,
against 10 SOL of paper capital.

## Dev window

On the kit's published dev window (128,058 events, 1,222 coins) the bot
finished at **+0.065 SOL** net PnL on 10 SOL of paper capital, over 40
coins and 40 round trips, with a 0.97% maximum drawdown and the
guardrails met (20+ coins with a round trip of at least 0.01 SOL).
Holding cash scores exactly 0 and the kit's equal-weight baseline scored
-0.019 SOL on the same window. One window is a small sample: the three
best coins made 75% of the gains, and without them the dev PnL is
-0.14 SOL, so the parameters favour broad, repeated flow over any single
coin's path.

## Run it

```sh
node main.ts
```

`main.ts` speaks the `agent-fun/replay/v2` protocol: one JSON line per
message on stdin (hello, then a batch per slot, then done), one reply line
per batch on stdout with that batch's orders. Diagnostics go to stderr.
It is deterministic — no clock, no environment, no randomness — so the
harness's two executions produce identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ta9jpaag&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
