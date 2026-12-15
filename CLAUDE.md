# CLAUDE.md: notes for AI agents working on this repo

Read this before changing anything. It explains what the app is, the data rules that are easy
to get wrong, and the constraints of the hardware it runs on.

## What this is

A single full-screen dashboard shown on TVs in SAFG's office (Southeast Asian Food Group, a
specialty food distributor in the NYC/NJ area). Each TV has an **Amazon Fire TV Stick** running
**Fully Kiosk Browser**, pointed at this app. Nobody touches the TV. It must come up on its own,
stay up all day, and never show a login screen.

- **Owner:** Tim (SAFG, GitHub `SAFG-Tim`). Requested by Kevin (the boss). Joe tests the Fire Sticks.
- **Hosting:** DigitalOcean App Platform, deployed from `main` on every push (`.do/app.yaml`).
- **Stack:** Node 20+, Express, `pg`. One server file, one static HTML page, no build step,
  no frontend framework. Keep it that way unless there's a strong reason.

## Files

| File | Role |
|---|---|
| `server.js` | Auth (key → cookie), SQL queries, `/api/data` JSON (60s cache), `/healthz`, demo data |
| `public/index.html` | The whole UI: CSS, markup, and vanilla JS. Polls `/api/data` every 60s |
| `screens/<name>.js` | One office screen each (Kevin's TV specs): SQL, `load(pool, today)`, `demo(today)`. Served at `/<name>`, data at `/api/screen/<name>` (60s cache) |
| `public/<name>.html` | That screen's page. Shares `public/screens.css` (theme from Kevin's mockups) and `public/screens.js` (polling, loop-scrolling lists) |
| `sql/tv_dashboard_grants.sql` | Grants the `tv_dashboard` login needs. Re-run after SAFG-Data-Sync `setup`, which recreates the views and drops grants |
| `sql/tv_sales_flags.sql` | One-time view `tv.sales_line_flags` (item Special/Pre-order status, Do Not Commit, committed qty, PO link) read from the raw `netsuite.*` tables, so `setup` leaves it alone |
| `.do/app.yaml` | DigitalOcean App Platform spec |
| `data/demo-prices.json` | Real Base prices (Dec 15, 2026) served by `/api/prices` in demo mode |
| `wordpress/safg-price-list/` | WordPress plugin: `[safg_price_list]` and `[safg_price]` shortcodes that read `/api/prices` |
| `README.md` | Human setup: deploy steps, Supabase read-only role, Fire Stick setup |

## Environment variables

- `DATABASE_URL`: Postgres connection string for the Supabase project **"NetSuite Data Mirror"**,
  using a **read-only** role. Use the session pooler (port 5432). If unset, the app serves
  **demo data** and shows a "DEMO DATA" tag. That's intended, for testing screens.
- `DASHBOARD_KEY`: shared secret. A TV opens `/?key=<KEY>` once, gets an HttpOnly cookie
  (`tvkey`, 1 year), and is redirected to `/`. If it's unset, the app is open to anyone (local dev only).
- `PRICE_FEED_KEY`: secret for the website's price feed (`/api/prices`), sent by the WordPress
  plugin in the `X-Price-Key` header. Unset means the feed is off (503).
- `PORT`: set by DigitalOcean (default 8080).

Never commit secrets. Never put the key or connection string in code, the README, or commits.

## The data source

`DATABASE_URL` points at a read-only Postgres **mirror** of NetSuite (plus RF Smart warehouse
data), synced about every 15 minutes by a GitHub Actions job (`netsuite_sync`). Only query the
`analytics.*` views. Never write. SAFG also has an MCP connector for this mirror ("NS Data
Mirror" / "SAFG Data") with `data_guide`, `describe_table` and `run_sql` tools. If you have it,
**test every query there before shipping**, and read `data_guide` first.

### Rules that matter for this dashboard (learned the hard way)

- **`analytics.sales_orders`** is the main table. `total` is the order value.
- **`ship_date` is the delivery day.** `actual_ship_date` is the *fulfillment* day, usually the
  evening **before** delivery. Group money and charts by `ship_date`, and use
  `actual_ship_date is not null` only as the "has shipped" flag. Grouping by
  `actual_ship_date` gives a misleading chart (we tried it).
- **Cancellations:** an order with `status = 'Sales Order : Closed'` and `actual_ship_date is null`
  never shipped, so treat it as cancelled and exclude it (the `LIVE` filter in `server.js`). Closed
  orders that *did* ship are real and stay in.
- Status values seen: `Billed`, `Partially Fulfilled`, `Pending Fulfillment`, `Closed`
  (all prefixed `Sales Order : `).
- **Routes:** use `delivery_route_base` (for example `MS2` becomes `MS`). Null shows as "None". Some
  values aren't real routes (`PU` = pickup, `DAIRYLAND`); see `delivery_route_is_known` if you
  need to filter them.
- **Dates and time zone:** `ship_date` / `created_date` are plain dates. "Today" is computed in
  Node as **America/New_York** (`nyDate()`) and passed as `$1`. Don't use Postgres
  `current_date`, because the DB session is UTC and flips at 7pm ET.
- **Freshness:** `analytics.sync_status.last_success_at`. The UI turns the "as of" line yellow
  after 45 minutes without a sync.
- **Invoiced sales are a different thing.** For sales/revenue over time use
  `analytics.sales_history` (legacy system + NetSuite combined). Never add `invoice_lines` to it,
  and never use `invoice_lines` before 2026-10-24 (it holds migrated legacy copies). That history
  has known gaps: 2022 partial, Sep–Oct 2023 missing, cutover on 2026-10-23/24. This dashboard
  deliberately shows **order value by delivery day**, not invoiced sales, because invoicing lags
  shipping by days. If you add revenue tiles, label the difference clearly.
- Typical volume, for sanity checks: about 100–125 orders and $40–65K of order value per weekday
  delivery day, and about $1.2–1.55M net sales a month.

## Hardware and UI constraints (Fire Stick + Fully Kiosk)

- The Fire Stick's WebView may report **960×540** CSS pixels, not 1920×1080. All sizing is in
  `vw`, so the layout scales. **Check every UI change at both 1920×1080 and 960×540**
  (a Playwright screenshot is fine).
- It's a TV: no mouse, no hover, no clicks. Don't add tooltips, buttons, or anything interactive.
  Text has to be readable from across a room, with nothing smaller than about 1vw.
- Dark theme on purpose (less glare, less burn-in). Colors are CSS variables at the top of
  `index.html`. Green (`--good`) means a route is done and is always paired with a ✓, never
  color alone.
- Keep the JS old-school (ES5-ish, `XMLHttpRequest`, no modules, no CDNs). The WebView can be
  old, and the page must work offline-ish: it keeps the last data if a fetch fails.
- The page reloads itself every 6 hours to avoid WebView memory creep. Data refreshes every
  60 seconds, and the server caches for 60 seconds, so many TVs make one DB hit a minute.
- `/healthz` must stay unauthenticated (DigitalOcean's health check uses it).
- `/api/prices` sits before the cookie middleware and checks its own key. It must only ever
  return the Base price level (`PRICE_LEVELS` in `server.js`); never add cost, stock or
  customer-specific prices to it, because its output is shown on the public website.

## Working on it

```
npm install
npm start                          # http://localhost:8080 with demo data, no key
DASHBOARD_KEY=test npm start       # test the key/cookie flow (Secure cookie needs HTTPS in prod)
```

When you add a metric:
1. Write and test the SQL against the mirror (MCP `run_sql` or psql) for today's date.
2. Add it to `Q` in `server.js` with `$1` = today (ET), and to the `loadData()` result.
3. Add matching fields to `demoData()` so demo mode keeps working.
4. Render it in `index.html` and screenshot it at both TV sizes.

Pushing to `main` deploys to the office TVs within a few minutes, so don't push broken code to `main`.

## Status and next ideas (as of 2026-12-08)

- v1 built: today's deliveries by route, today's order value, next delivery day, delivered
  this month vs the same point last month, and the last 14 delivery days.
- Live data still needs a read-only Supabase role and `DATABASE_URL` set in DigitalOcean.
  Until then the TVs show demo data.
- Possible next steps: rotate several screens (for example warehouse picking progress from the
  RF Smart views, shorts/backorders, open POs to receive), and an office-IP allowlist on top of the key.
