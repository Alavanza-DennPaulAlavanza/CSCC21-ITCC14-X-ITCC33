-- ACS v4.2 incremental patch for an already migrated v4.1 database.
-- No tables, columns, constraints, RLS policies, or existing records are changed by applying this file.
BEGIN;
DO $$ BEGIN
  IF public.acs_contract_health()->>'version' NOT IN ('4.1','4.2') OR public.acs_contract_health()->>'ready' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'ACS v4.1 contract must be healthy before applying this patch.'; END IF;
  IF (SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE')<>5 THEN RAISE EXCEPTION 'Unexpected table count.'; END IF;
END; $$;
-- Staff can cancel unpaid started orders, but consumed or unknown stock must be reconciled manually.
-- Payment rejection is separate from order cancellation; do not invent a refund.
CREATE OR REPLACE FUNCTION public.acs_cancel_order(p_order_id uuid,p_actor uuid)
RETURNS public.orders LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE o public.orders; p public.payments; v_role text; v_old text; v_lines jsonb; v_action text:='not_needed'; v_note text;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND OR v_role NOT IN ('customer','staff','admin') THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found.' USING ERRCODE='P0002'; END IF;
  IF v_role='customer' AND o.user_id IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Order access denied.' USING ERRCODE='42501'; END IF;
  IF o.status='Cancelled' THEN RETURN o; END IF;
  IF o.status IS NULL OR o.status NOT IN ('Pending','In Progress','Out for Delivery','Ready for Station Pickup') THEN
    RAISE EXCEPTION 'Completed or invalid-status orders cannot be cancelled.' USING ERRCODE='P0001';
  END IF;
  IF v_role='customer' AND o.status IS DISTINCT FROM 'Pending' THEN RAISE EXCEPTION 'Only staff can cancel an order after processing begins.' USING ERRCODE='P0001'; END IF;
  -- Lock in the same order as payment verification (order first, payment second).
  SELECT * INTO p FROM public.payments WHERE order_id=o.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order has no payment record; reconcile before cancellation.' USING ERRCODE='P0001'; END IF;
  IF o.payment_status IS DISTINCT FROM 'pending' OR p.payment_status IN ('verified','refunded') THEN RAISE EXCEPTION 'Paid or refunded order requires manual payment review before cancellation.' USING ERRCODE='P0001'; END IF;
  IF p.payment_status='submitted' THEN RAISE EXCEPTION 'Review the submitted payment before cancellation. Reject it only if not received or invalid.' USING ERRCODE='P0001'; END IF;
  IF p.payment_status IS NULL OR p.payment_status NOT IN ('pending','rejected') THEN RAISE EXCEPTION 'Unexpected payment status; reconcile before cancellation.' USING ERRCODE='P0001'; END IF;
  v_old:=o.status;
  v_lines:=o.order_details->'inventory_consumption';
  IF o.status='Pending' AND o.inventory_deducted AND NOT o.inventory_restored THEN
    IF jsonb_typeof(v_lines) IS DISTINCT FROM 'array' THEN
      IF v_role='customer' THEN RAISE EXCEPTION 'Legacy stock is unknown. Ask staff to cancel and reconcile inventory.' USING ERRCODE='P0001'; END IF;
      v_action:='manual_review';
    ELSIF jsonb_array_length(v_lines)=0 THEN
      IF v_role='customer' THEN RAISE EXCEPTION 'Legacy stock is unknown. Ask staff to cancel and reconcile inventory.' USING ERRCODE='P0001'; END IF;
      v_action:='manual_review';
    ELSE
      -- The v4.1 helper locks inventory rows and restores recorded quantities atomically.
      SELECT * INTO o FROM public.acs_process_order_inventory(o.id,p_actor,'IN','Pending order cancelled',true);
      v_action:='restored';
    END IF;
  ELSIF o.status<>'Pending' THEN
    -- Supplies may already have been physically used, even if no historical stock lines exist.
    v_action:='manual_review';
  ELSIF o.inventory_restored THEN
    v_action:='already_restored';
  END IF;
  v_note:=CASE v_action WHEN 'manual_review' THEN 'Cancelled by staff; stock not automatically restored. Count actual unused stock and record returned quantities separately.' WHEN 'restored' THEN 'Recorded stock restored once.' WHEN 'already_restored' THEN 'Stock was already restored.' ELSE 'No recorded stock deduction to restore.' END;
  UPDATE public.orders SET status='Cancelled', updated_at=clock_timestamp(),
    order_details=jsonb_set(o.order_details,'{cancellation_inventory_action}',to_jsonb(v_action),true)
    WHERE id=o.id RETURNING * INTO o;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Order cancelled','order',o.id,'orders',jsonb_build_object('event','order_status_changed','order_id',o.id,'old_status',v_old,'new_status','Cancelled','inventory_action',v_action,'note',v_note,'payment_status_at_cancellation',p.payment_status));
  IF o.user_id IS NOT NULL THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(o.user_id,'Order cancelled','notification',o.id,'notifications',jsonb_build_object('event','customer_notification','order_id',o.id,'title','Order cancelled','message','Your order has been cancelled.','is_read',false));
  END IF;
  RETURN o;
END; $$;
REVOKE ALL ON FUNCTION public.acs_cancel_order(uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.acs_cancel_order(uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_contract_health() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('version','4.2','ready',
   (SELECT count(*)=5 FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE')
   AND NOT has_column_privilege('authenticated','public.profiles','role','UPDATE')
   AND NOT has_column_privilege('authenticated','public.profiles','is_active','UPDATE')
   AND NOT has_table_privilege('authenticated','public.orders','INSERT')
   AND NOT has_table_privilege('authenticated','public.inventory','UPDATE')
   AND to_regprocedure('public.acs_create_order_transaction(jsonb,jsonb,uuid)') IS NOT NULL
   AND to_regprocedure('public.acs_update_order_transaction(uuid,uuid,text,timestamptz,jsonb,text)') IS NOT NULL
   AND to_regprocedure('public.acs_cancel_order(uuid,uuid)') IS NOT NULL
   AND to_regprocedure('public.acs_record_order_payment(uuid,uuid,text,text,text)') IS NOT NULL
   AND to_regprocedure('public.acs_update_payment_status(uuid,text,uuid,text)') IS NOT NULL
   AND to_regprocedure('public.acs_adjust_inventory_stock(uuid,text,integer,uuid,text)') IS NOT NULL
   AND to_regprocedure('public.acs_process_order_inventory(uuid,uuid,text,text,boolean)') IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION public.acs_contract_health() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.acs_contract_health() TO service_role;

DO $$ BEGIN
  IF public.acs_contract_health()->>'version' IS DISTINCT FROM '4.2' OR public.acs_contract_health()->>'ready' IS DISTINCT FROM 'true' OR has_function_privilege('authenticated','public.acs_cancel_order(uuid,uuid)','EXECUTE') OR has_function_privilege('anon','public.acs_cancel_order(uuid,uuid)','EXECUTE') OR NOT has_function_privilege('service_role','public.acs_cancel_order(uuid,uuid)','EXECUTE') THEN RAISE EXCEPTION 'Contract or cancellation permission check failed.'; END IF;
END; $$;

DO $$
DECLARE customer uuid; staff uuid; item uuid; o uuid; payment uuid; r jsonb; payload jsonb; pay jsonb; row_o public.orders; previous integer; blocked boolean; n int; kind text;
BEGIN
  SELECT id INTO customer FROM public.profiles WHERE role='customer' AND is_active ORDER BY id LIMIT 1;
  SELECT id INTO staff FROM public.profiles WHERE role IN ('staff','admin') AND is_active ORDER BY id LIMIT 1;
  IF customer IS NULL OR staff IS NULL THEN RAISE EXCEPTION 'Test requires an active customer and staff/admin profile.'; END IF;
  INSERT INTO public.inventory(item_name,service_type,category,unit,stock_quantity,selling_price,availability)
  VALUES('ACS v4.2 temporary rollback product','Water','Water Product','unit',20,51,true) RETURNING id INTO item;
  payload:=jsonb_build_object('user_id',customer,'created_by',customer,'service_type','water','status','Pending','fulfillment_mode','station_pickup','total_price',51,'payment_status','pending','order_details',jsonb_build_object('transaction_source','Online','service_arrangement','home_pickup_station_pickup','service_id',item,'unit_price',51,'quantity',1,'inventory_consumption',jsonb_build_array(jsonb_build_object('item_id',item,'quantity',1))));
  pay:=jsonb_build_object('payment_method','cod','amount',51,'payment_status','pending');
  -- Pending customer cancellation restores stock exactly once.
  r:=public.acs_create_order_transaction(payload,pay,customer); o:=(r->'order'->>'id')::uuid;
  PERFORM public.acs_cancel_order(o,customer); PERFORM public.acs_cancel_order(o,customer);
  IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>20 OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND status='Cancelled' AND inventory_restored AND order_details->>'cancellation_inventory_action'='restored') THEN RAISE EXCEPTION 'Pending stock restoration failed.'; END IF;
  -- Started staff cancellation keeps physical stock unchanged and logs manual review.
  FOREACH kind IN ARRAY ARRAY['In Progress','Out for Delivery','Ready for Station Pickup'] LOOP
    IF kind='Out for Delivery' THEN
      payload:=jsonb_set(jsonb_set(payload,'{fulfillment_mode}','"delivery"'::jsonb),'{order_details,service_arrangement}','"home_pickup_delivery"'::jsonb);
    ELSE
      payload:=jsonb_set(jsonb_set(payload,'{fulfillment_mode}','"station_pickup"'::jsonb),'{order_details,service_arrangement}','"home_pickup_station_pickup"'::jsonb);
    END IF;
    r:=public.acs_create_order_transaction(payload,pay,customer); o:=(r->'order'->>'id')::uuid; payment:=(r->'payment'->>'id')::uuid;
    SELECT * INTO row_o FROM public.orders WHERE id=o;
    SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"In Progress"}'::jsonb,'Rollback test');
    IF kind<>'In Progress' THEN SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,jsonb_build_object('status',kind),'Rollback test'); END IF;
    SELECT stock_quantity INTO previous FROM public.inventory WHERE id=item;
    blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,customer); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
    IF NOT blocked THEN RAISE EXCEPTION 'Customer could cancel a started order.'; END IF;
    PERFORM public.acs_update_payment_status(payment,'rejected',staff,'Rollback test: payment not received');
    IF (SELECT status FROM public.orders WHERE id=o)<>kind THEN RAISE EXCEPTION 'Rejecting payment incorrectly changed fulfillment.'; END IF;
    PERFORM public.acs_cancel_order(o,staff); PERFORM public.acs_cancel_order(o,staff);
    IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>previous OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND status='Cancelled' AND NOT inventory_restored AND order_details->>'cancellation_inventory_action'='manual_review') THEN RAISE EXCEPTION 'Started cancellation incorrectly changed stock or order status.'; END IF;
    SELECT count(*) INTO n FROM public.audit_logs WHERE entity_id=o AND details->>'new_status'='Cancelled';
    IF n<>1 OR NOT EXISTS(SELECT 1 FROM public.audit_logs WHERE entity_id=o AND module='notifications' AND details->>'title'='Order cancelled') THEN RAISE EXCEPTION 'Cancellation audit/notification not idempotent.'; END IF;
    blocked:=false; BEGIN PERFORM public.acs_update_payment_status(payment,'verified',staff,'Rollback test'); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
    IF NOT blocked THEN RAISE EXCEPTION 'Cancelled payment remained verifiable.'; END IF;
  END LOOP;
  -- Historical pending order with missing stock lines: only staff may cancel; no guessed quantities.
  r:=public.acs_create_order_transaction(payload,pay,customer); o:=(r->'order'->>'id')::uuid;
  UPDATE public.orders SET order_details=order_details-'inventory_consumption' WHERE id=o;
  SELECT stock_quantity INTO previous FROM public.inventory WHERE id=item;
  blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,customer); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Customer could cancel legacy unknown stock.'; END IF;
  PERFORM public.acs_cancel_order(o,staff);
  IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>previous OR NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND status='Cancelled' AND order_details->>'cancellation_inventory_action'='manual_review') THEN RAISE EXCEPTION 'Legacy cancellation changed stock or failed.'; END IF;
  -- Submitted GCash must be reviewed; verified payment cannot be cancelled as unpaid.
  pay:=jsonb_build_object('payment_method','gcash','amount',51,'payment_status','submitted','reference_number','TEST-ONLY');
  r:=public.acs_create_order_transaction(payload,pay,customer); o:=(r->'order'->>'id')::uuid; payment:=(r->'payment'->>'id')::uuid;
  blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,staff); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Submitted payment bypassed review.'; END IF;
  PERFORM public.acs_update_payment_status(payment,'verified',staff,'Rollback-only test');
  blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,staff); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Verified payment bypassed review.'; END IF;
  -- Completed orders are final even if unpaid.
  pay:=jsonb_build_object('payment_method','cod','amount',51,'payment_status','pending');
  r:=public.acs_create_order_transaction(payload,pay,customer); o:=(r->'order'->>'id')::uuid;
  SELECT * INTO row_o FROM public.orders WHERE id=o;
  SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"In Progress"}'::jsonb,NULL);
  SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"Completed"}'::jsonb,NULL);
  blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,staff); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Completed order could be cancelled.'; END IF;
  -- Existing manual stock functions remain operational.
  SELECT stock_quantity INTO previous FROM public.inventory WHERE id=item;
  PERFORM public.acs_adjust_inventory_stock(item,'IN',3,staff,'Rollback test');
  PERFORM public.acs_adjust_inventory_stock(item,'OUT',2,staff,'Rollback test');
  IF (SELECT stock_quantity FROM public.inventory WHERE id=item)<>previous+1 THEN RAISE EXCEPTION 'Manual stock movement failed.'; END IF;
END; $$;
SELECT 'PASS: ACS v4.2 rollback-only tests' AS result;
ROLLBACK;
