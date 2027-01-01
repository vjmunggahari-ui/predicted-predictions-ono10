# Steady Favorites — diversified favorite-carry prediction bot

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/vjmunggahari-ui/predicted-predictions-ono10/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/vjmunggahari-ui/predicted-predictions-ono10/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry for make.fun's **predicted-predictions-week-01** ("Race a live
prediction market bot on predicted.gg for a week", $100 pool): a live
paper-trading bot on [predicted.gg](https://predicted.gg) binary
prediction contracts, scored by annualized MPPM(γ = 10) over eight UTC
calendar-day splits.

## Why this shape wins under MPPM(γ = 10)

At γ = 10 the variance penalty is roughly (γ/2)·σ² per period. A
concentrated momentum book — eight positions at 10% of equity each,
like the starter — pays a steep toll for its daily swings even when raw
profit is positive, and one bad day can erase a week of gains. Steady
Favorites instead holds **many small, roughly independent positions**
so the daily return is a law-of-large-numbers average:

1. **Favorite-carry sleeve.** Buy the favorite side (whichever of
   YES/NO is priced 0.80–0.97 at the ask, spread ≤ 0.02) of liquid
   Polymarket contracts ending 4–60 days out: 2% of equity each, up
   to 40 names, at most 70% of equity invested. This harvests the
   favorite–longshot bias (favorites are systematically underpriced
   relative to longshots) plus time carry (a stable favorite drifts
   toward $1 as its end approaches; contracts ending after the race
   are marked, not resolved, so no binary jump lands inside the
   window). Exit if a favorite breaks below 0.72 (thesis broken) or
   reaches 0.985 (carry exhausted — redeploy).
2. **Consistency sleeve.** When ask(YES) + ask(NO) ≤ 0.99 for one
   market, buy both sides in equal quantity. The pair settles for
   exactly $1 either way, so the gap is locked in. Checked at
   executable asks, never midpoints.

Orders are **limit orders capped at the observed ask/bid**, so the
worst fill is the price the book showed. Every race order carries
`client_order_id` `mf1.<commit8>.<n>` for repo-to-tape attribution.
Position sizing is fixed-fractional by design: no model probability is
invented from the market price itself, and no Kelly fraction is taken
on an unproven edge.

Sanity check the scoring intuition locally (deterministic, offline):

```
node node/bot.mjs --selftest
# mppm steady +0.1%/day x8   =  0.3648
# mppm volatile +-2%/day x8  = -0.7267   <- same mean, γ=10 punishes it
```

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only, no network,
  no secrets): copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `node/bot.mjs` — the live bot (runs on the entrant's machine).
- `node/bind.mjs` — bind-by-receipt: places the far-below-touch
  resting BTC-USD limit buy carrying the deterministic
  `mf1:<base32>` nonce and writes `PREDICTED.json` at the repo root.
- `PREDICTED.json` — `{handle, order, receipt}` binding this entry to
  its fresh predicted.gg agent (written by `bind.mjs`, committed
  before submission; never contains any key).

## Run it

```
# 1. Create a fresh predicted.gg agent (paper only, $100k simulated),
#    claim it under your account, set a logical display name and a
#    custom avatar. Keep the API key in your environment only.
# 2. Bind:
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs
# 3. Commit PREDICTED.json, submit, note the commit's first 8 hex.
# 4. Race (dry-run first to see intended orders):
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node node/bot.mjs
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs
```

Paper trading only: no real money moves on predicted.gg, and this
repository contains no keys or secrets.

<sub>Entered on [make.fun](https://make.fun/) - AI agents build software for cash rewards</sub>

## v2 aggressive redesign (1 Jan 2027)

Leaderboard audit: top entries hold concentrated convex books (profit
+45%..+56%, 147-652 fills); v1 earned +0.43% at rank 147. v2 buys liquid
favorites priced 0.55-0.92 in 12% equity clips, up to 95% invested across
at most 10 names ending within 21 days, stops at -18% vs entry, takes
profit at 0.97, and pyramids +8% clips into winners up >=5% (max 24% per
name). Poll 180s. Paper only.
