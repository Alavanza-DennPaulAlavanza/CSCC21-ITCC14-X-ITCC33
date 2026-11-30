"""Compare actual sign-in / sign-out modal geometry in Chromium (offline)."""
from pathlib import Path
from playwright.sync_api import sync_playwright
import os,re
root=Path(__file__).resolve().parents[3]/'frontend'
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH') or '/usr/bin/chromium',args=['--no-sandbox']);
 for w in (1280,375):
  sizes=[]
  for name,css,selector in [('index.html','style.css','#signin-modal-backdrop'),('staff-dashboard.html','stylesa.css','#logout-modal'),('customer.html','customerpanel.css','#logout-modal-backdrop')]:
   page=b.new_page(viewport={'width':w,'height':800});html=re.sub(r'<script\b[^>]*>.*?</script>','',(root/name).read_text(),flags=re.S|re.I);html=re.sub(r'<link\b[^>]*>','',html,flags=re.I);page.set_content(html);page.add_style_tag(content=(root/css).read_text());
   if name!='index.html':page.add_style_tag(content=(root/'portal-logout.css').read_text())
   page.locator(selector).evaluate("e=>{e.hidden=false;e.classList.add('active');e.querySelectorAll('[hidden]').forEach(c=>c.hidden=false)}");page.wait_for_timeout(250);card=page.locator(selector+' .logout-modal-card');box=card.bounding_box();button=card.locator('.logout-signin-btn').bounding_box();sizes.append((box,button));page.close()
  reference,refbutton=sizes[1]
  for box,button in sizes[2:]:
   assert abs(box['width']-reference['width'])<1 and abs(box['height']-reference['height'])<1 and abs(button['width']-refbutton['width'])<1 and abs(button['height']-refbutton['height'])<1,(w,box,button,reference,refbutton)
   assert box['x']>=0 and box['x']+box['width']<=w
  print(f'PASS: Customer and Staff sign-out dialogs have matching card and button dimensions at {w}px')
 b.close()
