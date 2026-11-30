-- Read-only diagnostic: inspect the Laundry consumables and their current stock units.
-- Run in Supabase SQL Editor and share the result grid (do not share API keys).
SELECT id, item_name, service_type, category, unit, stock_quantity, availability
FROM public.inventory
WHERE lower(COALESCE(service_type, '')) = 'laundry'
  AND (
    lower(COALESCE(category, '')) IN ('detergent', 'conditioner', 'bleach')
    OR lower(COALESCE(item_name, '')) LIKE '%detergent%'
    OR lower(COALESCE(item_name, '')) LIKE '%conditioner%'
    OR lower(COALESCE(item_name, '')) LIKE '%bleach%'
  )
ORDER BY category, item_name;

-- Verify expected function signatures after installing migration scripts 03 and 04.
SELECT
  to_regprocedure('public.acs_adjust_inventory_stock(uuid,text,integer,uuid,text)') AS stock_movement_helper,
  to_regprocedure('public.acs_update_payment_status(uuid,text,uuid,text)') AS payment_status_helper,
  to_regprocedure('public.acs_process_order_inventory(uuid,uuid,text,text,boolean)') AS order_inventory_helper;
