-- Run this entire script as database owner. All changes are rolled back.
-- ACS coordinated migration for audited five-table database. No table or record is deleted.
-- Run once as database owner with the API stopped and a verified backup.
BEGIN;
LOCK TABLE public.profiles, public.inventory, public.orders, public.payments, public.audit_logs IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF (SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE') <> 5 THEN RAISE EXCEPTION 'Unexpected public table count; review schema before migration.'; END IF;
  IF EXISTS (SELECT 1 FROM public.payments GROUP BY order_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate payment rows exist; review before migration.';
  END IF;
END; $$;
-- preserve the separate meanings of order settlement and payment verification.
ALTER TABLE public.orders ALTER COLUMN status SET DEFAULT 'Pending';
ALTER TABLE public.orders DROP CONSTRAINT orders_status_check;
ALTER TABLE public.orders ADD CONSTRAINT orders_status_check CHECK (status IN ('Pending','In Progress','Out for Delivery','Ready for Station Pickup','Completed','Cancelled'));
ALTER TABLE public.payments DROP CONSTRAINT valid_payment_method;
ALTER TABLE public.payments ADD CONSTRAINT valid_payment_method CHECK (payment_method IN ('cod','gcash','card','cash'));
ALTER TABLE public.payments DROP CONSTRAINT valid_payment_status;
ALTER TABLE public.payments ADD CONSTRAINT valid_payment_status CHECK (payment_status IN ('pending','submitted','verified','rejected','refunded'));
CREATE UNIQUE INDEX IF NOT EXISTS acs_payments_one_per_order ON public.payments(order_id);
-- align two audited mismatches only when recorded amounts match and there is no refund.
WITH repaired AS (
  UPDATE public.orders o SET payment_status='paid', updated_at=now()
  FROM public.payments p WHERE p.order_id=o.id AND p.payment_status='verified'
    AND o.payment_status='pending' AND p.amount=o.total_price
  RETURNING o.id
)
INSERT INTO public.audit_logs(action,entity_type,entity_id,module,details)
SELECT 'Reconciled verified payment','order',id,'payments',jsonb_build_object('event','payment_status_reconciled','order_id',id,'previous','pending','current','paid') FROM repaired;
-- protect user roles and keep only the legitimate self-profile update permissions.
REVOKE UPDATE ON public.profiles FROM PUBLIC, anon, authenticated;
REVOKE UPDATE (id,full_name,email,phone,default_address,created_at,role,is_active) ON public.profiles FROM PUBLIC, anon, authenticated;
GRANT UPDATE (full_name,phone,default_address) ON public.profiles TO authenticated;
-- all order writes, payment writes, audit writes and inventory changes use the authenticated Express server.
REVOKE INSERT, UPDATE, DELETE ON public.orders, public.payments, public.audit_logs, public.inventory FROM PUBLIC, anon, authenticated;
DROP POLICY IF EXISTS "Users can create their own orders." ON public.orders;
DROP POLICY IF EXISTS "Admin and Staff can add inventory" ON public.inventory;
DROP POLICY IF EXISTS "Admin and Staff can update inventory" ON public.inventory;
DROP POLICY IF EXISTS "Admins can delete inventory" ON public.inventory;
DROP POLICY IF EXISTS "Anyone can view available inventory" ON public.inventory;
CREATE POLICY "Anyone can view available inventory" ON public.inventory FOR SELECT TO anon, authenticated USING (availability AND service_type IN ('Water','Laundry'));
CREATE OR REPLACE FUNCTION public.can_manage_inventory() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id=auth.uid() AND role IN ('admin','staff') AND is_active);
$$;
-- signup profile fields are supplied via auth metadata; public signup never chooses a role.
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.profiles(id,full_name,email,phone,default_address,role,is_active)
  VALUES(NEW.id,NEW.raw_user_meta_data->>'full_name',NEW.email,NEW.raw_user_meta_data->>'phone',NEW.raw_user_meta_data->>'default_address','customer',true);
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
-- Keep authenticated reads of own orders only for active accounts.
DROP POLICY IF EXISTS "Users can view their own orders." ON public.orders;
CREATE POLICY "Users can view their own orders." ON public.orders FOR SELECT TO authenticated USING (auth.uid()=user_id AND EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND p.is_active));
REVOKE SELECT ON public.payments, public.audit_logs FROM PUBLIC, anon, authenticated;
-- Retain SELECT on profiles for the authentication middleware; no browser writes to protected columns.
-- Preserve business records if a profile is ever physically removed by an authorized operator.
ALTER TABLE public.orders DROP CONSTRAINT orders_user_id_fkey;
ALTER TABLE public.orders ADD CONSTRAINT orders_user_id_fkey FOREIGN KEY(user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
-- service-role functions are deliberately not callable by browser roles.
CREATE OR REPLACE FUNCTION public.acs_process_order_inventory(
  p_order_id uuid,
  p_user_id uuid,
  p_direction text,
  p_note text DEFAULT NULL,
  p_cancel_order boolean DEFAULT false
)
RETURNS public.orders
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_order public.orders;
  v_line jsonb;
  v_item public.inventory;
  v_item_id uuid;
  v_quantity integer;
  v_direction text := upper(COALESCE(p_direction, ''));
  v_lines jsonb;
  v_role text;
BEGIN
  IF v_direction NOT IN ('OUT', 'IN') THEN
    RAISE EXCEPTION 'Direction must be OUT or IN.' USING ERRCODE = '22023';
  END IF;
  SELECT role INTO v_role FROM public.profiles WHERE id=p_user_id AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_role='customer' AND v_order.user_id IS DISTINCT FROM p_user_id THEN RAISE EXCEPTION 'Order access denied.' USING ERRCODE='42501'; END IF;
  v_lines := v_order.order_details->'inventory_consumption';
  IF jsonb_typeof(v_lines) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Order inventory consumption data is malformed.' USING ERRCODE = '22023';
  END IF;

  IF v_direction = 'OUT' AND COALESCE(v_order.inventory_deducted, false) THEN
    RETURN v_order; -- idempotent retry
  END IF;
  IF v_direction = 'IN' AND (NOT COALESCE(v_order.inventory_deducted, false) OR COALESCE(v_order.inventory_restored, false)) THEN
    IF p_cancel_order THEN
      UPDATE public.orders SET status = 'Cancelled', updated_at = now()
      WHERE id = p_order_id RETURNING * INTO v_order;
    END IF;
    RETURN v_order; -- no stock was taken, or it has already been restored
  END IF;

  IF v_order.status IS DISTINCT FROM 'Pending' THEN RAISE EXCEPTION 'Stock changes require a pending order.' USING ERRCODE='P0001'; END IF;
  IF v_direction='IN' AND NOT p_cancel_order THEN RAISE EXCEPTION 'Restoration requires cancellation.' USING ERRCODE='22023'; END IF;
  IF jsonb_array_length(v_lines)=0 THEN RAISE EXCEPTION 'No stock consumption lines.' USING ERRCODE='22023'; END IF;
  PERFORM i.id FROM public.inventory i WHERE i.id IN (SELECT (x->>'item_id')::uuid FROM jsonb_array_elements(v_lines) x) ORDER BY i.id FOR UPDATE;
  FOR v_line IN SELECT value FROM jsonb_array_elements(v_lines)
  LOOP
    BEGIN
      v_item_id := (v_line->>'item_id')::uuid;
      v_quantity := (v_line->>'quantity')::integer;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'Order inventory line has an invalid item_id or quantity.' USING ERRCODE = '22023';
    END;
    IF v_item_id IS NULL OR v_quantity IS NULL OR v_quantity < 1 THEN
      RAISE EXCEPTION 'Order inventory line has an invalid item_id or positive quantity.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_item FROM public.inventory WHERE id = v_item_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'An inventory item referenced by this order no longer exists.' USING ERRCODE = 'P0002';
    END IF;
    IF lower(COALESCE(v_item.service_type, '')) <> lower(COALESCE(v_order.service_type, '')) THEN
      RAISE EXCEPTION 'Inventory item service type does not match the order.' USING ERRCODE = '22023';
    END IF;

    IF v_direction = 'OUT' THEN
      IF NOT v_item.availability THEN RAISE EXCEPTION 'Selected stock is unavailable.' USING ERRCODE='P0001'; END IF;
      UPDATE public.inventory
      SET stock_quantity = COALESCE(stock_quantity, 0) - v_quantity,
          updated_at = now()
      WHERE id = v_item_id AND COALESCE(stock_quantity, 0) >= v_quantity
      RETURNING * INTO v_item;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Insufficient stock for %.', COALESCE(v_line->>'item_name', 'selected inventory item') USING ERRCODE = 'P0001';
      END IF;
    ELSE
      UPDATE public.inventory
      SET stock_quantity = COALESCE(stock_quantity, 0) + v_quantity,
          updated_at = now()
      WHERE id = v_item_id
      RETURNING * INTO v_item;
    END IF;

    INSERT INTO public.audit_logs (user_id, action, entity_type, entity_id, details, module, created_at)
    VALUES (
      p_user_id,
      CASE WHEN v_direction = 'OUT' THEN 'Order inventory stock OUT' ELSE 'Order inventory stock IN' END,
      'inventory',
      v_item.id,
      jsonb_build_object(
        'event', 'order_inventory_consumption',
        'order_id', p_order_id,
        'item_id', v_item.id,
        'item_name', v_item.item_name,
        'direction', v_direction,
        'quantity', v_quantity,
        'unit', v_item.unit,
        'resulting_stock', v_item.stock_quantity,
        'note', NULLIF(btrim(COALESCE(p_note, '')), ''),
        'reasons', COALESCE(v_line->'reasons', '[]'::jsonb)
      ),
      'inventory',
      now()
    );
  END LOOP;

  IF v_direction = 'OUT' THEN
    UPDATE public.orders
    SET inventory_deducted = true,
        inventory_restored = false,
        updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_order;
  ELSE
    UPDATE public.orders
    SET inventory_restored = true,
        status = CASE WHEN p_cancel_order THEN 'Cancelled' ELSE status END,
        updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_order;
  END IF;

  RETURN v_order;
END;
$$;

REVOKE ALL ON FUNCTION public.acs_process_order_inventory(uuid, uuid, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_process_order_inventory(uuid, uuid, text, text, boolean) TO service_role;


CREATE OR REPLACE FUNCTION public.acs_update_payment_status(p_payment_id uuid,p_payment_status text,p_received_by uuid,p_verification_note text)
RETURNS public.payments LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE p public.payments; o public.orders; v_order_id uuid; v_status text:=lower(coalesce(p_payment_status,''));
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_received_by AND role IN ('admin','staff') AND is_active) THEN RAISE EXCEPTION 'Active staff account required.' USING ERRCODE='42501'; END IF;
  IF v_status NOT IN ('verified','rejected') OR nullif(btrim(p_verification_note),'') IS NULL THEN RAISE EXCEPTION 'Valid status and note required.' USING ERRCODE='22023'; END IF;
  SELECT order_id INTO v_order_id FROM public.payments WHERE id=p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found.' USING ERRCODE='P0002'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=v_order_id FOR UPDATE;
  SELECT * INTO p FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Payment not found.' USING ERRCODE='P0002'; END IF;
  IF o.status='Cancelled' OR o.payment_status IN ('paid','refunded') OR p.payment_status NOT IN ('pending','submitted') THEN RAISE EXCEPTION 'Payment or order is already finalized.' USING ERRCODE='P0001'; END IF;
  IF p.amount<>o.total_price THEN RAISE EXCEPTION 'Payment amount does not match order.' USING ERRCODE='P0001'; END IF;
  UPDATE public.payments SET payment_status=v_status,received_by=CASE WHEN v_status='verified' THEN p_received_by ELSE NULL END WHERE id=p.id RETURNING * INTO p;
  UPDATE public.orders SET payment_status=CASE WHEN v_status='verified' THEN 'paid' ELSE 'pending' END, updated_at=now() WHERE id=o.id;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_received_by,'Payment '||v_status,'payment',p.id,'payments',jsonb_build_object('event','payment_verification','payment_id',p.id,'order_id',o.id,'payment_status',v_status,'verification_note',btrim(p_verification_note)));
  IF o.user_id IS NOT NULL THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(o.user_id,'Payment '||v_status,'notification',o.id,'notifications',jsonb_build_object('event','customer_notification','order_id',o.id,'title','Payment '||v_status,'message','Your payment was '||v_status||'.','is_read',false));
  END IF;
  RETURN p;
END; $$;
REVOKE ALL ON FUNCTION public.acs_update_payment_status(uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_update_payment_status(uuid,text,uuid,text) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_create_order_transaction(p_order jsonb,p_payment jsonb,p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o public.orders; p public.payments; inp public.orders; pay public.payments; v_role text; v_service public.inventory; v_lines jsonb;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  inp:=jsonb_populate_record(NULL::public.orders,p_order); pay:=jsonb_populate_record(NULL::public.payments,p_payment);
  IF inp.created_by IS DISTINCT FROM p_actor OR (v_role='customer' AND (inp.user_id IS DISTINCT FROM p_actor OR inp.order_details->>'transaction_source' IS DISTINCT FROM 'Online')) OR (v_role IN ('staff','admin') AND inp.order_details->>'transaction_source' IS DISTINCT FROM 'Walk-in') THEN RAISE EXCEPTION 'Order ownership or source invalid.' USING ERRCODE='42501'; END IF;
  IF inp.status IS DISTINCT FROM 'Pending' OR inp.total_price IS NULL OR inp.total_price<=0 OR pay.amount IS DISTINCT FROM inp.total_price OR pay.payment_status IS NULL OR pay.payment_status NOT IN ('pending','submitted','verified') OR inp.payment_status IS DISTINCT FROM (CASE WHEN pay.payment_status='verified' THEN 'paid' ELSE 'pending' END) THEN RAISE EXCEPTION 'Invalid order or payment state.' USING ERRCODE='22023'; END IF;
  IF pay.payment_status='verified' AND (v_role NOT IN ('staff','admin') OR pay.payment_method IS DISTINCT FROM 'cash' OR pay.received_by IS DISTINCT FROM p_actor) THEN RAISE EXCEPTION 'Only staff may record received walk-in cash.' USING ERRCODE='42501'; END IF;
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
  IF inp.order_details->>'receipt_url' IS NOT NULL OR p.payment_status='verified' THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Payment supporting information recorded','payment',p.id,'payments',jsonb_build_object('event','payment_metadata','payment_id',p.id,'order_id',o.id,'receipt_url',inp.order_details->>'receipt_url','verification_note',CASE WHEN p.payment_status='verified' THEN 'Walk-in cash received by staff.' ELSE NULL END));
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
  v_status:=CASE WHEN p_method='cash' THEN 'verified' WHEN p_method='gcash' THEN 'submitted' ELSE 'pending' END;
  SELECT * INTO p FROM public.payments WHERE order_id=o.id FOR UPDATE;
  v_created:=NOT FOUND;
  IF NOT v_created AND p.payment_status IN ('verified','refunded') THEN RAISE EXCEPTION 'Payment is finalized.' USING ERRCODE='P0001'; END IF;
  INSERT INTO public.payments(order_id,payment_method,amount,payment_status,received_by,reference_number)
    VALUES(o.id,p_method,o.total_price,v_status,CASE WHEN v_status='verified' THEN p_actor ELSE NULL END,p_reference)
    ON CONFLICT(order_id) DO UPDATE SET payment_method=excluded.payment_method,amount=excluded.amount,payment_status=excluded.payment_status,received_by=excluded.received_by,reference_number=excluded.reference_number RETURNING * INTO p;
  UPDATE public.orders SET payment_status=CASE WHEN v_status='verified' THEN 'paid' ELSE 'pending' END,updated_at=now() WHERE id=o.id;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Payment recorded','payment',p.id,'payments',jsonb_build_object('event','payment_metadata','payment_id',p.id,'order_id',o.id,'payment_status',v_status,'receipt_url',p_receipt,'verification_note',CASE WHEN v_status='verified' THEN 'Walk-in cash received by staff.' ELSE NULL END));
  RETURN jsonb_build_object('payment',to_jsonb(p),'created',v_created);
END; $$;
REVOKE ALL ON FUNCTION public.acs_record_order_payment(uuid,uuid,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_record_order_payment(uuid,uuid,text,text,text) TO service_role;

CREATE OR REPLACE FUNCTION public.acs_cancel_order(p_order_id uuid,p_actor uuid)
RETURNS public.orders LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE o public.orders; v_role text; v_old text; v_lines jsonb;
BEGIN
  SELECT role INTO v_role FROM public.profiles WHERE id=p_actor AND is_active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active account required.' USING ERRCODE='42501'; END IF;
  SELECT * INTO o FROM public.orders WHERE id=p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order not found.' USING ERRCODE='P0002'; END IF;
  IF v_role='customer' AND o.user_id IS DISTINCT FROM p_actor THEN RAISE EXCEPTION 'Order access denied.' USING ERRCODE='42501'; END IF;
  IF o.status='Cancelled' THEN RETURN o; END IF;
  -- only pending orders are automatically reversible; once physical work starts staff must reconcile actual stock.
  IF o.status IS DISTINCT FROM 'Pending' THEN RAISE EXCEPTION 'Only pending orders can be automatically cancelled. Staff must review started orders.' USING ERRCODE='P0001'; END IF;
  IF o.payment_status='paid' OR EXISTS(SELECT 1 FROM public.payments WHERE order_id=o.id AND payment_status='verified') THEN RAISE EXCEPTION 'Paid order requires refund review before cancellation.' USING ERRCODE='P0001'; END IF;
  v_old:=o.status;
  IF o.inventory_deducted AND NOT o.inventory_restored THEN
    v_lines:=o.order_details->'inventory_consumption';
    IF jsonb_typeof(v_lines) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Legacy order has no verified stock consumption record; reconcile manually before cancellation.' USING ERRCODE='P0001'; END IF;
    IF jsonb_array_length(v_lines)=0 THEN RAISE EXCEPTION 'Deducted order has no stock lines; reconcile manually.' USING ERRCODE='P0001'; END IF;
    PERFORM i.id FROM public.inventory i WHERE i.id IN (SELECT (x->>'item_id')::uuid FROM jsonb_array_elements(v_lines) x) ORDER BY i.id FOR UPDATE;
    SELECT * INTO o FROM public.acs_process_order_inventory(o.id,p_actor,'IN','Pending order cancelled',true);
  ELSE
    UPDATE public.orders SET status='Cancelled',updated_at=now() WHERE id=o.id RETURNING * INTO o;
  END IF;
  INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(p_actor,'Order cancelled','order',o.id,'orders',jsonb_build_object('event','order_status_changed','order_id',o.id,'old_status',v_old,'new_status','Cancelled'));
  IF o.user_id IS NOT NULL THEN
    INSERT INTO public.audit_logs(user_id,action,entity_type,entity_id,module,details) VALUES(o.user_id,'Order cancelled','notification',o.id,'notifications',jsonb_build_object('event','customer_notification','order_id',o.id,'title','Order cancelled','message','Your order has been cancelled.','is_read',false));
  END IF;
  RETURN o;
END; $$;
REVOKE ALL ON FUNCTION public.acs_cancel_order(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_cancel_order(uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.acs_adjust_inventory_stock(
  p_item_id uuid, p_direction text, p_quantity integer, p_user_id uuid, p_note text DEFAULT NULL
)
RETURNS public.inventory
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_item public.inventory;
BEGIN
  IF p_direction IS NULL OR p_direction NOT IN ('IN','OUT') OR p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Invalid stock movement.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id=p_user_id AND role IN ('staff','admin') AND is_active) THEN RAISE EXCEPTION 'An authenticated staff user is required for stock movements.' USING ERRCODE = '22023'; END IF;

  IF EXISTS(SELECT 1 FROM public.inventory WHERE id=p_item_id AND ((service_type='Laundry' AND lower(unit)='load' AND lower(coalesce(category,'')) NOT IN ('detergent','conditioner','bleach')) OR (service_type='Water' AND (lower(coalesce(category,'')) IN ('water refill','water delivery') OR (lower(coalesce(category,'')) NOT IN ('water product','accessory') AND (lower(item_name) LIKE '%refill%' OR lower(item_name) LIKE '%delivery%')))))) THEN RAISE EXCEPTION 'Service pricing records do not have physical stock.' USING ERRCODE='22023'; END IF;
  UPDATE public.inventory
     SET stock_quantity = CASE WHEN p_direction='IN' THEN COALESCE(stock_quantity,0)+p_quantity ELSE COALESCE(stock_quantity,0)-p_quantity END,
         updated_at = now()
   WHERE id=p_item_id AND (p_direction='IN' OR COALESCE(stock_quantity,0)>=p_quantity)
   RETURNING * INTO v_item;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.inventory WHERE id=p_item_id) THEN RAISE EXCEPTION 'Insufficient inventory stock.' USING ERRCODE = 'P0001'; END IF;
    RAISE EXCEPTION 'Inventory item not found.' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.audit_logs (user_id,action,entity_type,entity_id,details,module,created_at)
  VALUES (p_user_id,'Inventory stock '||p_direction,'inventory',v_item.id,
    jsonb_build_object('event','inventory_stock_movement','item_id',v_item.id,'item_name',v_item.item_name,
      'direction',p_direction,'quantity',p_quantity,'unit',v_item.unit,'resulting_stock',v_item.stock_quantity,
      'note',NULLIF(btrim(COALESCE(p_note,'')),'')), 'inventory',now());
  RETURN v_item;
END;
$$;
REVOKE ALL ON FUNCTION public.acs_adjust_inventory_stock(uuid,text,integer,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acs_adjust_inventory_stock(uuid,text,integer,uuid,text) TO service_role;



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
  IF v_new IS DISTINCT FROM v_old AND NOT ((v_old='Pending' AND v_new='In Progress') OR (v_old='In Progress' AND v_new IN ('Out for Delivery','Ready for Station Pickup','Completed')) OR (v_old IN ('Out for Delivery','Ready for Station Pickup') AND v_new='Completed')) THEN RAISE EXCEPTION 'Invalid order status transition.' USING ERRCODE='22023'; END IF;
  IF (v_new='Out for Delivery' AND o.fulfillment_mode IS DISTINCT FROM 'delivery') OR (v_new='Ready for Station Pickup' AND o.fulfillment_mode IS DISTINCT FROM 'station_pickup') THEN RAISE EXCEPTION 'Status does not match fulfillment.' USING ERRCODE='22023'; END IF;
  v_details:=o.order_details;
  IF p_updates ? 'order_details' THEN
    IF jsonb_typeof(p_updates->'order_details') IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid order details.' USING ERRCODE='22023'; END IF;
    IF (p_updates->'order_details') ? 'notes' THEN v_details:=jsonb_set(v_details,'{notes}',p_updates->'order_details'->'notes',true); END IF;
    IF (p_updates->'order_details') ? 'schedule_notes' THEN v_details:=jsonb_set(v_details,'{schedule_notes}',p_updates->'order_details'->'schedule_notes',true); END IF;
  END IF;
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

-- Read-only contract health check; prevents the backend from reporting healthy on an old database.
CREATE OR REPLACE FUNCTION public.acs_contract_health() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT jsonb_build_object('version','4.1','ready',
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

-- Verify critical permission boundaries before commit.
DO $$ BEGIN
  IF has_column_privilege('authenticated','public.profiles','role','UPDATE') OR NOT has_column_privilege('authenticated','public.profiles','full_name','UPDATE') OR has_table_privilege('authenticated','public.orders','INSERT') OR has_table_privilege('authenticated','public.inventory','UPDATE') OR has_function_privilege('authenticated','public.acs_create_order_transaction(jsonb,jsonb,uuid)','EXECUTE') THEN RAISE EXCEPTION 'Database permission verification failed; review grants.'; END IF;
END; $$;
NOTIFY pgrst, 'reload schema';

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
