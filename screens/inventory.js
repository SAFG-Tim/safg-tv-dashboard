// Inventory screen (Kevin's "Inventory monitor" spec).
// Item and lot problems, items picked short (once a day at 5 AM), staging bins that should be
// empty, open order lines that are short, and produce sitting in the fridge 2+ days.
// No costs: item_locations has average_cost, but only quantity_available is selected.
//
// $1 is always today's date in New York time.

const WEIGHT_NAME = "(^|[^a-z])(lb|lbs|kg)([^a-z]|$)"; // items sold by weight may have decimals
// About 320 lots from the go-live import start with "UAT". They are all "bad" lot numbers,
// so they would bury the real problems. Set to true to list them too.
const SHOW_UAT_LOTS = false;
const STAGING_BINS = ["Task Picking Staging", "Pick Order Staging"];
const PICKED_SHORT_HOUR = 5; // spec: picked-short list refreshes once a day at 5 AM

const DECIMAL = `(b.qty <> trunc(b.qty) and b.item_name !~* '${WEIGHT_NAME}')`;
const BAD_LOT = `(b.lot is not null and b.lot !~ '^(PO|RT)'${SHOW_UAT_LOTS ? "" : " and b.lot !~ '^UAT'"})`;

const Q = {
  // Location 1 stock only. One row per item and lot. Order: decimal quantity, lot shared by two items, bad lot number.
  issues: `
    with b as (
      select ib.item_id, ib.item_name, n.lot_number as lot, sum(ib.quantity_on_hand) as qty
      from analytics.inventory_balances ib
      left join analytics.inventory_numbers n on n.lot_id = ib.lot_id
      where ib.location_id = 1 and ib.quantity_on_hand > 0
      group by 1, 2, 3),
    shared as (select lot from b where lot is not null group by lot having count(distinct item_id) > 1)
    select b.item_name as item, b.lot,
           case when ${DECIMAL} then 'decimal' when b.lot in (select lot from shared) then 'shared' else 'lot' end as issue,
           b.qty::float as qty
    from b
    where ${DECIMAL} or b.lot in (select lot from shared) or ${BAD_LOT}
    order by case when ${DECIMAL} then 0 when b.lot in (select lot from shared) then 1 else 2 end, b.item_name, b.lot`,

  // Lines on today's orders where a submitted pick came up short of what the task expected.
  // "Committed" is what the pick task planned to take; the mirror has no on-hand snapshot at pick time.
  pickedShort: `
    with tl as (
      select l.task_line_id, l.order_id, l.order_line_id, l.expected_base, l.expected_pick, l.bin_id
      from analytics.rfsmart_pick_task_lines l
      join analytics.rfsmart_pick_tasks t on t.task_id = l.task_id
      join analytics.sales_orders s on s.order_id = l.order_id
      where s.ship_date = $1::date and not coalesce(l.is_inactive, false) and t.status_name <> 'Cancelled'
        and l.status_name in ('Submitted', 'Completed', 'Cancelled')),
    px as (
      select task_line_id, sum(picked_base) as picked from analytics.rfsmart_pick_transactions
      where task_line_id in (select task_line_id from tl) group by task_line_id),
    sh as (
      select tl.order_id, tl.order_line_id, sum(tl.expected_pick) as committed,
             bool_or(coalesce(px.picked, 0) < tl.expected_base) as short,
             (array_agg(b.bin_number order by (tl.expected_base - coalesce(px.picked, 0)) desc))[1] as bin
      from tl left join px using (task_line_id) left join analytics.bins b on b.bin_id = tl.bin_id
      group by 1, 2)
    select sol.order_number as so, sol.item_name as item, sol.quantity_ordered::float as ordered,
           coalesce(sol.quantity_picked, 0)::float as picked, sh.committed::float as committed, sh.bin
    from sh
    join analytics.sales_order_lines sol on sol.order_id = sh.order_id and sol.line_id = sh.order_line_id
    where sh.short and coalesce(sol.quantity_picked, 0) < sol.quantity_ordered
    order by 1, 2`,

  // What's sitting in the staging bins. "In bin" = the last time a pick dropped that item there.
  staging: `
    with st as (
      select ib.bin_id, ib.bin_number, ib.item_id, ib.item_name, sum(ib.quantity_on_hand) as qty
      from analytics.inventory_balances ib
      where ib.bin_number in (${STAGING_BINS.map((b) => `'${b}'`).join(", ")}) and ib.quantity_on_hand <> 0
      group by 1, 2, 3, 4),
    last_in as (
      select px.stage_bin_id as bin_id, l.item_id, max(px.picked_at) as at
      from analytics.rfsmart_pick_transactions px
      join analytics.rfsmart_pick_task_lines l on l.task_line_id = px.task_line_id
      where px.stage_bin_id in (select bin_id from st) and l.item_id in (select item_id from st)
      group by 1, 2)
    select st.bin_number as bin, st.item_name as item, st.qty::float as qty,
           to_char(li.at, 'YYYY-MM-DD"T"HH24:MI') as since,
           round(extract(epoch from (now() at time zone 'America/New_York') - li.at) / 60)::int as age_min
    from st left join last_in li on li.bin_id = st.bin_id and li.item_id = st.item_id
    order by li.at nulls first, st.item_name`,

  // Open order lines (today or later) that NetSuite has backordered. Available is location 1,
  // converted to the line's unit. Committed = open quantity not backordered.
  shorts: `
    select sol.order_number as so, sol.ship_date::text as ship_date, sol.item_name as item, sol.unit,
           sol.quantity_ordered::float as ordered,
           round((coalesce(il.quantity_available, 0)
             / coalesce((select min(u.conversion_rate) from analytics.units u where u.unit_name = sol.unit), 1))::numeric, 1)::float as available,
           greatest(sol.quantity_ordered - coalesce(sol.quantity_fulfilled, 0) - coalesce(sol.quantity_backordered, 0), 0)::float as committed
    from analytics.sales_order_lines sol
    join analytics.sales_orders s on s.order_id = sol.order_id
    left join analytics.item_locations il on il.item_id = sol.item_id and il.location_id = 1
    where sol.ship_date >= $1::date and not coalesce(sol.is_closed, false) and sol.item_type = 'InvtPart'
      and coalesce(sol.quantity_backordered, 0) > 0
      and s.actual_ship_date is null
      and s.status in ('Sales Order : Pending Approval', 'Sales Order : Pending Fulfillment', 'Sales Order : Partially Fulfilled')
    order by sol.ship_date, sol.order_number, sol.item_name`,

  // Fridge bins (P-) at location 1. The received date is the last 8 digits of the lot
  // (PO + PO number + item + MMDDYYYY). Lots without a date, like the UAT import lots, are skipped.
  produce: `
    with p as (
      select ib.item_name, n.lot_number, ib.bin_number, to_date(right(n.lot_number, 8), 'MMDDYYYY') as received,
             sum(ib.quantity_on_hand) as qty
      from analytics.inventory_balances ib
      join analytics.inventory_numbers n on n.lot_id = ib.lot_id
      where ib.location_id = 1 and ib.bin_number like 'P-%' and ib.quantity_on_hand > 0
        and n.lot_number ~ '^PO[0-9]+[0-9]{8}$'
      group by 1, 2, 3, 4)
    select item_name as item, lot_number as lot, bin_number as bin, ($1::date - received) as days, qty::float as qty
    from p where received <= $1::date - 2
    order by received, item_name`,
};

// Picked short is slow (pick history is big) and the spec wants it once a day at 5 AM.
let picked = null; // { day, at, rows }
function nyHour() {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" }).format(new Date()));
}
function nyStamp() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
async function pickedShort(run, today) {
  const due = !picked || (picked.day !== today && nyHour() >= PICKED_SHORT_HOUR);
  if (due) picked = { day: today, at: nyStamp(), rows: await run(Q.pickedShort) };
  return picked;
}

function shape(issues, ps, staging, shorts, produce) {
  return {
    issues: issues.map((r) => ({ item: r.item, lot: r.lot, issue: r.issue, qty: r.qty })),
    pickedShort: ps.rows.map((r) => ({ so: r.so, item: r.item, ordered: r.ordered, picked: r.picked, committed: r.committed, bin: r.bin })),
    pickedShortAt: ps.at,
    staging: staging.map((r) => ({ bin: r.bin, item: r.item, qty: r.qty, since: r.since, old: r.age_min != null && r.age_min >= 24 * 60 })),
    shorts: shorts.map((r) => ({ so: r.so, shipDate: r.ship_date, item: r.item, unit: r.unit, ordered: r.ordered, available: r.available, committed: r.committed })),
    produce: produce.map((r) => ({ item: r.item, lot: r.lot, bin: r.bin, days: r.days, qty: r.qty })),
  };
}

async function load(pool, today) {
  const run = (sql) => pool.query(sql, sql.includes("$1") ? [today] : []).then((r) => r.rows);
  const [issues, ps, staging, shorts, produce] = await Promise.all([
    run(Q.issues), pickedShort(run, today), run(Q.staging), run(Q.shorts), run(Q.produce),
  ]);
  return shape(issues, ps, staging, shorts, produce);
}

// Demo: rows from the mirror on 2026-12-15, with dates moved to today.
function demo(today) {
  const day = (back) => {
    const d = new Date(today + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + back);
    return d.toISOString().slice(0, 10);
  };
  return {
    issues: [
      { item: "Ajitsuke Kanpyo - Ahjikan - 2.2LB", lot: "SCP-07-16010182026", issue: "lot", qty: 4 },
      { item: "Apple Vinegar - Assi - 30.4oz", lot: "SCS-00-96091926", issue: "lot", qty: 12 },
      { item: "Baking Powder - Rumford - 4lb", lot: "SCINV-H-010919262", issue: "lot", qty: 4 },
      { item: "Chili Oil - Roland - 6.2oz", lot: "SCOOS03091929", issue: "lot", qty: 240 },
      { item: "Cocktail Samosa - SWAD - 40ct", lot: "EC-RT450921", issue: "lot", qty: 1 },
      { item: "Coconut Water - Coco Town - 1L", lot: "SCI-00-22091926", issue: "lot", qty: 6 },
    ],
    pickedShort: [
      { so: "SO6594", item: "Chocolate (Hi Milk, Red Box) - Meiji - 6x4.23oz", ordered: 16, picked: 3, committed: 16, bin: "B-12-04" },
      { so: "SO7037", item: "Strawberry(Clamshell) - 1lb pack", ordered: 2, picked: 0, committed: 2, bin: "P-03-22" },
      { so: "SO7099", item: "Canola Oil - GEM - 128 oz", ordered: 4, picked: 2, committed: 4, bin: "A-06-11" },
      { so: "SO7118", item: "Winter Melon - LB", ordered: 13, picked: 0, committed: 13, bin: "P-05-08" },
    ],
    pickedShortAt: today + "T05:00",
    staging: [
      { bin: "Task Picking Staging", item: "Mushroom Powder (No MSG) - Po Lo Ku - 500g", qty: 3, since: today + "T01:16", old: false },
      { bin: "Task Picking Staging", item: "Asian Pear (24ct) - EA", qty: 9, since: today + "T02:04", old: false },
      { bin: "Task Picking Staging", item: "Chocolate (Hi Milk, Red Box) - Meiji - 6x4.23oz", qty: 3, since: today + "T02:59", old: false },
      { bin: "Task Picking Staging", item: "Fried Onion - Wangderm - 8oz", qty: 1, since: today + "T04:05", old: false },
      { bin: "Task Picking Staging", item: "Ramen Noodles (Frozen) - Myojo - 30x5.3oz", qty: 2, since: today + "T04:05", old: false },
      { bin: "Task Picking Staging", item: "Tamari (Gluten Free, Black) - San-J - 64oz", qty: 2, since: today + "T05:49", old: false },
    ],
    shorts: [
      { so: "SO6594", shipDate: day(0), item: "Chocolate (Milk, Black Box) - Meiji - 6x4.23oz", unit: "BX of 6", ordered: 16, available: 0, committed: 0 },
      { so: "SO7043", shipDate: day(0), item: "Sweet Shredded Coconut - CQ - 10 lb Case", unit: "Case", ordered: 3, available: 0, committed: 0 },
      { so: "SO7105", shipDate: day(0), item: "Calamansi Honey - P&S - 750 ml", unit: "Each", ordered: 12, available: 0, committed: 0 },
      { so: "SO5943", shipDate: day(1), item: "Aji Amarillo - Dona Isabel - 7.5 oz", unit: "Each", ordered: 48, available: 0, committed: 0 },
      { so: "SO6983", shipDate: day(1), item: "Genji/Sun Straight Noodles (Vegan) - 50x5oz", unit: "Case", ordered: 4, available: 0, committed: 1 },
      { so: "SO7084", shipDate: day(1), item: "Mango Concentrate - Bossen - 5.5lb", unit: "Each", ordered: 18, available: 0, committed: 0 },
      { so: "SO6509", shipDate: day(2), item: "Edamame (Frozen) - Evergreen - 14oz", unit: "Each", ordered: 1600, available: 662, committed: 0 },
      { so: "SO7079", shipDate: day(6), item: "Rice Vermicelli - Erawan - 16oz", unit: "Each", ordered: 300, available: 420, committed: 0 },
    ],
    produce: [
      { item: "Fuji Apple [72]", lot: "PO87154177710012026", bin: "P-04-30", days: 75, qty: 24 },
      { item: "Wonton Noodles (THICK) - TMI - 12oz", lot: "PO87884207110032026", bin: "P-02-20", days: 73, qty: 71 },
      { item: "Bunapi Mushroom (White) - 3.5oz", lot: "PO89174278010122026", bin: "P-00-12", days: 64, qty: 2 },
      { item: "Bok Choy (Baby) - LB", lot: "PO97784785012112026", bin: "P-01-14", days: 4, qty: 30 },
      { item: "Thai Basil - LB", lot: "PO97901790112122026", bin: "P-01-06", days: 3, qty: 6 },
      { item: "Bean Sprouts - 10 lb", lot: "PO98012569412132026", bin: "P-00-04", days: 2, qty: 4 },
    ],
  };
}

module.exports = { name: "inventory", title: "Inventory", Q, load, demo };
