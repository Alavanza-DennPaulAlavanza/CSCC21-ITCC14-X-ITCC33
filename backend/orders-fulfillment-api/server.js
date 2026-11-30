'use strict';

require('../shared/supabase');
const express = require('express');
const { supabaseAdmin } = require('../shared/supabase');
const { respondWithDatabaseHealth } = require('../shared/health');
const { authenticate, authorize } = require('../shared/authMiddleware');
const { validPhone,validName,validReference,numeric,weight,money }=require('../shared/validation');
const { calculateLaundryPricing } = require('../shared/pricing');
const { catalogKind } = require('../shared/catalog');
const { buildInventoryConsumption } = require('../shared/orderInventory');
const { writeAuditLog } = require('../shared/audit');
const { PAYMENT_METHODS, normalizePaymentMethod, initialPaymentStatus, databasePaymentMethod, orderPaymentStatus, paymentDisplayStatus } = require('../shared/paymentRules');

const app = express();
const KG_PER_LOAD = 7;
const PAYMENT_FIELDS = 'id,order_id,payment_method,amount,payment_status,received_by,reference_number,created_at';

const PAYMENT_STATUSES = ['pending', 'submitted', 'verified', 'rejected', 'refunded'];
const STATUSES = ['Pending', 'In Progress', 'Out for Delivery', 'Ready for Station Pickup', 'Completed', 'Cancelled'];
const TRANSITIONS = {
  Pending: ['In Progress', 'Cancelled'],
  'In Progress': ['Out for Delivery', 'Ready for Station Pickup', 'Completed', 'Cancelled'],
  'Out for Delivery': ['In Progress', 'Completed', 'Cancelled'],
  'Ready for Station Pickup': ['In Progress', 'Completed', 'Cancelled'],
  Completed: [], Cancelled: []
};
const ARRANGEMENTS = {
  Water: {
    walk_in_refill_pickup: { fulfillment: 'station_pickup', staffOnly: true, delivery: false, pickup: false },
    walk_in_refill_delivery: { fulfillment: 'delivery', staffOnly: false, delivery: true, pickup: false },
    home_pickup_delivery: { fulfillment: 'delivery', staffOnly: false, delivery: true, pickup: true },
    home_pickup_station_pickup: { fulfillment: 'station_pickup', staffOnly: false, delivery: false, pickup: true }
  },
  Laundry: {
    drop_off_pickup: { fulfillment: 'station_pickup', staffOnly: true, delivery: false, pickup: false },
    drop_off_home_delivery: { fulfillment: 'delivery', staffOnly: false, delivery: true, pickup: false },
    home_pickup_return_delivery: { fulfillment: 'delivery', staffOnly: false, delivery: true, pickup: true },
    home_pickup_station_pickup: { fulfillment: 'station_pickup', staffOnly: false, delivery: false, pickup: true }
  }
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = v => UUID.test(String(v || ''));
const isManager = user => ['staff', 'admin'].includes(user?.role);
const now = () => new Date().toISOString();
const detailsOf = row => row?.order_details && typeof row.order_details === 'object' && !Array.isArray(row.order_details) ? row.order_details : {};
const typeOf = row => { const value = String(row?.service_type || '').toLowerCase(); return value === 'water' ? 'Water' : value === 'laundry' ? 'Laundry' : null; };
function canonicalStatus(value) { const key = String(value || 'Pending').toLowerCase(); return ({ 'pending':'Pending', 'in progress':'In Progress', 'out for delivery':'Out for Delivery', 'ready for station pickup':'Ready for Station Pickup', 'completed':'Completed', 'cancelled':'Cancelled' })[key] || String(value || 'Pending'); }
const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

app.use(express.json({ limit: '1mb' }));
app.get('/', (_req, res) => res.json({ success: true, service: 'orders-fulfillment-api', message: 'Unified Water and Laundry transaction API.' }));
app.get('/health/orders', (req, res) => respondWithDatabaseHealth(res, supabaseAdmin, 'orders-fulfillment-api', ['orders', 'payments', 'audit_logs', 'profiles', 'inventory']));
app.get('/config', (_req, res) => res.json({ success: true, data: { laundry_kg_per_load: KG_PER_LOAD, unclaimed_laundry_days: 7, storage_fee_amount: null, currency: 'PHP', schedule_model: 'per-order scheduled_at' } }));

function parseSchedule(body) {
  const raw = body.scheduled_at;
  if (raw == null || raw === '') return { value: null };
  const match = typeof raw === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(raw);
  if (!match || Number.isNaN(new Date(raw).getTime())) return { error: 'scheduled_at must be a valid ISO-8601 datetime with timezone.' };
  const [year,month,day,hour,minute,second] = match.slice(1).map(Number);
  const leap = year%4===0 && (year%100!==0 || year%400===0);
  const maxDay = [31,leap?29:28,31,30,31,30,31,31,30,31,30,31][month-1];
  if (!maxDay || day<1 || day>maxDay || hour>23 || minute>59 || (second||0)>59) return { error: 'scheduled_at is not a valid calendar date and time.' };
  if (new Date(raw).getTime() <= Date.now()) return { error: 'scheduled_at must be in the future.' };
  return { value: new Date(raw).toISOString() };
}
function addDays(iso, days) { return new Date(new Date(iso).getTime() + days * 86400000).toISOString(); }
function present(row) {
  const d = detailsOf(row);
  const safeDetails = { ...d };
  delete safeDetails.legacy_record;
  delete safeDetails.legacy_migration_snapshots;
  delete safeDetails.inventory_consumption;
  const readyAt = d.ready_for_pickup_notified_at || null;
  const deadline = readyAt ? addDays(readyAt, 7) : null;
  return {
    ...row,
    service_type: typeOf(row) || row.service_type,
    status: canonicalStatus(row.status),
    payment_display_status: paymentDisplayStatus(row.status, row.payment_status),
    order_details: safeDetails,
    order_type: String(typeOf(row) || '').toLowerCase(),
    transaction_source: d.transaction_source || 'Unclassified',
    service_arrangement: d.service_arrangement || null,
    fulfillment_type: row.fulfillment_mode,
    service_id: d.service_id || null,
    service_name: d.service_name || null,
    unit_price: d.unit_price ?? null,
    quantity: d.quantity ?? null,
    weight_kg: d.weight_kg ?? null,
    load_count: d.load_count ?? null,
    delivery_address: d.delivery_address || null,
    pickup_address: d.pickup_address || row.customer_address || null,
    schedule_notes: d.schedule_notes || null,
    detergent: d.detergent || null,
    fabric_conditioner: d.fabric_conditioner || null,
    bleach_requested: Boolean(d.bleach_requested),
    bleach: d.bleach || null,
    ready_for_pickup_notified_at: readyAt,
    unclaimed_after: deadline,
    is_unclaimed: Boolean(typeOf(row) === 'Laundry' && readyAt && Date.now() > new Date(deadline).getTime() && canonicalStatus(row.status) === 'Ready for Station Pickup'),
    notification: d.latest_notification || null
  };
}
async function logEvent(userId, action, entityType, entityId, details = {}, module = 'orders') {
  return writeAuditLog(userId, action, module, { ...details, entity_id: entityId || null, entity_type: entityType });
}
async function getOrder(id) {
  const { data, error } = await supabaseAdmin.from('orders').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data && typeOf(data) ? data : null;
}
async function getInventoryItem(id, serviceType = null) {
  if (!isUuid(id)) return null;
  let q = supabaseAdmin.from('inventory').select('id,item_name,service_type,category,description,unit,stock_quantity,selling_price,availability').eq('id', id).eq('availability', true);
  if (serviceType) q = q.eq('service_type', serviceType);
  const { data, error } = await q.maybeSingle();
  if (error) throw error;
  return data;
}
async function validateLaundryOption(id, kind) {
  if (id == null || id === '') return null;
  const item = await getInventoryItem(id, 'Laundry');
  if (!item || catalogKind(item) !== kind || Number(item.stock_quantity) <= 0) { const error = new Error(`Choose an in-stock Laundry ${kind} from inventory.`); error.code = 'ACS_INPUT'; throw error; }
  return { id: item.id, item_name: item.item_name };
}
async function createOrder(req, res, source) {
  const b = req.body || {};
  if (typeof b !== 'object' || Array.isArray(b)) return fail(res, 422, 'Request body must be an object.');
  for (const field of ['customer_name','customer_phone','pickup_address','delivery_address','notes','schedule_notes','reference_number','receipt_url']) {
    if (b[field] != null && (typeof b[field] !== 'string' || b[field].length > (field==='notes'||field==='schedule_notes'?2000:field==='receipt_url'?2048:field==='customer_name'?120:500))) return fail(res, 422, `${field} must be a string or null.`);
  }
  const serviceType = b.service_type;
  if (!['Water', 'Laundry'].includes(serviceType)) return fail(res, 422, 'service_type must be Water or Laundry.');
  const arrangementId = b.service_arrangement;
  const arrangement = typeof arrangementId === 'string' && Object.hasOwn(ARRANGEMENTS[serviceType], arrangementId) ? ARRANGEMENTS[serviceType][arrangementId] : null;
  if (!arrangement) return fail(res, 422, `Invalid ${serviceType} service_arrangement.`);
  if (source === 'Online' && arrangement.staffOnly) return fail(res, 403, 'This arrangement is available to staff-encoded walk-in transactions only.');
  if (source === 'Walk-in' && !isManager(req.user)) return fail(res, 403, 'Only staff/admin may encode walk-in transactions.');

  let customerId = source === 'Online' ? req.user.id : (b.customer_id || null);
  let linkedCustomer = null;
  if (customerId && !isUuid(customerId)) return fail(res, 422, 'customer_id must be a valid UUID.');
  if (source === 'Walk-in' && customerId) {
    const { data: profile, error } = await supabaseAdmin.from('profiles').select('id,role,full_name,phone,default_address').eq('id', customerId).maybeSingle();
    if (error) throw error;
    if (!profile || profile.role !== 'customer') return fail(res, 404, 'Customer profile not found.');
    linkedCustomer = profile;
  }
  if (source === 'Walk-in' && !customerId && !validName(b.customer_name)) return fail(res, 422, 'customer_name is required for an unregistered walk-in customer.');
  if(source==='Walk-in'&&!validPhone(b.customer_phone))return fail(res,422,'Enter a valid Philippine mobile number, or leave it blank.');

  const schedule = parseSchedule(b);
  if (schedule.error) return fail(res, 422, schedule.error);
  const deliveryAddress = typeof b.delivery_address === 'string' ? b.delivery_address.trim() : '';
  const pickupAddress = typeof b.pickup_address === 'string' ? b.pickup_address.trim() : '';
  if (arrangement.delivery && !deliveryAddress) return fail(res, 422, 'delivery_address is required for this arrangement.');
  if (arrangement.pickup && !pickupAddress) return fail(res, 422, 'pickup_address is required for home pickup.');
  if (b.schedule_notes != null && typeof b.schedule_notes !== 'string') return fail(res, 422, 'schedule_notes must be a string or null.');
  if (b.notes != null && typeof b.notes !== 'string') return fail(res, 422, 'notes must be a string or null.');

  const service = await getInventoryItem(b.service_id, serviceType);
  if (!service) return fail(res, 409, 'Select an available service from the current catalog.');
  if (serviceType === 'Laundry' && (catalogKind(service) !== 'laundry_service' || String(service.unit).toLowerCase() !== 'load')) return fail(res, 422, 'Select a laundry service priced per load.');
  let quantity, loadCount = null, total;
  let stockTrackedWaterProduct = false;
  if (serviceType === 'Water') {
    quantity = Number(b.quantity);
    if (!numeric(b.quantity) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647) return fail(res, 422, 'quantity must be a positive whole number.');
    const kind = catalogKind(service);
    if (!['water_product','water_refill','water_bulk','water_delivery'].includes(kind)) return fail(res, 422, 'Select a configured Water service or product.');
    stockTrackedWaterProduct = kind === 'water_product';
    if (!stockTrackedWaterProduct && arrangement.delivery !== (kind === 'water_delivery')) return fail(res, 422, 'Select a Water rate that matches your fulfillment arrangement.');
    if (stockTrackedWaterProduct && Number(service.stock_quantity || 0) < quantity) return fail(res, 409, 'The selected Water product does not have enough stock.');
    if (kind === 'water_bulk' && (source !== 'Walk-in' || quantity < 10)) return fail(res, 422, 'Bulk Water Refill is available only for walk-in orders of at least 10 gallons.');
    total = Number((Number(service.selling_price) * quantity).toFixed(2));
  } else {
    quantity = Number(b.weight_kg);
    if (!weight(b.weight_kg)) return fail(res,422,'Enter a laundry weight from 0.1 to 100000 kg, in 0.1 kg increments.');
    const pricing = calculateLaundryPricing(quantity, Number(service.selling_price), KG_PER_LOAD);
    loadCount = pricing.loadCount;
    total = pricing.totalAmount;
  }

  let detergent = null, conditioner = null, bleach = null;
  if (serviceType === 'Laundry') {
    detergent = await validateLaundryOption(b.detergent_id, 'detergent');
    conditioner = await validateLaundryOption(b.fabric_conditioner_id, 'conditioner');
    if (b.bleach_requested !== undefined && typeof b.bleach_requested !== 'boolean') return fail(res, 422, 'bleach_requested must be boolean.');
    if (b.bleach_requested) {
      bleach = await validateLaundryOption(b.bleach_id, 'bleach');
      if (!bleach) return fail(res, 422, 'Select an available bleach product when bleach is requested.');
    }
  }

  if (!money(total) || total <= 0) return fail(res, 422, 'The selected service must have a positive configured price within the supported amount range.');
  if(b.expected_total!==undefined){if(!money(b.expected_total))return fail(res,422,'Invalid expected_total.');if(Math.abs(Number(b.expected_total)-total)>0.0001)return fail(res,409,'The service price changed. Review the updated total before submitting.',{current_total:total});}
  if (source === 'Online' && (typeof b.payment_method !== 'string' || !b.payment_method.trim())) return fail(res, 422, 'Choose a payment method.');
  const method = normalizePaymentMethod(b.payment_method) || (source === 'Walk-in' ? 'Cash' : 'Cash on Delivery (COD)');
  if (!PAYMENT_METHODS.includes(method)) return fail(res, 422, `payment_method must be one of: ${PAYMENT_METHODS.join(', ')}.`);
  if (source === 'Online' && method === 'Cash') return fail(res, 422, 'Online orders must use Cash on Delivery (COD) or GCash Online Payment.');
  if (method === 'GCash Online Payment' && source === 'Online' && !validReference(b.reference_number)) return fail(res,422,'GCash reference must contain 8–20 digits.');
  if (method === 'GCash Online Payment' && b.reference_number && !validReference(b.reference_number)) return fail(res,422,'GCash reference must contain 8–20 digits.');
  if (method === 'GCash Online Payment' && !String(b.reference_number || '').trim() && !String(b.receipt_url || '').trim()) return fail(res, 422, 'Provide a GCash reference number or receipt URL.');
  if (b.receipt_url) {
    try { const u = new URL(b.receipt_url); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); }
    catch { return fail(res, 422, 'receipt_url must be a valid HTTP(S) URL.'); }
  }

  const inventoryConsumption = buildInventoryConsumption({
    serviceType, service, quantity, loadCount, detergent, conditioner, bleach,
    bleachRequested: Boolean(b.bleach_requested)
  });
  const stamp = now();
  const customerName = source === 'Online' ? req.user.full_name : (linkedCustomer?.full_name || b.customer_name?.trim() || null);
  const customerPhone = source === 'Online' ? req.user.phone : (b.customer_phone?.trim() || linkedCustomer?.phone || null);
  if (!validPhone(customerPhone) || (source==='Online' && !String(customerPhone||'').trim())) return fail(res,422,source==='Online'?'Enter a valid mobile number in Account Settings before booking.':'Correct the customer contact number before saving.');
  const details = {
    transaction_source: source, service_arrangement: arrangementId,
    service_id: service.id, service_name: service.item_name, unit_price: Number(service.selling_price), stock_tracked_product: stockTrackedWaterProduct,
    quantity: serviceType === 'Water' ? quantity : null,
    weight_kg: serviceType === 'Laundry' ? quantity : null, load_count: loadCount,
    delivery_address: deliveryAddress || null, pickup_address: pickupAddress || null,
    schedule_notes: b.schedule_notes?.trim() || null, notes: b.notes?.trim() || null,
    detergent, fabric_conditioner: conditioner, bleach_requested: Boolean(b.bleach_requested), bleach,
    inventory_consumption: inventoryConsumption,
    refill_type: b.refill_type || null, receipt_url: b.receipt_url || null,
  };
  const payload = {
    user_id: customerId,
    service_type: serviceType.toLowerCase(),
    order_details: details,
    fulfillment_mode: arrangement.fulfillment,
    scheduled_at: schedule.value,
    total_price: total,
    status: 'Pending',
    customer_name: customerName,
    customer_phone: customerPhone,
    customer_address: pickupAddress || (source === 'Online' ? req.user.default_address : linkedCustomer?.default_address || null),
    special_instructions: b.notes?.trim() || null,
    payment_status: orderPaymentStatus(initialPaymentStatus(source, method)),
    created_by: req.user.id,
    updated_at: stamp
  };
  const paymentPayload = {
    payment_method: databasePaymentMethod(method), amount: total,
    payment_status: initialPaymentStatus(source, method),
    received_by: null,
    reference_number: String(b.reference_number || '').trim() || null
  };
  const { data: result, error: transactionError } = await supabaseAdmin.rpc('acs_create_order_transaction', {
    p_order: payload, p_payment: paymentPayload, p_actor: req.user.id
  });
  if (transactionError?.code === 'P0001') return fail(res, 409, transactionError.message);
  if (transactionError?.code === '22023') return fail(res, 422, transactionError.message);
  if (transactionError?.code === '42501') return fail(res, 403, transactionError.message);
  if (transactionError) throw transactionError;
  const { order, payment } = result;
  return res.status(201).json({ success: true, message: `${serviceType} transaction created.`, data: present(order), payment });
}

async function listOrders(req, res, managerOnly = false) {
  if (managerOnly && !isManager(req.user)) return fail(res, 403, 'Staff/admin access required.');
  try {
    let q = supabaseAdmin.from('orders').select('*').order('created_at', { ascending: false }).limit(500);
    if (!isManager(req.user)) q = q.eq('user_id', req.user.id);
    if (req.query.customer_id) {
      if (!isManager(req.user) || !isUuid(req.query.customer_id)) return fail(res, 400, 'customer_id filter is staff/admin-only and must be a UUID.');
      q = q.eq('user_id', req.query.customer_id);
    }
    if (req.query.service_type && !['Water', 'Laundry'].includes(req.query.service_type)) return fail(res, 400, 'service_type must be Water or Laundry.');
    if (req.query.status && req.query.status !== 'ALL' && !STATUSES.includes(req.query.status)) return fail(res, 400, 'Invalid status filter.')
    for (const key of ['from', 'to']) {
      if (req.query[key] && !/^\d{4}-\d{2}-\d{2}$/.test(req.query[key])) return fail(res, 400, `${key} must use YYYY-MM-DD.`);
    }
    if (req.query.from) q = q.gte('created_at', `${req.query.from}T00:00:00+08:00`);
    if (req.query.to) q = q.lte('created_at', `${req.query.to}T23:59:59+08:00`);
    const { data, error } = await q;
    if (error) throw error;
    let rows = (data || []).filter(row => typeOf(row)).map(present);
    if (req.query.service_type) rows = rows.filter(r => r.service_type === req.query.service_type);
    if (req.query.status && req.query.status !== 'ALL') rows = rows.filter(r => r.status === req.query.status);
    if (req.query.transaction_source) rows = rows.filter(r => r.transaction_source === req.query.transaction_source);
    if (req.query.service_arrangement) rows = rows.filter(r => r.service_arrangement === req.query.service_arrangement);
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (e) { console.error('order list:', e.message); return fail(res, 500, 'Could not retrieve orders.'); }
}

app.get('/api/orders', authenticate, (req, res) => listOrders(req, res));
app.get('/api/transactions', authenticate, authorize('staff', 'admin'), (req, res) => listOrders(req, res, true));
app.post('/api/orders', authenticate, async (req, res, next) => { try { if (isManager(req.user)) return fail(res, 403, 'Use POST /api/transactions to encode a Walk-in transaction.'); return await createOrder(req, res, 'Online'); } catch (e) { next(e); } });
app.post('/api/transactions', authenticate, authorize('staff', 'admin'), async (req, res, next) => { try { return await createOrder(req, res, 'Walk-in'); } catch (e) { next(e); } });

app.get(['/api/orders/:id', '/api/transactions/:id'], authenticate, async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Order id must be a valid UUID.');
  try {
    const order = await getOrder(req.params.id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (!isManager(req.user) && order.user_id !== req.user.id) return fail(res, 403, 'You cannot view another customer\'s order.');
    const [payment, history] = await Promise.all([
      supabaseAdmin.from('payments').select(PAYMENT_FIELDS).eq('order_id', order.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabaseAdmin.from('audit_logs').select('id,user_id,action,details,created_at').eq('entity_type', 'order').eq('entity_id', order.id).order('created_at', { ascending: true })
    ]);
    if (payment.error) throw payment.error;
    if (history.error) throw history.error;
    let paymentHistory = [];
    if (payment.data?.id) {
      const { data: paymentLogs, error: paymentLogError } = await supabaseAdmin.from('audit_logs')
        .select('id,user_id,action,details,created_at')
        .eq('module', 'payments')
        .eq('entity_id', payment.data.id)
        .order('created_at', { ascending: true })
        .limit(50);
      if (paymentLogError) throw paymentLogError;
      paymentHistory = paymentLogs || [];
    }
    return res.json({ success: true, data: { ...present(order), payment: payment.data ? { ...payment.data, payment_display_status: paymentDisplayStatus(order.status, payment.data.payment_status) } : null, payment_display_status: paymentDisplayStatus(order.status, payment.data?.payment_status || order.payment_status), status_history: history.data || [], payment_history: isManager(req.user) ? paymentHistory : [] } });
  } catch (e) { console.error('order detail:', e.message); return fail(res, 500, 'Could not retrieve order.'); }
});

async function updateOrder(req, res) {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Order id must be a valid UUID.');
  try {
    const current = await getOrder(req.params.id);
    if (!current) return fail(res, 404, 'Order not found.');
    const manager = isManager(req.user);
    if (!manager && current.user_id !== req.user.id) return fail(res, 403, 'You cannot update another customer\'s order.');
    const b = req.body || {};
    if(typeof b!=='object'||Array.isArray(b))return fail(res,422,'Request body must be an object.');
    for(const key of ['notes','schedule_notes','note'])if(b[key]!=null&&(typeof b[key]!=='string'||b[key].length>2000))return fail(res,422,`${key} must be text of at most 2000 characters.`);
    const oldStatus = canonicalStatus(current.status);
    if (!manager && Object.keys(b).some(k => !['notes','schedule_notes','status'].includes(k))) return fail(res, 403, 'Customers may only edit order notes.');
    if (Object.keys(b).some(k => !['status','scheduled_at','notes','schedule_notes','note'].includes(k))) return fail(res, 422, 'Unsupported order update field.');
    if (!Object.keys(b).length) return fail(res, 422, 'Provide an order update.');
    const updates = { updated_at: now() };
    const details = { ...detailsOf(current) };
    if (b.status === 'Cancelled') {
      if (!manager) return fail(res, 403, 'Use DELETE /api/orders/:id to request cancellation.');
      if (Object.keys(b).some(k => !['status','note'].includes(k))) return fail(res, 422, 'Cancel separately from other edits.');
      return cancelOrder(req, res);
    }
    if (b.status !== undefined) {
      if (!manager) return fail(res, 403, 'Only staff/admin can change order status.');
      if (b.status === 'Out for Delivery' && current.fulfillment_mode !== 'delivery') return fail(res, 422, 'This order is for station pickup.');
      if (b.status === 'Ready for Station Pickup' && current.fulfillment_mode !== 'station_pickup') return fail(res, 422, 'This order is for delivery.');
      if (!STATUSES.includes(b.status) || !TRANSITIONS[oldStatus]?.includes(b.status)) return fail(res, 422, `Invalid status transition from ${oldStatus} to ${b.status}.`);
      if (['Out for Delivery','Ready for Station Pickup'].includes(oldStatus) && b.status === 'In Progress' && (typeof b.note !== 'string' || !b.note.trim())) return fail(res, 422, 'A reason is required when returning an order to In Progress.');
      if (current.payment_status === 'refunded') return fail(res, 409, 'A refunded order must be cancelled, not advanced.');
      updates.status = b.status;
      if (b.status === 'Ready for Station Pickup' && typeOf(current) === 'Laundry') details.ready_for_pickup_notified_at = now();
    }
    if (manager && b.scheduled_at !== undefined) {
      const schedule = parseSchedule({ scheduled_at: b.scheduled_at });
      if (schedule.error) return fail(res, 422, schedule.error);
      updates.scheduled_at = schedule.value;
    }
    if (!manager && b.status === 'Cancelled') return fail(res, 403, 'Use DELETE /api/orders/:id to request cancellation.');
    if (b.notes !== undefined) {
      if (typeof b.notes !== 'string' && b.notes !== null) return fail(res, 422, 'notes must be a string or null.');
      if (manager) updates.special_instructions = b.notes;
      else details.notes = b.notes;
    }
    if (b.schedule_notes !== undefined) { if (typeof b.schedule_notes !== 'string' && b.schedule_notes !== null) return fail(res, 422, 'schedule_notes must be a string or null.'); details.schedule_notes = b.schedule_notes; }
    updates.order_details = details;
    if (['Completed','Cancelled'].includes(oldStatus)) return fail(res, 409, 'Finalized orders cannot be edited.');
    if (b.note != null && typeof b.note !== 'string') return fail(res, 422, 'note must be a string or null.');
    const { data: result, error } = await supabaseAdmin.rpc('acs_update_order_transaction', {
      p_order_id: current.id, p_actor: req.user.id, p_expected_status: current.status,
      p_expected_updated_at: current.updated_at || null, p_updates: updates, p_note: b.note || null
    });
    if (error?.code === 'P0001') return fail(res, 409, error.message);
    if (error?.code === '42501') return fail(res, 403, error.message);
    if (error?.code === '22023') return fail(res, 422, error.message);
    if (error?.code === 'P0002') return fail(res, 404, error.message);
    if (error) throw error;
    const data = Array.isArray(result) ? result[0] : result;
    if (!data) return fail(res, 409, 'Order changed. Reload and try again.');
    return res.json({ success: true, message: 'Order updated.', data: present(data) });
  } catch (e) { console.error('order update:', e.message); return fail(res, 500, 'Could not update order.'); }
}
app.patch(['/api/orders/:id', '/api/transactions/:id'], authenticate, updateOrder);
app.put(['/api/orders/:id', '/api/transactions/:id'], authenticate, updateOrder);

async function cancelOrder(req, res) {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Order id must be a valid UUID.');
  try {
    const { data, error } = await supabaseAdmin.rpc('acs_cancel_order', { p_order_id: req.params.id, p_actor: req.user.id });
    if (error?.code === 'P0002') return fail(res, 404, error.message);
    if (error?.code === '42501') return fail(res, 403, error.message);
    if (error?.code === 'P0001') return fail(res, 409, error.message);
    if (error?.code === '22023') return fail(res, 422, error.message);
    if (error?.code === 'PGRST202' || error?.code === '42883') return fail(res, 503, 'Cancellation helper missing. Follow the v4.5 setup guide.');
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return fail(res, 409, 'Order cancellation returned no record. Reload the order before retrying.');
    const manual = detailsOf(row).cancellation_inventory_action === 'manual_review';
    return res.json({ success: true, message: manual ? 'Order cancelled. Reconcile physical stock manually; no stock was restored.' : 'Order cancelled.', data: present(row) });
  } catch (e) { console.error('order cancel:', e.message); return fail(res, 500, 'Could not cancel order.'); }
}
app.delete('/api/orders/:id', authenticate, cancelOrder);

// Schedules are stored directly on orders.scheduled_at. No slot table is used.
app.get(['/delivery-schedules', '/api/delivery-schedules'], authenticate, authorize('staff', 'admin'), async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('orders').select('id,service_type,fulfillment_mode,scheduled_at,status,payment_status,user_id,customer_name,customer_phone,customer_address,order_details').or('scheduled_at.not.is.null,status.in.("Out for Delivery","Ready for Station Pickup"),fulfillment_mode.eq.delivery,order_details->>service_arrangement.eq.home_pickup_station_pickup').not('status','in','(Completed,Cancelled)').order('scheduled_at', { ascending: true }).limit(250);
    if (error) throw error;
    const rows = (data || []).filter(row => typeOf(row)).map(present);
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (e) { console.error('schedule queue:', e.message); return fail(res, 500, 'Could not retrieve scheduled orders.'); }
});
app.patch(['/delivery-schedules/:id', '/api/delivery-schedules/:id'], authenticate, authorize('staff', 'admin'), async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Order id must be a UUID.');
  const schedule = parseSchedule(req.body || {});
  if (schedule.error) return fail(res, 422, schedule.error);
  try {
    const { data, error } = await supabaseAdmin.from('orders').update({ scheduled_at: schedule.value, updated_at: now() }).eq('id', req.params.id).not('status','in','(Completed,Cancelled)').select('*').maybeSingle();
    if (error) throw error;
    if (!data || !typeOf(data)) return fail(res, 404, 'Water/Laundry order not found.');
    await logEvent(req.user.id, 'Order schedule updated', 'order', data.id, { event: 'schedule_updated', scheduled_at: schedule.value });
    return res.json({ success: true, data: present(data) });
  } catch (e) { console.error('schedule update:', e.message); return fail(res, 500, 'Could not update order schedule.'); }
});
app.delete(['/delivery-schedules/:id', '/api/delivery-schedules/:id'], authenticate, authorize('staff', 'admin'), async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Order id must be a UUID.');
  try {
    const { data, error } = await supabaseAdmin.from('orders').update({ scheduled_at: null, updated_at: now() }).eq('id', req.params.id).not('status','in','(Completed,Cancelled)').select('*').maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Order not found.');
    await logEvent(req.user.id, 'Order schedule cleared', 'order', data.id, { event: 'schedule_cleared' });
    return res.json({ success: true, data: present(data) });
  } catch (e) { console.error('schedule clear:', e.message); return fail(res, 500, 'Could not clear schedule.'); }
});

app.get(['/notifications', '/api/notifications'], authenticate, async (req, res) => {
  try {
    let query=supabaseAdmin.from('audit_logs').select('id,user_id,action,entity_id,details,created_at').eq('user_id',req.user.id).eq('entity_type','notification').eq('details->>event','customer_notification');
    if(req.query.unread==='true')query=query.eq('details->>is_read','false');
    const {data,error}=await query.order('created_at',{ascending:false}).limit(50);
    if (error) throw error;
    const rows = (data || []).filter(r => detailsOf({ order_details: r.details }).event === 'customer_notification');
    const filtered = req.query.unread === 'true' ? rows.filter(r => !r.details?.is_read) : rows;
    return res.json({ success: true, count: filtered.length, data: filtered.map(r => ({ id: r.id, order_id: r.details.order_id, title: r.details.title, message: r.details.message, is_read: Boolean(r.details.is_read), created_at: r.created_at, read_at: r.details.read_at || null })) });
  } catch (e) { console.error('notifications:', e.message); return fail(res, 500, 'Could not retrieve notifications.'); }
});
app.patch(['/notifications/:id/read', '/api/notifications/:id/read'], authenticate, async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Notification id must be a UUID.');
  try {
    const { data: row, error } = await supabaseAdmin.from('audit_logs').select('*').eq('id', req.params.id).eq('user_id', req.user.id).eq('entity_type', 'notification').maybeSingle();
    if (error) throw error;
    if (!row || row.details?.event!=='customer_notification') return fail(res, 404, 'Notification not found.');
    if(row.details.is_read===true)return res.json({success:true,data:{id:row.id,...row.details,created_at:row.created_at}});
    const details = { ...(row.details || {}), is_read: true, read_at: now() };
    const { data, error: updateError } = await supabaseAdmin.from('audit_logs').update({ details }).eq('id', row.id).select('id,details,created_at').single();
    if (updateError) throw updateError;
    return res.json({ success: true, data: { id: data.id, ...data.details, created_at: data.created_at } });
  } catch (e) { console.error('notification read:', e.message); return fail(res, 500, 'Could not mark notification as read.'); }
});

app.post(['/payments', '/api/payments'], authenticate, async (req, res) => {
  const b = req.body || {};
  if(b.reference_number!=null&&(typeof b.reference_number!=='string'||b.reference_number.length>20))return fail(res,422,'Invalid payment reference.');
  if(b.receipt_url!=null&&(typeof b.receipt_url!=='string'||b.receipt_url.length>2048))return fail(res,422,'Invalid receipt URL.');
  const paymentMethod = normalizePaymentMethod(b.payment_method);
  if(paymentMethod==='GCash Online Payment'&&b.reference_number&&!validReference(b.reference_number))return fail(res,422,'GCash reference must contain 8–20 digits.');
  if (!isUuid(b.order_id) || !PAYMENT_METHODS.includes(paymentMethod)) return fail(res, 422, 'Valid order_id and payment_method are required.');
  try {
    const order = await getOrder(b.order_id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (!isManager(req.user) && order.user_id !== req.user.id) return fail(res, 403, 'You cannot pay another customer\'s order.');
    const source = detailsOf(order).transaction_source;
    if (source === 'Online' && paymentMethod === 'Cash') return fail(res, 422, 'Online orders must use Cash on Delivery (COD) or GCash Online Payment.');
    if (paymentMethod === 'GCash Online Payment' && !String(b.reference_number || '').trim() && !String(b.receipt_url || '').trim()) return fail(res, 422, 'Provide a GCash reference number or receipt URL.');
    if (b.receipt_url) { try { const u = new URL(b.receipt_url); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); } catch { return fail(res, 422, 'receipt_url must be a valid HTTP(S) URL.'); } }
    const { data: result, error } = await supabaseAdmin.rpc('acs_record_order_payment', {
      p_order_id: order.id, p_actor: req.user.id,
      p_method: databasePaymentMethod(paymentMethod),
      p_reference: String(b.reference_number || '').trim() || null,
      p_receipt: b.receipt_url || null
    });
    if (error?.code === 'P0001') return fail(res, 409, error.message);
    if (error?.code === '42501') return fail(res, 403, error.message);
    if (error?.code === '22023') return fail(res, 422, error.message);
    if (error) throw error;
    return res.status(result.created ? 201 : 200).json({ success: true, data: result.payment });
  } catch (e) { console.error('payment create/update:', e.message); return fail(res, 500, 'Could not record payment.'); }
});

// Staff payment management list. Payments stay in the original payments table.
app.get('/api/payments', authenticate, authorize('staff', 'admin'), async (req, res) => {
  try {
    const requestedStatus = String(req.query.status || '').toLowerCase();
    if (requestedStatus && requestedStatus !== 'all' && !PAYMENT_STATUSES.includes(requestedStatus)) return fail(res, 400, 'Invalid payment status filter.');
    let query = supabaseAdmin.from('payments').select(PAYMENT_FIELDS).order('created_at', { ascending: false }).limit(500);
    if (requestedStatus && requestedStatus !== 'all') query = query.eq('payment_status', requestedStatus);
    const { data: payments, error } = await query;
    if (error) throw error;
    const orderIds = [...new Set((payments || []).map(row => row.order_id).filter(Boolean))];
    let ordersById = new Map();
    let profilesById = new Map();
    if (orderIds.length) {
      const { data: orders, error: orderError } = await supabaseAdmin.from('orders')
        .select('id,user_id,customer_name,customer_phone,service_type,status,total_price,order_details,created_at')
        .in('id', orderIds);
      if (orderError) throw orderError;
      ordersById = new Map((orders || []).map(row => [row.id, row]));
      const customerIds = [...new Set((orders || []).map(row => row.user_id).filter(Boolean))];
      if (customerIds.length) {
        const { data: profiles, error: profileError } = await supabaseAdmin.from('profiles').select('id,full_name').in('id', customerIds);
        if (profileError) throw profileError;
        profilesById = new Map((profiles || []).map(row => [row.id, row]));
      }
    }
    const rows = (payments || []).map(payment => {
      const order = ordersById.get(payment.order_id) || null;
      const details = detailsOf(order || {});
      const profile = order ? profilesById.get(order.user_id) : null;
      return {
        ...payment,
        customer_name: order?.customer_name || profile?.full_name || 'Customer unavailable',
        customer_phone: order?.customer_phone || null,
        service_type: order?.service_type || '—',
        order_status: order?.status || '—',
        payment_display_status: paymentDisplayStatus(order?.status, payment.payment_status),
        transaction_source: details.transaction_source || '—',
        service_arrangement: details.service_arrangement || null,
        order_created_at: order?.created_at || null
      };
    });
    return res.json({ success: true, count: rows.length, summary: Object.fromEntries(PAYMENT_STATUSES.map(status => [status, rows.filter(row => String(row.payment_status || '').toLowerCase() === status).length])), data: rows });
  } catch (e) {
    console.error('payment list:', e.message);
    return fail(res, 500, 'Could not retrieve payment records.');
  }
});

app.get(['/payments/:id', '/api/payments/:id'], authenticate, async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Payment id must be a UUID.');
  try {
    const { data, error } = await supabaseAdmin.from('payments').select(PAYMENT_FIELDS).eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Payment not found.');
    const order = await getOrder(data.order_id);
    if (!order || (!isManager(req.user) && order.user_id !== req.user.id)) return fail(res, 403, 'You cannot view this payment.');
    return res.json({ success: true, data: { ...data, order_status: order.status, payment_display_status: paymentDisplayStatus(order.status, data.payment_status) } });
  } catch (e) { console.error('payment detail:', e.message); return fail(res, 500, 'Could not retrieve payment.'); }
});
app.patch(['/payments/:id/status', '/api/payments/:id/status'], authenticate, authorize('staff', 'admin'), async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Payment id must be a UUID.');
  const status = String(req.body?.payment_status || '').toLowerCase();
  const note = req.body?.verification_note;
  if (!['verified', 'rejected', 'refunded'].includes(status)) return fail(res, 422, 'Staff may verify, reject, or record a confirmed full refund.');
  if (typeof note !== 'string' || !note.trim() || note.trim().length>500) return fail(res, 422, 'verification_note is required for every payment decision, including a confirmed refund.');
  try {
    const { data, error } = await supabaseAdmin.rpc('acs_update_payment_status', {
      p_payment_id: req.params.id,
      p_payment_status: status,
      p_received_by: req.user.id,
      p_verification_note: note.trim()
    });
    if (error?.code === 'P0002') return fail(res, 404, 'Payment not found.');
    if (error?.code === '22023') return fail(res, 422, error.message);
    if (error?.code === '42501') return fail(res, 403, error.message);
    if (error?.code === 'P0001') return fail(res, 409, error.message || 'This payment has already been finalized.');
    if (error?.code === 'PGRST202' || error?.code === '42883') return res.status(503).json({ success: false, message: 'Payment verification helper is not installed. Apply the coordinated 06 migration in the setup guide.' });
    if (error) throw error;
    const updatedPayment = Array.isArray(data) ? data[0] : data;
    if (!updatedPayment) return fail(res, 404, 'Payment not found.');
    return res.json({ success: true, data: updatedPayment });
  } catch (e) {
    console.error('payment verification:', e.message);
    return fail(res, 500, 'Could not update payment status. Check the backend log for the database error.');
  }
});

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) return fail(res, 400, 'Request body contains invalid JSON.');
  const code = String(err?.code || '');
  if (code === 'ACS_INPUT' || ['23514','22023','22003','22P02'].includes(code)) return fail(res, 422, code === 'ACS_INPUT' ? err.message : 'Order data does not satisfy database rules.');
  if (code === 'P0001' || code === '23505') return fail(res, 409, err.message); 
  const message = String(err?.message || '').toLowerCase();
  if (['PGRST202', '42883'].includes(code) || (message.includes('acs_adjust_inventory_stock') && message.includes('schema cache'))) {
    return res.status(503).json({ success: false, message: 'Inventory stock helper is not installed. Apply the coordinated 06 migration in the setup guide.' });
  }
  console.error('Orders API error:', err.message);
  return fail(res, 500, 'An unexpected server error occurred.');
});
module.exports = app;
