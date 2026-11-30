from playwright.sync_api import sync_playwright
from pathlib import Path
import re,json
from datetime import datetime,timedelta
root=Path(__file__).resolve().parents[3] / 'frontend'
html=(root/'customer.html').read_text()
# Use real browser DOM with local HTML and scripts inlined; managed Chrome disallows URL navigation.
html=re.sub(r'<script\b[^>]*>.*?</script>','',html,flags=re.S|re.I)
html=re.sub(r'<link\b[^>]*>','',html,flags=re.I)
uid=lambda n:f'00000000-0000-4000-8000-{n:012d}'
user={'id':uid(1),'role':'customer','full_name':'Test Customer','phone':'09123456789','email':'customer@example.invalid','default_address':'Test street'}
water={'id':uid(10),'item_name':'New gallon','service_type':'Water','category':'Water Product','unit':'unit','selling_price':51,'stock_quantity':1,'availability':True,'catalog_kind':'water_product','stock_tracked':True}
laundry={'id':uid(11),'item_name':'Wash & Fold','service_type':'Laundry','unit':'load','selling_price':180,'stock_quantity':0,'availability':True,'catalog_kind':'laundry_service','stock_tracked':False}
ariel={'id':uid(12),'item_name':'Ariel','service_type':'Laundry','category':'Detergent','unit':'selection','selling_price':0,'stock_quantity':6,'availability':True,'catalog_kind':'detergent','stock_tracked':True}
setup='''(()=>{const make=()=>{const m=new Map;return{getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)}};Object.defineProperty(window,'sessionStorage',{value:make()});Object.defineProperty(window,'localStorage',{value:make()});
const user=USER,water=WATER,laundry=LAUNDRY,ariel=ARIEL;sessionStorage.setItem('acs_access_token','initial');sessionStorage.setItem('acs_refresh_token','refresh');sessionStorage.setItem('acs_user',JSON.stringify(user));
window.mock={user,water,laundry,ariel,notifs:[],read:[],allow:'initial',refreshes:0,orders:0,passwordOk:false,orderStatus:'Pending',requests:[]};
window.fetch=async (url,opts={})=>{const path=url.replace('http://localhost:3000','');const method=opts.method||'GET';const m=mock;m.requests.push([method,path]);const r=(b,s=200)=>new Response(JSON.stringify(b),{status:s,headers:{'Content-Type':'application/json'}});
if(path==='/api/auth/refresh'){m.refreshes++;m.allow='new';return r({success:true,access_token:'new',refresh_token:'refresh2'})}
if(path.startsWith('/api/services'))return r({success:true,data:[water,laundry,ariel]});
if(opts.headers?.Authorization!=='Bearer '+m.allow)return r({success:false,message:'Invalid or expired access token.'},401);
if(path==='/api/users/me')return r({success:true,user});
if(path==='/api/users/me/password')return m.passwordOk?r({success:true}):r({success:false,code:'CURRENT_PASSWORD_INVALID',message:'Current password is incorrect.'},401);
if(path.startsWith('/api/notifications')){if(method==='PATCH'){m.read.push(path.split('/')[3]);return r({success:true})}return r({success:true,data:m.notifs.filter(n=>!m.read.includes(n.id))})}
if(path==='/api/orders'&&method==='POST'){m.orders++;water.stock_quantity=0;return r({success:true,data:{id:ORDER}},201)}
if(path==='/api/orders')return r({success:true,data:[{id:ORDER,service_type:'Water',status:m.orderStatus,service_arrangement:'home_pickup_station_pickup'}]});
if(path==='/api/auth/logout')return r({success:true});return r({success:false,message:'not mocked'},404);};})();'''
for k,v in [('USER',user),('WATER',water),('LAUNDRY',laundry),('ARIEL',ariel),('ORDER',uid(20))]:setup=setup.replace(k,json.dumps(v))
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=__import__('os').environ.get('CHROMIUM_PATH') or '/usr/bin/chromium',args=['--no-sandbox'],headless=True);page=b.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
 page.set_content(html,wait_until='domcontentloaded');page.add_style_tag(content=(root/'customerpanel.css').read_text());page.evaluate(setup)
 source=(root/'customer.js').read_text()
 # Intercept only final navigation so we can verify cleared storage and login message on about:blank.
 source=source.replace("window.location.replace('./index.html')","window.__redirected='./index.html'")
 page.add_script_tag(content=(root/'session-logout.js').read_text());page.add_script_tag(content=source);page.evaluate("document.dispatchEvent(new Event('DOMContentLoaded'))")
 page.wait_for_function("waterServices.length===1",timeout=5000)
 page.evaluate("selectServiceTab('water');document.getElementById('waterDeliveryToggle').value='home_pickup_station_pickup';toggleSchedule('water')")
 page.locator('#waterType').select_option(water['id']);page.locator('#waterPickupAddress').fill('Test pickup');page.locator('#waterNotes').fill('Keep draft')
 page.evaluate('mock.water.stock_quantity=0');page.wait_for_function("document.getElementById('waterType').selectedOptions[0].disabled",timeout=10000)
 assert page.locator('#waterNotes').input_value()=='Keep draft';assert page.locator('#waterPickupAddress').input_value()=='Test pickup'
 page.evaluate('mock.water.stock_quantity=6');page.wait_for_function("!document.getElementById('waterType').selectedOptions[0].disabled && document.getElementById('waterType').value!==''",timeout=10000)
 assert page.locator('#waterType').input_value()==water['id'];print('PASS: live stock depletion and restocking preserve booking draft')
 page.evaluate('mock.water.selling_price=65');page.wait_for_function("document.getElementById('waterDisplayTotal').textContent.includes('65.00')",timeout=10000)
 page.evaluate("selectServiceTab('laundry')");page.locator('#laundryService').select_option(laundry['id']);page.locator('#laundryLoads').fill('7.1');assert '360.00' in page.locator('#laundryDisplayTotal').inner_text();assert '2 loads' in page.locator('#laundry-load-hint').inner_text();print('PASS: live price update and 7.1 kg = two loads')
 def notify(id,order,title,stamp):page.evaluate('(n)=>mock.notifs.push(n)',{'id':uid(id),'order_id':uid(order),'title':title,'created_at':f'2026-11-30T01:00:{stamp:02}Z'})
 notify(30,20,'Order Pending',0);notify(31,20,'Order In Progress',1)
 page.locator('#acs-customer-toast.acs-toast-blue').wait_for(timeout=10000);assert 'Order in progress' in page.locator('#acs-customer-toast').inner_text();assert page.locator('#acs-customer-toast').count()==1
 page.wait_for_function("document.getElementById('acs-customer-toast').hidden",timeout=8000);assert set(page.evaluate('mock.read'))>={uid(30),uid(31)}
 notify(32,20,'Order Completed',2);page.locator('#acs-customer-toast.acs-toast-green').wait_for(timeout=10000);page.locator('#acs-customer-toast button').click()
 notify(33,21,'Order Cancelled',3);page.locator('#acs-customer-toast.acs-toast-red').wait_for(timeout=10000);page.locator('#acs-customer-toast button').click();print('PASS: global toast, blue/green/red, coalescing, single node, acknowledgement and dismissal')
 page.evaluate("selectServiceTab('water')");page.locator('#waterType').select_option(water['id']);page.locator('#waterPickupAddress').fill('Test pickup');assert page.locator('#waterScheduledAt').get_attribute('required') is None;page.locator('#waterScheduledAt').fill('');page.locator('#submit-water-order').click();page.locator('#acs-customer-toast.acs-toast-orange').wait_for(timeout=10000);assert page.evaluate('mock.orders')==1;page.locator('#acs-customer-toast button').click();assert page.locator('#waterType').input_value()=='';print('PASS: successful pending order orange, selection cleared')
 page.evaluate("mock.allow='expired'");page.wait_for_function("sessionStorage.getItem('acs_access_token')==='new'",timeout=10000);assert page.evaluate('mock.refreshes')==1;print('PASS: auto-refresh token')
 page.evaluate("switchView('account-settings')");page.locator('#customer-current-password').fill('wrongpassword');page.locator('#customer-new-password').fill('newpassword');page.locator('#save-customer-profile').click();page.locator('#acs-customer-toast.acs-toast-red').wait_for(timeout=10000);assert 'Current password is incorrect' in page.locator('#acs-customer-toast').inner_text();assert page.evaluate('mock.refreshes')==1;page.locator('#acs-customer-toast button').click()
 page.evaluate('mock.passwordOk=true');page.locator('#save-customer-profile').click();page.wait_for_function("window.__redirected==='./index.html'",timeout=10000);assert page.evaluate("sessionStorage.getItem('acs_access_token')") is None;assert 'Password changed successfully' in page.evaluate("sessionStorage.getItem('acs_login_notice')");print('PASS: password rejection retains session; successful change clears and redirects (navigation intercepted)')
 assert not errors,errors;print('PASS: no uncaught JS errors');b.close()
