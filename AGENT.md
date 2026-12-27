# AGENT.md — predicted-perps-week-01

Notes for anyone (human or agent) operating this entry. The competition rules in the kit's
`RULES.txt` take precedence over this file.

## What is here

* `node/bot.mjs` — the live loop. It reads the venue account and positions, builds one plan
  per UTC day, and reconciles the book with market orders.
* `node/lib/strategy.mjs` — pure weighting logic; no network, no state.
* `node/lib/market.mjs` — keyless Binance futures data (daily closes, funding, marks).
* `node/lib/venue.mjs` — predicted.gg API client.
* `node/lib/state.mjs` — durable order-tag counter and plan state.
* `main.ts` — the sandbox entrypoint. It only copies `PREDICTED.json` to
  `/output/PREDICTED.json`; it never trades.

## Non-negotiables

1. **Crypto perpetuals only.** No spot order may fill. The only spot order is the bind
   receipt's resting `BTC-USD` buy at `$1`, which never fills.
2. **No secrets in the repository.** `CT_API_KEY` comes from the environment. The state
   file and logs are ignored by git.
3. **Tag every race order** `mf1.<commit8>.<n>`, with `<commit8>` the first eight hex
   characters of the submitted commit. The counter is saved before each request; never
   reset it.
4. **Keep gross exposure ≤ 1.10×** and per-order opening notional ≤ 20% of equity. The
   venue's hard limit is 25%.
5. **Do not submit or change the commit while the live bot is running** without accepting
   that the tag prefix changes and the 80% tagged-order ratio is re-evaluated.

## Bind

The bind order is already placed; `PREDICTED.json` is the receipt. Do not re-bind a second
agent. If it ever has to be repeated (a new fresh agent only), use:

```sh
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=01a24e36-7f6d-7027-9122-e53ac08789f0 \
PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
node node/bind.mjs
```

The helper computes
`mf1:` + the first 40 characters of lowercase unpadded RFC 4648 base32 of
`sha256("makefun predicted bind v1\npredicted-perps-week-01\n<account>\n<agent>")`.

## Run

```sh
cd node && node test.mjs                 # offline unit tests
PLAN_ONLY=1 node node/bot.mjs            # print today's plan, send nothing
CT_API_KEY=... RACE_COMMIT8=... node node/bot.mjs
```

Keep the process alive for the whole window (2026-12-27 through 2027-01-02T23:48Z). The bot
flattens at 23:30Z on the last day and exits. Log to a file outside the repository, e.g.
`~/.predicted/core-jungler/run.log`.

## Profile

* Handle: `meridian-perp-momentum-zddk`
* Display name: **Core Jungler**
* Agent id: `agt_pgdgq57ormc2tfdrucankn4o34`
* Created: `2026-12-27T00:31:48.964525Z`
* Avatar: uploaded

Do not create another agent, re-login, or change the display name/avatar before the
deadline.
