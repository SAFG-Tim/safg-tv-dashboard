// Sales screen (Kevin's "Sales monitor" spec).
// Special, pre-order and do-not-commit lines followed to delivery, small committed orders,
// special/pre-order lines with no vendor PO, large orders and RMA rejections.
// Order totals pick "large" and "under $150" orders; they never leave the server.
//
// Panels 1 and 3 read tv.sales_line_flags (sql/tv_sales_flags.sql). Until that view exists
// they show a setup notice and the rest of the screen still works.
//
// $1 is always today's date in New York time.

const fulfillment = require("./fulfillment");
const receiving = require("./receiving");

const SMALL_ORDER = 150;
const NO_PO_YELLOW_DAYS = 2; // spec: yellow 2 days after the order date
const NO_PO_RED_DAYS = 3; //    red after 3 days

const OPEN_LINE = `not coalesce(sol.is_closed, false) and sol.quantity_open > 0
  and s.actual_ship_date is null
  and s.status in ('Sales Order : Pending Approval', 'Sales Order : Pending Fulfillment', 'Sales Order : Partially Fulfilled')`;

const AVAILABLE = `round((coalesce(il.quantity_available, 0)
  / coalesce((select min(u.conversion_rate) from analytics.units u where u.unit_name = sol.unit), 1))::numeric, 1)::float`;

const Q = {
  // Open lines for Special or Pre-order items, or set to Do Not Commit, plus the committed
  // lines of open orders under $150. Committed lines age from their ship date (the mirror
  // has no "date committed"): 1 day past = yellow, 2+ = red.
  watch: `
    select sol.order_number as so, sol.item_name as item, sol.ship_date::text as ship_date,
           case when f.do_not_commit then 'Do not commit' when f.item_flag is not null then f.item_flag else 'small' end as flag,
           sol.quantity_ordered::float as ordered, least(f.quantity_committed, sol.quantity_open)::float as committed,
           ${AVAILABLE} as available,
           ($1::date - sol.ship_date) as days_past
    from analytics.sales_order_lines sol
    join analytics.sales_orders s on s.order_id = sol.order_id
    join tv.sales_line_flags f on f.order_id = sol.order_id and f.line_id = sol.line_id
    left join analytics.item_locations il on il.item_id = sol.item_id and il.location_id = 1
    where ${OPEN_LINE}
      and (f.item_flag is not null or f.do_not_commit or (s.total < ${SMALL_ORDER} and f.quantity_committed > 0))
    order by (f.quantity_committed > 0) desc, sol.ship_date, sol.order_number, sol.item_name`,

  // Open Special / Pre-order lines not covered by stock, with no PO linked to the line and
  // no open PO for that item placed on or after the order date.
  noPo: `
    select sol.order_number as so, sol.item_name as item, sol.order_date::text as order_date,
           sol.quantity_ordered::float as ordered, ($1::date - sol.order_date) as age_days
    from analytics.sales_order_lines sol
    join analytics.sales_orders s on s.order_id = sol.order_id
    join tv.sales_line_flags f on f.order_id = sol.order_id and f.line_id = sol.line_id
    where ${OPEN_LINE}
      and f.item_flag is not null and not f.has_linked_po
      and f.quantity_committed < sol.quantity_open
      and not exists (
        select 1 from analytics.purchase_order_lines p
        where p.item_id = sol.item_id and not coalesce(p.is_closed, false)
          and p.quantity_open > 0 and p.order_date >= sol.order_date)
    order by sol.order_date, sol.order_number`,
};

const missingSetup = (err) => err && (err.code === "42P01" || err.code === "3F000" || err.code === "42501");

function shapeWatch(rows) {
  return rows.map((r) => {
    const committed = r.committed > 0;
    const age = committed ? (r.days_past >= 2 ? "red" : r.days_past >= 1 ? "yellow" : "green") : null;
    return { so: r.so, item: r.item, shipDate: r.ship_date, flag: r.flag === "small" ? `Under $${SMALL_ORDER}` : r.flag, ordered: r.ordered, committed: r.committed, available: r.available, age };
  });
}
function shapeNoPo(rows) {
  return rows.map((r) => ({
    so: r.so, item: r.item, orderDate: r.order_date, ordered: r.ordered,
    age: r.age_days >= NO_PO_RED_DAYS ? "red" : r.age_days >= NO_PO_YELLOW_DAYS ? "yellow" : null,
  }));
}

async function load(pool, today) {
  const run = (sql) => pool.query(sql, sql.includes("$1") ? [today] : []).then((r) => r.rows);
  let setupNeeded = false;
  const flagged = (sql) => run(sql).catch((err) => {
    if (missingSetup(err)) { setupNeeded = true; return []; }
    throw err;
  });
  const [watch, noPo, orders, rmas] = await Promise.all([
    flagged(Q.watch), flagged(Q.noPo), run(fulfillment.Q.orders), run(receiving.Q.rmas),
  ]);
  return {
    setupNeeded,
    watch: shapeWatch(watch),
    noPo: shapeNoPo(noPo),
    large: orders.filter((r) => r.large).map((r) => ({ so: r.so, customer: r.customer, shipDate: r.ship_date })),
    rejections: rmas.filter((r) => r.kind === "rejection").map((r) => ({ so: r.so || null, rma: r.rma, invoice: r.invoice || null })),
    answerRate: null, // JustCall isn't connected to the mirror yet
  };
}

// Demo: sample rows in the shape of Kevin's mockup (the real flags need sql/tv_sales_flags.sql first).
function demo(today) {
  const day = (n) => {
    const d = new Date(today + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const watch = [
    ["SO6812", "Durian Paste - 1 kg", day(-2), "Special", 4, 4, 0, 2],
    ["SO6905", "Mooncake Mold Set", day(-1), "Pre-order", 10, 10, 2, 1],
    ["SO7120", "Palm Sugar - 25 kg", day(0), "Special", 2, 2, 5, 0],
    ["SO7133", "Coconut Milk - Chaokoh - 13.5oz", day(0), "small", 6, 6, 30, 0],
    ["SO7101", "Lunar New Year Gift Box", day(1), "Pre-order", 20, 0, 6, -1],
    ["SO7108", "Bird Nest Drink - 6pk", day(1), "Do not commit", 8, 0, 24, -1],
    ["SO7126", "Dried Scallop - 500 g", day(2), "Special", 3, 0, 0, -2],
    ["SO7139", "Kaya Jam - 12oz", day(2), "Pre-order", 12, 0, 0, -2],
  ].map(([so, item, ship_date, flag, ordered, committed, available, days_past]) => ({ so, item, ship_date, flag, ordered, committed, available, days_past }));
  const noPo = [
    { so: "SO6812", item: "Durian Paste - 1 kg", order_date: day(-4), ordered: 4, age_days: 4 },
    { so: "SO7101", item: "Lunar New Year Gift Box", order_date: day(-2), ordered: 20, age_days: 2 },
  ];
  return {
    setupNeeded: false,
    watch: shapeWatch(watch),
    noPo: shapeNoPo(noPo),
    large: fulfillment.demo(today).large,
    rejections: receiving.demo(today).rmas.filter((r) => r.kind === "rejection").map((r) => ({ so: r.so, rma: r.rma, invoice: r.invoice })),
    answerRate: null,
  };
}

module.exports = { name: "sales", title: "Sales", Q, load, demo };
