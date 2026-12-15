# SAFG office TV dashboard

One full-screen page for the office TVs: today's deliveries by route, order value, the next
delivery day, month-to-date delivered value, and the last 14 delivery days. It reads SAFG's
Supabase NetSuite mirror (`analytics.*` views), refreshes every minute, and needs no login on
the TV: a secret key in the link authorizes each screen once.

Runs without a database too. With no `DATABASE_URL` it shows sample numbers and a
"DEMO DATA" tag, so you can test the Fire Sticks before the database is hooked up.

## Run locally

```
npm install
npm start            # http://localhost:8080 (demo data, no key)
```

## Deploy to DigitalOcean App Platform (~10 minutes, ~$5/month)

1. **Put the code on GitHub.** Create a private repo (for example `safg-tv-dashboard`) and push
   this folder to its `main` branch.
2. **Create the app.** In DigitalOcean: Create → App Platform → GitHub → pick the repo, branch `main`.
   DO detects Node. Settings: HTTP port `8080`, health check path `/healthz`, smallest instance.
   (Or edit `repo:` in `.do/app.yaml` and run `doctl apps create --spec .do/app.yaml`.)
3. **Set environment variables** (Settings → Environment Variables, mark both *Encrypted*):
   - `DASHBOARD_KEY`: a long random string. It's the password in the TV link.
   - `DATABASE_URL`: the Supabase Postgres connection string (see below). Leave it out for
     the first Fire Stick test, and the app runs on demo data.
4. **Deploy.** DO gives you a URL like `https://safg-tv-dashboard-xxxxx.ondigitalocean.app`.
5. **Test.** Open `https://<your-url>/?key=<DASHBOARD_KEY>`. Without the key you should see
   "this screen isn't authorized yet".

Every push to `main` redeploys automatically.

### The database connection

In Supabase, open the **NetSuite Data Mirror** project → **Connect** → copy the
**Session pooler** connection string (port 5432 on `pooler.supabase.com`). Use a
**read-only** login, never the `postgres` admin password. If the SAFG Data connector already
has a read-only role for `analytics`, reuse it. Otherwise, in the SQL editor:

```sql
create role tv_dashboard login password 'CHOOSE-A-LONG-PASSWORD';
grant usage on schema analytics to tv_dashboard;
grant select on all tables in schema analytics to tv_dashboard;
alter default privileges in schema analytics grant select on tables to tv_dashboard;
```

If a query then fails with "permission denied" on a `netsuite.*` table, the analytics views run
as the caller (`security_invoker`). Grant `select` on the underlying tables the dashboard uses,
or reuse the connector's role.

The dashboard only reads `analytics.sales_orders` and `analytics.sync_status`.

## Fire Stick setup (per TV)

1. Plug in the Fire Stick, connect to Wi-Fi, and skip or decline the optional apps.
2. **Allow sideloading:** Settings → My Fire TV → Developer Options → turn on *Install unknown apps*
   for **Downloader** (install Downloader from the Amazon Appstore first). If Developer Options
   is hidden: Settings → My Fire TV → About → click the device name 7 times.
3. **Install Fully Kiosk Browser:** open Downloader and enter the Fire OS APK link from
   fully-kiosk.com (Download section, *regular edition*). Install, then delete the APK when asked.
4. **Open Fully Kiosk and set:**
   - Web Content Settings → **Start URL** = `https://<your-url>/?key=<DASHBOARD_KEY>`
   - Device Management → **Launch on Boot** on, **Keep Screen On** on
   - Web Auto Reload → **Reload on network reconnect** on
   - Kiosk Mode → on (enable Fully in Accessibility settings when it asks)
5. **Fire TV screensaver off:** Settings → Display & Sounds → Screensaver → Start Time → **Never**.
6. Unplug the Fire Stick and plug it back in. The dashboard should come up by itself.

The Fully Kiosk license is a few dollars per device and removes the watermark. It's free to
test first.

## Turning the screen off at night

Use the TV's own on/off timer, or Fully Kiosk's *Screen Off Timer* / scheduled wake.

## What the numbers mean

- **Shipped today:** orders with today's delivery date that have been fulfilled, out of all
  orders for today. Closed orders that never shipped are treated as cancelled and left out.
- **Today's order value:** total of today's delivery orders. The line under it shows orders
  entered today.
- **Next day:** orders booked for the next delivery date after today.
- **Delivered this month:** order value for this month's delivery days so far, compared with
  the same point last month. This is order value, not invoiced sales.
- **Chart:** order value of shipped orders per delivery day. Today's bar fills in as the day goes.
- Data is NetSuite via the mirror, up to ~15 minutes behind. The corner turns yellow if the
  mirror hasn't synced in 45 minutes.

## Price feed for the website

`GET /api/prices?items=5691,5641,5859` with header `X-Price-Key: <PRICE_FEED_KEY>` returns the
listed items (NetSuite internal IDs, at most 300) in the order asked, with the **Base Price**
level only:

```json
{"level":"base","currency":"USD","as_of":"...","demo":false,"stale":false,
 "items":[{"id":5691,"name":"Cilantro - LB","unit":"LB","unit_abbr":"LB","price":5.5}],
 "missing":[99999]}
```

- It has its own key (`PRICE_FEED_KEY`), separate from the TV key. If that variable isn't set,
  the feed is off (503). The TV pages and `/api/data` still need the TV cookie.
- Only `level=base` is allowed (NetSuite price level 1). Cost, stock and customer prices are
  never returned. Inactive items come back under `missing`.
- Prices are cached for 5 minutes. If the database is unreachable, the last good copy is served
  with `"stale": true`.
- Without `DATABASE_URL` it serves `data/demo-prices.json`: real Base prices for about 220
  produce items, pulled from the mirror on 2026-12-15.
- The WordPress plugin that uses it is in `wordpress/safg-price-list/`.
