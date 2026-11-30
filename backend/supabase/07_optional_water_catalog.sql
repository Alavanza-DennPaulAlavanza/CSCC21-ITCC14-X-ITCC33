-- OPTIONAL: only after team confirms the MasterFile prices are current.
-- Adds missing services, NOT physical stock. Preserves existing catalog rows and prices.
BEGIN;
LOCK TABLE public.inventory IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO public.inventory(item_name,service_type,category,description,unit,stock_quantity,selling_price,availability)
SELECT v.name,'Water',v.category,v.description,'gallon',0,v.price,true
FROM (VALUES
 ('Regular Water Refill','Water Refill','Regular station refill',15::numeric),
 ('Bulk Water Refill','Water Refill','Walk-in only, minimum ten gallons',10::numeric),
 ('Water Delivery','Water Delivery','Base delivered price; confirm distance-based rates with staff',30::numeric)
) AS v(name,category,description,price)
WHERE NOT EXISTS (SELECT 1 FROM public.inventory i WHERE i.service_type='Water' AND lower(trim(i.item_name))=lower(v.name));
COMMIT;
SELECT item_name,category,unit,selling_price,stock_quantity,availability FROM public.inventory WHERE service_type='Water' ORDER BY item_name;
