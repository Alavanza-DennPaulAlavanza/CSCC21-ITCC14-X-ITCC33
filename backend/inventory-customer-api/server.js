'use strict';
require('../shared/supabase');
const express = require('express');
const {stockQuantity,money}=require('../shared/validation');
const { supabaseAdmin } = require('../shared/supabase');
const { respondWithDatabaseHealth } = require('../shared/health');
const { authenticate, authorize } = require('../shared/authMiddleware');
const { presentCatalog } = require('../shared/catalog');
const { writeAuditLog } = require('../shared/audit');
const app = express();
const manager = [authenticate, authorize('staff', 'admin')];
const TYPES = ['Water', 'Laundry', 'Printing'];
const FIELDS = 'id,item_name,service_type,category,description,unit,stock_quantity,selling_price,availability,created_at,updated_at';
const LOW_STOCK_THRESHOLD = Math.max(0, Number(process.env.LOW_STOCK_THRESHOLD || 5));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = v => UUID.test(String(v || ''));
const fail = (res, status, message) => res.status(status).json({ success: false, message });
app.use(express.json({ limit: '1mb' }));
app.get('/', (_req, res) => res.json({ success: true, service: 'inventory-customer-api' }));
app.get('/health/inventory', (req, res) => respondWithDatabaseHealth(res, supabaseAdmin, 'inventory-customer-api', ['inventory', 'orders', 'profiles', 'audit_logs']));

function isMissingStockRpc(error) {
  const message = String(error?.message || '').toLowerCase();
  return ['PGRST202', '42883'].includes(error?.code) ||
    (message.includes('acs_adjust_inventory_stock') && (message.includes('not find') || message.includes('does not exist') || message.includes('schema cache')));
}
function stockHelperMissing(res) {
  return res.status(503).json({
    success: false,
    message: 'Stock movements are not enabled yet. Follow START_HERE.md and apply the coordinated 06 migration after the dry run passes.'
  });
}

// Stock movement history is read from the existing audit_logs ledger; no new table is required.
app.get('/api/inventory/movements', ...manager, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('audit_logs')
      .select('id,user_id,action,details,created_at')
      .eq('module', 'inventory')
      .order('created_at', { ascending: false })
      .limit(250);
    if (error) throw error;
    const rows = (data || [])
      .filter(row => ['inventory_stock_movement','order_inventory_consumption'].includes(row.details?.event))
      .map(row => ({
        id: row.id,
        user_id: row.user_id,
        action: row.action,
        item_id: row.details?.item_id || row.details?.entity_id || null,
        item_name: row.details?.item_name || 'Inventory item',
        direction: row.details?.direction || null,
        quantity: Number(row.details?.quantity || 0),
        unit: row.details?.unit || '',
        resulting_stock: row.details?.resulting_stock ?? null,
        note: row.details?.note || null,
        created_at: row.created_at
      }));
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (e) {
    console.error('inventory movement history:', e.message);
    return fail(res, 500, 'Could not retrieve inventory movement history.');
  }
});
function stockStatus(row) {
  const qty = Number(row.stock_quantity || 0);
  return { ...presentCatalog(row), stock_status: !presentCatalog(row).stock_tracked ? 'not_tracked' : qty <= 0 ? 'out_of_stock' : qty <= LOW_STOCK_THRESHOLD ? 'low_stock' : 'in_stock', low_stock_threshold: LOW_STOCK_THRESHOLD };
}
async function audit(userId, action, details = {}) { return writeAuditLog(userId, action, 'inventory', details); }
function validate(body, partial = false) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ['Request body must be an object.'];
  if (!partial || body.item_name !== undefined) if (typeof body.item_name !== 'string' || !body.item_name.trim() || body.item_name.trim().length>100) errors.push('item_name is required.');
  if (!partial || body.service_type !== undefined) if (!TYPES.includes(body.service_type)) errors.push('service_type must be Water, Laundry, or Printing.');
  if (!partial || body.unit !== undefined) if (typeof body.unit !== 'string' || !body.unit.trim() || body.unit.trim().length>20) errors.push('unit is required.');
  if (body.stock_quantity !== undefined && (!stockQuantity(body.stock_quantity))) errors.push('stock_quantity must be a non-negative integer.');
  if (body.selling_price !== undefined && (!money(body.selling_price))) errors.push('selling_price must be a non-negative number.');
  if (body.availability !== undefined && typeof body.availability !== 'boolean') errors.push('availability must be boolean.');
  for (const k of ['category', 'description']) if (body[k] !== undefined && body[k] !== null && (typeof body[k] !== 'string' || body[k].length>(k==='category'?50:2000))) errors.push(`${k} must be a string or null.`);
  return errors;
}
app.get(['/api/inventory', '/api/supplies'], ...manager, async (req, res) => {
  try {
    let q = supabaseAdmin.from('inventory').select(FIELDS).order('service_type').order('item_name');
    if (req.query.service_type) {
      if (!TYPES.includes(req.query.service_type)) return fail(res, 400, 'Invalid service_type.');
      q = q.eq('service_type', req.query.service_type);
    }
    const { data, error } = await q;
    if (error) throw error;
    const rows = (data || []).map(stockStatus);
    return res.json({ success: true, count: rows.length, summary: { total_items: rows.length, low_stock_items: rows.filter(x => x.stock_status === 'low_stock').length, out_of_stock_items: rows.filter(x => x.stock_status === 'out_of_stock').length, by_service: Object.fromEntries(TYPES.map(t => [t, rows.filter(x => x.service_type === t).length])) }, data: rows });
  } catch (e) { console.error('inventory list:', e.message); return fail(res, 500, 'Could not retrieve inventory.'); }
});
app.get(['/api/inventory/:id', '/api/supplies/:id'], ...manager, async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Invalid inventory id.');
  try {
    const { data, error } = await supabaseAdmin.from('inventory').select(FIELDS).eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    return data ? res.json({ success: true, data: stockStatus(data) }) : fail(res, 404, 'Inventory item not found.');
  } catch (e) { console.error('inventory detail:', e.message); return fail(res, 500, 'Could not retrieve inventory item.'); }
});
app.post(['/api/inventory', '/api/supplies'], ...manager, async (req, res) => {
  const errors = validate(req.body);
  if (errors.length) return res.status(422).json({ success: false, message: 'Inventory validation failed.', errors });
  const b = req.body;
  try {
    const payload = { item_name: b.item_name.trim(), service_type: b.service_type, category: b.category?.trim() || null, description: b.description?.trim() || null, unit: b.unit.trim(), stock_quantity: b.stock_quantity === undefined ? 0 : Number(b.stock_quantity), selling_price: b.selling_price === undefined ? 0 : Number(b.selling_price), availability: b.availability === undefined ? true : b.availability };
    const { data, error } = await supabaseAdmin.from('inventory').insert(payload).select(FIELDS).single();
    if (error) throw error;
    await audit(req.user.id, 'Inventory item created', { event: 'inventory_created', item_id: data.id, service_type: data.service_type });
    return res.status(201).json({ success: true, data: stockStatus(data) });
  } catch (e) { console.error('inventory create:', e.message); return fail(res, 500, 'Could not create inventory item.'); }
});
async function updateInventory(req, res) {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Invalid inventory id.');
  const errors = validate(req.body, true);
  if (errors.length) return res.status(422).json({ success: false, message: 'Inventory validation failed.', errors });
  const b = req.body || {};
  if (b.stock_quantity !== undefined) return fail(res,422,'Absolute stock replacement is disabled. Send direction and quantity to record an audited adjustment.');
  if (b.direction !== undefined || b.quantity !== undefined || b.restock_quantity !== undefined) {
    if(Object.keys(b).some(k=>!['direction','quantity','restock_quantity','note'].includes(k)))return fail(res,422,'Submit stock adjustments separately from item metadata.');
    return moveStock(req,res,b.direction || (b.restock_quantity!==undefined?'IN':null));
  }
  const updates = {};
  for (const k of ['item_name', 'service_type', 'category', 'description', 'unit', 'selling_price', 'availability']) if (b[k] !== undefined) updates[k] = typeof b[k] === 'string' ? b[k].trim() : b[k];
  if (!Object.keys(updates).length) return fail(res, 400, 'Provide at least one supported field.');
  updates.updated_at = new Date().toISOString();
  try {
    const { data, error } = await supabaseAdmin.from('inventory').update(updates).eq('id', req.params.id).select(FIELDS).maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Inventory item not found.');
    await audit(req.user.id, 'Inventory item updated', { event: 'inventory_updated', item_id: data.id, changed_fields: Object.keys(updates) });
    return res.json({ success: true, data: stockStatus(data) });
  } catch (e) { console.error('inventory update:', e.message); return fail(res, 500, 'Could not update inventory item.'); }
}
app.patch(['/api/inventory/:id', '/api/supplies/:id'], ...manager, updateInventory);
app.put(['/api/inventory/:id', '/api/supplies/:id'], ...manager, updateInventory);
app.post(['/api/inventory/:id/stock-movements', '/api/supplies/:id/stock-movements'], ...manager, (req,res) => moveStock(req,res,req.body?.direction));
async function moveStock(req, res, direction) {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Invalid inventory id.');
  const raw = req.body?.quantity ?? req.body?.restock_quantity;
  const quantity = Number(raw);
  const note = req.body?.note;
  if (!['IN','OUT'].includes(direction) || !['number','string'].includes(typeof raw) || !stockQuantity(raw) || quantity<=0) return fail(res, 422, 'direction must be IN or OUT and quantity must be a positive whole number within the database integer range.');
  if (note != null && (typeof note !== 'string'||note.length>2000)) return fail(res,422,'note must be text or null.');
  try {
    const { data, error } = await supabaseAdmin.rpc('acs_adjust_inventory_stock', { p_item_id: req.params.id, p_direction: direction, p_quantity: quantity, p_user_id: req.user.id, p_note: note?.trim() || null });
    if (error?.code === '22023' || error?.code === '22003') return fail(res, 422, error.message);
    if (error?.code === '42501') return fail(res, 403, error.message);
    if (error?.code === 'P0002') return fail(res, 404, 'Inventory item not found.');
    if (error?.code === 'P0001') return fail(res, 409, 'Stock-out exceeds available stock.');
    if (error) throw error;
    const item = Array.isArray(data) ? data[0] : data;
    if (!item) return fail(res, 409, 'No stock record returned; refresh stock history before retrying.');
    if (Number(item.stock_quantity) <= LOW_STOCK_THRESHOLD) {
      await audit(req.user.id, 'Low stock alert', { event: 'low_stock_alert', item_id: item.id, item_name: item.item_name, stock_quantity: item.stock_quantity, threshold: LOW_STOCK_THRESHOLD });
    }
    return res.json({ success: true, data: stockStatus(item) });
  } catch (e) {
    console.error('stock movement:', e.message, e.code || '');
    if (isMissingStockRpc(e)) return stockHelperMissing(res);
    return fail(res, 500, 'Could not confirm stock movement. Check current stock and movement history before retrying.');
  }
}
app.post(['/api/inventory/:id/restock', '/api/supplies/:id/restock'], ...manager, (req, res) => moveStock(req, res, 'IN'));
app.post(['/api/inventory/:id/stock-out', '/api/supplies/:id/stock-out'], ...manager, (req, res) => moveStock(req, res, 'OUT'));
app.delete(['/api/inventory/:id', '/api/supplies/:id'], authenticate, authorize('admin'), async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Invalid inventory id.');
  try {
    const { data, error } = await supabaseAdmin.from('inventory').update({ availability: false }).eq('id', req.params.id).select('id,item_name,service_type,availability').maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Inventory item not found.');
    await audit(req.user.id, 'Inventory item archived', { event: 'inventory_archived', item_id: data.id });
    return res.json({ success: true, data });
  } catch (e) { console.error('inventory archive:', e.message); return fail(res, 500, 'Could not archive inventory item.'); }
});
app.get('/api/customers', ...manager, async (_req, res) => {
  try {
    const { data: customers, error } = await supabaseAdmin.from('profiles').select('id,full_name,email,phone,default_address,created_at').eq('role', 'customer').order('created_at', { ascending: false });
    if (error) throw error;
    const ids = (customers || []).map(c => c.id);
    const counts = new Map(ids.map(id => [id, 0]));
    if (ids.length) {
      const { data: orders, error: orderError } = await supabaseAdmin.from('orders').select('user_id').in('user_id', ids);
      if (orderError) throw orderError;
      for (const o of orders || []) counts.set(o.user_id, (counts.get(o.user_id) || 0) + 1);
    }
    return res.json({ success: true, count: customers.length, data: customers.map(c => ({ ...c, order_count: counts.get(c.id) || 0 })) });
  } catch (e) { console.error('customers:', e.message); return fail(res, 500, 'Could not retrieve customer records.'); }
});
app.get('/api/customers/:id/orders', ...manager, async (req, res) => {
  if (!isUuid(req.params.id)) return fail(res, 400, 'Invalid customer id.');
  try {
    const { data, error } = await supabaseAdmin.from('orders').select('*').eq('user_id', req.params.id).order('created_at', { ascending: false });
    if (error) throw error;
    const rows = (data || []).filter(row => ['water', 'laundry'].includes(String(row.service_type || '').toLowerCase()));
    return res.json({ success: true, count: rows.length, data: rows });
  } catch (e) { console.error('customer orders:', e.message); return fail(res, 500, 'Could not retrieve customer order history.'); }
});
app.use((err, req, res, next) => { console.error('Inventory API error:', err.message); return fail(res, 500, 'An unexpected inventory API error occurred.'); });
module.exports = app;
