// Receiving and letdowns screen (Kevin's "Receiving and letdowns monitor" spec).
// Four lists: open POs to receive, items waiting in the Putaway bin, open RMAs,
// and letdowns from overstock (OS) bins. No costs or amounts leave the server.
//
// $1 is always today's date in New York time (computed in Node, never current_date).

const PICK_BIN = `'^[A-Z]{1,2}-[0-9]+-[0-9]+$'`; // standard pick bins like C-14-02

const Q = {
  // POs still waiting on stock. Partly received POs stay on, tagged "Partial".
  pos: `
    select purchase_order_number as po, max(vendor_name) as vendor,
           (min(expected_date) filter (where quantity_open > 0))::text as arrival,
           bool_or(quantity_received > 0) as partial
    from analytics.purchase_order_lines
    where not coalesce(is_closed, false)
      and order_status in ('Purchase Order : Pending Receipt', 'Purchase Order : Partially Received',
                           'Purchase Order : Pending Billing/Partially Received')
    group by purchase_order_number
    having sum(quantity_open) > 0
    order by arrival nulls last, po`,

  // Everything sitting in the "Putaway" bin. NetSuite's preferred-bin flag isn't in the
  // mirror, so the preferred bin is the item's pick bin holding the most stock.
  // Received = the item's latest item receipt (Eastern time, no zone).
  putaway: `
    with pa as (
      select item_id, max(item_name) as item_name, sum(quantity_on_hand)::float as qty
      from analytics.inventory_balances
      where bin_number = 'Putaway' and quantity_on_hand > 0
      group by item_id),
    rc as (
      select item_id, max(line_created_at) as received
      from analytics.transaction_lines
      where transaction_type = 'ItemRcpt' and line_created_at > now() - interval '30 days'
        and item_id in (select item_id from pa)
      group by item_id),
    hb as (
      select distinct on (item_id) item_id, bin_number
      from analytics.inventory_balances
      where bin_number ~ ${PICK_BIN} and item_id in (select item_id from pa)
      order by item_id, quantity_on_hand desc)
    select pa.item_id::bigint as item_id, pa.item_name, hb.bin_number as bin, pa.qty,
           to_char(rc.received, 'YYYY-MM-DD"T"HH24:MI') as received,
           round(extract(epoch from (now() at time zone 'America/New_York') - rc.received) / 60)::int as age_min,
           coalesce(hb.bin_number ~ '^[PQR]-', false) as cold
    from pa left join rc using (item_id) left join hb using (item_id)
    order by cold desc, rc.received nulls first, pa.item_name`,

  // Open RMAs. "Only Credit" ones are left out: nothing comes back to the warehouse.
  rmas: `
    select r.return_number as rma,
           case when r.return_resolution ilike 'reject%' then 'rejection' else 'return' end as kind,
           coalesce(so.order_number, case when r.source_type = 'SalesOrd' then r.source_number end) as so,
           case when r.source_type = 'CustInvc' then r.source_number end as invoice,
           r.return_date::text as return_date
    from analytics.return_authorizations r
    left join lateral (
      select s.order_number from analytics.invoice_lines il
      join analytics.sales_orders s on s.order_id = il.order_id
      where il.invoice_id = r.source_transaction_id limit 1) so on r.source_type = 'CustInvc'
    where not coalesce(r.is_cancelled, false)
      and r.status in ('Return Authorization : Pending Receipt', 'Return Authorization : Partially Received',
                       'Return Authorization : Pending Refund/Partially Received')
      and coalesce(r.return_resolution, '') <> 'Only Credit'
    order by kind, r.return_date desc, r.return_number desc`,

  // Letdowns: open demand for today and the next delivery day is more than the pick bins
  // hold, and there's stock in an OS bin. (The "under 70% of par" rule waits until we
  // know where bin par is kept.) Quantities are in the item's base unit.
  letdowns: `
    with nd as (
      select min(ship_date) as next_day from analytics.sales_orders where ship_date > $1::date),
    dem as (
      select l.item_id,
             sum(greatest(l.quantity_ordered - greatest(coalesce(l.quantity_picked, 0), coalesce(l.quantity_fulfilled, 0)), 0)
                 * coalesce((select min(u.conversion_rate) from analytics.units u where u.unit_name = l.unit), 1)) as demand
      from analytics.sales_order_lines l, nd
      where l.ship_date in ($1::date, nd.next_day) and not coalesce(l.is_closed, false) and l.item_type = 'InvtPart'
      group by l.item_id),
    bal as (
      select item_id, max(item_name) as item_name,
             coalesce(sum(quantity_on_hand) filter (where bin_number ~ ${PICK_BIN}), 0) as in_bin,
             coalesce(sum(quantity_on_hand) filter (where bin_number like '%OS%'), 0) as os_qty,
             (array_agg(bin_number order by quantity_on_hand desc) filter (where bin_number like '%OS%' and quantity_on_hand > 0))[1] as from_bin,
             (array_agg(bin_number order by quantity_on_hand desc) filter (where bin_number ~ ${PICK_BIN}))[1] as pick_bin
      from analytics.inventory_balances where location_id = 1 group by item_id)
    select b.item_id::bigint as item_id, b.item_name, b.from_bin, coalesce(b.pick_bin, e.bin_number) as move_to,
           (b.pick_bin is null) as to_empty_bin, b.in_bin::float as in_bin, dem.demand::float as demand,
           'demand' as reason
    from bal b join dem on dem.item_id = b.item_id
    left join lateral (
      select x.bin_number from analytics.bins x
      where b.pick_bin is null and not coalesce(x.is_inactive, false) and x.location_id = 1
        and x.bin_number ~ ${PICK_BIN} and split_part(x.bin_number, '-', 1) = split_part(b.from_bin, '-', 1)
        and not exists (select 1 from analytics.inventory_balances z where z.bin_id = x.bin_id and z.quantity_on_hand > 0)
      order by x.bin_number limit 1) e on true
    where b.os_qty > 0 and dem.demand > b.in_bin
    order by dem.demand - b.in_bin desc`,
};

function cleanName(name, id) {
  // Some NetSuite names end with the internal ID ("Parsley (Flat Leaf) - LB 5869"); drop it.
  return String(name || "").replace(new RegExp("\\s+" + id + "\\s*$"), "").trim();
}
const num = (x) => Math.round(Number(x || 0) * 100) / 100;

function shape(pos, putaway, rmas, letdowns) {
  return {
    pos: pos.map((r) => ({ po: r.po, vendor: r.vendor, arrival: r.arrival, partial: !!r.partial })),
    putaway: putaway.map((r) => ({
      item: cleanName(r.item_name, r.item_id), bin: r.bin || null, qty: num(r.qty),
      received: r.received || null, ageMin: r.age_min == null ? null : Number(r.age_min), cold: !!r.cold,
    })),
    rmas: rmas.map((r) => ({ rma: r.rma, kind: r.kind, so: r.so || null, invoice: r.invoice || null })),
    letdowns: letdowns.map((r) => ({
      item: cleanName(r.item_name, r.item_id), from: r.from_bin, moveTo: r.move_to || null,
      toEmpty: !!r.to_empty_bin, inBin: num(r.in_bin), par: null, demand: num(r.demand), reason: r.reason,
    })),
  };
}

async function load(pool, today) {
  const run = (sql) => pool.query(sql, sql.includes("$1") ? [today] : []).then((r) => r.rows);
  const [pos, putaway, rmas, letdowns] = await Promise.all([run(Q.pos), run(Q.putaway), run(Q.rmas), run(Q.letdowns)]);
  return shape(pos, putaway, rmas, letdowns);
}

// Demo: real rows from the mirror on 2026-12-15 (trimmed), ages counted from now.
function demo(today) {
  const ago = (min) => {
    const d = new Date(Date.now() - min * 60000);
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
    const g = (t) => p.find((x) => x.type === t).value;
    return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`;
  };
  const pos = [
    ["PO9682", "Chefs Warehouse", "2026-11-30", true], ["PO9772", "Restaurant Depot", "2026-12-04", true],
    ["PO9798", "Harvest Wholesale Corporation", "2026-12-07", true], ["PO9813", "Sanzo GG", "2026-12-08", false],
    ["PO9843", "Driscoll Foods", "2026-12-09", true], ["PO9846", "BERGEN FARMS", "2026-12-09", true],
    ["PO9855", "A&A Finest Inc", "2026-12-10", false], ["PO9857", "Vintage", "2026-12-10", false],
    ["PO9859", "Asia Supply Co Inc", "2026-12-10", false], ["PO9884", "Wei-Chuan U.S.A., Inc", "2026-12-11", false],
    ["PO9913", "Xing Yu Trading Inc", "2026-12-14", false], ["PO9914", "JFC International Inc", "2026-12-14", true],
    ["PO9916", "Ocean Providence New York, LLC (Akiyama)", "2026-12-14", false], ["PO9921", "San-J International, Inc.", "2026-12-14", false],
    ["PO9928", "Northern Food I/E Inc", "2026-12-14", false], ["PO9935", "New BCN Trading Inc", "2026-12-15", false],
    ["PO9938", "Tiffany Food Corp", "2026-12-15", false], ["PO9940", "Starway Incorporated", "2026-12-15", false],
    ["PO9941", "Bossen Food", "2026-12-15", false], ["PO9944", "Imperial Dade", "2026-12-15", false],
  ].map(([po, vendor, arrival, partial]) => ({ po, vendor, arrival, partial }));
  const putaway = [
    ["Veg Gyoza - Ajinomoto - 12ct (8.92 oz)", "Q-00-24", 20, 14, true],
    ["Veg Springroll - Evergreen - 20 ct", "R-00-16", 150, 26, true],
    ["Persian Cucumber - LB", "P-04-34", 20, 41, true],
    ["Am Celery - Bn", "P-06-12", 24, 95, true],
    ["Nissin Cup Chicken Noodles (microwavable) -12x2.25oz Case", "H-02-14", 6, 52, false],
    ["Coriander Seed - Keshav - 14oz", "S-03-08", 12, 37, false],
    ["Plastic Fork (Heavy Duty) - SUNSET -1000 ct Case", "H-05-02", 4, 24, false],
    ["Red Label Soy Sauce - 4 gal", "B-11-03", 8, 9, false],
    ["Palm Sugar - 25 kg", "A-12-01", 3, 5, false],
  ].map(([item, bin, qty, min, cold]) => ({ item, bin, qty, received: ago(min), ageMin: min, cold }));
  putaway.sort((a, b) => (b.cold - a.cold) || (b.ageMin - a.ageMin));
  const rmas = [
    ["RMA646", "rejection", "SO7081", "INV7682"], ["RMA645", "rejection", "SO7050", "INV7692"],
    ["RMA647", "rejection", "SO7112", "INV7671"], ["RMA635", "rejection", "SO6987", "INV7462"],
    ["RMA637", "rejection", "SO5458", "INV7521"], ["RMA648", "return", "SO6823", "INV7361"],
    ["RMA644", "return", "SO6326", "INV6925"], ["RMA634", "return", "SO6795", null],
    ["RMA633", "return", "SO6807", "INV7449"],
  ].map(([rma, kind, so, invoice]) => ({ rma, kind, so, invoice }));
  const letdowns = [
    ["Winter Melon - LB", "H-OS-01", "H-00-100", true, 0, 52],
    ["Galangal (Fresh) - LB", "P-OS-07", "P-07-30", false, 2.32, 8.4],
    ["Chicken Teriyaki Dumpling - Chef One - 3x40oz Case", "R-OS-05", "Q-03-42", false, 3, 7],
    ["Coriander Seed - Keshav - 14oz", "S-OS-05", "S-00-104", true, 0, 3],
  ].map(([item, from, moveTo, toEmpty, inBin, demand]) => ({ item, from, moveTo, toEmpty, inBin, par: null, demand, reason: "demand" }));
  return { pos, putaway, rmas, letdowns };
}

module.exports = { name: "receiving", title: "Receiving and letdowns", Q, load, demo };
