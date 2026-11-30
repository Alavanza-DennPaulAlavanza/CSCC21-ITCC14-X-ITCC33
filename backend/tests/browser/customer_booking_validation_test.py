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
if(path==='/api/orders'&&method==='POST'){m.orders++;m.lastOrder=JSON.parse(opts.body);water.stock_quantity=0;return r({success:true,data:{id:ORDER}},201)}
if(path==='/api/orders')return r({success:true,data:[{id:ORDER,service_type:'Water',status:m.orderStatus,service_arrangement:'home_pickup_station_pickup'}]});
if(path==='/api/auth/logout')return r({success:true});return r({success:false,message:'not mocked'},404);};})();'''
for k,v in [('USER',user),('WATER',water),('LAUNDRY',laundry),('ARIEL',ariel),('ORDER',uid(20))]:setup=setup.replace(k,json.dumps(v))
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path=__import__('os').environ.get('CHROMIUM_PATH') or '/usr/bin/chromium',args=['--no-sandbox'],headless=True);page=b.new_page(viewport={'width':390,'height':844});errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
 page.set_content(html,wait_until='domcontentloaded');page.add_style_tag(content=(root/'customerpanel.css').read_text());page.evaluate(setup)
 page.add_script_tag(content=(root/'session-logout.js').read_text());page.add_script_tag(content=(root/'customer.js').read_text());page.evaluate("document.dispatchEvent(new Event('DOMContentLoaded'))")
 page.wait_for_function("window.acsCustomer && waterServices.length===1 && laundryServices.length===1",timeout=10000)
 future=(datetime.now()+timedelta(days=3)).strftime('%Y-%m-%dT%H:%M')
 def reject(button,text):
  before=page.evaluate('mock.orders');page.locator(button).click();page.locator('#acs-customer-toast.acs-toast-red').wait_for(timeout=5000);assert text in page.locator('#acs-customer-toast').inner_text();assert page.evaluate('mock.orders')==before;page.locator('#acs-customer-toast button').click()
 page.evaluate("selectServiceTab('water')");page.locator('#waterType').select_option(water['id']);page.locator('#waterDeliveryToggle').select_option('home_pickup_delivery');assert page.locator('#waterScheduledAt').get_attribute('required') is None
 reject('#submit-water-order','pickup address');page.locator('#waterPickupAddress').fill('Test pickup');reject('#submit-water-order','delivery address');page.locator('#waterDeliveryAddress').fill('Test delivery');page.locator('#waterScheduledAt').fill('');page.locator('#waterPaymentMethod').select_option('GCash Online Payment');reject('#submit-water-order','GCash reference');page.locator('#waterPaymentMethod').select_option('Cash on Delivery (COD)');page.locator('#submit-water-order').click();page.locator('#acs-customer-toast.acs-toast-orange').wait_for(timeout=10000);assert page.evaluate('mock.orders')==1;assert page.evaluate('mock.lastOrder.scheduled_at') is None;page.locator('#acs-customer-toast button').click();print('PASS: Water missing addresses and GCash proof blocked; home pickup succeeds without schedule')
 page.evaluate("selectServiceTab('laundry')");page.locator('#laundryService').select_option(laundry['id']);page.locator('#laundryDeliveryToggle').select_option('home_pickup_return_delivery');reject('#submit-laundry-order','pickup address');page.locator('#laundryPickupAddress').fill('Test pickup');reject('#submit-laundry-order','delivery address');page.locator('#laundryDeliveryAddress').fill('Test delivery');assert page.locator('#laundryScheduledAt').get_attribute('required') is None;page.locator('#laundryScheduledAt').fill('');page.locator('#laundryBleach').select_option('true');reject('#submit-laundry-order','bleach product');page.locator('#laundryBleach').select_option('false');page.locator('#submit-laundry-order').click();page.locator('#acs-customer-toast.acs-toast-orange').wait_for(timeout=10000);assert page.evaluate('mock.orders')==2;assert page.evaluate('mock.lastOrder.scheduled_at') is None;print('PASS: Laundry requires applicable addresses and accepts home pickup without schedule')
 assert not errors,errors;b.close()
