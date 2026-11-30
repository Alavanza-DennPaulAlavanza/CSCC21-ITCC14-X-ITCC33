'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../../frontend/staff-api.js'),'utf8');
const inventory={id:'00000000-0000-4000-8000-000000000001',item_name:'Test detergent',service_type:'Laundry',stock_quantity:5,stock_tracked:true};
function harness(fetchImpl) {
  const calls=[], notifications=[], closed=[], opened=[];
  const nodes=new Map();
  const msg={textContent:'',className:''};nodes.set('#staff-message',msg);
  const document={querySelector:k=>nodes.get(k)||null,getElementById:()=>null};
  const storage={getItem:()=> 'test-token',setItem(){},removeItem(){}};
  const window={addEventListener(){},location:{}};
  const context={window,document,localStorage:storage,sessionStorage:storage,FormData:class{constructor(form){this.values=form.values;}get(k){return this.values[k]??null;}},fetch:async (url,opts)=>{calls.push({url,opts});return fetchImpl(url,opts);},setTimeout:()=>0,clearTimeout(){},openModal:id=>opened.push(id),closeModal:id=>closed.push(id),confirm:()=>true,prompt:()=>'',alert:msg=>notifications.push(msg),console,URL};
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.__test={state,submitStock,submitInventory,submitService,submitWalkIn,submitCustomerInvite,validNext,configureStockModal,changeOrderStatus};})();'),context);
  const t=window.__test;t.state.inventory=[inventory];
  return {t,calls,nodes,msg,closed,opened,notifications};
}
function response(data=[], status=200) {return {ok:status>=200&&status<300,status,json:async()=>status>=400?{success:false,message:'Stock request failed.'}:{success:true,data}};}
function form(values){const submit={disabled:false};return {values,submit,resetCount:0,querySelectorAll:()=>[submit],reset(){this.resetCount++;}};}
function event(f){return {currentTarget:f,preventDefault(){}};}

test('stock submit survives Event.currentTarget clearing and prevents concurrent duplicate submit',async()=>{
  let release;const deferred=new Promise(r=>release=r);
  const h=harness((url,opts)=>opts.method==='PATCH'?deferred:Promise.resolve(response(url.endsWith('/api/inventory/'+inventory.id)?inventory:[])));
  const f=form({item_id:inventory.id,direction:'IN',quantity:'3',note:'Test only'}), ev=event(f);
  const first=h.t.submitStock(ev);ev.currentTarget=null;
  assert.equal(f.submit.disabled,true);
  await h.t.submitStock(event(f));assert.equal(h.calls.length,1);
  release(response({...inventory,stock_quantity:8}));await first;
  assert.equal(f.resetCount,1);assert.equal(f.submit.disabled,false);
  assert.equal(h.msg.textContent,'Stock restocked successfully.');
  assert.equal(h.calls.filter(c=>c.opts.method==='PATCH').length,1);
  assert.deepEqual(JSON.parse(h.calls.find(c=>c.opts.method==='PATCH').opts.body),{direction:'IN',quantity:3,note:'Test only'});
  assert.deepEqual(h.closed,['log-usage-modal']);
  assert.ok(h.calls.some(c=>c.url.endsWith('/api/inventory/movements')));
  assert.ok(h.calls.some(c=>c.url.endsWith('/api/services')));
});

test('failed stock request keeps form and refreshes live inventory before retry',async()=>{
  const h=harness((url,opts)=>Promise.resolve(opts.method==='PATCH'?response(null,409):response(url.endsWith('/api/inventory/'+inventory.id)?inventory:[])));
  const f=form({item_id:inventory.id,direction:'OUT',quantity:'2'}), ev=event(f);
  const pending=h.t.submitStock(ev);ev.currentTarget=null;await pending;
  assert.equal(f.resetCount,0);assert.equal(f.submit.disabled,false);assert.deepEqual(h.closed,[]);
  assert.match(h.msg.textContent,/Check the current stock and movement history before retrying/);
  assert.ok(h.calls.some(c=>c.url.endsWith('/api/inventory/movements')));
});

test('add supply, add service, customer invitation capture form before awaiting',async()=>{
  for(const [method,url] of [['submitInventory','/api/inventory'],['submitService','/api/services'],['submitCustomerInvite','/api/users']]){
    let resolve;const h=harness((u,opts)=>opts.method==='POST'?new Promise(r=>{resolve=r}):Promise.resolve(response([])));
    h.t.state.user={role:'admin'};const f=form({item_name:'Test',service_type:'Laundry',unit:'load',stock_quantity:'1',selling_price:'180',full_name:'Test Person',email:'test@example.invalid'});
    const ev=event(f);const pending=h.t[method](ev);ev.currentTarget=null;resolve(response({id:'test'}));await pending;
    assert.ok(h.calls[0].url.endsWith(url));assert.equal(f.resetCount,1);assert.equal(f.submit.disabled,false);assert.match(h.msg.className,/success/);
  }
});

test('status choices allow eligible started cancellation and only matching fulfillment options',()=>{
  const h=harness(async()=>response());
  const choice=o=>Array.from(h.t.validNext(o));
  const base={id:'one',status:'In Progress',payment_status:'pending',fulfillment_mode:'station_pickup'};
  assert.deepEqual(choice(base),['Ready for Station Pickup','Completed','Cancelled']);
  assert.deepEqual(choice({...base,fulfillment_mode:'delivery'}),['Out for Delivery','Completed','Cancelled']);
  assert.deepEqual(choice({...base,status:'Ready for Station Pickup'}),['In Progress','Completed','Cancelled']);
  assert.deepEqual(choice({...base,status:'Out for Delivery'}),['In Progress','Completed','Cancelled']);
  assert.deepEqual(choice({...base,status:'Completed'}),[]);
  assert.deepEqual(choice({...base,status:'Cancelled'}),[]);
  assert.ok(choice({...base,payment_status:'paid'}).includes('Cancelled'));
  assert.deepEqual(choice({...base,payment_status:'refunded'}),['Cancelled']);
  h.t.state.payments=[{order_id:'one',payment_status:'submitted'}];assert.ok(choice(base).includes('Cancelled'));
  assert.ok(choice({...base,payment:{payment_status:'rejected'}}).includes('Cancelled'));
});

test('restock modal mode cannot leak into Record Usage',()=>{
  const h=harness(async()=>response());
  const direction={value:'OUT'}, category={value:'Water'}, itemSelect={value:''}, title={textContent:''}, label={textContent:''}, button={textContent:''};
  const f={reset(){direction.value='OUT';itemSelect.value='';},elements:{namedItem:k=>k==='direction'?direction:category}};
  h.nodes.set('#stock-movement-form',f);h.nodes.set('#movement-item-id',itemSelect);h.nodes.set('#log-usage-modal h3',title);h.nodes.set('#stock-movement-form button[type="submit"]',button);h.nodes.set('#stock-movement-form [name="quantity"]',{parentElement:{querySelector:()=>label}});
  h.t.configureStockModal('IN',inventory.id);assert.equal(direction.value,'IN');assert.equal(category.value,'Laundry');assert.equal(label.textContent,'Quantity to Restock');
  h.t.configureStockModal('OUT');assert.equal(direction.value,'OUT');assert.equal(itemSelect.value,'');assert.equal(button.textContent,'Confirm Deduction');assert.equal(label.textContent,'Quantity Used (to Deduct)');
});
