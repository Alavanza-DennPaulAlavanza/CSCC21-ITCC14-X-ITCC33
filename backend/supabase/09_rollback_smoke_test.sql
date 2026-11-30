-- Run ONLY after 06 migration and 08 verification. Test fixtures never commit.
-- The DO block also rolls back its own writes if an assertion fails.
BEGIN;
DO $$
DECLARE customer uuid; staff uuid; item uuid; o uuid; p uuid; o2 uuid; p2 uuid; result jsonb; payload jsonb; pay jsonb; n int; rejected boolean:=false; old_order public.orders; updated_order public.orders; service_item uuid; laundry_supply uuid; laundry_order uuid;
BEGIN
  IF public.acs_contract_health()->>'ready' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Contract health check failed.'; END IF;
  SELECT id INTO customer FROM public.profiles WHERE role='customer' AND is_active ORDER BY id LIMIT 1;
  SELECT id INTO staff FROM public.profiles WHERE role IN ('staff','admin') AND is_active ORDER BY id LIMIT 1;
  IF customer IS NULL OR staff IS NULL THEN RAISE EXCEPTION 'Smoke test requires an existing active customer and staff profile.'; END IF;
  INSERT INTO public.inventory(item_name,service_type,category,unit,stock_quantity,selling_price,availability)
  VALUES('ACS temporary rollback test','Water','Water Product','unit',2,51,true) RETURNING id INTO item;
  payload:=jsonb_build_object('user_id',customer,'created_by',customer,'service_type','water','status','Pending','fulfillment_mode','station_pickup','total_price',51,'payment_status','pending','order_details',jsonb_build_object('transaction_source','Online','service_arrangement','home_pickup_station_pickup','service_id',item,'unit_price',51,'quantity',1,'inventory_consumption',jsonb_build_array(jsonb_build_object('item_id',item,'quantity',1))));
  pay:=jsonb_build_object('payment_method','cod','amount',51,'payment_status','pending');
  result:=public.acs_create_order_transaction(payload,pay,customer);
  o:=(result->'order'->>'id')::uuid; p:=(result->'payment'->>'id')::uuid;
  IF NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND inventory_deducted) OR (SELECT stock_quantity FROM public.inventory WHERE id=item)<>1 THEN RAISE EXCEPTION 'Order creation / stock deduction failed.'; END IF;
  PERFORM public.acs_update_payment_status(p,'rejected',staff,'Rollback-only test');
  IF (SELECT payment_status FROM public.orders WHERE id=o)<>'pending' OR (SELECT payment_status FROM public.payments WHERE id=p)<>'rejected' THEN RAISE EXCEPTION 'Payment rejection mapping failed.'; END IF;
  PERFORM public.acs_cancel_order(o,customer);
  PERFORM public.acs_cancel_order(o,customer);
  IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>2 OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND status='Cancelled' AND inventory_restored) THEN RAISE EXCEPTION 'Idempotent stock restoration failed.'; END IF;
  pay:=jsonb_build_object('payment_method','gcash','amount',51,'payment_status','submitted','reference_number','TEST-NOT-REAL');
  result:=public.acs_create_order_transaction(payload,pay,customer);
  o2:=(result->'order'->>'id')::uuid; p2:=(result->'payment'->>'id')::uuid;
  PERFORM public.acs_update_payment_status(p2,'verified',staff,'Rollback-only test');
  IF (SELECT payment_status FROM public.orders WHERE id=o2)<>'paid' OR (SELECT payment_status FROM public.payments WHERE id=p2)<>'verified' THEN RAISE EXCEPTION 'Verification mapping failed.'; END IF;
  BEGIN
    PERFORM public.acs_cancel_order(o2,customer);
  EXCEPTION WHEN SQLSTATE 'P0001' THEN rejected:=true;
  END;
  IF NOT rejected THEN RAISE EXCEPTION 'Paid order was incorrectly cancelled.'; END IF;
  -- insufficient stock must rollback order and payment together.
  payload:=jsonb_set(payload,'{order_details,inventory_consumption}',jsonb_build_array(jsonb_build_object('item_id',item,'quantity',2)));
  SELECT count(*) INTO n FROM public.orders WHERE order_details->>'service_id'=item::text;
  rejected:=false;
  BEGIN
    PERFORM public.acs_create_order_transaction(payload,pay,customer);
  EXCEPTION WHEN SQLSTATE 'P0001' THEN rejected:=true;
  END;
  IF NOT rejected OR (SELECT count(*) FROM public.orders WHERE order_details->>'service_id'=item::text)<>n OR (SELECT stock_quantity FROM public.inventory WHERE id=item)<>1 THEN RAISE EXCEPTION 'Insufficient-stock rollback failed.'; END IF;
  -- staff changes an existing order through the new atomic status helper.
  SELECT * INTO old_order FROM public.orders WHERE id=o2;
  SELECT * INTO updated_order FROM public.acs_update_order_transaction(o2,staff,old_order.status,old_order.updated_at,'{"status":"In Progress"}'::jsonb,'Rollback-only status test');
  IF updated_order.status<>'In Progress' OR NOT EXISTS(SELECT 1 FROM public.audit_logs WHERE entity_id=o2 AND details->>'new_status'='In Progress') THEN RAISE EXCEPTION 'Atomic status update failed.'; END IF;
  rejected:=false;
  BEGIN PERFORM public.acs_update_order_transaction(o2,staff,old_order.status,old_order.updated_at,'{"status":"In Progress"}'::jsonb,NULL); EXCEPTION WHEN SQLSTATE 'P0001' THEN rejected:=true; END;
  IF NOT rejected THEN RAISE EXCEPTION 'Stale status update accepted.'; END IF;
  -- two laundry loads: configured test fixture is one detergent unit per load.
  INSERT INTO public.inventory(item_name,service_type,category,unit,stock_quantity,selling_price,availability) VALUES('ACS rollback laundry service','Laundry','Laundry Service','load',0,180,true) RETURNING id INTO service_item;
  INSERT INTO public.inventory(item_name,service_type,category,unit,stock_quantity,selling_price,availability) VALUES('ACS rollback detergent','Laundry','Detergent','selection',3,0,true) RETURNING id INTO laundry_supply;
  payload:=jsonb_build_object('user_id',customer,'created_by',customer,'service_type','laundry','status','Pending','fulfillment_mode','station_pickup','total_price',360,'payment_status','pending','order_details',jsonb_build_object('transaction_source','Online','service_arrangement','home_pickup_station_pickup','service_id',service_item,'unit_price',180,'weight_kg',8,'load_count',2,'inventory_consumption',jsonb_build_array(jsonb_build_object('item_id',laundry_supply,'quantity',2))));
  pay:=jsonb_build_object('payment_method','cod','amount',360,'payment_status','pending');
  result:=public.acs_create_order_transaction(payload,pay,customer); laundry_order:=(result->'order'->>'id')::uuid;
  IF (SELECT stock_quantity FROM public.inventory WHERE id=laundry_supply)<>1 OR (SELECT stock_quantity FROM public.inventory WHERE id=service_item)<>0 THEN RAISE EXCEPTION 'Laundry deduction or service stock incorrect.'; END IF;
  PERFORM public.acs_cancel_order(laundry_order,customer);
  IF (SELECT stock_quantity FROM public.inventory WHERE id=laundry_supply)<>3 THEN RAISE EXCEPTION 'Laundry stock restoration failed.'; END IF;
  -- walk-in cash maps to verified/paid without stock on a service-only catalog row.
  payload:=jsonb_build_object('created_by',staff,'customer_name','Rollback test walk-in','service_type','laundry','status','Pending','fulfillment_mode','station_pickup','total_price',180,'payment_status','paid','order_details',jsonb_build_object('transaction_source','Walk-in','service_arrangement','drop_off_pickup','service_id',service_item,'unit_price',180,'weight_kg',7,'load_count',1,'inventory_consumption','[]'::jsonb));
  pay:=jsonb_build_object('payment_method','cash','amount',180,'payment_status','verified','received_by',staff);
  result:=public.acs_create_order_transaction(payload,pay,staff);
  IF result->'order'->>'payment_status'<>'paid' OR result->'payment'->>'payment_status'<>'verified' THEN RAISE EXCEPTION 'Walk-in cash settlement incorrect.'; END IF;
  IF has_column_privilege('authenticated','public.profiles','role','UPDATE') OR has_column_privilege('authenticated','public.profiles','is_active','UPDATE') OR has_table_privilege('authenticated','public.orders','INSERT') OR has_function_privilege('authenticated','public.acs_update_order_transaction(uuid,uuid,text,timestamptz,jsonb,text)','EXECUTE') THEN RAISE EXCEPTION 'Security boundary incorrect.'; END IF;
  PERFORM public.acs_adjust_inventory_stock(item,'IN',3,staff,'Rollback-only test');
  PERFORM public.acs_adjust_inventory_stock(item,'OUT',2,staff,'Rollback-only test');
  IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>2 THEN RAISE EXCEPTION 'Manual stock movement failed.'; END IF;
END; $$;
SELECT 'PASS: rollback-only database assertions; transaction will be rolled back' AS result;
ROLLBACK;
