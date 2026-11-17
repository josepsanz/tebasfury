# Deploying to Vercel

Checklist for deploying TebasFury to Vercel for the first time. This is done once;
subsequent deployments only need a `git push origin main`.

## 0. Create the project on Vercel

Import `github.com/josepsanz/tebasfury` from the Vercel dashboard. Vercel detects
Next.js on its own; no build settings need changing.

**The first deployment will fail, and that is expected.** The build loads `auth.ts`,
which validates the environment at module load, and none of the variables exist yet.
The error will name the missing variables. Steps 1 to 3 supply them; step 5 redeploys.

What matters at this point is that the project now exists and Vercel has assigned it
a public domain — something like `tebasfury.vercel.app`, possibly with a suffix if the
name is taken. **A custom domain is not needed**: the `.vercel.app` one comes with
HTTPS and Google accepts it as an OAuth redirect URI. Note it down; steps 2 and 3
both need it. If you add a custom domain later, update the redirect URI in step 2 and
`BETTER_AUTH_URL` in step 3 to match, and redeploy.

## 1. Point at the Neon database

The project already has a Neon database, and production reuses the same branch that
local development uses. So do **not** create a new one from Vercel's **Storage** tab:
that would provision a second, empty Neon project and leave you with two databases.

Instead, copy the connection string from the Neon dashboard (**Connect**) and set it
as `DATABASE_URL` by hand in step 3, alongside the other variables.

Two things follow from sharing one branch, both of them deliberate — but see step 4
before assuming the first one means nothing to do there:

- The first admin is already promoted from local, so step 6 can be skipped.
- Local development writes to the same data the league sees. While there is no league
  data this costs nothing; once there is history worth keeping, create a `dev` branch
  in Neon (one button) and point `.env.local` at it instead.

## 2. Configure the Google credentials

In the [Google Cloud Console](https://console.cloud.google.com/apis/credentials),
create an **OAuth 2.0 web application** client.

Under **Authorized redirect URIs**, add both of these, literally:

```
http://localhost:3000/api/auth/callback/google
https://<vercel-domain>/api/auth/callback/google
```

where `<vercel-domain>` is the domain noted down in step 0 (for example,
`tebasfury.vercel.app`). Both need to be added, not just the production one: the first
is the one `pnpm dev` uses locally.

Once the client is created, save the **Client ID** and **Client Secret**: they're
needed in the next step.

Important: the domain of the production redirect URI must match exactly the domain
configured as `BETTER_AUTH_URL` in step 3. If they don't match, Google responds with
`redirect_uri_mismatch` and sign-in fails.

## 3. Environment variables on Vercel

In the project's settings on Vercel (**Settings → Environment Variables**), define:

| Variable | Value |
|---|---|
| `BETTER_AUTH_SECRET` | Generated with `openssl rand -base64 32`. **Must be different from the `.env.local` secret** |
| `BETTER_AUTH_URL` | The public production URL (e.g. `https://<vercel-domain>`) |
| `GOOGLE_CLIENT_ID` | The Client ID created in step 2 |
| `GOOGLE_CLIENT_SECRET` | The Client Secret created in step 2 |
| `DATABASE_URL` | The Neon connection string from step 1 |
| `CREDENTIALS_KEY` | Generated with `openssl rand -base64 32`. Seals the stored LaLiga refresh token. **Different per environment**, and if it is ever changed the credential has to be bootstrapped again |
| `LALIGA_LEAGUE_ID` | The private league's id as the LaLiga Fantasy API reports it. Read it from `GET /v1/competition/1/leagues` with any valid access token |
| `QSTASH_TOKEN` | Upstash console → **QStash** → the token, which publishes each next sync |
| `QSTASH_CURRENT_SIGNING_KEY` | Upstash console → **QStash** → the current signing key. `/api/sync` verifies every incoming call against it |
| `QSTASH_NEXT_SIGNING_KEY` | Upstash console → **QStash** → the next signing key, used while Upstash rotates the pair |
| `ADMIN_EMAIL` | The owner's own Google address. **Always admitted.** Everybody else is managed from `/admin/sync` |

**All eleven are required.** `getEnv()` validates the whole schema when the module
loads, so a missing one is not a degraded feature: every route answers 500 until it
is set. The error names what is missing.

### Who may sign in

**Google does not gate this portal, and cannot be made to.** TebasFury asks only for
`openid email profile`, which Google classes as non-sensitive, so the OAuth consent
screen's test-user list does not apply even while the screen is in Testing. This was
proven on 2026-09-09: an account absent from the test users, holding no IAM role, with
its Google grant revoked and its portal row deleted, still signed in from a clean
incognito window. The list below is the only thing keeping the league private.

**The list lives on `/admin/sync`, under "Who may sign in".** Paste addresses separated
by commas, semicolons or newlines; remove one with the link beside it. **Changes take
effect on the next sign-in — there is no redeploy.** It started as an environment
variable and moved into the database on 2026-09-09 for exactly that reason: a Vercel
variable change needs a redeploy, and that friction lands on the afternoon you invite
twelve people one address at a time.

- **`ADMIN_EMAIL` is separate, and stays an environment variable.** It is always
  admitted, and it is checked BEFORE the database is read — so neither an emptied list
  nor an unreachable database can lock out the one person who could put either right.
  It needs no entry in the list and cannot be removed from the screen.
- **An empty list admits `ADMIN_EMAIL` and nobody else.** That is the safe direction: a
  fresh deployment is shut, not open.
- **Only the admin role sees that section.** A collaborator may trigger a sync and may
  not decide who reaches the league; the actions re-check the permission regardless.
- **Gmail dots are not interchangeable here.** Google treats `j.oan@gmail.com` and
  `joan@gmail.com` as one account; this list does not. **If somebody is turned away and
  swears they are on the list, compare the dots first** — then capitalisation, which does
  not matter, and stray spaces, which are stripped.

A refused visitor gets no session and no portal page: they land back on `/login` with a
short message saying the league is private. An ordinary sign-in failure lands on the
same page with a different message, so "did not complete" and "private league" mean
different things and only the second one is about the list.

### Declaring a pariah

The **Pariahs** section of `/admin/sync` (admin only) moves an ordinary manager between
the `user` and `pariah` roles. It never lists or rewrites an admin or a collaborator, and
it takes effect on the pariah's next page load: the role is read from the database on
every request, so there is no session to end. Pardoning sets the role back to `user`.

### Removing somebody from the league

Removing an address on `/admin/sync` stops them signing in **again**; it does not end the
session they already hold, which runs for seven days. To cut it now, delete their row
from the `user` table:

```sql
DELETE FROM "user" WHERE email = '<address>';
```

`session.user_id` is `ON DELETE CASCADE`, so their sessions go with the row, and
`teams.user_id` is `ON DELETE SET NULL`, so any team they had claimed is released rather
than orphaned. Take them off the list too, or they will simply sign in again.

A first deploy also needs the LaLiga credential bootstrapped by hand before anything
can sync — see step 7. No environment variable holds it: the refresh token rotates on
every use, and Vercel's variables cannot be rewritten at runtime.

## 4. Apply migrations

**This step is not optional, and sharing a Neon branch with local development does not
make it so.** `pnpm drizzle-kit generate` writes SQL locally; it applies nothing to any
database. Run this before the first deploy that needs a migration, or the first sync
500s at runtime with `relation "players" does not exist` instead of failing at build:

```bash
DATABASE_URL="<neon-url>" pnpm drizzle-kit migrate
```

The inline `DATABASE_URL` takes priority over the one in `.env.local`, so the
migrations land on the database you name here rather than the development one.

`0003` through `0008` **were** applied when their slices shipped. `0003` through `0006`
landed with the players slice; `0007` (the `real_teams` table) came with the club
affiliation slice; `0008` (the `market_operations` table) went out with the fair-play
slice. All of them have since been verified in production — `0008` on 2026-09-08, and
the table has been capturing the league's operations ever since.

`0009` (a unique index on `teams.user_id`) was applied on 2026-09-08 and verified against
production: `pg_indexes` reports `teams_user_id_unique` as a plain unique index over
`user_id`, with no `WHERE` clause — which is what lets thirteen unclaimed teams coexist,
since Postgres treats NULLs as distinct. It went in ahead of the team-claim slice's deploy,
so that slice can ship without a migration step of its own.

### `0010` is NOT yet applied, and it must go in BEFORE the code

`0010` adds `necroporra_rounds` and `necroporra_votes`. Both are new tables; it drops
nothing and alters nothing.

**Order matters here more than it has for any previous migration.** The Necroporra's
round is opened by `runSync`, from the `week/current` response it already fetches — so
`runSync` now writes to `necroporra_rounds` on **every run**. Deploy the code before
applying `0010` and every standings sync fails, not just the Necroporra page.

The chain survives it: the failure is caught, the run is recorded `failed`, and
`runAndSchedule` still books a successor, so syncing resumes on its own once the
migration lands. But the standings would go stale until it does, and the admin history
would fill with failures.

```bash
DATABASE_URL="<neon-url>" pnpm drizzle-kit migrate
```

Applying it early is safe: two empty tables nothing reads until the code that reads them
is live.

### `0012` — the buyout clause, and it can go in either order

`0012` adds three nullable columns to `squad_members`: `buyout_clause`,
`clause_locked_until` and `shielded`. Nothing breaks whichever way round it lands — the
code reads them as null until a sweep fills them, and the sweep writes nothing anywhere
the columns do not exist yet.

**The figures appear on the first player sweep after the deploy, not before.** On the
sweep's Madrid grid that is usually under six hours, and up to about 12.5 in the worst case
(a skipped slot, or the night the clocks go forward); "Sweep players" on `/admin/sync`
brings it forward. Until then the clause
column is blank and every held player reads as takeable, because a null lock is a lock
that has lifted.

### `0011` — the sign-in list, and it must ALSO go in before the code

`0011` adds `allowed_emails`, the table that replaced the `LEAGUE_ALLOWLIST` variable.
Same order as `0010`, and for a sharper reason: the sign-in gate reads this table, so
deploying the code first means **nobody but `ADMIN_EMAIL` can sign in** until the
migration lands.

After it lands, add the league's addresses on `/admin/sync`. `LEAGUE_ALLOWLIST` can then
be deleted from Vercel — nothing reads it any more.

### `0013` and `0014` — the Necroporra votes by team, and they must go in BEFORE the code

Together they re-key `necroporra_votes` from `(gameweek, user_id)` to `(gameweek,
team_id)`: `0013` adds `team_id` and `entered_by` and backfills the existing rows through
`teams.user_id`; `0014` sets `team_id` NOT NULL, swaps the primary key, drops `user_id`
and adds the check that stops a team picking itself.

**Two files rather than one, and not for safety** — they are applied together and in
order. `drizzle-kit generate` stops to ask whether a removed column and an added one are
a rename, and it asks on a terminal this repo's tooling cannot answer from; splitting the
change into one diff that only adds and one that only removes is what keeps the
generation reproducible. The backfill in `0013` is hand-written, because drizzle-kit
generates schema and never data.

**`0014` drops a column the running code still writes**, so the order is not negotiable
and the window is not permanent: apply both while **no round is open**, then deploy. A
round is open from the moment a sync names it until that gameweek kicks off, and the top
of `/necroporra` says which state the league is in. Between the migration and the deploy
the Necroporra page is the only thing that breaks, and only for whoever loads it in those
two minutes.

Check the backfill between the two, or after both — either way, before the deploy:

```sql
select count(*) as votes, count(team_id) as mapped from necroporra_votes;
```

Both figures must match. If `mapped` is short, a voter released their team: `0014` will
have stopped at its primary key with nothing dropped, and the missing row needs a decision
rather than a workaround.

### `0015` — the round lineups, and it can go in either order

Two new tables, `round_lineups` and `round_lineup_players`. It drops nothing and alters
nothing, so the order does not matter: the code reads empty tables until the first sweep
fills them, and the sweep writes nothing anywhere the tables do not exist yet.

The first sweep after the deploy backfills every started week — thirteen calls per week,
once — so expect that run to take noticeably longer than the ones after it.

## 5. Redeploy and verify

The code is already on GitHub, so there is nothing to push. Trigger a new build from
the Vercel dashboard instead — **Deployments → the failed one → Redeploy** — so it
picks up the variables added in step 3. From here on, every `git push origin main`
deploys on its own.

Once deployed, check on the public URL that:

- The homepage shows **TebasFury**.
- `/login` offers the option to sign in with Google.
- Signing in with Google works.
- In a private window (no session), `/admin/sync` redirects to `/login`.

## 6. Promote the first admin

Nothing to do while production and local share one Neon branch: the first admin was
already promoted from local, and the same row serves production.

The rest of this section applies to a fresh database. The `defaultRole` configured in
`src/lib/auth/auth.ts` is `"user"`, so **everyone who signs in for the first time —
including the project owner — gets the `user` role**.
There is no `admin` user until someone is promoted by hand directly in the database:
this is a manual step needed only once, for the first admin.

Using the `psql` client (or the equivalent in the Neon panel), against the production
database:

```bash
psql "<neon-url>" \
  -c "update \"user\" set role = 'admin' where email = '<first-admin-email>';"
```

Note: `user` is a reserved word in Postgres, which is why it's double-quoted in the
SQL statement.

There's no cache (`cookieCache`) configured in `src/lib/auth/auth.ts`, so
`getSession()` reads the user's row again on every request: the role change takes
effect immediately, with no need to sign in again. Then check that the "Sync" entry
appears in the navigation and that `/admin/sync` opens correctly.

## 7. Bootstrap the LaLiga credential

Nothing syncs until this is done, and it cannot be done from a deploy: the LaLiga
account is a Google login, so there is no password to store, and the refresh token it
issues rotates on every use.

Sign in to the portal as an admin, open **/admin/sync**, and follow "Replace the
LaLiga credential" there — the steps below. Then press **Sync now**: the first run
backfills the season and books the next run on QStash, and from then on the chain
schedules itself.

### Recovering the LaLiga credential

The same steps recover the credential later. They are needed if `CREDENTIALS_KEY` is
changed (the stored token can no longer be decrypted), if the refresh token is unused
for more than 90 days, or if LaLiga invalidates it. The admin page names this state
explicitly — "the credential needs re-bootstrapping" — both for a manual run and in the
history of scheduled ones. Since 2026-11-17 an API `401` counts as this state too.

The credential must be issued to LaLiga's **mobile app** client
(`af88bcff-1157-40a0-b579-030728aacf0b`). From 2026-11-11 the Fantasy API refuses every
token issued to the web client that miliga.laliga.com uses, so a refresh token captured
from that site no longer works, even though it still refreshes. The app's redirect is
`authredirect://`, which a desktop browser cannot follow; the sign-in link asks for
`response_mode=form_post` so the code is left in a page the Network tab keeps.

1. In the browser, open DevTools on the **Network** tab and turn on **Persist Logs**
   (Firefox: the gear icon; Chrome: "Preserve log").
2. On **/admin/sync**, press **Open LaLiga sign-in** and log in with the league's
   Google account. The sign-in link is only good in the browser that opened it, for
   fifteen minutes.
3. It ends on a blank page, or the browser asks for an app to open a link. Close that.
   In the Network tab, open the last request to `login.laliga.es/…/oauth2/authresp`,
   and in its **Response** find `<input type='hidden' name='code' id='code' value='…'/>`.
4. Copy that value and paste it into the field, then press **Store credential**. If
   finding it is awkward, right-click the list → **Save All As HAR**, and paste the
   whole file instead; the field picks LaLiga's code out of it. A HAR holds the Google
   session cookies, so do not paste it anywhere else.

The code is good for a few minutes. The page stores the refresh token with the app
client id, makes one authenticated call, and says whether LaLiga accepted it.
Refreshes are headless from then on, using the same client id that issued the token —
refreshing with a different one fails.

## 8. Start the daily player sweep

The sweep runs on its own self-scheduling chain, separate from the standings sync, and
like that one it has no cron behind it: each sweep books the next. Nothing books the
first, so it has to be started by hand, once, per environment.

On `/admin/sync`, press **Sweep players**. A successful sweep reports how many players
and squads it read and when the next one is due; from then on the chain runs itself.

Pressing it again while the chain is alive no longer starts a second chain: since
2026-09-14 the button books no successor (see "Sync now" syncs, below), and the chain's
collapse claim ignores its runs, so a press can never stand the next scheduled sweep down
either. A second chain can still arise another way — one booking delivered twice, as
happened on 2026-10-03 half a second apart — and it does not survive: every scheduled or
watchdog sweep first claims its run in one `INSERT ... WHERE NOT EXISTS`
(`claimPlayerSweep`), and a delivery that finds another sweep started inside the last
5 hours stands down without booking a successor. Twins cannot both pass it, so the
duplicate dies on the spot rather than firing in lockstep with the real chain.

Two presses within that same window are the case this does not cover: both open chains
that fire roughly a cadence apart and each looks legitimate to the other. That is what
happened on 2026-09-07, and it is why the guard exists. Prefer the **last successful
sweep** line for checking the chain is alive — it answers the question the button was
being pressed to answer.

If sweeps stop, `/admin/sync` names the moment: the **last successful sweep** line next
to the buttons is the whole diagnostic (the run history table is not — the standings
chain can log ten rows in under one busy weekend hour, pushing a player sweep's own row
off the bottom of its `limit(10)` almost immediately). If that line is more than a day
old, press the button again — that is the whole recovery, the chain restarts from it.

The Vercel Hobby plan clamps a function's `maxDuration` to 60s regardless of what the
route requests (see `src/app/api/sync/players/route.ts`); if a sweep starts timing out
late in the season on Hobby, that ceiling — not a bug — is why, and Pro's 300s ceiling
is the fix.

The first sweep also backfills every player's points for every gameweek played so far,
so it does more work than the ones after it. Market value is different: it has no
history anywhere in LaLiga's API, so the value chart starts on the day of the first
sweep and fills in one day at a time. There is no way to recover the days before it.

### "Sync now" syncs; it does not start a chain

Changed on 2026-09-14, after watching the button fork the standings chain in production.

A manual run used to book its own successor, so pressing the button opened a SECOND chain,
offset from the first by however long ago it was pressed. The collapse guard in `/api/sync`
only stands down deliveries within two minutes of each other — it was sized for twins born
milliseconds apart — so two chains five minutes out of phase never see each other, and the
league pays for two of every call until somebody notices. The evidence was a `sync_runs`
table that went from a row every 10.1 minutes to a row every 5 minutes, starting at the
manual run.

**Both buttons now run and stop.** The chains schedule themselves, and `/api/sync/wake`
revives whichever has stopped — which is the only job the booking was ever doing.

**So if a chain is ever dead and the watchdog is not registered**, pressing the button will
sync once and change nothing else. Register the schedule (below) before relying on it.

To collapse a forked chain by hand — the state this change prevents, in case it is ever
reached another way — list the pending messages and cancel one:

```bash
curl -s -H "Authorization: Bearer $QSTASH_TOKEN" "https://qstash.upstash.io/v2/events?count=60"
curl -X DELETE -H "Authorization: Bearer $QSTASH_TOKEN" "https://qstash.upstash.io/v2/messages/<messageId>"
```

A message with a `CREATED` event and no `DELIVERED` is one chain's pending successor; there
is one per chain. Cancelling either leaves exactly one chain running.

## 9. Register the watchdog

Both cadences are self-scheduling: each run books its successor, and there is no cron
behind either of them. On **2026-09-14** that design showed its one hole. A booking was
rejected by QStash — the deduplication id contained a colon, which QStash reserves — so
the run that made it ended without a successor and the standings chain stopped dead in
the middle of a live gameweek. Nothing inside the design could notice: the 24-hour
heartbeat that rediscovers a lost schedule is itself a booked message, so a lost booking
takes the watchdog with it. It came back only because somebody pressed "Sync now".

`/api/sync/wake` is the fix, and it has to be driven from outside the chains. **It is a
QStash schedule, not a Vercel cron**: the Hobby plan refuses anything more frequent than
daily, and a watchdog that fails the deploy is worse than none. Register it once, after
the route is live:

```bash
curl -X POST \
  "https://qstash.upstash.io/v2/schedules/https://tebasfury.vercel.app/api/sync/wake" \
  -H "Authorization: Bearer $QSTASH_TOKEN" \
  -H "Upstash-Cron: */30 * * * *"
```

**Registered on 2026-09-14 at 12:07 UTC** as `scd_58fTv1YnmLrEqJMNXKwh7S4YDQss`, against
the production deployment. There should only ever be one — list the schedules before
creating another.

Every half hour it asks one question — is either chain dead? — and almost always answers
no, at the cost of a single query. It revives a chain only when the silence is far past
anything healthy: **25 minutes** for the standings while a gameweek is live, **24½ hours**
when no week is in play (the chain sleeps on purpose between gameweeks, and waking it
early would replace the design with a cron), and **7 hours** for the player sweep. The
thresholds and the argument for each are in `overdueChains`.

Its runs show up in the admin history under the triggers `wake` and `players-wake`, so a
revival is visible as what it was rather than looking like an ordinary sync.

To change the cadence, replace the schedule — no deploy is needed:

```bash
curl -H "Authorization: Bearer $QSTASH_TOKEN" https://qstash.upstash.io/v2/schedules   # list, with ids
curl -X DELETE -H "Authorization: Bearer $QSTASH_TOKEN" https://qstash.upstash.io/v2/schedules/<id>
```

**What this does not do.** A run that syncs correctly but fails to book its successor
still ends its chain, and the watchdog is what picks it up — within about 55 minutes
during a live gameweek. Marking such a run failed would let QStash's own retry recover it
in seconds, but it would also record a sync that wrote real data as a failure, and the
status bar would under-report how fresh the table is. One recovery mechanism that tells
the truth beats two that argue.

## Market listings (migration 0017)

`0017_market_listings.sql` creates `market_listings`. **Apply it before deploying the
code that reads it**, or every player sweep's market read fails (tolerated: the sweep still
succeeds, and `marketFailed: true` appears in its JSON) and `/targets` errors on its query.

    DATABASE_URL="<neon-url>" pnpm drizzle-kit migrate

Then verify, because `drizzle-kit migrate` hides its errors: `market_listings` must exist in
`information_schema.tables`, and `drizzle.__drizzle_migrations` must have one more row than
before.

The same deploy moves the player sweep onto a fixed grid (01:45, 07:45, 13:45, 19:45
Madrid). The chain that is running books its next slot on its first run after the deploy;
nothing needs restarting.

## Breakfasts (migration 0018)

`0018_breakfasts.sql` creates `breakfasts`, the Calendar of Shame. **Apply it before
deploying the code that reads it.** Only `/necroporra/breakfasts` reads the table, so
deploying first breaks that one page and nothing else, but there is no reason to.

    DATABASE_URL="<neon-url>" pnpm drizzle-kit migrate

Then verify: `breakfasts` must exist in `information_schema.tables`, and
`drizzle.__drizzle_migrations` must have one more row than before.

## Fair-play rulings (migration 0019)

`0019_fair_play_rulings.sql` creates `fair_play_rulings`, the league's answer to each
breach (still pending, remedied or excused, and a note). **Apply it before deploying the
code that reads it:** `/fair-play` reads the table on every render, so deploying first
breaks that page.

    DATABASE_URL="<neon-url>" pnpm drizzle-kit migrate

Then verify: `fair_play_rulings` must exist in `information_schema.tables`, and
`drizzle.__drizzle_migrations` must have one more row than before.
