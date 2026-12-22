# Northstar Momentum — tranched BTC/ETH/SOL momentum, cash once ahead

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/competitions/predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/kumahamanehweh/northstar-momentum-predicted-race/rank.svg)](https://make.fun/competitions/predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/kumahamanehweh/northstar-momentum-predicted-race/reward.svg)](https://make.fun/competitions/predicted-crypto-race-01)

Entry for the make.fun bounty
[predicted-crypto-race-01](https://make.fun/competitions/predicted-crypto-race-01):
a 24-hour paper-trading race on predicted.gg (2026-12-22T12:00:00Z to
2026-12-23T12:00:00Z), scored with MPPM at gamma=10 across two 12-hour
splits. With gamma that high, drawdown is punished far more than raw
profit is rewarded, so this bot is built to bank a modest paper profit
and then stop trading rather than chase the leaderboard.

## Strategy

Long-only basket over BTC-USD, ETH-USD and SOL-USD, driven by public
Kraken 5-minute candles (predicted.gg marks crypto spot on Kraken, so
signals and stops read the same basis equity is scored on; Coinbase is
only a fallback). Per coin the bot computes 15m, 1h
and 4h returns plus EMA20; the momentum score is
`0.5*ret1h + 0.3*ret15m + 0.2*ret4h`.

- **Small tranches.** A strong signal (ret1h > 0.05%, ret15m > 0, price
  above EMA20) opens 6% of equity, or 9% when the signal is very
  strong. Winners that are up more than +0.15% with the signal intact
  get one +4% pyramid add. Caps: 14% of equity per coin, 36% total
  exposure, no order under $500.
- **Tight exits.** Per-position stop at -0.22% (20-minute cooldown),
  trailing exit after a +0.45% peak gives back 0.18%, and half the
  position is sold at +0.70%.
- **Cash once ahead, per 12-hour split.** At +$80 split profit the bot
  sells half of everything once; at +$160 it sells everything and
  locks flat until the next split. An equity trailing lock (giving
  back $35 from the peak while still up more than $40) also flattens
  and locks. In the last 30 minutes before the split boundary, any
  split profit above $15 is locked in flat.
- **Clean finish.** No new entries in the last 90 minutes, everything
  sold by 30 minutes before the race ends, flat at the close.
- **Fill floor without churn.** If the basket stays flat for over two
  hours, the strongest relative-strength coin gets a 5% entry (at most
  hourly). If fewer than 10 fills are estimated with under 6 hours
  left, small $1,000 BTC round-trips top the count up to 10.

Every race order carries a `mf1.<commit8>.<n>` client order id, with a
persistent monotonic sequence number saved before each order is sent.

## Running the bot

The live bot is `node/bot.mjs` (Node stdlib only, global fetch):

```sh
CT_API_KEY=<predicted.gg agent key> RACE_COMMIT8=<8 hex of submitted commit> \
  node node/bot.mjs
```

Optional environment: `PREDICTED_API_URL` / `CT_API_URL` (API base),
`POLL_INTERVAL_SEC` (default 90), `BOT_STATE_FILE` (default
`.bot-state.json` in the repo root), `RACE_END_ISO`, `SPLIT_ISO`.
`DRY_RUN=1 ONCE=1 node node/bot.mjs` prints one decision cycle against
live Kraken prices without sending any order and without needing a
key. The API key is never logged.

`node/bind.mjs` binds the agent to this entry: it places a tiny
far-from-market limit order whose client order id is the deterministic
`mf1:` bind nonce and writes `PREDICTED.json` to the repo root.

## Sandbox entrypoint

`main.py` is the graded entrypoint and does exactly one thing: copy
`PREDICTED.json` from its own directory (or `MAKEFUN_BOT_DIR`) into
`MAKEFUN_OUTPUT_DIR` (default `/output`). Python stdlib only, resolved
from the script location rather than the working directory.
