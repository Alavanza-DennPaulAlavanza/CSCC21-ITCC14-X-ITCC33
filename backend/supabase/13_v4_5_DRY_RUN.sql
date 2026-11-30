-- ACS 4.5 incremental database functions only. No table/column/RLS/data changes on application.
BEGIN;
DO $$ BEGIN
 IF public.acs_contract_health()->>'version' NOT IN ('4.2','4.5') OR public.acs_contract_health()->>'ready' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Healthy ACS 4.2 contract required.'; END IF;
END; $$;
CREATE OR REPLACE FUNCTION public.acs_create_order_transaction(p_order jsonb,p_payment jsonb,p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o public.orders; p public.payments; inp public.orders; pay public.payments; v_role text; v_service public.inventory; v_lines jsonb;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  inp:=jsonb_populate_record(NULL::public.orders,p_order); pay:=jsonb_populate_record(NULL::public.payments,p_payment);
  IF inp.created_by IS DISTINCT FROM p_actor OR (v_role='customer' AND (inp.user_id IS DISTINCT FROM p_actor OR inp.order_details->>'transaction_source' IS DISTINCT FROM 'Online')) OR (v_role IN ('staff','admin') AND inp.order_details->>'transaction_source' IS DISTINCT FROM 'Walk-in') THEN RAISE EXCEPTION 'Order ownership or source invalid.' USING ERRCODE='42501'; END IF;
  IF inp.status IS DISTINCT FROM 'Pending' OR inp.total_price IS NULL OR inp.total_price<=0 OR pay.amount IS DISTINCT FROM inp.total_price OR pay.payment_status IS NULL OR pay.payment_status IS DISTINCT FROM (CASE WHEN pay.payment_method='gcash' THEN 'submitted' ELSE 'pending' END) OR inp.payment_status IS DISTINCT FROM 'pending' OR pay.received_by IS NOT NULL THEN RAISE EXCEPTION 'Invalid order or payment state.' USING ERRCODE='22023'; END IF;
  IF pay.payment_method IS NULL OR pay.payment_method NOT IN ('cod','gcash','cash') OR (pay.payment_method='cash' AND v_role NOT IN ('staff','admin')) THEN RAISE EXCEPTION 'Invalid payment method.' USING ERRCODE='22023'; END IF;
  v_lines:=inp.order_details->'inventory_consumption';
  IF jsonb_typeof(v_lines) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Missing inventory consumption array.' USING ERRCODE='22023'; END IF;
  PERFORM i.id FROM public.inventory i WHERE i.id=(inp.order_details->>'service_id')::uuid OR i.id IN (SELECT (x->>'item_id')::uuid FROM jsonb_array_elements(v_lines) x) ORDER BY i.id FOR UPDATE;
  SELECT * INTO v_service FROM public.inventory WHERE id=(inp.order_details->>'service_id')::uuid AND availability;
  IF NOT FOUND OR lower(v_service.service_type) IS DISTINCT FROM inp.service_type OR v_service.selling_price IS DISTINCT FROM (inp.order_details->>'unit_price')::numeric THEN RAISE EXCEPTION 'Catalog changed; reload and try again.' USING ERRCODE='P0001'; END IF;
  -- service and stock lines are prepared by the server; stock writes are atomic with order/payment.
  INSERT INTO public.orders(user_id,service_type,order_details,fulfillment_mode,scheduled_at,total_price,status,customer_name,customer_phone,customer_address,special_instructions,payment_status,created_by)
  VALUES(inp.user_id,inp.service_type,inp.order_details,inp.fulfillment_mode,inp.scheduled_at,inp.total_price,inp.status,inp.customer_name,inp.customer_phone,inp.customer_address,inp.special_instructions,inp.payment_status,p_actor) RETURNING * INTO o;
  INSERT INTO public.payments(order_id,payment_method,amount,payment_status,received_by,reference_number)
  VALUES(o.id,pay.payment_method,pay.amount,pay.payment_status,pay.received_by,pay.reference_number) RETURNING * INTO p;
  IF jsonb_array_length(v_lines)>0 THEN
    -- acquire inventory locks in a consistent order, checking availability before consumption.
    PERFORM i.id FROM public.inventory i WHERE i.id IN (SELECT (x->>'item_id')::uuid FROM jsonb_array_elements(v_lines) x) ORDER BY i.id FOR UPDATE;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_lines) x LEFT JOIN public.inventory i ON i.id=(x->>'item_id')::uuid WHERE i.id IS NULL OR NOT i.availability) THEN RAISE EXCEPTION 'Selected stock is no longer available.' USING ERRCODE='P0001'; END IF;
    SELECT * INTO o FROM public.acs_process_order_inventory(o.id,p_actor,'OUT','Order created',false);
  END IF;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES
    (p_actor,'Transaction created','order',o.id,'orders',jsonb_build_object('event','transaction_created','order_id',o.id,'payment_id',p.id,'total_price',o.total_price,'transaction_source',o.order_details->>'transaction_source','service_arrangement',o.order_details->>'service_arrangement')),
    (p_actor,'Order status: Created → Pending','order',o.id,'orders',jsonb_build_object('event','order_status_changed','order_id',o.id,'old_status',NULL,'new_status','Pending','note','Transaction created.'));
  IF inp.order_details->>'receipt_url' IS NOT NULL THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Payment supporting information recorded','payment',p.id,'payments',jsonb_build_object('event','payment_metadata','payment_id',p.id,'order_id',o.id,'receipt_url',inp.order_details->>'receipt_url','verification_note',NULL));
  END IF;
  RETURN jsonb_build_object('order',to_jsonb(o),'payment',to_jsonb(p));
END; $$;
REVOKE ALL ON FUNCTION public.acs_create_order_transaction(jsonb,jsonb,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_create_order_transaction(jsonb,jsonb,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_record_order_payment(p_order_id uuid,p_actor uuid,p_method text,p_reference text,p_receipt text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o public.orders; p public.payments; v_role text; v_status text; v_created boolean;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found.' USING ERRCODE='P0002'; END IF;
  IF v_role='customer' AND o.user_id IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Order access denied.' USING ERRCODE='42501'; END IF;
  IF o.status='Cancelled' OR o.payment_status IN ('paid','refunded') THEN RAISE EXCEPTION 'Order payment is finalized.' USING ERRCODE='P0001'; END IF;
  IF p_method IS NULL OR p_method NOT IN ('cod','gcash','cash') OR (p_method='cash' AND (v_role NOT IN ('admin','staff') OR o.order_details->>'transaction_source' IS DISTINCT FROM 'Walk-in')) THEN RAISE EXCEPTION 'Invalid payment method.' USING ERRCODE='22023'; END IF;
  IF p_method='gcash' AND nullif(btrim(p_reference),'') IS NULL AND nullif(btrim(p_receipt),'') IS NULL THEN RAISE EXCEPTION 'GCash proof required.' USING ERRCODE='22023'; END IF;
  v_status:=CASE WHEN p_method='gcash' THEN 'submitted' ELSE 'pending' END;
  SELECT * INTO p FROM public.payments WHERE order_id=o.id FOR UPDATE;
  v_created:=NOT FOUND;
  IF NOT v_created AND p.payment_status IN ('verified','refunded') THEN RAISE EXCEPTION 'Payment is finalized.' USING ERRCODE='P0001'; END IF;
  INSERT INTO public.payments(order_id,payment_method,amount,payment_status,received_by,reference_number)
    VALUES(o.id,p_method,o.total_price,v_status,NULL,p_reference)
    ON CONFLICT(order_id) DO UPDATE SET payment_method=excluded.payment_method,amount=excluded.amount,payment_status=excluded.payment_status,received_by=excluded.received_by,reference_number=excluded.reference_number RETURNING * INTO p;
  UPDATE public.orders SET payment_status='pending',updated_at=now() WHERE id=o.id;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Payment recorded','payment',p.id,'payments',jsonb_build_object('event','payment_metadata','payment_id',p.id,'order_id',o.id,'payment_status',v_status,'receipt_url',p_receipt,'verification_note',NULL));
  RETURN jsonb_build_object('payment',to_jsonb(p),'created',v_created);
END; $$;
REVOKE ALL ON FUNCTION public.acs_record_order_payment(uuid,uuid,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_record_order_payment(uuid,uuid,text,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_update_payment_status(p_payment_id uuid,p_payment_status text,p_received_by uuid,p_verification_note text)
RETURNS public.payments LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE p public.payments; o public.orders; v_order_id uuid; v_status text:=lower(coalesce(p_payment_status,''));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_received_by AND role IN ('admin','staff') AND is_active) THEN RAISE EXCEPTION 'Active staff account required.' USING ERRCODE='42501'; END IF;
  IF v_status NOT IN ('verified','rejected','refunded') OR nullif(btrim(p_verification_note),'') IS NULL OR length(btrim(p_verification_note))>500 THEN RAISE EXCEPTION 'Valid status and note required.' USING ERRCODE='22023'; END IF;
  SELECT order_id INTO v_order_id FROM public.payments WHERE id=p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found.' USING ERRCODE='P0002'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=v_order_id FOR UPDATE;
  SELECT * INTO p FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found.' USING ERRCODE='P0002'; END IF;
  IF v_status='refunded' THEN
    IF o.status NOT IN ('Pending','In Progress','Out for Delivery','Ready for Station Pickup') OR o.payment_status IS DISTINCT FROM 'paid' OR p.payment_status IS DISTINCT FROM 'verified' THEN RAISE EXCEPTION 'Only a verified payment on an active paid order may be recorded as fully refunded.' USING ERRCODE='P0001'; END IF;
  ELSIF o.status='Cancelled' OR o.payment_status IN ('paid','refunded') OR p.payment_status NOT IN ('pending','submitted') THEN RAISE EXCEPTION 'Payment or order is already finalized.' USING ERRCODE='P0001'; END IF;
  IF p.amount<>o.total_price THEN RAISE EXCEPTION 'Payment amount does not match order.' USING ERRCODE='P0001'; END IF;
  UPDATE public.payments SET payment_status=v_status,received_by=CASE WHEN v_status='verified' THEN p_received_by WHEN v_status='refunded' THEN p.received_by ELSE NULL END WHERE id=p.id RETURNING * INTO p;
  UPDATE public.orders SET payment_status=CASE WHEN v_status='verified' THEN 'paid' WHEN v_status='refunded' THEN 'refunded' ELSE 'pending' END, updated_at=now() WHERE id=o.id;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_received_by,'Payment '||v_status,'payment',p.id,'payments',jsonb_build_object('event','payment_verification','payment_id',p.id,'order_id',o.id,'payment_status',v_status,'verification_note',btrim(p_verification_note)));
  IF o.user_id IS NOT NULL THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(o.user_id,'Payment '||v_status,'notification',o.id,'notifications',jsonb_build_object('event','customer_notification','order_id',o.id,'title','Payment '||v_status,'message','Your payment was '||v_status||'.','is_read',false));
  END IF;
  RETURN p;
END; $$;
REVOKE ALL ON FUNCTION public.acs_update_payment_status(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_update_payment_status(uuid,text,uuid,text) TO service_role;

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
  IF o.payment_status='refunded' AND p.payment_status='refunded' THEN
    IF v_role='customer' THEN RAISE EXCEPTION 'Ask staff to close the refunded order.' USING ERRCODE='P0001'; END IF;
  ELSE
    IF o.payment_status IS DISTINCT FROM 'pending' OR p.payment_status IN ('verified','refunded') THEN RAISE EXCEPTION 'Record a confirmed full refund before cancelling a paid order; reconcile inconsistent payment records.' USING ERRCODE='P0001'; END IF;
    IF p.payment_status='submitted' THEN RAISE EXCEPTION 'Review the submitted payment before cancellation. Reject it only if not received or invalid.' USING ERRCODE='P0001'; END IF;
    IF p.payment_status IS NULL OR p.payment_status NOT IN ('pending','rejected') THEN RAISE EXCEPTION 'Unexpected payment status; reconcile before cancellation.' USING ERRCODE='P0001'; END IF;
  END IF;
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

CREATE OR REPLACE FUNCTION public.acs_update_order_transaction(p_order_id uuid,p_actor uuid,p_expected_status text,p_expected_updated_at timestamptz,p_updates jsonb,p_note text)
RETURNS public.orders LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE o public.orders; v_role text; v_new text; v_old text; v_details jsonb; v_schedule timestamptz; v_instructions text;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found.' USING ERRCODE='P0002'; END IF;
  IF v_role='customer' AND o.user_id IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Order access denied.' USING ERRCODE='42501'; END IF;
  IF o.status IS DISTINCT FROM p_expected_status OR o.updated_at IS DISTINCT FROM p_expected_updated_at THEN RAISE EXCEPTION 'Order changed. Reload and try again.' USING ERRCODE='P0001'; END IF;
  IF o.status IN ('Completed','Cancelled') THEN RAISE EXCEPTION 'Finalized orders cannot be edited.' USING ERRCODE='P0001'; END IF;
  IF jsonb_typeof(p_updates) IS DISTINCT FROM 'object' OR EXISTS(SELECT 1 FROM jsonb_object_keys(p_updates) AS k(key) WHERE key NOT IN ('status','scheduled_at','special_instructions','order_details','updated_at')) THEN RAISE EXCEPTION 'Unsupported order update.' USING ERRCODE='22023'; END IF;
  IF v_role='customer' AND (p_updates ? 'status' OR p_updates ? 'scheduled_at' OR p_updates ? 'special_instructions') THEN RAISE EXCEPTION 'Manager access required.' USING ERRCODE='42501'; END IF;
  v_old:=o.status; v_new:=COALESCE(p_updates->>'status',o.status);
  IF v_new IS DISTINCT FROM v_old AND NOT ((v_old='Pending' AND v_new='In Progress') OR (v_old='In Progress' AND v_new IN ('Out for Delivery','Ready for Station Pickup','Completed')) OR (v_old IN ('Out for Delivery','Ready for Station Pickup') AND v_new IN ('Completed','In Progress'))) THEN RAISE EXCEPTION 'Invalid order status transition.' USING ERRCODE='22023'; END IF;
  IF o.payment_status='refunded' AND v_new IS DISTINCT FROM v_old THEN RAISE EXCEPTION 'A refunded order must be cancelled, not advanced.' USING ERRCODE='P0001'; END IF;
  IF v_old IN ('Out for Delivery','Ready for Station Pickup') AND v_new='In Progress' AND nullif(btrim(p_note),'') IS NULL THEN RAISE EXCEPTION 'A reason is required for fulfillment correction.' USING ERRCODE='22023'; END IF;
  IF (v_new='Out for Delivery' AND o.fulfillment_mode IS DISTINCT FROM 'delivery') OR (v_new='Ready for Station Pickup' AND o.fulfillment_mode IS DISTINCT FROM 'station_pickup') THEN RAISE EXCEPTION 'Status does not match fulfillment.' USING ERRCODE='22023'; END IF;
  v_details:=o.order_details;
  IF p_updates ? 'order_details' THEN
    IF jsonb_typeof(p_updates->'order_details') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid order details.' USING ERRCODE='22023'; END IF;
    IF (p_updates->'order_details') ? 'notes' THEN v_details:=jsonb_set(v_details,'{notes}',p_updates->'order_details'->'notes',true); END IF;
    IF (p_updates->'order_details') ? 'schedule_notes' THEN v_details:=jsonb_set(v_details,'{schedule_notes}',p_updates->'order_details'->'schedule_notes',true); END IF;
  END IF;
  IF v_old='Ready for Station Pickup' AND v_new='In Progress' THEN v_details:=v_details-'ready_for_pickup_notified_at'; END IF;
  IF v_new='Ready for Station Pickup' AND v_new IS DISTINCT FROM v_old AND o.service_type='laundry' THEN v_details:=jsonb_set(v_details,'{ready_for_pickup_notified_at}',to_jsonb(now()),true); END IF;
  v_schedule:=o.scheduled_at; v_instructions:=o.special_instructions;
  IF p_updates ? 'scheduled_at' THEN v_schedule:=(p_updates->>'scheduled_at')::timestamptz; IF v_schedule IS NOT NULL AND v_schedule<=now() THEN RAISE EXCEPTION 'Schedule must be in the future.' USING ERRCODE='22023'; END IF; END IF;
  IF p_updates ? 'special_instructions' THEN v_instructions:=p_updates->>'special_instructions'; END IF;
  UPDATE public.orders SET status=v_new,order_details=v_details,scheduled_at=v_schedule,special_instructions=v_instructions,updated_at=clock_timestamp() WHERE id=o.id RETURNING * INTO o;
  IF v_new IS DISTINCT FROM v_old THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Order status: '||v_old||' → '||v_new,'order',o.id,'orders',jsonb_build_object('event','order_status_changed','order_id',o.id,'old_status',v_old,'new_status',v_new,'note',p_note));
    IF o.user_id IS NOT NULL THEN INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(o.user_id,'Order '||v_new,'notification',o.id,'notifications',jsonb_build_object('event','customer_notification','order_id',o.id,'title','Order '||v_new,'message',COALESCE(NULLIF(btrim(p_note),''),'Your '||o.service_type||' order is now '||v_new||'.'),'is_read',false)); END IF;
  ELSE
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Order details updated','order',o.id,'orders',jsonb_build_object('event','order_updated','order_id',o.id));
  END IF;
  RETURN o;
END; $$;
REVOKE ALL ON FUNCTION public.acs_update_order_transaction(uuid,uuid,text,timestamptz,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.acs_update_order_transaction(uuid,uuid,text,timestamptz,jsonb,text) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_contract_health() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('version','4.5','ready',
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
   AND to_regprocedure('public.acs_process_order_inventory(uuid,uuid,text,text,boolean)') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['public.acs_create_order_transaction(jsonb,jsonb,uuid)','public.acs_record_order_payment(uuid,uuid,text,text,text)','public.acs_update_payment_status(uuid,text,uuid,text)','public.acs_cancel_order(uuid,uuid)','public.acs_update_order_transaction(uuid,uuid,text,timestamptz,jsonb,text)']) AS f(signature) WHERE has_function_privilege('anon',signature,'EXECUTE') OR has_function_privilege('authenticated',signature,'EXECUTE') OR NOT has_function_privilege('service_role',signature,'EXECUTE')));
$$;
REVOKE ALL ON FUNCTION public.acs_contract_health() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.acs_contract_health() TO service_role;

DO $$ BEGIN IF public.acs_contract_health()->>'ready' IS DISTINCT FROM 'true' OR public.acs_contract_health()->>'version' IS DISTINCT FROM '4.5' THEN RAISE EXCEPTION '4.5 contract not ready.'; END IF; END; $$;

DO $$
DECLARE customer uuid; staff uuid; item uuid; o uuid; payment uuid; r jsonb; payload jsonb; pay jsonb; row_o public.orders; previous integer; blocked boolean; n int; kind text;
BEGIN
  SELECT id INTO customer FROM public.profiles WHERE role='customer' AND is_active ORDER BY id LIMIT 1;
  SELECT id INTO staff FROM public.profiles WHERE role IN ('staff','admin') AND is_active ORDER BY id LIMIT 1;
  IF customer IS NULL OR staff IS NULL THEN RAISE EXCEPTION 'Test requires an active customer and staff/admin profile.'; END IF;
  INSERT INTO public.inventory(item_name,service_type,category,unit,stock_quantity,selling_price,availability)
  VALUES('ACS v4.5 temporary rollback product','Water','Water Product','unit',20,51,true) RETURNING id INTO item;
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
  -- A recorded full refund permits staff cancellation, not a customer cancellation.
  PERFORM public.acs_update_payment_status(payment,'refunded',staff,'ROLLBACK TEST ONLY: simulated full refund');
  IF NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND payment_status='refunded') OR NOT EXISTS(SELECT 1 FROM public.payments WHERE id=payment AND payment_status='refunded' AND received_by=staff) THEN RAISE EXCEPTION 'Refund state or original receiver incorrect.'; END IF;
  blocked:=false; BEGIN PERFORM public.acs_cancel_order(o,customer); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Customer could cancel refunded order.'; END IF;
  PERFORM public.acs_cancel_order(o,staff);
  IF NOT EXISTS(SELECT 1 FROM public.orders WHERE id=o AND status='Cancelled' AND payment_status='refunded') THEN RAISE EXCEPTION 'Refunded cancellation failed.'; END IF;
  -- Staff-created cash order remains pending, including payment re-recording.
  payload:=jsonb_set(jsonb_set(jsonb_set(payload,'{created_by}',to_jsonb(staff)),'{user_id}',to_jsonb(customer)),'{order_details,transaction_source}','"Walk-in"'::jsonb);
  pay:=jsonb_build_object('payment_method','cash','amount',51,'payment_status','pending');
  r:=public.acs_create_order_transaction(payload,pay,staff); o:=(r->'order'->>'id')::uuid; payment:=(r->'payment'->>'id')::uuid;
  PERFORM public.acs_record_order_payment(o,staff,'cash',NULL,NULL);
  IF NOT EXISTS(SELECT 1 FROM public.payments WHERE id=payment AND payment_status='pending' AND received_by IS NULL) THEN RAISE EXCEPTION 'Cash verified before receipt confirmation.'; END IF;
  SELECT * INTO row_o FROM public.orders WHERE id=o;
  SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"In Progress"}'::jsonb,NULL);
  SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"Ready for Station Pickup"}'::jsonb,NULL);
  blocked:=false; BEGIN PERFORM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"In Progress"}'::jsonb,NULL); EXCEPTION WHEN SQLSTATE '22023' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Correction accepted without note.'; END IF;
  SELECT * INTO row_o FROM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"In Progress"}'::jsonb,'Rollback correction');
  IF row_o.status<>'In Progress' THEN RAISE EXCEPTION 'Status correction failed.'; END IF;
  PERFORM public.acs_update_payment_status(payment,'verified',staff,'Rollback cash receipt');
  PERFORM public.acs_update_payment_status(payment,'refunded',staff,'Rollback full refund');
  SELECT * INTO row_o FROM public.orders WHERE id=o;
  blocked:=false; BEGIN PERFORM public.acs_update_order_transaction(o,staff,row_o.status,row_o.updated_at,'{"status":"Completed"}'::jsonb,NULL); EXCEPTION WHEN SQLSTATE 'P0001' THEN blocked:=true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'Refunded order completed.'; END IF;
  PERFORM public.acs_cancel_order(o,staff);
  payload:=jsonb_set(jsonb_set(payload,'{created_by}',to_jsonb(customer)),'{order_details,transaction_source}','"Online"'::jsonb);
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
SELECT 'PASS: ACS v4.5 rollback-only tests' AS result;
ROLLBACK;
