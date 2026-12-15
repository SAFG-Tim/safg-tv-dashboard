// SAFG office TV dashboard
// Serves one full-screen page that reads SAFG's Supabase NetSuite mirror (analytics.* views).
//
// Environment:
//   DATABASE_URL   Postgres connection string for the Supabase mirror (read-only role).
//                  If not set, the app runs in DEMO mode with sample numbers.
//   DASHBOARD_KEY  Secret key. Open  https://<host>/?key=<DASHBOARD_KEY>  once on a device;
//                  it sets a cookie, so after that the plain URL works on that device.
//   PRICE_FEED_KEY Secret for the price feed (/api/prices), sent by the website in the
//                  X-Price-Key header. If not set, the price feed is switched off (503).
//   PORT           Set by DigitalOcean App Platform (default 8080).

const express = require("express");
const crypto = require("crypto");
const path = require("path");

const PORT = process.env.PORT || 8080;
const KEY = process.env.DASHBOARD_KEY || "";
const PRICE_KEY = process.env.PRICE_FEED_KEY || "";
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

// ---------- price feed for the website's price list (own key, no cookie) ----------
// GET /api/prices?items=5691,5641,5859[&level=base]   header  X-Price-Key: <PRICE_FEED_KEY>
// Returns the listed items, in the order asked, with one public price level only.
// Never returns cost, stock, customer prices or anything else.
const PRICE_LEVELS = { base: 1 }; // the only level the website may show (NetSuite "Base Price")
const PRICE_CACHE_MS = 5 * 60 * 1000;
const MAX_PRICE_ITEMS = 300;
const priceCache = {}; // level -> { at, asOf, byId: Map }

function cleanName(name, id) {
  // Some NetSuite names end with the internal ID ("Parsley (Flat Leaf) - LB 5869"); drop it.
  return String(name || "").replace(new RegExp("\\s+" + id + "\\s*$"), "").trim();
}

async function loadPrices(level) {
  let rows, asOf;
  if (!pool) {
    const demo = require("./data/demo-prices.json");
    rows = demo.items;
    asOf = demo.as_of;
  } else {
    const r = await pool.query(
      `select p.item_id::bigint as id, i.item_name as name, u.unit_name as unit,
              u.abbreviation as unit_abbr, p.unit_price::float as price
       from analytics.item_prices p
       join analytics.items i on i.item_id = p.item_id
       left join analytics.units u on u.unit_id = p.sale_unit_id
       where p.price_level_id = $1 and p.quantity_break = 1 and p.unit_price > 0
         and not coalesce(i.is_inactive, false)`,
      [PRICE_LEVELS[level]]
    );
    rows = r.rows;
    const f = await pool.query(`select max(last_success_at) as t from analytics.sync_status`);
    asOf = f.rows[0] && f.rows[0].t ? new Date(f.rows[0].t).toISOString() : new Date().toISOString();
  }
  const byId = new Map();
  for (const x of rows) {
    const id = Number(x.id);
    byId.set(id, {
      id,
      name: cleanName(x.name, id),
      unit: x.unit || "",
      unit_abbr: x.unit_abbr || "",
      price: Math.round(Number(x.price) * 10000) / 10000,
    });
  }
  return { at: Date.now(), asOf, byId };
}

app.get("/api/prices", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!PRICE_KEY) return res.status(503).json({ error: "Price feed is not switched on" });
  if (!safeEqual(req.get("x-price-key") || "", PRICE_KEY)) {
    return res.status(401).json({ error: "Wrong or missing price feed key" });
  }
  const level = String(req.query.level || "base").toLowerCase();
  if (!PRICE_LEVELS[level]) return res.status(400).json({ error: "Unknown price level" });

  const ids = [];
  for (const part of String(req.query.items || "").split(",")) {
    const t = part.trim();
    if (!t) continue;
    if (!/^\d{1,9}$/.test(t)) return res.status(400).json({ error: "Item IDs must be numbers" });
    const n = Number(t);
    if (!ids.includes(n)) ids.push(n);
  }
  if (!ids.length) return res.status(400).json({ error: "Give items=<NetSuite internal IDs>" });
  if (ids.length > MAX_PRICE_ITEMS) {
    return res.status(400).json({ error: `At most ${MAX_PRICE_ITEMS} items per request` });
  }

  let c = priceCache[level];
  let stale = false;
  try {
    if (!c || Date.now() - c.at > PRICE_CACHE_MS) {
      c = priceCache[level] = await loadPrices(level);
    }
  } catch (e) {
    console.error("price feed error:", e.message);
    if (!c) return res.status(500).json({ error: "Could not load prices" });
    stale = true; // keep serving the last good copy
  }
  const items = [];
  const missing = [];
  for (const id of ids) (c.byId.has(id) ? items : missing).push(c.byId.get(id) || id);
  res.json({ level, currency: "USD", as_of: c.asOf, demo: !pool, stale, items, missing });
});

app.use((req, res, next) => {
  if (!KEY) return next(); // no key configured: open (only for local testing)
  if (req.query.key && safeEqual(req.query.key, KEY)) {
    res.setHeader(
      "Set-Cookie",
      `tvkey=${encodeURIComponent(KEY)}; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax`
    );
    return res.redirect(req.path); // same screen, without the key in the address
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

// ---------- one URL per office screen: /receiving, ... (Kevin's TV specs) ----------
// Each screen is a module in screens/ with load(pool, today) and demo(today), and a page
// in public/<name>.html that polls /api/screen/<name> every 60s.
const SCREENS = {
  receiving: require("./screens/receiving"),
  fulfillment: require("./screens/fulfillment"),
  inventory: require("./screens/inventory"),
  sales: require("./screens/sales"),
  logistics: require("./screens/logistics"),
};
const screenCache = {}; // name -> { at, data }

async function loadScreen(name) {
  const s = SCREENS[name];
  const today = nyDate();
  const body = pool ? await s.load(pool, today) : s.demo(today);
  let syncedAt = null;
  if (pool) {
    const f = await pool.query(`select max(last_success_at)::text as synced_at from analytics.sync_status`);
    syncedAt = f.rows[0] && f.rows[0].synced_at;
  } else {
    syncedAt = new Date(Date.now() - 9 * 60000).toISOString();
  }
  return { screen: name, demo: !pool, today, ...body, syncedAt, generatedAt: new Date().toISOString() };
}

app.get("/api/screen/:name", async (req, res) => {
  const name = req.params.name;
  if (!Object.prototype.hasOwnProperty.call(SCREENS, name)) return res.status(404).json({ error: "No such screen" });
  let c = screenCache[name];
  try {
    if (!c || Date.now() - c.at > CACHE_MS) c = screenCache[name] = { at: Date.now(), data: await loadScreen(name) };
    res.set("Cache-Control", "no-store").json(c.data);
  } catch (e) {
    console.error(`screen ${name} error:`, e.message);
    if (c) return res.json({ ...c.data, stale: true }); // keep the screen up
    res.status(500).json({ error: "Could not load data" });
  }
});

for (const name of Object.keys(SCREENS)) {
  app.get("/" + name, (_req, res) => res.sendFile(path.join(__dirname, "public", name + ".html")));
}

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
