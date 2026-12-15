// Logistics screen (Kevin's "Deliveries board" mockup): every stop on today's routes,
// A to Z in four scrolling columns, with where each one stands.
//
// From NetSuite (works now): route, driver, stop number, pick-up/FedEx, packed (LOADING),
// shipped (ON THE ROAD), not shipped (NOT OUT), and REJECTED/RETURNED from today's RMAs.
// From Samsara proof-of-delivery (analytics.delivery_pod_stops, once the POD sync is
// deployed): DELIVERED, stops ahead + ETA, and LATE. Until that view exists the board
// simply shows NetSuite statuses.
//
// The POD feed counts delivered stops per driver; it doesn't say which customer. So a stop
// counts as delivered when its stop number is within the driver's delivered count, and the
// ETA spaces the remaining stops at the driver's average time per stop today.
//
// $1 is always today's date in New York time.

const DEFAULT_MIN_PER_STOP = 18; // until a driver has 2+ PODs today
const ROUTE = `case when s.ship_method = 'Customer Pick-Up' then 'PU' when s.ship_method = 'FedEx' then 'FDX'
  else coalesce(nullif(s.delivery_route, ''), c.route_number::text, '—') end`;

const Q = {
  orders: `
    with t as (select order_id from analytics.sales_orders where ship_date = $1::date),
    pk as (select distinct order_id from analytics.rfsmart_packed_boxes where order_id in (select order_id from t))
    select s.order_id, s.customer_id::bigint as customer_id, coalesce(c.customer_name, s.customer_name) as customer,
           ${ROUTE} as route, s.driver_name as driver,
           case when s.delivery_stop ~ '^[0-9]+$' then s.delivery_stop::int end as stop,
           (s.actual_ship_date is not null or s.status in ('Sales Order : Billed', 'Sales Order : Pending Billing', 'Sales Order : Closed')) as shipped,
           (pk.order_id is not null) as packed,
           to_char(c.delivery_window_stop, 'HH24:MI') as window_end
    from analytics.sales_orders s
    left join analytics.customers c on c.customer_id = s.customer_id
    left join pk on pk.order_id = s.order_id
    where s.ship_date = $1::date and s.status <> 'Sales Order : Cancelled'`,

  // RMAs opened today against today's orders (by invoice or straight from the order).
  issues: `
    select distinct coalesce(il.order_id, r.source_transaction_id) as order_id,
           case when r.return_resolution ilike 'reject%' then 'REJECTED' else 'RETURNED' end as kind
    from analytics.return_authorizations r
    left join analytics.invoice_lines il on r.source_type = 'CustInvc' and il.invoice_id = r.source_transaction_id
    join analytics.sales_orders s on s.order_id = coalesce(il.order_id, r.source_transaction_id)
    where r.return_date = $1::date and not coalesce(r.is_cancelled, false) and s.ship_date = $1::date`,

  pods: `
    select lower(btrim(driver_name)) as driver_key, count(distinct route_stop_id)::int as delivered,
           to_char(max(last_pod_at) at time zone 'America/New_York', 'YYYY-MM-DD"T"HH24:MI') as last_at,
           (extract(epoch from max(last_pod_at) - min(first_pod_at)) / 60)::float as span_min
    from analytics.delivery_pod_stops where service_day = $1::date
    group by 1`,
};

const missing = (err) => err && (err.code === "42P01" || err.code === "42501");
const key = (name) => (name || "").trim().toLowerCase();

function addMinutes(isoLocal, min) {
  const d = new Date(isoLocal + ":00Z");
  d.setUTCMinutes(d.getUTCMinutes() + Math.round(min));
  return d.toISOString().slice(0, 16);
}

// nowLocal: "YYYY-MM-DDTHH:MM" in New York.
function shape(orders, issues, pods, nowLocal) {
  const issueBy = new Map(issues.map((r) => [String(r.order_id), r.kind]));
  const podBy = pods ? new Map(pods.map((p) => [p.driver_key, p])) : null;
  const stops = new Map();
  for (const o of orders) {
    const k = (o.customer_id || o.customer) + "|" + o.route;
    let s = stops.get(k);
    if (!s) {
      s = { customer: o.customer, route: o.route, driver: o.driver, stop: o.stop, shipped: true, packed: false, issue: null, windowEnd: o.window_end };
      stops.set(k, s);
    }
    if (o.stop != null && (s.stop == null || o.stop < s.stop)) { s.stop = o.stop; s.driver = o.driver || s.driver; }
    if (!s.driver && o.driver) s.driver = o.driver;
    s.shipped = s.shipped && o.shipped;
    s.packed = s.packed || o.packed;
    s.issue = s.issue || issueBy.get(String(o.order_id)) || null;
  }

  const rows = [];
  for (const s of stops.values()) {
    let status, kind, ahead = null, eta = null;
    // Gary's Samsara name is longer than his NetSuite one (see SAFG-Data-Sync driver_key).
    const dk = key(s.driver).startsWith("gary c. (cheng chai, chung)") ? "gary cheng" : key(s.driver);
    const pod = podBy && (podBy.get(dk) || podBy.get(key(s.driver)));
    if (s.issue) { status = s.issue; kind = "issue"; }
    else if (s.route === "PU") { status = s.shipped ? "PICKED UP" : "PICK-UP"; kind = s.shipped ? "delivered" : "notout"; }
    else if (s.route === "FDX") { status = s.shipped ? "SHIPPED" : "FEDEX"; kind = s.shipped ? "delivered" : "notout"; }
    else if (!s.shipped) { status = s.packed ? "LOADING" : (s.stop ? "STOP " + s.stop : "NOT OUT"); kind = s.packed ? "loading" : "notout"; }
    else if (pod && s.stop != null && s.stop <= pod.delivered) { status = "DELIVERED"; kind = "delivered"; }
    else if (pod && s.stop != null) {
      const per = pod.delivered > 1 ? Math.min(40, Math.max(8, pod.span_min / (pod.delivered - 1))) : DEFAULT_MIN_PER_STOP;
      ahead = s.stop - pod.delivered - 1;
      eta = addMinutes(pod.last_at, (ahead + 1) * per);
      const late = !!s.windowEnd && nowLocal.slice(11) > s.windowEnd;
      status = null; kind = late ? "late" : "road";
    } else { status = s.stop ? "OUT · STOP " + s.stop : "ON THE ROAD"; kind = "road"; }
    rows.push({ customer: s.customer, route: s.route, status, kind, ahead, eta });
  }
  rows.sort((a, b) => a.customer.localeCompare(b.customer, "en", { sensitivity: "base" }));
  return { stops: rows, podLive: !!pods };
}

function nyNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

async function load(pool, today) {
  const run = (sql) => pool.query(sql, [today]).then((r) => r.rows);
  const [orders, issues, pods] = await Promise.all([
    run(Q.orders), run(Q.issues), run(Q.pods).catch((err) => { if (missing(err)) return null; throw err; }),
  ]);
  return shape(orders, issues, pods, nyNow());
}

// Demo: today's real stops from the mirror on 2026-12-15 (part of the list), with a made-up
// POD feed so every status shows.
function demo(today) {
  const list = [
    ["Gouveneur Hospital", "A", "Tariq Abdelrahman", 1, false, true], ["Oriana", "A", "Tariq Abdelrahman", 2], ["Lure Fish Bar", "A", "Tariq Abdelrahman", 4],
    ["Estela", "A", "Tariq Abdelrahman", 5], ["Win Son Bakery - 23", "A", "Tariq Abdelrahman", 6], ["Ippudo - East Village", "A", "Tariq Abdelrahman", 7],
    ["NAKS", "A", "Tariq Abdelrahman", 8], ["Dear Strangers", "A", "Tariq Abdelrahman", 9], ["Double Chicken Please", "A", "Tariq Abdelrahman", 10],
    ["Adda Indian Kitchen - EV", "A", "Tariq Abdelrahman", 11], ["Tolo", "A", "Tariq Abdelrahman", 12], ["Jeju Noodle Bar Nolita", "A", "Tariq Abdelrahman", 13],
    ["Google - SJT - Catering (Commissary)", "B", "Hwee Viking", 1], ["Jane Street", "B", "Hwee Viking", 2], ["Milu 225", "B", "Hwee Viking", 3],
    ["Cleary Gottlieb - 39 FL", "B", "Hwee Viking", 4], ["FieldTrip Rockefeller Center", "D", "Kevis Francis", 1], ["Gabriel Kreuther", "D", "Kevis Francis", 2],
    ["Yale Club - 19 FL", "D", "Kevis Francis", 3], ["Saks L'Avenue Restaurant", "D", "Kevis Francis", 4], ["JPMC-270 Park", "D", "Kevis Francis", 5],
    ["375 Park Food - Lobster Club", "D", "Kevis Francis", 6], ["375 Park Food - The Grill", "D", "Kevis Francis", 7], ["432 Park Ave Restaurant", "D", "Kevis Francis", 8, false, false],
    ["After Eden", "D", "Kevis Francis", 10, false, false], ["Miru", "E", "Hector Pena", 1], ["Bessou on the Pier", "E", "Hector Pena", 2],
    ["Google Domaine - 13th Fl", "E", "Hector Pena", 3], ["Tradicionale", "E", "Hector Pena", 4], ["Bond Street - Hudson Yards", "E", "Hector Pena", 6],
    ["Adyen", "E", "Hector Pena", 7], ["Limusina", "E", "Hector Pena", 8], ["New York Times - 14 FL", "E", "Hector Pena", 9],
    ["Kochi", "E", "Hector Pena", 12], ["Danji Restaurant", "E", "Hector Pena", 13], ["US Foods", "FDX", null, null],
    ["Kelang", "J", "Gary C. (Cheng Chai, Chung)", 6], ["DokiDoki", "J", "Robert Lambert", 9, false, false],
    ["Wholesale - Union Square Events", "L", "Kareem Camacho", 1], ["Grand Army South - 333", "L", "Kareem Camacho", 2], ["Strange Delight", "L", "Kareem Camacho", 3],
    ["Walter's / Karasu", "L", "Kareem Camacho", 4], ["Four Horsemen, The", "L", "Kareem Camacho", 5], ["Agri Exotic Trading Inc.", "PU", null, null, false, false],
    ["Eleven Madison Park Restaurant", "X", "Damani Dummett", 2], ["Clemente Bar", "X", "Damani Dummett", 3], ["UBS EMA - Cafe", "X", "Damani Dummett", 4],
    ["My Cooking Party", "X", "Damani Dummett", 5], ["Zuma NYC", "X", "Damani Dummett", 7], ["Buddys", "X", "Damani Dummett", 10],
  ];
  const orders = list.map(([customer, route, driver, stop, shipped = true, packed = true], i) => ({
    order_id: i + 1, customer_id: i + 1, customer, route, driver, stop, shipped, packed, window_end: customer === "Tolo" ? "11:00" : "17:00",
  }));
  const t = (hhmm) => today + "T" + hhmm;
  const pods = [
    { driver_key: "tariq abdelrahman", delivered: 6, last_at: t("10:20"), span_min: 150 },
    { driver_key: "hwee viking", delivered: 4, last_at: t("09:40"), span_min: 90 },
    { driver_key: "kevis francis", delivered: 3, last_at: t("09:55"), span_min: 70 },
    { driver_key: "hector pena", delivered: 7, last_at: t("10:30"), span_min: 160 },
    { driver_key: "gary cheng", delivered: 5, last_at: t("10:05"), span_min: 110 },
    { driver_key: "kareem camacho", delivered: 2, last_at: t("09:15"), span_min: 25 },
  ];
  const issues = [{ order_id: orders.find((o) => o.customer === "Milu 225").order_id, kind: "REJECTED" }];
  return shape(orders, issues, pods, t("11:20"));
}

module.exports = { name: "logistics", title: "Deliveries", Q, load, demo };
