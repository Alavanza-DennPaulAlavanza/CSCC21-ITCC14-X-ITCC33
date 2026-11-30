"""Browser workflow with simulated API responses. Does not execute Supabase RPCs."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import re, os
root=Path(__file__).resolve().parents[3]/'frontend'
html=re.sub(r'<script\b[^>]*>.*?</script>','',(root/'staff-dashboard.html').read_text(),flags=re.S|re.I)
html=re.sub(r'<link\b[^>]*>','',html,flags=re.I)
setup=r'''(()=>{
const make=()=>{const m=new Map();return{getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)}};
Object.defineProperty(window,'sessionStorage',{value:make()});Object.defineProperty(window,'localStorage',{value:make()});
const user={id:'staff',role:'staff',full_name:'Test Staff'};sessionStorage.setItem('acs_access_token','staff-token');sessionStorage.setItem('acs_refresh_token','refresh');sessionStorage.setItem('acs_user',JSON.stringify(user));
const uid=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const records=[['Cancelled','pending'],['Pending','pending'],['Pending','submitted'],['Ready for Station Pickup','verified']].map(([status,payment_status],i)=>({id:uid(i+10),status,service_type:'Water',fulfillment_mode:'station_pickup',transaction_source:'Online',customer_name:`Customer ${i}`,total_price:52,payment_status:payment_status==='verified'?'paid':'pending',payment:{id:uid(i+20),order_id:uid(i+10),payment_status,payment_method:'cod',amount:52}}));
const item={id:uid(90),item_name:'Water refill',service_type:'Water',unit:'gallon',selling_price:15,availability:false,stock_tracked:false,catalog_kind:'water_refill'};
window.mock={records,item,calls:[]};
window.fetch=async(url,opt={})=>{const path=new URL(url).pathname, method=opt.method||'GET';mock.calls.push([method,path,opt.body]);const response=(data,status=200)=>new Response(JSON.stringify({success:status<400,...data}),{status,headers:{'Content-Type':'application/json'}});
if(path==='/api/auth/session')return response({user});
if(path==='/api/transactions')return response({data:records});
if(path==='/api/payments')return response({data:records.map(o=>({...o.payment,order_status:o.status,customer_name:o.customer_name,service_type:o.service_type,transaction_source:o.transaction_source}))});
const pay=records.find(o=>path===`/api/payments/${o.payment.id}`||path===`/api/payments/${o.payment.id}/status`);
if(pay){if(method==='PATCH'){const b=JSON.parse(opt.body);pay.payment.payment_status=b.payment_status;pay.payment_status=b.payment_status==='verified'?'paid':b.payment_status==='refunded'?'refunded':'pending';}return response({data:pay.payment});}
const ord=records.find(o=>path===`/api/orders/${o.id}`);
if(ord){if(method==='PATCH'){const b=JSON.parse(opt.body);if(b.status==='Cancelled'&&ord.payment_status==='paid')return response({message:'Refund required'},409);ord.status=b.status;}return response({data:ord});}
if(path==='/api/services')return response({data:[item]});if(path===`/api/services/${item.id}`){if(method==='PATCH')Object.assign(item,JSON.parse(opt.body));return response({data:item});}
return response({data:[]});};})();'''
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or '/usr/bin/chromium',args=['--no-sandbox']);page=b.new_page(viewport={'width':1280,'height':800});errors=[];page.on('pageerror',lambda e:errors.append(str(e)));page.on('dialog',lambda d:d.accept())
 page.set_content(html);page.add_style_tag(content=(root/'stylesa.css').read_text());page.add_style_tag(content=(root/'portal-logout.css').read_text());page.evaluate(setup)
 for js in ['script.js','session-logout.js','staff-api.js']:page.add_script_tag(content=(root/js).read_text())
 page.evaluate("window.dispatchEvent(new Event('DOMContentLoaded'))");page.wait_for_function("document.querySelector('.user-name').textContent==='Test Staff'")
 link=page.locator('#staff-chat-link');assert link.is_visible() and link.get_attribute('href')=='https://dashboard.tawk.to/' and link.get_attribute('target')=='_blank';
 for width,height in [(1280,800),(375,812)]:
  page.set_viewport_size({'width':width,'height':height});box=link.bounding_box();assert box and width-box['x']-box['width']<32 and height-box['y']-box['height']<32;assert box['width']==box['height'];assert link.evaluate('(el)=>getComputedStyle(el).position')=='fixed'
 page.set_viewport_size({'width':1280,'height':800});print('PASS: authenticated floating Staff chat circle opens external agent dashboard at desktop/mobile widths')
 page.evaluate("showSection('payments',null)");page.locator('#payments-table-body').get_by_text('Cancelled',exact=True).wait_for();page.locator('#payments-status-filter').select_option('pending');assert page.locator('#payments-table-body tr').count()==2;assert 'Customer 1' in page.locator('#payments-table-body').inner_text();assert 'Customer 2' in page.locator('#payments-table-body').inner_text();assert 'Customer 0' not in page.locator('#payments-table-body').inner_text();assert page.locator('#payments-status-filter option').all_text_contents()==['All Payment Statuses','Pending','Verified','Rejected','Refunded'];print('PASS: cancelled unpaid not shown under Pending filter')
 page.locator('#payments-status-filter').select_option('ALL');row=lambda n:page.locator('#payments-table-body tr').filter(has_text=f'Customer {n}')
 row(1).get_by_role('button',name='Review',exact=True).click();page.locator('#payment-verification-note').fill('Received cash');page.locator('#verify-payment-btn').click();page.locator('#refund-payment-btn').wait_for();assert page.evaluate("mock.records[1].payment.payment_status==='verified'");page.locator('#payment-verification-note').fill('Returned full cash amount');page.locator('#refund-payment-btn').click();page.locator('.cancel-order-btn').wait_for();page.locator('.cancel-order-btn').click();page.wait_for_function("mock.records[1].status==='Cancelled'");row(1).get_by_text('Refunded').wait_for();print('PASS: verify -> record full refund -> cancel using real frontend API calls')
 row(2).get_by_role('button',name='Review',exact=True).click();page.locator('#payment-verification-note').fill('Invalid receipt');page.locator('#reject-payment-btn').click();page.locator('.cancel-order-btn').wait_for();page.locator('.cancel-order-btn').click();page.wait_for_function("mock.records[2].status==='Cancelled'");row(2).get_by_text('Cancelled',exact=True).wait_for();assert page.evaluate("mock.records[2].payment.payment_status==='rejected'");print('PASS: reject -> cancel closes unpaid without manufacturing refund')
 page.evaluate("showSection('services',null)");page.locator('#services-grid').get_by_text('Unavailable').wait_for();page.locator('.toggle-service-availability').click();page.wait_for_function('mock.item.availability===true');page.locator('#services-grid').get_by_text('Available',exact=True).wait_for();print('PASS: disabled catalog visible to staff and re-enabled with detail GET and PATCH')
 assert not errors, errors;b.close()
