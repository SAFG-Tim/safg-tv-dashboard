-- One-time setup for the Sales screen. Run it as the database owner (the same login
-- that runs the NetSuite sync setup), after sql/tv_dashboard_grants.sql.
--
-- The Sales screen needs three things the analytics views don't carry yet:
--   * the item's SAFG status (custitem_mhi_safg_item_status: 1 = Pre-Order, 4 = Special)
--   * the order line's Commit setting (commitinventory 3 = Do Not Commit)
--   * the line's committed quantity and any special-order PO link
--
-- This view reads the raw synced tables (netsuite.*), not the analytics views, so the
-- sync's "setup" step (which drops and rebuilds the analytics views) leaves it alone.
-- The TV login sees only these columns: no prices, costs or amounts.

CREATE SCHEMA IF NOT EXISTS tv;

CREATE OR REPLACE VIEW tv.sales_line_flags AS
SELECT l.transaction_id AS order_id,
  l.line_id,
  CASE netsuite.ns_id(i.data->>'custitem_mhi_safg_item_status')
    WHEN 1 THEN 'Pre-order' WHEN 4 THEN 'Special' END AS item_flag,
  coalesce(netsuite.ns_id(l.data->>'commitinventory') = 3, false) AS do_not_commit,
  coalesce(netsuite.ns_number(l.data->>'quantitycommitted'), 0) AS quantity_committed,
  (netsuite.ns_id(l.data->>'createdpo') IS NOT NULL
    OR nullif(l.data->>'custcol_mhi_po_spec_ord', '') IS NOT NULL) AS has_linked_po
FROM netsuite.transaction_lines l
JOIN netsuite.transactions t ON t.id = l.transaction_id
LEFT JOIN netsuite.items i ON i.id = l.item_id
WHERE t.type = 'SalesOrd' AND l.item_id IS NOT NULL
  AND netsuite.ns_flag(l.data->>'mainline') IS NOT TRUE;

GRANT USAGE ON SCHEMA tv TO tv_dashboard;
GRANT SELECT ON tv.sales_line_flags TO tv_dashboard;
