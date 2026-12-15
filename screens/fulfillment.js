// Fulfillment screen (Kevin's "Fulfillment monitor" spec).
// Batched orders still open, large orders, pickup/FedEx orders, and orders with hor fun
// or bean sprouts. Order totals are used only to pick large orders; they never leave the server.
//
// $1 is always today's date in New York time.

// Kevin hasn't said who counts as VIP yet. Put NetSuite customer IDs here to turn rows green.
const VIP_CUSTOMER_IDS = [];
// Key customers for "Large orders" (spec: Baldor, Dairyland, Remarkable; more later).
const KEY_CUSTOMERS = "(baldor|dairyland|remarkable)";
// Hor fun and bean sprouts items (NetSuite internal IDs), checked Dec 15.
const FRESH_ITEMS = { 9827: "Hor fun", 10887: "Hor fun", 5862: "Bean sprouts", 5694: "Bean sprouts" };
const LARGE_ORDER = 3000;
const OLD_BATCH_MIN = 8 * 60; // a batch older than this shows its time in red

const OPEN = `s.actual_ship_date is null
  and s.status in ('Sales Order : Pending Approval', 'Sales Order : Pending Fulfillment', 'Sales Order : Partially Fulfilled')`;

const Q = {
  // An order is "batched" when it has an RF Smart pick task. It drops off once it's packed:
  // a packed box after the latest batch, or NetSuite marks it shipped. Tasks from the last 7 days.
  batched: `
    with t as (
      select distinct on (l.order_id) l.order_id, t.batch_id, t.created_at, t.assigned_employee_id
      from analytics.rfsmart_pick_tasks t
      join analytics.rfsmart_pick_task_lines l on l.task_id = t.task_id
      where t.created_at > now() - interval '7 days' and t.status_name <> 'Cancelled' and not coalesce(t.is_inactive, false)
      order by l.order_id, t.created_at desc),
    b as (
      select order_id, max(last_modified) as packed_at from analytics.rfsmart_packed_boxes
      where order_id in (select order_id from t) group by order_id)
    select s.order_number as so, e.employee_name as picker, t.batch_id::bigint as batch,
           to_char(t.created_at, 'YYYY-MM-DD"T"HH24:MI') as batched_at,
           round(extract(epoch from (now() at time zone 'America/New_York') - t.created_at) / 60)::int as age_min,
           replace(s.status, 'Sales Order : ', '') as status, s.customer_id::bigint as customer_id
    from t
    join analytics.sales_orders s on s.order_id = t.order_id
    left join b on b.order_id = t.order_id
    left join analytics.employees e on e.employee_id = t.assigned_employee_id
    where s.actual_ship_date is null
      and s.status in ('Sales Order : Pending Fulfillment', 'Sales Order : Partially Fulfilled')
      and (b.packed_at is null or b.packed_at < t.created_at)
    order by t.created_at, s.order_number`,

  // Open orders delivering today or later.
  orders: `
    select s.order_id, s.order_number as so, s.ship_date::text as ship_date, s.ship_method,
           coalesce(c.customer_name, s.customer_name) as customer,
           (s.total >= ${LARGE_ORDER} or coalesce(c.customer_name, s.customer_name) ~* '${KEY_CUSTOMERS}') as large
    from analytics.sales_orders s
    left join analytics.customers c on c.customer_id = s.customer_id
    where s.ship_date >= $1::date and ${OPEN}
    order by s.ship_date, s.order_number`,

  fresh: `
    select l.order_id, array_agg(distinct l.item_id::bigint) as items
    from analytics.sales_order_lines l
    join analytics.sales_orders s on s.order_id = l.order_id
    where s.ship_date >= $1::date and ${OPEN}
      and l.item_id in (${Object.keys(FRESH_ITEMS).join(", ")})
      and not coalesce(l.is_closed, false)
      and l.quantity_ordered > greatest(coalesce(l.quantity_picked, 0), coalesce(l.quantity_fulfilled, 0))
    group by l.order_id`,
};

function shape(batched, orders, fresh) {
  const vip = new Set(VIP_CUSTOMER_IDS.map(Number));
  const freshBy = new Map(fresh.map((r) => [String(r.order_id), r.items.map(Number)]));
  const tags = (ids) => [...new Set(ids.map((i) => FRESH_ITEMS[i]).filter(Boolean))];
  return {
    batched: batched.map((r) => ({
      so: r.so, picker: r.picker || "–", batch: r.batch == null ? null : String(r.batch), batchedAt: r.batched_at,
      old: r.age_min != null && r.age_min >= OLD_BATCH_MIN, status: r.status, vip: vip.has(Number(r.customer_id)),
    })),
    large: orders.filter((r) => r.large).map((r) => ({ so: r.so, customer: r.customer, shipDate: r.ship_date })),
    pickup: orders.filter((r) => r.ship_method === "Customer Pick-Up" || r.ship_method === "FedEx")
      .map((r) => ({ so: r.so, shipDate: r.ship_date, method: r.ship_method === "FedEx" ? "FedEx" : "Pickup" })),
    fresh: orders.filter((r) => freshBy.has(String(r.order_id)))
      .map((r) => ({ so: r.so, customer: r.customer, items: tags(freshBy.get(String(r.order_id))) })),
  };
}

async function load(pool, today) {
  const run = (sql) => pool.query(sql, sql.includes("$1") ? [today] : []).then((r) => r.rows);
  const [batched, orders, fresh] = await Promise.all([run(Q.batched), run(Q.orders), run(Q.fresh)]);
  return shape(batched, orders, fresh);
}

// Demo: rows from the mirror on 2026-12-15, with times moved to today.
function demo(today) {
  const at = (hhmm, daysBack = 0) => {
    const d = new Date(today + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() - daysBack);
    return d.toISOString().slice(0, 10) + "T" + hhmm;
  };
  const batched = [
    ["SO6633", "Dakeem Mcmichael", "1131", at("04:40", 5), true, "Pending Fulfillment"],
    ["SO6855", "Han Song", "1157", at("05:36", 3), true, "Partially Fulfilled"],
    ["SO7005", "Han Song", "1168", at("06:12", 1), true, "Pending Fulfillment"],
    ["SO7111", "Vephkiva Shaviashvili", "1174", at("00:36"), false, "Partially Fulfilled"],
    ["SO6773", "Dakeem Mcmichael", "1180", at("05:10"), false, "Partially Fulfilled"],
    ["SO7014", "Dakeem Mcmichael", "1180", at("05:10"), false, "Partially Fulfilled"],
    ["SO7029", "Dakeem Mcmichael", "1180", at("05:10"), false, "Partially Fulfilled"],
    ["SO7045", "Dakeem Mcmichael", "1180", at("05:10"), false, "Partially Fulfilled"],
    ["SO7099", "Dakeem Mcmichael", "1180", at("05:10"), false, "Partially Fulfilled"],
    ["SO7055", "Han Song", "1183", at("06:42"), false, "Pending Fulfillment"],
  ].map(([so, picker, batch, batchedAt, old, status]) => ({ so, picker, batch, batchedAt, old, status, vip: false }));
  return {
    batched,
    large: [
      { so: "SO6509", customer: "Dairyland USA Corp.", shipDate: "2026-12-17" },
      { so: "SO6510", customer: "Dairyland USA Corp.", shipDate: "2026-12-17" },
    ],
    pickup: [
      { so: "SO7140", shipDate: "2026-12-16", method: "Pickup" },
      { so: "SO7142", shipDate: "2026-12-16", method: "FedEx" },
    ],
    fresh: [
      { so: "SO6899", customer: "JeJu Noodle Bar-679", items: ["Bean sprouts"] },
      { so: "SO6984", customer: "Little Grenjai", items: ["Hor fun"] },
      { so: "SO7131", customer: "Park Slope Food Coop", items: ["Bean sprouts"] },
      { so: "SO7133", customer: "Little Banchan Shop LLC", items: ["Bean sprouts"] },
    ],
  };
}

module.exports = { name: "fulfillment", title: "Fulfillment", Q, load, demo };
