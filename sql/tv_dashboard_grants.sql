-- Read access for the TV app's login (tv_dashboard) on the Supabase "NetSuite Data Mirror".
-- Run as an admin in the Supabase SQL editor. Safe to run again.
--
-- The app only ever selects the columns each screen needs, and the browser only gets that
-- JSON, so costs, prices paid and amounts never reach a TV.
--
-- IMPORTANT: SAFG-Data-Sync's `python -m netsuite_sync setup` drops and recreates every
-- analytics view, which wipes these grants (and the five granted on Dec 15). Run this file
-- again after any setup run, or add the same block to SAFG-Data-Sync's schema.sql
-- (see sql/data-sync-schema-addition.sql) so setup grants them itself.

grant usage on schema analytics to tv_dashboard;

-- Already granted on Dec 15 (main screen and price feed); repeated so a re-run restores them.
grant select on analytics.sales_orders, analytics.sync_status, analytics.item_prices,
                analytics.items, analytics.units to tv_dashboard;

-- Receiving screen
grant select on analytics.purchase_order_lines,   -- open POs: number, vendor, expected date, quantities
                analytics.inventory_balances,     -- Putaway bin, pick bins, OS bins
                analytics.transaction_lines,      -- when an item was last received
                analytics.bins,                   -- empty bins for letdowns
                analytics.return_authorizations,  -- open RMAs
                analytics.invoice_lines,          -- RMA -> invoice -> sales order number
                analytics.sales_order_lines       -- open demand for letdowns
  to tv_dashboard;

-- Fulfillment screen (customers: the app reads only the name, never balances or credit)
grant select on analytics.rfsmart_pick_tasks,       -- batched orders: batch, picker, batched time
                analytics.rfsmart_pick_task_lines,  -- which order each pick task is for
                analytics.rfsmart_packed_boxes,     -- packed = drops off the list
                analytics.employees,                -- picker names
                analytics.customers                 -- customer names
  to tv_dashboard;

-- Inventory screen (item_locations: the app reads only quantity_available, never average_cost)
grant select on analytics.inventory_numbers,         -- lot numbers
                analytics.rfsmart_pick_transactions, -- picked quantities, staging time
                analytics.item_locations             -- available quantity for short lines
  to tv_dashboard;

-- Logistics screen. Everything else it reads is granted above. Samsara proof of delivery
-- only exists once the POD sync is deployed, so grant it only when the view is there.
DO $$
BEGIN
  IF to_regclass('analytics.delivery_pod_stops') IS NOT NULL THEN
    GRANT SELECT ON analytics.delivery_pod_stops TO tv_dashboard;
  END IF;
END $$;
