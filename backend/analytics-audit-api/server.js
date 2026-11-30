'use strict';
require('../shared/supabase');
const express = require('express');
const {isStockTracked}=require('../shared/catalog');
const { supabaseAdmin } = require('../shared/supabase');
const { respondWithDatabaseHealth } = require('../shared/health');
const { authenticate, authorize } = require('../shared/authMiddleware');
const app = express();
const admin = [authenticate, authorize('admin')];
const LOW_STOCK_THRESHOLD = Math.max(0, Number(process.env.LOW_STOCK_THRESHOLD || 5));
const fail = (res, status, message) => res.status(status).json({ success: false, message });
app.use(express.json({ limit: '1mb' }));
app.get('/', (_req, res) => res.json({ success: true, service: 'analytics-audit-api' }));
app.get('/health/analytics', (req, res) => respondWithDatabaseHealth(res, supabaseAdmin, 'analytics-audit-api', ['orders', 'payments', 'profiles', 'inventory', 'audit_logs']));
function canonicalStatus(value) { const k = String(value || '').toLowerCase(); return ({ pending:'Pending', 'in progress':'In Progress', 'out for delivery':'Out for Delivery', 'ready for station pickup':'Ready for Station Pickup', completed:'Completed', cancelled:'Cancelled' })[k] || value; }
function monthKey(value) { const d=new Date(value); if(!Number.isFinite(d.getTime()))return null; return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Manila',year:'numeric',month:'2-digit'}).formatToParts(d).filter(p=>p.type==='year'||p.type==='month').sort((a,b)=>a.type==='year'?-1:1).map(p=>p.value).join('-'); }
function monthLabel(key) { const [y, m] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, 15)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }); }
async function fetchAll(table, select) { const rows=[]; const size=500; for(let offset=0;;offset+=size){ const {data,error}=await supabaseAdmin.from(table).select(select).order('id').range(offset,offset+size-1); if(error) throw error; rows.push(...(data||[])); if((data||[]).length<size) return rows; } }
async function getData() {
  const [orders, payments, profiles, inventory] = await Promise.all([
    fetchAll('orders', 'id,user_id,service_type,order_details,status,total_price,created_at,payment_status'),
    fetchAll('payments', 'id,order_id,payment_method,amount,payment_status,received_by,reference_number,created_at'),
    fetchAll('profiles', 'id,role'),
    fetchAll('inventory', 'id,item_name,category,unit,service_type,stock_quantity,availability')
  ]);
  return { orders, payments, profiles, inventory };
}
app.get('/api/analytics/overview', ...admin, async (_req, res) => {
  try {
    const { orders, payments, profiles, inventory } = await getData();
    const currentMonth = monthKey(new Date().toISOString());
    const dates=await paymentDates();
    const revenue = payments.filter(p => p.payment_status === 'verified' && monthKey(dates.get(p.id)||p.created_at) === currentMonth).reduce((n, p) => n + Number(p.amount || 0), 0);
    return res.json({ success: true, data: {
      monthly_revenue: Number(revenue.toFixed(2)),
      active_orders: orders.filter(o => ['Pending', 'In Progress', 'Out for Delivery', 'Ready for Station Pickup'].includes(canonicalStatus(o.status))).length,
      completed_orders: orders.filter(o => canonicalStatus(o.status) === 'Completed').length,
      total_customers: profiles.filter(p => p.role === 'customer').length,
      total_inventory_items: inventory.length,
      low_stock_items: inventory.filter(i => isStockTracked(i) && Number(i.stock_quantity || 0) > 0 && Number(i.stock_quantity) <= LOW_STOCK_THRESHOLD).length,
      out_of_stock_items: inventory.filter(i => isStockTracked(i) && Number(i.stock_quantity || 0) <= 0).length
    } });
  } catch (e) { console.error('analytics overview:', e.message); return fail(res, 500, 'Could not retrieve analytics overview.'); }
});
// Payment records have no verified_at column; use verification events when available.
async function paymentDates(){
  const logs=await fetchAll('audit_logs','id,entity_type,entity_id,details,created_at');
  const dates=new Map();
  for(const l of logs){const d=l.details||{};if(l.entity_type!=='payment')continue;
    if((d.event==='payment_verification'&&d.payment_status==='verified')||(d.event==='payment_metadata'&&d.verification_note==='Walk-in cash received by staff.')){
      const id=d.payment_id||l.entity_id, old=dates.get(id);if(id&&(!old||Date.parse(l.created_at)>Date.parse(old)))dates.set(id,l.created_at);
    }
  }return dates;
}
app.get('/api/analytics/revenue', ...admin, async (req, res) => {
  try {
    const [payments,orders,dates]=await Promise.all([fetchAll('payments','id,order_id,amount,payment_status,created_at'),fetchAll('orders','id,service_type'),paymentDates()]);
    const selected=req.query.month||monthKey(new Date());if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(selected))return fail(res,400,'month must be YYYY-MM.');
    const orderTypes=new Map(orders.map(o=>[o.id,String(o.service_type).toLowerCase()]));
    const totals=new Map(), byService={water:0,laundry:0}; let fallback=0,unknown=0;
    for(const p of payments){if(p.payment_status!=='verified')continue;
      const stamp=dates.get(p.id)||p.created_at,k=monthKey(stamp),amount=Number(p.amount||0);if(!k||!Number.isFinite(amount))continue;
      totals.set(k,(totals.get(k)||0)+amount);
      if(k===selected){if(!dates.has(p.id))fallback++;const type=orderTypes.get(p.order_id);if(Object.hasOwn(byService,type))byService[type]+=amount;else unknown+=amount;}
    }
    const data=[...totals].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>({month:monthLabel(k),month_key:k,revenue:Number(v.toFixed(2))}));
    const total=byService.water+byService.laundry+unknown;
    const service_breakdown=Object.entries(byService).map(([service,revenue])=>({service,revenue:Number(revenue.toFixed(2)),percentage:total?Number((revenue/total*100).toFixed(2)):0}));
    service_breakdown.push({service:'printing',revenue:null,percentage:null,available:false});
    return res.json({success:true,count:data.length,data,month_key:selected,service_breakdown,total_revenue:Number(total.toFixed(2)),unclassified_revenue:Number(unknown.toFixed(2)),legacy_payment_date_fallback_count:fallback});
  }catch(e){console.error('analytics revenue:',e.message);return fail(res,500,'Could not retrieve revenue analytics.');}
});
app.get('/api/analytics/services', ...admin, async (_req,res)=>{
  try{
    const orders=await fetchAll('orders','service_type,order_details,status');
    const counts=new Map(),sources=new Map();let gallons=0,kg=0,unknownWater=0,unknownLaundry=0;
    for(const o of orders){const type=String(o.service_type).toLowerCase(),d=o.order_details||{};counts.set(o.service_type,(counts.get(o.service_type)||0)+1);const source=d.transaction_source||'Unclassified';sources.set(source,(sources.get(source)||0)+1);
      if(canonicalStatus(o.status)!=='Completed')continue;
      if(type==='water'){
        // Refill/delivery and named gallon products only; accessories are not gallons.
        if(/cap|inlet|handle|dispenser|accessor/i.test(d.service_name||''))continue;
        const n=Number(d.quantity);if(d.service_name&&/gallon|refill|delivery|water/i.test(d.service_name)&&Number.isFinite(n)&&n>0)gallons+=n;else unknownWater++;
      }
      if(type==='laundry'){const n=Number(d.weight_kg);if(Number.isFinite(n)&&n>0)kg+=n;else unknownLaundry++;}
    }
    return res.json({success:true,count:orders.length,data:[...counts].map(([service,total_orders])=>({service,total_orders})),transaction_sources:[...sources].map(([source,total])=>({source,total})),performance:{water_gallons_sold:gallons,laundry_weight_processed_kg:Number(kg.toFixed(2)),pages_printed:null,scope:'completed orders, all time',water_orders_missing_or_unclear_quantity:unknownWater,laundry_orders_missing_weight:unknownLaundry}});
  }catch(e){console.error('analytics services:',e.message);return fail(res,500,'Could not retrieve service analytics.');}
});
app.get('/api/audit-logs', ...admin, async (req, res) => {
  const page = Number.parseInt(req.query.page || '1', 10); const limit = Number.parseInt(req.query.limit || '50', 10);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) return fail(res, 400, 'page must be >= 1 and limit between 1 and 100.');
  try {
    const from = (page - 1) * limit;
    const { data, error, count } = await supabaseAdmin.from('audit_logs').select('*', { count: 'exact' }).order('created_at', { ascending: false }).range(from, from + limit - 1);
    if (error) throw error;
    const ids = [...new Set((data || []).map(x => x.user_id).filter(Boolean))];
    let people = {};
    if (ids.length) { const r = await supabaseAdmin.from('profiles').select('id,full_name,email').in('id', ids); if (!r.error) people = Object.fromEntries((r.data || []).map(p => [p.id, p])); }
    return res.json({ success: true, count: data.length, total: count || 0, page, limit, data: (data || []).map(row => ({ ...row, user: people[row.user_id] || null })) });
  } catch (e) { console.error('audit log list:', e.message); return fail(res, 500, 'Could not retrieve audit logs.'); }
});
module.exports = app;
