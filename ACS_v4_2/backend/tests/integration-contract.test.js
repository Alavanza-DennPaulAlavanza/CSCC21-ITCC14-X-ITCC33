'use strict';
// HTTP-level tests against the real Express server and real role middleware.
// Supabase Auth/PostgREST and RPC responses are controlled test doubles. These
// assertions prove API request mapping and access checks, NOT SQL execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const customer = {id:uid(1),role:'customer',is_active:true,full_name:'Test Customer',phone:'555',default_address:'Test address'};
const staff = {id:uid(2),role:'staff',is_active:true,full_name:'Test Staff'};
const other = {id:uid(3),role:'customer',is_active:true};
const inactive = {id:uid(4),role:'customer',is_active:false};
const admin = {id:uid(5),role:'admin',is_active:true};
const product = {id:uid(10),service_type:'Water',item_name:'New gallon',category:'Water Product',unit:'unit',selling_price:51,stock_quantity:10,availability:true};
const bulk = {...product,id:uid(11),item_name:'Bulk Water Refill',category:'Water Refill',unit:'gallon',selling_price:10,stock_quantity:0};
const laundry = {...product,id:uid(12),service_type:'Laundry',item_name:'Wash & Fold Service',category:'Laundry Service',unit:'load',selling_price:180,stock_quantity:0};
const detergent = {...laundry,id:uid(13),item_name:'Ariel',category:'Detergent',unit:'selection',selling_price:0,stock_quantity:6};
const conditioner = {...detergent,id:uid(14),item_name:'Downy',category:'Conditioner'};
const bleach = {...detergent,id:uid(15),item_name:'Bleach',category:'Bleach',stock_quantity:0};
const printing = {...product,id:uid(16),service_type:'Printing',item_name:'Paper',category:'Paper'};
const order = {id:uid(30),user_id:customer.id,service_type:'water',status:'Pending',payment_status:'pending',fulfillment_mode:'station_pickup',updated_at:'2026-11-29T00:00:00.000Z',total_price:51,order_details:{transaction_source:'Online',inventory_consumption:[{item_id:product.id,quantity:1}]}};
const profiles = [customer,staff,other,inactive,admin];
const tables={profiles,inventory:[product,bulk,laundry,detergent,conditioner,bleach,printing],orders:[order],payments:[],audit_logs:[]};
const calls=[]; let rpcFailure=null;
function query(table){
  assert.ok(tables[table],`unexpected table ${table}`);
  let rows=tables[table].slice(), one=false;
  const q={select(){return q;},eq(k,v){rows=rows.filter(r=>r[k]===v);return q;},in(k,v){rows=rows.filter(r=>v.includes(r[k]));return q;},order(){return q;},limit(n){rows=rows.slice(0,n);return q;},range(a,b){rows=rows.slice(a,b+1);return q;},insert(){return q;},single(){one=true;return q;},maybeSingle(){one=true;return q;},then(resolve,reject){return Promise.resolve({data:one?rows[0]||null:rows,error:null}).then(resolve,reject);}};
  return q;
}
const db={from:query,auth:{getUser:async token=>{const p=({customer,staff,other,inactive,admin})[token];return p?{data:{user:{id:p.id}},error:null}:{data:{},error:{message:'bad token'}};}}};
const privileged={...db,rpc:async(name,args)=>{
  calls.push({name,args});
  if(rpcFailure){const error=rpcFailure;rpcFailure=null;return {error,data:null};}
  if(name==='acs_contract_health')return {data:{version:'4.2',ready:true},error:null};
  if(name==='acs_create_order_transaction')return {data:{order:{id:uid(40),...args.p_order},payment:{id:uid(41),...args.p_payment}},error:null};
  if(name==='acs_update_order_transaction')return {data:{...order,...args.p_updates},error:null};
  if(name==='acs_update_payment_status')return {data:{id:args.p_payment_id,payment_status:args.p_payment_status},error:null};
  if(name==='acs_cancel_order')return {data:{...order,status:'Cancelled',inventory_restored:true},error:null};
  if(name==='acs_adjust_inventory_stock')return {data:{...product,stock_quantity:8},error:null};
  throw new Error(`Unexpected RPC ${name}`);
}};
const fakePath=require.resolve('../shared/supabase');
require.cache[fakePath]={id:fakePath,filename:fakePath,loaded:true,exports:{supabase:db,supabaseAdmin:privileged,createUserClient:()=>db,createAuthClient:()=>db}};
const app=require('../server');
const baseWater={service_type:'Water',service_id:product.id,service_arrangement:'home_pickup_station_pickup',pickup_address:'Test address',quantity:2};
const baseLaundry={service_type:'Laundry',service_id:laundry.id,service_arrangement:'home_pickup_station_pickup',pickup_address:'Test address',weight_kg:8,detergent_id:detergent.id,fabric_conditioner_id:conditioner.id};
test('authenticated HTTP contract regression suite',async t=>{
  const server=app.listen(0,'127.0.0.1');await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)});
  const base=`http://127.0.0.1:${server.address().port}`;
  async function request(path,method='GET',token='customer',body){const headers={Authorization:`Bearer ${token}`};if(body!==undefined)headers['Content-Type']='application/json';const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,body:await response.json()};}
  const last=()=>calls.at(-1);
  try{
    await t.test('health checks the migration contract, not just database connectivity',async()=>{assert.equal((await request('/health')).status,200);rpcFailure={code:'PGRST202',message:'Missing contract RPC'};const r=await request('/health');assert.equal(r.status,503);assert.equal(r.body.database,'connected');});
    await t.test('customer token and role are verified; inactive user denied',async()=>{assert.equal((await request('/api/auth/session')).status,200);assert.equal((await request('/api/auth/session','GET','inactive')).status,403);assert.equal((await request('/api/auth/session','GET','invalid')).status,401);});
    await t.test('customer cannot access staff inventory, payments or admin analytics',async()=>{for(const path of ['/api/inventory','/api/payments','/api/analytics/overview'])assert.equal((await request(path)).status,403);});
    await t.test('staff cannot access admin analytics',async()=>{assert.equal((await request('/api/analytics/overview','GET','staff')).status,403);});
    await t.test('COD creation sends exact audited database values and stock lines',async()=>{const r=await request('/api/orders','POST','customer',{...baseWater,payment_method:'Cash on Delivery (COD)',total_price:1,user_id:other.id});assert.equal(r.status,201);const {name,args}=last();assert.equal(name,'acs_create_order_transaction');assert.equal(args.p_order.service_type,'water');assert.equal(args.p_order.user_id,customer.id);assert.equal(args.p_order.total_price,102);assert.equal(args.p_order.status,'Pending');assert.equal(args.p_order.payment_status,'pending');assert.equal(args.p_payment.payment_method,'cod');assert.equal(args.p_payment.payment_status,'pending');assert.equal(args.p_order.order_details.inventory_consumption[0].quantity,2);});
    await t.test('GCash submitted state never gets copied into order settlement',async()=>{const r=await request('/api/orders','POST','customer',{...baseWater,payment_method:'gcash',reference_number:'TEST'});assert.equal(r.status,201);assert.equal(last().args.p_payment.payment_status,'submitted');assert.equal(last().args.p_order.payment_status,'pending');});
    await t.test('GCash without proof and customer cash are rejected before RPC',async()=>{const n=calls.length;assert.equal((await request('/api/orders','POST','customer',{...baseWater,payment_method:'gcash'})).status,422);assert.equal((await request('/api/orders','POST','customer',{...baseWater,payment_method:'cash'})).status,422);assert.equal(calls.length,n);});
    await t.test('staff walk-in cash and bulk water pricing',async()=>{const r=await request('/api/transactions','POST','staff',{...baseWater,service_id:bulk.id,service_arrangement:'walk_in_refill_pickup',customer_name:'Walk-in',quantity:10,payment_method:'Cash'});assert.equal(r.status,201);assert.equal(last().args.p_order.total_price,100);assert.equal(last().args.p_order.payment_status,'paid');assert.equal(last().args.p_payment.payment_method,'cash');assert.equal(last().args.p_payment.payment_status,'verified');assert.deepEqual(last().args.p_order.order_details.inventory_consumption,[]);});
    await t.test('bulk rate is not available to an online customer or below ten gallons',async()=>{assert.equal((await request('/api/orders','POST','customer',{...baseWater,service_id:bulk.id,quantity:10})).status,422);assert.equal((await request('/api/transactions','POST','staff',{...baseWater,service_id:bulk.id,service_arrangement:'walk_in_refill_pickup',customer_name:'Test',quantity:9})).status,422);});
    await t.test('laundry eight kilograms creates two loads and two of each selected portion',async()=>{const r=await request('/api/orders','POST','customer',baseLaundry);assert.equal(r.status,201);assert.equal(last().args.p_order.total_price,360);assert.equal(last().args.p_order.order_details.load_count,2);assert.deepEqual(last().args.p_order.order_details.inventory_consumption.map(i=>[i.item_id,i.quantity]),[[detergent.id,2],[conditioner.id,2]]);});
    await t.test('out-of-stock bleach and detergent as service rejected',async()=>{assert.equal((await request('/api/orders','POST','customer',{...baseLaundry,bleach_requested:true,bleach_id:bleach.id})).status,422);assert.equal((await request('/api/orders','POST','customer',{...baseLaundry,service_id:detergent.id})).status,422);});
    await t.test('invalid arrangement and malformed text rejected',async()=>{assert.equal((await request('/api/orders','POST','customer',{...baseWater,service_arrangement:'__proto__'})).status,422);assert.equal((await request('/api/orders','POST','customer',{...baseWater,notes:{bad:true}})).status,422);});
    await t.test('stock conflict from database is reported as HTTP 409',async()=>{rpcFailure={code:'P0001',message:'Insufficient stock'};assert.equal((await request('/api/orders','POST','customer',baseWater)).status,409);});
    await t.test('other customer cannot read or change order',async()=>{assert.equal((await request(`/api/orders/${order.id}`,'GET','other')).status,403);assert.equal((await request(`/api/orders/${order.id}`,'PATCH','other',{notes:'test'})).status,403);});
    await t.test('staff status update uses atomic RPC with expected version',async()=>{const r=await request(`/api/orders/${order.id}`,'PATCH','staff',{status:'In Progress',note:'test'});assert.equal(r.status,200);assert.equal(last().name,'acs_update_order_transaction');assert.equal(last().args.p_expected_updated_at,order.updated_at);assert.equal(last().args.p_updates.status,'In Progress');});
    await t.test('customer cannot change status; staff cancellation uses same RPC as DELETE',async()=>{assert.equal((await request(`/api/orders/${order.id}`,'PATCH','customer',{status:'In Progress'})).status,403);assert.equal((await request(`/api/orders/${order.id}`,'PATCH','staff',{status:'Cancelled'})).status,200);assert.equal(last().name,'acs_cancel_order');assert.equal((await request(`/api/orders/${order.id}`,'DELETE','customer')).status,200);assert.equal(last().name,'acs_cancel_order');});
    await t.test('started cancellation delegates to the protected RPC and propagates payment conflicts',async()=>{
      const original=order.status;order.status='In Progress';
      try {
        const r=await request(`/api/orders/${order.id}`,'PATCH','staff',{status:'Cancelled'});
        assert.equal(r.status,200);assert.equal(last().name,'acs_cancel_order');
        rpcFailure={code:'P0001',message:'Review the submitted payment before cancellation.'};
        const rejected=await request(`/api/orders/${order.id}`,'DELETE','staff');
        assert.equal(rejected.status,409);assert.match(rejected.body.message,/Review the submitted payment/);
      }finally{order.status=original;}
    });
    await t.test('stock aliases share validation and reject invalid input without RPC',async()=>{
      const n=calls.length;
      for(const body of [{direction:'OUT',quantity:true},{direction:'OUT',quantity:2147483648},{direction:'BAD',quantity:2},{direction:'IN',quantity:1,note:{bad:true}}]) assert.equal((await request(`/api/inventory/${product.id}/stock-movements`,'POST','staff',body)).status,422);
      assert.equal(calls.length,n);
      const r=await request(`/api/inventory/${product.id}/restock`,'POST','staff',{quantity:2,note:' test '});assert.equal(r.status,200);assert.equal(last().args.p_direction,'IN');assert.equal(last().args.p_note,'test');
    });
    await t.test('payment verification requires staff and note; sends exact RPC argument names',async()=>{const path=`/api/payments/${uid(41)}/status`;assert.equal((await request(path,'PATCH','customer',{payment_status:'verified',verification_note:'test'})).status,403);assert.equal((await request(path,'PATCH','staff',{payment_status:'rejected'})).status,422);assert.equal((await request(path,'PATCH','staff',{payment_status:'rejected',verification_note:'test'})).status,200);assert.deepEqual(last(),{name:'acs_update_payment_status',args:{p_payment_id:uid(41),p_payment_status:'rejected',p_received_by:staff.id,p_verification_note:'test'}});});
    await t.test('stock movement uses exact helper signature and rejects negative quantity',async()=>{const path=`/api/inventory/${product.id}/stock-movements`;assert.equal((await request(path,'POST','staff',{direction:'OUT',quantity:-1})).status,422);assert.equal((await request(path,'POST','staff',{direction:'OUT',quantity:2})).status,200);assert.equal(last().name,'acs_adjust_inventory_stock');assert.equal(last().args.p_quantity,2);});
  }finally{await new Promise(resolve=>server.close(resolve));}
});
