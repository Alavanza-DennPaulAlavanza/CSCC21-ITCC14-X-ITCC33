-- v4.3 diagnostic only: identify test records and historical contact snapshots.
-- No mutations. Run locally in Supabase SQL Editor; do not share output containing real contact data.
SELECT p.id,p.full_name,p.email,p.phone,p.created_at,p.is_active,
 (SELECT count(*) FROM public.orders o WHERE o.user_id=p.id) AS linked_orders
FROM public.profiles p
WHERE lower(coalesce(p.full_name,''))='testify' OR
 (nullif(btrim(p.phone),'') IS NOT NULL AND regexp_replace(btrim(p.phone),'[ ()-]','','g') !~ '^(\+63|0)9[0-9]{9}$')
ORDER BY p.created_at DESC;
SELECT o.id,o.user_id,o.customer_name,o.customer_phone,o.status,o.payment_status,o.created_at,
 p.full_name AS linked_profile_name,p.phone AS linked_profile_phone
FROM public.orders o LEFT JOIN public.profiles p ON p.id=o.user_id
WHERE lower(coalesce(o.customer_name,''))='testify' OR
 (nullif(btrim(o.customer_phone),'') IS NOT NULL AND regexp_replace(btrim(o.customer_phone),'[ ()-]','','g') !~ '^(\+63|0)9[0-9]{9}$')
ORDER BY o.created_at DESC;
-- Actual data integrity counts, not instructions to delete anything.
SELECT (SELECT count(*) FROM public.inventory WHERE stock_quantity<0) AS negative_stock,
 (SELECT count(*) FROM public.orders o WHERE NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.order_id=o.id)) AS orders_without_payments,
 (SELECT count(*) FROM public.orders o JOIN public.payments p ON p.order_id=o.id WHERE p.payment_status='verified' AND o.payment_status<>'paid') AS verified_payment_mismatch;
