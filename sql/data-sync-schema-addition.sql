-- Proposed addition to SAFG-Data-Sync netsuite_sync/schema.sql, right after the
-- basedash_ro grants. It keeps the TV app's read access when setup recreates the views.
-- Only runs where the tv_dashboard role exists. (Not applied: needs Tim's yes.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tv_dashboard') THEN
    GRANT USAGE ON SCHEMA analytics TO tv_dashboard;
    GRANT SELECT ON analytics.sales_orders, analytics.sync_status, analytics.item_prices,
                    analytics.items, analytics.units,
                    analytics.purchase_order_lines, analytics.inventory_balances,
                    analytics.transaction_lines, analytics.bins, analytics.return_authorizations,
                    analytics.invoice_lines, analytics.sales_order_lines,
                    analytics.rfsmart_pick_tasks, analytics.rfsmart_pick_task_lines,
                    analytics.rfsmart_packed_boxes, analytics.employees, analytics.customers,
                    analytics.inventory_numbers, analytics.rfsmart_pick_transactions,
                    analytics.item_locations, analytics.delivery_pod_stops
      TO tv_dashboard;
  END IF;
END $$;
