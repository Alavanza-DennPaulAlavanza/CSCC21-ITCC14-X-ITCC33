"""Real Chromium DOM tests, mocked HTTP. No live credentials or URL navigation."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import re,json,os
root=Path(__file__).resolve().parents[3]/'frontend'
uid='00000000-0000-4000-8000-000000000001'
script='''(role)=>{const make=()=>{const m=new Map();return{getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)}};Object.defineProperty(window,'sessionStorage',{value:make()});Object.defineProperty(window,'localStorage',{value:make()});const user={id:'00000000-0000-4000-8000-000000000001',full_name:'Mock '+role,email:role+'@example.invalid',role,is_active:true};sessionStorage.setItem('acs_access_token',role+'-token');sessionStorage.setItem('acs_refresh_token',role+'-refresh');sessionStorage.setItem('acs_user',JSON.stringify(user));localStorage.setItem('acs_access_token','another-account-token');localStorage.setItem('acs_user',JSON.stringify({id:'another',role:'admin'}));window.mock={calls:[],release:null,staff:[{id:'00000000-0000-4000-8000-000000000009',full_name:'Test staff',email:'test@example.invalid',role:'staff',is_active:true}]};window.fetch=async(url,opts={})=>{const path=new URL(url).pathname,method=opts.method||'GET';mock.calls.push([method,path,opts.headers?.Authorization]);const r=(b,s=200)=>new Response(JSON.stringify({success:s<400,...b}),{status:s,headers:{'Content-Type':'application/json'}});if(path==='/api/auth/logout')return new Promise(resolve=>mock.release=()=>resolve(r({session_revoked:true})));if(path==='/api/auth/session'||path==='/api/users/me')return r({user});if(path==='/api/analytics/overview')return r({data:{monthly_revenue:510,active_orders:2,total_customers:5,completed_orders:3}});if(path==='/api/analytics/revenue')return r({service_breakdown:[{service:'water',revenue:510,percentage:100},{service:'laundry',revenue:0,percentage:0},{service:'printing',revenue:null,percentage:null}]});if(path==='/api/analytics/services')return r({performance:{water_gallons_sold:10,laundry_weight_processed_kg:14,pages_printed:null}});if(path==='/api/users/staff')return r({data:mock.staff});if(path.startsWith('/api/users/')&&method==='PATCH'){mock.staff[0].is_active=JSON.parse(opts.body).is_active;return r({data:mock.staff[0]});}if(path==='/api/audit-logs')return r({data:[{id:user.id,action:'Mock event',module:'orders',details:{event:'test'}}],total:1});return r({data:[]});};}'''
def prepare(page,role):
    name={'customer':'customer.html','staff':'staff-dashboard.html','admin':'admin-dashboard.html'}[role]
    html=re.sub(r'<script\b[^>]*>.*?</script>','',(root/name).read_text(),flags=re.S|re.I);html=re.sub(r'<link\b[^>]*>','',html,flags=re.I)
    page.set_content(html,wait_until='domcontentloaded');page.add_style_tag(content=(root/('customerpanel.css' if role=='customer' else 'stylesa.css')).read_text())
    if role in ['customer','staff']:page.add_style_tag(content=(root/'portal-logout.css').read_text())
    if role=='admin':page.add_style_tag(content=(root/'admin-responsive.css').read_text())
    page.evaluate(script,role)
    if role!='customer':page.add_script_tag(content=(root/'script.js').read_text())
    page.add_script_tag(content=(root/'session-logout.js').read_text());page.add_script_tag(content=(root/({'customer':'customer.js','staff':'staff-api.js','admin':'admin-api.js'}[role])).read_text())
    if role=='customer':
        page.add_script_tag(content=(root/'acs-config.js').read_text());page.add_script_tag(content=(root/'customer-support.js').read_text())
    page.evaluate("document.dispatchEvent(new Event('DOMContentLoaded'));window.dispatchEvent(new Event('DOMContentLoaded'))")
    if role=='customer':page.wait_for_function('customerReady')
    elif role=='staff':page.wait_for_function("document.querySelector('.user-name').textContent==='Mock staff'")
    else:page.wait_for_function("document.getElementById('admin-active_orders').textContent==='2'")
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or '/usr/bin/chromium',args=['--no-sandbox'],headless=True)
    # independent browser contexts mirror normal + incognito windows
    for role in (['customer','staff'] if os.getenv('ACS_SKIP_ADMIN')=='1' or not (root/'admin-api.js').exists() else ['customer','staff','admin']):
        context=browser.new_context(viewport={'width':1280,'height':800});page=context.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
        prepare(page,role)
        if role=='customer':
            page.evaluate("customerToast('Order in progress','blue')");toast=page.locator('#acs-customer-toast');toast.wait_for();box=toast.bounding_box();assert abs(box['x']+box['width']/2-640)<1
            page.set_viewport_size({'width':375,'height':760});box=toast.bounding_box();assert abs(box['x']+box['width']/2-187.5)<1 and box['width']<=343;toast.locator('button').click();print('PASS: toast centered at desktop and mobile widths')
        elif role=='staff':
            page.set_viewport_size({'width':375,'height':760});page.evaluate("showSection('inventory',null)");assert page.evaluate('document.documentElement.scrollWidth <= innerWidth+1');print('PASS: Staff narrow viewport has no document-level horizontal overflow')
        else:
            assert page.locator('#admin-revenue-printing').inner_text()=='Not tracked';assert '14 kg'==page.locator('#admin-laundry_weight_processed_kg').inner_text()
            page.evaluate("showSection('staff-mgmt',null)");page.locator('#admin-staff-body').get_by_text('Test staff').wait_for();page.on('dialog',lambda dialog:dialog.accept());page.locator('[data-admin-toggle]').click();page.locator('#admin-staff-body').get_by_text('Inactive').wait_for();page.evaluate("showSection('audit-logs',null)");page.locator('#admin-audit-body').get_by_text('Mock event').wait_for();print('PASS: Admin analytics, staff status change, and audit UI use actual route names')
        button=page.locator('.logout-btn').first
        button.click();modal=page.locator('#logout-modal-backdrop' if role=='customer' else '#logout-modal');modal.wait_for();page.wait_for_function('mock.release!==null')
        sign=modal.get_by_text('Sign Back In',exact=True);assert not sign.is_visible();assert page.evaluate("sessionStorage.getItem('acs_access_token')") == role+'-token';assert page.evaluate("mock.calls.filter(x=>x[1]==='/api/auth/logout').length") == 1
        page.evaluate('mock.release()');sign.wait_for();assert 'You have logged out' in modal.inner_text();assert page.evaluate("sessionStorage.getItem('acs_access_token')") is None;assert page.evaluate("localStorage.getItem('acs_access_token')")=='another-account-token';assert page.evaluate("mock.calls.find(x=>x[1]==='/api/auth/logout')[2]")==f'Bearer {role}-token';assert not errors,errors;print(f'PASS: {role} waits for server logout, displays modal, clears only its own session');context.close()
    browser.close()
