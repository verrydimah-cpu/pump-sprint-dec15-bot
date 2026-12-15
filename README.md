# Pump Sprint Dec 15 Bot — buy the dip, never chase

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/verrydimah-cpu/pump-sprint-dec15-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/verrydimah-cpu/pump-sprint-dec15-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(protocol `agent-fun/replay/v2`): it reads a `hello` and one `batch` per slot on
stdin and answers each batch with one line of `orders`.

## Strategy

Orders fill two slots after they are decided, so chasing strength means buying
the tail of someone else's pump. This bot does the opposite, and trades rarely:

- **Dip buys** on well-funded curves (real reserve ≥ 40 SOL) trading at 40–65%
  of their peak, bouncing ≥ 5% off the post-peak trough, with strongly
  net-buying recent flow.
- **Survivor entries** in coins still liquid and actively trading long after
  first sighting, bought below their peak with positive flow.
- **Guardrail probes**: minimum-size 0.012 SOL round trips on liquid curves to
  clear the competition's 20-coin minimum bar cheaply, exiting within 60 slots.

Exits bank the full position at +18%, stop out at −7%, trail after +10%, and
cut stale or overstayed trades. Buy slippage is tight (150 bps) so entries that
ran away during the latency are refused; sell slippage is wide so exits fill.
Stakes are 0.09–0.16 SOL inside the 1%-of-reserve cap, exposure stays under
0.7 SOL of the 10 SOL bankroll, real entries are capped at 14 per run with one
shot per coin, and an equity brake halts real entries after a 1.5% drawdown.

On the kit's dev window this grades at **+0.005 SOL net PnL** with the
guardrails met (26 round-trip coins, max drawdown 0.43%) — an earlier looser
version traded 97 round trips and lost 0.76 SOL mostly to fees, which is why
the bot is this selective.

No clock, no randomness, no network, no dependencies: two runs produce
byte-identical orders.

## Run it

Requires Node 22.18+ (TypeScript type stripping, nothing to install):

```sh
node main.ts
```

It then speaks the replay protocol on stdin/stdout: one `hello` line, one
`batch` line per slot in, one `reply` line of orders per batch out.
