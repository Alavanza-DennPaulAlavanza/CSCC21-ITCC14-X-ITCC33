'use strict';
// HTTP-level tests against the real Express server and real role middleware.
// Supabase Auth/PostgREST and RPC responses are controlled test doubles. These
// assertions prove API request mapping and access checks, NOT SQL execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const uid = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const customer = {id:uid(1),role:'customer',is_active:true,full_name:'Test Customer',phone:'09123456789',default_address:'Test address'};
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
const calls=[]; const signOutCalls=[]; let logoutError=null, rpcFailure=null;
function query(table){
  assert.ok(tables[table],`unexpected table ${table}`);
  let rows=tables[table].slice(), one=false;
  const q={select(){return q;},or(expression){assert.equal(table,'orders');assert.equal(expression,'scheduled_at.not.is.null,status.in.("Out for Delivery","Ready for Station Pickup"),fulfillment_mode.eq.delivery,order_details->>service_arrangement.eq.home_pickup_station_pickup');rows=rows.filter(r=>r.scheduled_at!=null||['Out for Delivery','Ready for Station Pickup'].includes(r.status)||r.fulfillment_mode==='delivery'||r.order_details?.service_arrangement==='home_pickup_station_pickup');return q;},not(k,op,v){assert.equal(op,'in');const excluded=v.slice(1,-1).split(',');rows=rows.filter(r=>!excluded.includes(r[k]));return q;},eq(k,v){rows=rows.filter(r=>k.includes('->>')?String(r[k.split('->>')[0]]?.[k.split('->>')[1]])===v:r[k]===v);return q;},in(k,v){rows=rows.filter(r=>v.includes(r[k]));return q;},order(){return q;},limit(n){rows=rows.slice(0,n);return q;},range(a,b){rows=rows.slice(a,b+1);return q;},insert(){return q;},single(){one=true;return q;},maybeSingle(){one=true;return q;},then(resolve,reject){return Promise.resolve({data:one?rows[0]||null:rows,error:null}).then(resolve,reject);}};
  return q;
}
const db={from:query,auth:{signUp:async()=>({data:{},error:{code:'user_already_exists',message:'User already registered'}}),getUser:async token=>{const p=({customer,staff,other,inactive,admin})[token];return p?{data:{user:{id:p.id}},error:null}:{data:{},error:{message:'bad token'}};}}};
const privileged={...db,auth:{...db.auth,admin:{signOut:async(token,scope)=>{signOutCalls.push({token,scope});return {error:logoutError};}}},rpc:async(name,args)=>{
  calls.push({name,args});
  if(rpcFailure){const error=rpcFailure;rpcFailure=null;return {error,data:null};}
  if(name==='acs_contract_health')return {data:{version:'4.5',ready:true},error:null};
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
const baseWater={service_type:'Water',service_id:product.id,service_arrangement:'home_pickup_station_pickup',pickup_address:'Test address',scheduled_at:new Date(Date.now()+86400000).toISOString(),payment_method:'cod',quantity:2};
const baseLaundry={service_type:'Laundry',service_id:laundry.id,service_arrangement:'home_pickup_station_pickup',pickup_address:'Test address',scheduled_at:new Date(Date.now()+86400000).toISOString(),payment_method:'cod',weight_kg:8,detergent_id:detergent.id,fabric_conditioner_id:conditioner.id};
test('authenticated HTTP contract regression suite',async t=>{
  const server=app.listen(0,'127.0.0.1');await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)});
  const base=`http://127.0.0.1:${server.address().port}`;
  async function request(path,method='GET',token='customer',body){const headers={Authorization:`Bearer ${token}`};if(body!==undefined)headers['Content-Type']='application/json';const response=await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});return {status:response.status,body:await response.json()};}
  const last=()=>calls.at(-1);
  try{
    await t.test('health checks the migration contract, not just database connectivity',async()=>{assert.equal((await request('/health')).status,200);rpcFailure={code:'PGRST202',message:'Missing contract RPC'};const r=await request('/health');assert.equal(r.status,503);assert.equal(r.body.database,'connected');});
    await t.test('customer token and role are verified; inactive user denied',async()=>{assert.equal((await request('/api/auth/session')).status,200);assert.equal((await request('/api/auth/session','GET','inactive')).status,403);assert.equal((await request('/api/auth/session','GET','invalid')).status,401);});
    await t.test('logout calls Supabase admin signOut for current session only and reports failure',async()=>{
      for(const role of ['customer','staff','admin']){const r=await request('/api/auth/logout','POST',role,{});assert.equal(r.status,200);assert.equal(r.body.session_revoked,true);assert.deepEqual(signOutCalls.at(-1),{token:role,scope:'local'});}
      const before=signOutCalls.length;assert.equal((await request('/api/auth/logout','POST','invalid',{})).status,401);assert.equal(signOutCalls.length,before);
      logoutError={status:503,message:'upstream unavailable'};try{const r=await request('/api/auth/logout','POST','staff',{});assert.equal(r.status,503);assert.equal(r.body.success,false);}finally{logoutError=null;}
    });
    await t.test('all 60 primary and 23 compatibility operations are mounted and enforce auth or public validation',async()=>{
      const inventory=require('node:fs').readFileSync(require('node:path').join(__dirname,'../ROUTE_INVENTORY.md'),'utf8');
      const routes=[...inventory.matchAll(/^\| (?:[a-z-]+-api \| )?(GET|POST|PATCH|PUT|DELETE) \| `([^`]+)` \|$/gm)].map(m=>[m[1],m[2]]);
      assert.equal(routes.length,83);
      for(const [method,rawPath] of routes){const path=rawPath.replace(/:id/g,uid(10));const isPublicAuth=['/api/auth/login','/api/auth/register','/api/auth/refresh'].includes(path);const r=await request(path,method,'invalid',method==='GET'||method==='DELETE'?undefined:{});assert.equal(r.status,isPublicAuth?400:401,`${method} ${path}`);}
    });
    await t.test('all eight support routes respond with healthy mock dependencies',async()=>{
      for(const path of ['/','/health','/health/auth-users','/health/services','/health/orders','/health/inventory','/health/analytics','/config']){const r=await request(path);assert.equal(r.status,200,path);assert.equal(r.body.success,true,path);}
    });
    await t.test('customer cannot access staff inventory, payments or admin analytics',async()=>{for(const path of ['/api/inventory','/api/payments','/api/analytics/overview'])assert.equal((await request(path)).status,403);});
    await t.test('staff cannot access admin analytics',async()=>{assert.equal((await request('/api/analytics/overview','GET','staff')).status,403);});
    await t.test('disabled catalog item visible to staff but not customers even by direct ID',async()=>{
      const original=product.availability; product.availability=false;
      try{const list=await request('/api/services','GET','staff');assert.equal(list.status,200);assert.ok(list.body.data.some(x=>x.id===product.id&&!x.availability));
        const detail=await request(`/api/services/${product.id}`,'GET','staff');assert.equal(detail.status,200);
        assert.equal((await request(`/api/services/${product.id}`,'GET','customer')).status,404);
        assert.equal((await request('/api/services?available=false','GET','customer')).status,403);
        const customerList=await request('/api/services','GET','customer');assert.ok(!customerList.body.data.some(x=>x.id===product.id));
      }finally{product.availability=original;}
    });
    await t.test('COD creation sends exact audited database values and stock lines',async()=>{const r=await request('/api/orders','POST','customer',{...baseWater,payment_method:'Cash on Delivery (COD)',total_price:1,user_id:other.id});assert.equal(r.status,201);const {name,args}=last();assert.equal(name,'acs_create_order_transaction');assert.equal(args.p_order.service_type,'water');assert.equal(args.p_order.user_id,customer.id);assert.equal(args.p_order.total_price,102);assert.equal(args.p_order.status,'Pending');assert.equal(args.p_order.payment_status,'pending');assert.equal(args.p_payment.payment_method,'cod');assert.equal(args.p_payment.payment_status,'pending');assert.equal(args.p_order.order_details.inventory_consumption[0].quantity,2);});
    await t.test('home pickup requires address and explicit payment, while an optional datetime must be valid and future',async()=>{
      const n=calls.length;
      for(const base of [baseWater,baseLaundry])for(const patch of [{scheduled_at:'not-a-date'},{scheduled_at:'2020-01-01T12:00:00Z'},{scheduled_at:'2099-01-01'},{scheduled_at:'2099-01-01T12:00'},{scheduled_at:'2099-02-30T12:00:00Z'},{pickup_address:'  '},{payment_method:null},{payment_method:''}])assert.equal((await request('/api/orders','POST','customer',{...base,...patch})).status,422,JSON.stringify(patch));
      assert.equal(calls.length,n);
      for(const base of [baseWater,baseLaundry]) for(const scheduled_at of [undefined,null,'']) { const r=await request('/api/orders','POST','customer',{...base,scheduled_at});assert.equal(r.status,201);assert.equal(last().args.p_order.scheduled_at,null); }
      for(const [base,arrangement] of [[baseWater,'walk_in_refill_delivery'],[baseLaundry,'drop_off_home_delivery']]){
        const r=await request('/api/orders','POST','customer',{...base,service_arrangement:arrangement,scheduled_at:null,pickup_address:null,delivery_address:'Test delivery'});assert.equal(r.status,201);assert.equal(last().args.p_order.scheduled_at,null);
        assert.equal((await request('/api/orders','POST','customer',{...base,service_arrangement:arrangement,delivery_address:'  '})).status,422);
      }
      assert.equal((await request('/api/orders','POST','other',baseWater)).status,422);
      assert.equal((await request('/api/orders','POST','customer',{...baseWater,payment_method:'gcash',receipt_url:'https://example.invalid/receipt'})).status,422);
    });
    await t.test('staff can see unscheduled active home pickup and delivery requests',async()=>{const rows=[{...order,id:uid(51),order_details:{service_arrangement:'home_pickup_station_pickup'},scheduled_at:null},{...order,id:uid(52),fulfillment_mode:'delivery',scheduled_at:null},{...order,id:uid(53),fulfillment_mode:'delivery',status:'Cancelled',scheduled_at:null}];tables.orders.push(...rows);try{const r=await request('/api/delivery-schedules','GET','staff');assert.equal(r.status,200);assert.ok(r.body.data.some(o=>o.id===uid(51)));assert.ok(r.body.data.some(o=>o.id===uid(52)));assert.ok(!r.body.data.some(o=>o.id===uid(53)));}finally{tables.orders.splice(-rows.length);}});
    await t.test('GCash submitted state never gets copied into order settlement',async()=>{const r=await request('/api/orders','POST','customer',{...baseWater,payment_method:'gcash',reference_number:'1234567890123'});assert.equal(r.status,201);assert.equal(last().args.p_payment.payment_status,'submitted');assert.equal(last().args.p_order.payment_status,'pending');});
    await t.test('GCash without proof and customer cash are rejected before RPC',async()=>{const n=calls.length;assert.equal((await request('/api/orders','POST','customer',{...baseWater,payment_method:'gcash'})).status,422);assert.equal((await request('/api/orders','POST','customer',{...baseWater,payment_method:'cash'})).status,422);assert.equal(calls.length,n);});
    await t.test('staff walk-in cash and bulk water pricing',async()=>{const r=await request('/api/transactions','POST','staff',{...baseWater,service_id:bulk.id,service_arrangement:'walk_in_refill_pickup',customer_name:'Walk-in',quantity:10,payment_method:'Cash'});assert.equal(r.status,201);assert.equal(last().args.p_order.total_price,100);assert.equal(last().args.p_order.payment_status,'pending');assert.equal(last().args.p_payment.payment_method,'cash');assert.equal(last().args.p_payment.payment_status,'pending');assert.equal(last().args.p_payment.received_by,null);assert.deepEqual(last().args.p_order.order_details.inventory_consumption,[]);});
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
    await t.test('active pickup can return to progress with reason; refund requires staff and note',async()=>{
      const path=`/api/orders/${order.id}`;const original={...order};
      try{order.status='Ready for Station Pickup';
        assert.equal((await request(path,'PATCH','staff',{status:'In Progress'})).status,422);
        assert.equal((await request(path,'PATCH','staff',{status:'In Progress',note:'Pickup delayed'})).status,200);
        assert.equal(last().args.p_note,'Pickup delayed');
        order.payment_status='refunded';assert.equal((await request(path,'PATCH','staff',{status:'Completed'})).status,409);
        const pay=`/api/payments/${uid(41)}/status`;
        assert.equal((await request(pay,'PATCH','customer',{payment_status:'refunded',verification_note:'test'})).status,403);
        assert.equal((await request(pay,'PATCH','staff',{payment_status:'refunded'})).status,422);
        assert.equal((await request(pay,'PATCH','staff',{payment_status:'refunded',verification_note:'Full refund returned'})).status,200);
        assert.equal(last().args.p_payment_status,'refunded');
        assert.equal((await request(path,'PATCH','staff',{status:'Cancelled'})).status,200);
        assert.equal(last().name,'acs_cancel_order');
      }finally{Object.assign(order,original);}
    });
    await t.test('stock aliases share validation and reject invalid input without RPC',async()=>{
      const n=calls.length;
      for(const body of [{direction:'OUT',quantity:true},{direction:'OUT',quantity:2147483648},{direction:'BAD',quantity:2},{direction:'IN',quantity:1,note:{bad:true}}]) assert.equal((await request(`/api/inventory/${product.id}/stock-movements`,'POST','staff',body)).status,422);
      assert.equal(calls.length,n);
      const r=await request(`/api/inventory/${product.id}/restock`,'POST','staff',{quantity:2,note:' test '});assert.equal(r.status,200);assert.equal(last().args.p_direction,'IN');assert.equal(last().args.p_note,'test');
    });
    await t.test('cancelled unpaid payment display is derived in list, detail and order detail',async()=>{
      const original={...order};const payment={id:uid(49),order_id:order.id,payment_status:'pending',amount:51,payment_method:'cod'};
      tables.payments.push(payment);order.status='Cancelled';
      try{
        const list=await request('/api/payments','GET','staff');assert.equal(list.status,200);assert.equal(list.body.data.find(x=>x.id===payment.id).payment_display_status,'cancelled');
        const detail=await request(`/api/payments/${payment.id}`,'GET','staff');assert.equal(detail.status,200);assert.equal(detail.body.data.payment_display_status,'cancelled');assert.equal(detail.body.data.payment_status,'pending');
        const customerDetail=await request(`/api/orders/${order.id}`,'GET','customer');assert.equal(customerDetail.status,200);assert.equal(customerDetail.body.data.payment_display_status,'cancelled');
        assert.equal(payment.payment_status,'pending');
      }finally{Object.assign(order,original);tables.payments.splice(tables.payments.indexOf(payment),1);}
    });
    await t.test('payment verification requires staff and note; sends exact RPC argument names',async()=>{const path=`/api/payments/${uid(41)}/status`;assert.equal((await request(path,'PATCH','customer',{payment_status:'verified',verification_note:'test'})).status,403);assert.equal((await request(path,'PATCH','staff',{payment_status:'rejected'})).status,422);assert.equal((await request(path,'PATCH','staff',{payment_status:'rejected',verification_note:'test'})).status,200);assert.deepEqual(last(),{name:'acs_update_payment_status',args:{p_payment_id:uid(41),p_payment_status:'rejected',p_received_by:staff.id,p_verification_note:'test'}});});
    await t.test('stock movement uses exact helper signature and rejects negative quantity',async()=>{const path=`/api/inventory/${product.id}/stock-movements`;assert.equal((await request(path,'POST','staff',{direction:'OUT',quantity:-1})).status,422);assert.equal((await request(path,'POST','staff',{direction:'OUT',quantity:2})).status,200);assert.equal(last().name,'acs_adjust_inventory_stock');assert.equal(last().args.p_quantity,2);});
    await t.test('PATCH and PUT stock adjustments share atomic stock RPC; absolute overwrite and customer access denied',async()=>{
      const path=`/api/inventory/${product.id}`;
      assert.equal((await request(path,'PATCH','customer',{direction:'IN',quantity:2})).status,403);
      assert.equal((await request(path,'PATCH','staff',{stock_quantity:99})).status,422);
      assert.equal((await request(path,'PATCH','staff',{direction:'IN',quantity:2,unit:'unit'})).status,422);
      for(const method of ['PATCH','PUT']){assert.equal((await request(path,method,'staff',{direction:'IN',quantity:3,note:'receipt'})).status,200);assert.equal(last().name,'acs_adjust_inventory_stock');assert.equal(last().args.p_quantity,3);}
    });
    await t.test('invalid booleans, decimals, phone and references are rejected before transaction RPC',async()=>{
      const n=calls.length;
      for(const body of [{...baseWater,quantity:true},{...baseLaundry,weight_kg:7.123},{...baseWater,payment_method:'gcash',reference_number:'TEST'},{...baseWater,expected_total:1}])assert.ok([422,409].includes((await request('/api/orders','POST','customer',body)).status));
      assert.equal((await request('/api/transactions','POST','staff',{...baseWater,customer_name:'Walk-in',customer_phone:'12345678'})).status,422);
      assert.equal(calls.length,n);
    });
    await t.test('duplicate registration returns friendly HTTP 409 and invalid email rejected',async()=>{
      const r=await request('/api/auth/register','POST','customer',{full_name:'Duplicate Test',email:'test@example.invalid',password:'password123'});assert.equal(r.status,409);assert.match(r.body.message,/already registered/i);
      assert.equal((await request('/api/auth/register','POST','customer',{full_name:'Invalid',email:'bad email',password:'password123'})).status,400);
    });
    await t.test('notification retrieval filters owner and unread event before limit',async()=>{
      tables.audit_logs.push({id:uid(100),user_id:customer.id,entity_type:'notification',details:{event:'customer_notification',order_id:order.id,is_read:false,title:'Order completed'},created_at:'2026-11-29T00:00:00Z'},{id:uid(101),user_id:other.id,entity_type:'notification',details:{event:'customer_notification',is_read:false}},{id:uid(102),user_id:customer.id,entity_type:'notification',details:{event:'customer_notification',is_read:true}});
      try{const r=await request('/api/notifications?unread=true');assert.equal(r.status,200);assert.deepEqual(r.body.data.map(x=>x.id),[uid(100)]);}finally{tables.audit_logs.length=0;}
    });
    await t.test('analytics provides additive service breakdown and verified payment timing, not fabricated printing stats',async()=>{
      const payment={id:uid(110),order_id:order.id,amount:51,payment_status:'verified',created_at:'2026-10-01T00:00:00Z'};tables.payments.push(payment);
      tables.audit_logs.push({id:uid(111),entity_id:payment.id,entity_type:'payment',details:{event:'payment_verification',payment_id:payment.id,payment_status:'verified'},created_at:'2026-11-01T00:00:00Z'});
      try{const r=await request('/api/analytics/revenue?month=2026-11','GET','admin');assert.equal(r.status,200);assert.equal(r.body.total_revenue,51);assert.equal(r.body.service_breakdown.find(x=>x.service==='water').revenue,51);assert.equal(r.body.service_breakdown.find(x=>x.service==='printing').revenue,null);assert.equal(r.body.data[0].month_key,'2026-11');
      const perf=await request('/api/analytics/services','GET','admin');assert.equal(perf.status,200);assert.equal(perf.body.performance.pages_printed,null);}finally{tables.payments.length=0;tables.audit_logs.length=0;}
    });
  }finally{await new Promise(resolve=>server.close(resolve));}
});
