# Client tracking (D51)

Answers three questions from real traffic: how many people open the app, who cannot get in, and why.
Data lives in D1 table `client_events` (migration `0017`), is kept 30 days, then purged by the cron.
Read it in the admin dashboard: **Tracking** tab (D58). The SQL below is for digging deeper.

## What is recorded

| Event | When | Notes |
|---|---|---|
| `boot` | the page's first inline script ran | one per page load = a visit. No Telegram id yet (the Telegram script has not loaded). |
| `ready` | login worked and the app is usable | `ms` = boot -> ready. Carries the (unverified) Telegram id. |
| `slow_boot` | 10 s after `boot` and still not `ready` | `detail` says what loaded: `fcss` Google Fonts CSS, `fwoff` font file, `tgjs` telegram.org script, `app` main bundle (1 = finished, 0 = not finished), plus `slow=host:ms` for anything over 3 s. |
| `res_fail` | a `<script>` or `<link>` failed to load | detail = the URL without query. |
| `js_error` | uncaught error or rejected promise | max 3 per page load. |
| `boot_error` | login gave up after its retries, or Telegram gave no `initData` | detail = what failed (`TypeError` = no network answer, `500 internal`, `no_initdata`). |
| `api_fail` | a request got no answer at all (network down, domain unreachable) | detail = path only, max 5 per page load. |

Every row also has the page `host` (which domain the user opened), `net` (connection type when the browser says),
`online` (the browser's own offline flag), `colo`/`country` (Cloudflare edge) and `late` (1 = it was queued offline
and delivered on a later visit; `at` is back-dated to when it happened).

## How a failure is seen

- The domain loads but the API is down or blocked: `boot` arrives (static page is fine), then `boot_error` / `api_fail`
  are queued on the phone and arrive later with `late = 1`, or never if the user gives up.
- The user is offline: events wait in localStorage (max 20) and go out on the `online` event or the next visit.
- A boot that never becomes `ready` and has no failure event = the user closed it, or something hung. `slow_boot` explains most of those.

## Known limits (read before trusting a number)

- If the HTML itself never loads (domain blocked, DNS down) no JavaScript runs, so nothing can be reported from the phone.
  That case is only visible indirectly: compare people who tapped the bot's Open button with `boot` counts. Not measured here.
- `boot` also counts crawlers and anyone opening the URL outside Telegram; they never become `ready`.
- `tg_id` is read from Telegram's unsigned `initDataUnsafe`. Fine for diagnosis, never use it to decide access.
- `/track` is public. It validates strictly and rate limits per IP per isolate, but a determined spammer can still add rows; the purge bounds the damage.
- The queue lives in localStorage; Telegram WebViews that block it simply lose offline events.
- Verify on a real device: a Telegram WebView on Android and iOS, with airplane mode on and off.

## Queries (run on D1, e.g. `wrangler d1 execute private-school --remote --command "..."`)

### Visits per day (page loads that reached the beacon)

```sql
SELECT date(at,'unixepoch') AS day, count(DISTINCT sid) AS visits FROM client_events WHERE ev='boot' GROUP BY day ORDER BY day DESC LIMIT 14;
```

### Unique users per day (only counts loads that became `ready`, because the Telegram id is known only then)

```sql
SELECT date(at,'unixepoch') AS day, count(DISTINCT tg_id) AS users FROM client_events WHERE ev='ready' AND tg_id IS NOT NULL GROUP BY day ORDER BY day DESC LIMIT 14;
```

### Boot success rate per day: how many loads became `ready`

```sql
SELECT date(b.at,'unixepoch') AS day, count(*) AS boots, sum(r.sid IS NOT NULL) AS ready, round(100.0*sum(r.sid IS NOT NULL)/count(*),1) AS pct FROM (SELECT sid, min(at) AS at FROM client_events WHERE ev='boot' GROUP BY sid) b LEFT JOIN (SELECT DISTINCT sid FROM client_events WHERE ev='ready') r ON r.sid=b.sid GROUP BY day ORDER BY day DESC LIMIT 14;
```

### Why people could not enter, last 24h (grouped)

```sql
SELECT ev, host, net, online, substr(detail,1,80) AS detail, count(*) AS n FROM client_events WHERE ev IN ('slow_boot','boot_error','res_fail','api_fail') AND at > strftime('%s','now')-86400 GROUP BY ev, host, net, online, substr(detail,1,80) ORDER BY n DESC LIMIT 30;
```

### Boot -> ready time, median, last 24h (ms)

```sql
SELECT ms AS p50_ms FROM client_events WHERE ev='ready' AND at > strftime('%s','now')-86400 ORDER BY ms LIMIT 1 OFFSET (SELECT count(*)/2 FROM client_events WHERE ev='ready' AND at > strftime('%s','now')-86400);
```

### Boot -> ready time, 90th percentile, last 24h (ms)

```sql
SELECT ms AS p90_ms FROM client_events WHERE ev='ready' AND at > strftime('%s','now')-86400 ORDER BY ms LIMIT 1 OFFSET (SELECT count(*)*9/10 FROM client_events WHERE ev='ready' AND at > strftime('%s','now')-86400);
```

### Per domain, last 24h: which domain loads but never becomes ready

```sql
SELECT b.host, count(*) AS boots, sum(r.sid IS NOT NULL) AS ready FROM (SELECT sid, host FROM client_events WHERE ev='boot' AND at > strftime('%s','now')-86400 GROUP BY sid) b LEFT JOIN (SELECT DISTINCT sid FROM client_events WHERE ev='ready') r ON r.sid=b.sid GROUP BY b.host ORDER BY boots DESC;
```

### Events delivered late (the user was offline or the domain was down when they happened)

```sql
SELECT date(at,'unixepoch') AS day, count(*) AS delivered_late FROM client_events WHERE late=1 GROUP BY day ORDER BY day DESC LIMIT 7;
```

## Turning it off or tuning it

- Stop collecting: remove the `<script>` block at the top of `apps/miniapp/index.html` and redeploy the app. The Worker route stays harmless.
- Keep fewer days: `RETENTION_SEC` in `apps/worker/src/lib/client-events.ts`.
- Volume check: `SELECT count(*) FROM client_events;` (each visit is 2 to 3 rows).
