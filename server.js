// SAFG office TV dashboard
// Serves one full-screen page that reads SAFG's Supabase NetSuite mirror (analytics.* views).
//
// Environment:
//   DATABASE_URL   Postgres connection string for the Supabase mirror (read-only role).
//                  If not set, the app runs in DEMO mode with sample numbers.
//   DASHBOARD_KEY  Secret key. Open  https://<host>/?key=<DASHBOARD_KEY>  once on a device;
//                  it sets a cookie, so after that the plain URL works on that device.
//   PORT           Set by DigitalOcean App Platform (default 8080).

const express = require("express");
const crypto = require("crypto");
const path = require("path");

const PORT = process.env.PORT || 8080;
const KEY = process.env.DASHBOARD_KEY || "";
const DB_URL = process.env.DATABASE_URL || "";
const TZ = "America/New_York";
const CACHE_MS = 60 * 1000;

let pool = null;
if (DB_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: DB_URL,
    ssl: { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 30000,
  });
}

const app = express();
app.disable("x-powered-by");

// ---------- auth: ?key=... once, then a cookie ----------
function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
app.get("/healthz", (_req, res) => res.type("text").send("ok"));

app.use((req, res, next) => {
  if (!KEY) return next(); // no key configured: open (only for local testing)
  if (req.query.key && safeEqual(req.query.key, KEY)) {
    res.setHeader(
      "Set-Cookie",
      `tvkey=${encodeURIComponent(KEY)}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`
    );
    return res.redirect("/");
  }
  const c = readCookie(req, "tvkey");
  if (c && safeEqual(c, KEY)) return next();
  res.status(401).type("html").send(
    `<body style="background:#191919;color:#efefef;font:28px system-ui;padding:60px">
     SAFG dashboard: this screen isn't authorized yet. Open the link with the key once.</body>`
  );
});

// ---------- dates in New York time ----------
function nyDate(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d); // YYYY-MM-DD
}

// Closed orders that never shipped are cancellations; leave them out.
const LIVE = `not (status = 'Sales Order : Closed' and actual_ship_date is null)`;

const Q = {
  today: `
    select count(*)::int as orders,
           coalesce(sum(total),0)::float as amount,
           count(*) filter (where actual_ship_date is not null)::int as shipped
    from analytics.sales_orders where ship_date = $1::date and ${LIVE}`,
  routes: `
    select coalesce(delivery_route_base, 'None') as route,
           count(*)::int as orders,
           count(*) filter (where actual_ship_date is not null)::int as shipped,
           coalesce(sum(total),0)::float as amount
    from analytics.sales_orders where ship_date = $1::date and ${LIVE}
    group by 1 order by orders desc, route`,
  next: `
    select ship_date::text as ship_date, count(*)::int as orders,
           coalesce(sum(total),0)::float as amount
    from analytics.sales_orders where ship_date > $1::date and ${LIVE}
    group by ship_date order by ship_date limit 1`,
  entered: `
    select count(*)::int as orders, coalesce(sum(total),0)::float as amount
    from analytics.sales_orders where created_date = $1::date and ${LIVE}`,
  // Money is counted by delivery day (ship_date), for orders that have shipped.
  // (actual_ship_date is the fulfillment day, often the evening before delivery.)
  mtd: `
    select
      coalesce(sum(total) filter (where ship_date between date_trunc('month',$1::date)::date and $1::date),0)::float as this_month,
      coalesce(sum(total) filter (where ship_date between (date_trunc('month',$1::date) - interval '1 month')::date
                                                and ($1::date - interval '1 month')::date),0)::float as last_month_same_point
    from analytics.sales_orders
    where ship_date >= (date_trunc('month',$1::date) - interval '1 month')::date and actual_ship_date is not null`,
  daily: `
    select ship_date::text as day, coalesce(sum(total),0)::float as amount, count(*)::int as orders
    from analytics.sales_orders
    where ship_date between ($1::date - 30) and $1::date and actual_ship_date is not null
    group by 1 order by 1 desc limit 14`,
  fresh: `select max(last_success_at)::text as synced_at from analytics.sync_status`,
};

let cache = { at: 0, data: null };

async function loadData() {
  const today = nyDate();
  if (!pool) return demoData(today);
  const run = (sql) => pool.query(sql, sql.includes("$1") ? [today] : []).then((r) => r.rows);
  const [t, routes, nx, en, m, daily, fr] = await Promise.all([
    run(Q.today), run(Q.routes), run(Q.next), run(Q.entered), run(Q.mtd), run(Q.daily), run(Q.fresh),
  ]);
  return {
    demo: false,
    today,
    deliveries: t[0],
    routes,
    next: nx[0] || null,
    entered: en[0],
    mtd: m[0],
    daily: daily.reverse(),
    syncedAt: fr[0] && fr[0].synced_at,
    generatedAt: new Date().toISOString(),
  };
}

app.get("/api/data", async (_req, res) => {
  try {
    if (!cache.data || Date.now() - cache.at > CACHE_MS) {
      cache = { at: Date.now(), data: await loadData() };
    }
    res.set("Cache-Control", "no-store").json(cache.data);
  } catch (e) {
    console.error("data error:", e.message);
    if (cache.data) return res.json({ ...cache.data, stale: true }); // keep the screen up
    res.status(500).json({ error: "Could not load data" });
  }
});

app.use(express.static(path.join(__dirname, "public"), { maxAge: 0 }));

app.listen(PORT, () => {
  console.log(`SAFG TV dashboard on :${PORT} (${pool ? "live data" : "DEMO data"})${KEY ? "" : " - WARNING: no DASHBOARD_KEY set"}`);
});

// ---------- demo data (shape matches live; numbers from the mirror on 2026-12-08) ----------
function demoData(today) {
  const routes = [
    ["A", 15, 12, 5471], ["E", 13, 8, 6505], ["MN", 13, 10, 5586], ["X", 12, 11, 2666],
    ["D", 12, 9, 6507], ["L", 11, 9, 3411], ["J", 10, 6, 8148], ["MS", 10, 8, 5660],
    ["B", 8, 6, 5874], ["NN", 8, 6, 8376], ["None", 1, 0, 1059],
  ].map(([route, orders, shipped, amount]) => ({ route, orders, shipped, amount }));
  const daily = [
    ["2026-11-21", 27710, 64], ["2026-11-23", 44666, 110], ["2026-11-24", 49312, 124], ["2026-11-25", 42116, 83],
    ["2026-11-27", 32568, 74], ["2026-11-28", 23917, 60], ["2026-11-30", 48111, 111], ["2026-12-01", 53210, 114],
    ["2026-12-02", 38101, 87], ["2026-12-03", 41467, 117], ["2026-12-04", 57163, 124], ["2026-12-05", 35936, 63],
    ["2026-12-07", 55419, 105], ["2026-12-08", 41707, 93],
  ].map(([day, amount, orders]) => ({ day, amount, orders }));
  return {
    demo: true,
    today,
    deliveries: { orders: 113, amount: 58863, shipped: 85 },
    routes,
    next: { ship_date: "2026-12-09", orders: 18, amount: 10836 },
    entered: { orders: 21, amount: 9442 },
    mtd: { this_month: 323004, last_month_same_point: 311265 },
    daily,
    syncedAt: new Date(Date.now() - 12 * 60000).toISOString(),
    generatedAt: new Date().toISOString(),
  };
}
