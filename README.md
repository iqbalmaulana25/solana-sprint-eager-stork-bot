# Solana Sprint Eager Stork Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/iqbalmaulana25/solana-sprint-eager-stork-bot/rank.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/iqbalmaulana25/solana-sprint-eager-stork-bot/reward.svg)](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the **[$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/competitions/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)** competition on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour replay of Solana pump.fun memecoin data; places go by net PnL in SOL, best first, and the single winner takes the $2 prize (net PnL must be above 0, i.e. beat holding cash).

## Strategy

Simple and robust on purpose — the dev window is one small sample, so the bot avoids overfitting to its coins:

- **Momentum entry:** a coin becomes a buy candidate only once it is mature (300+ slots since its `CreateEvent`) and its recent 40-slot tape shows real buying — net SOL inflow, at least 3 buys from at least 3 distinct wallets, price up 5–150% and sitting near its window high, with net inflow accelerating into the newer half of the window.
- **Fixed size:** one 0.12 SOL buy per coin, no pyramiding. False starts cost little; the bot never concentrates in a single runner. At most 5 positions open at once.
- **Exits:** whole-position sell on the first of stop-loss −18% vs cost, take-profit +35%, a 25% trailing stop (arms once the position peaks +10%), or a 1,000-slot max hold. Curves that complete are closed by the replay.
- **Guardrail pacing:** the run needs round trips on at least 20 coins, so if filled coins lag the slot pace the bot opens tiny 0.02 SOL probe round trips on liquid curves until it is back on pace.
- **Deterministic:** no clock, no environment, no randomness — decisions come only from the replayed batch stream, so the two grading executions produce identical action logs.

## Layout

- `main.ts` — the entrypoint (run by the grader as `node /bot/main.ts`); strategy included.
- `vendor/makefun-bot.ts` — the kit's replay-v2 bot shim, copied byte for byte from the competition kit.
- `.makefun/owner.json` — claim file naming the entry's payout wallet.

## Local grading

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/solana-sprint-eager-stork-bot --driver docker
node cli/makefun.mjs grade-local --kit . --bot /path/to/solana-sprint-eager-stork-bot --driver docker --stress
```

## License

MIT — see [LICENSE](LICENSE).
