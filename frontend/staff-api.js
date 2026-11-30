'use strict';
(() => {
  const API_BASE = window.ACS_API_BASE || 'http://localhost:3000';
  const TOKEN_KEY = 'acs_access_token';
  const USER_KEY = 'acs_user';
  const REFRESH_KEY = 'acs_refresh_token';
  const state = { user: null, orders: [], payments: [], services: [], customers: [], schedules: [], inventory: [], movements: [], loaded: new Set() };
  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
  const money = value => Number(value || 0).toLocaleString('en-PH', { style:'currency', currency:'PHP' });
  const shortId = value => String(value || '').slice(0, 8).toUpperCase();
  const slug = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const token = () => sessionStorage.getItem(TOKEN_KEY) || '';
  let staffLoggingOut=false,staffStopped=false, staffSyncTimer, staffSyncRunning=false;

  function message(text, kind = '') {
    const node = $('#staff-message');
    if (!node) return;
    node.textContent = text;
    node.className = `staff-message show ${kind}`;
    clearTimeout(message.timer);
    message.timer = setTimeout(() => { node.className = 'staff-message'; }, 6500);
  }
  let refreshInFlight = null;
  async function refreshAccessToken() {
    if (refreshInFlight) return refreshInFlight;
    const oldToken=token();
    const refreshToken = sessionStorage.getItem(REFRESH_KEY);
    if (!refreshToken) return false;
    refreshInFlight = (async () => {
      try {
        const response = await fetch(`${API_BASE}/api/auth/refresh`, {
          method:'POST', headers:{'Content-Type':'application/json'},
          ...(typeof AbortSignal!=='undefined'?{signal:AbortSignal.timeout(10000)}:{}),body:JSON.stringify({ refresh_token:refreshToken })
        });
        const payload = await response.json().catch(()=>({}));
        if(response.status===401||response.status===400)return false;
        if(!response.ok)throw new Error('Session refresh temporarily unavailable.');
        if(staffStopped||token()!==oldToken||!payload.access_token||!payload.refresh_token)return false;
        
        sessionStorage.setItem(TOKEN_KEY,payload.access_token);
        if(payload.refresh_token)sessionStorage.setItem(REFRESH_KEY,payload.refresh_token);
        return true;
      } finally { refreshInFlight = null; }
    })();
    return refreshInFlight;
  }
  async function api(path, options = {}, allowRefresh = true) {
    if(staffStopped||staffLoggingOut)throw new Error('Session is ending.');
    const headers = { 'Content-Type':'application/json', ...(options.headers || {}) };
    const usedToken=token();if(usedToken)headers.Authorization=`Bearer ${usedToken}`;
    let response;
    try { response = await fetch(`${API_BASE}${path}`, { ...(typeof AbortSignal!=='undefined'?{signal:AbortSignal.timeout(20000)}:{}),...options, headers, cache:'no-store' }); }
    catch (_) { throw new Error(`Cannot reach ${API_BASE}. Start the backend with npm start.`); }
    if (response.status === 401 && allowRefresh && !staffStopped && !staffLoggingOut && ((token()&&token()!==usedToken)||await refreshAccessToken())) return api(path, options, false);
    const payload = await response.json().catch(() => ({}));
    if(staffStopped||staffLoggingOut)throw new Error('Session is ending.');
    if (!staffLoggingOut && (response.status === 401 || (response.status === 403 && /deactivated|no accessible profile|no recognized application role/i.test(payload.message||'')))) {
      staffStopped=true;clearTimeout(staffSyncTimer);clearStaffSession();
      sessionStorage.setItem('acs_login_notice',payload.message||'Session expired. Please sign in again.');
      window.location.href = './index.html';
      throw new Error('Your session expired. Please sign in again.');
    }
    if (!response.ok || payload.success === false) throw new Error([payload.message,...(Array.isArray(payload.errors)?payload.errors:[])].filter(Boolean).join(' ') || `Request failed (${response.status}).`);
    return payload;
  }
  function clearStaffSession(){const old=token();if(old&&localStorage.getItem(TOKEN_KEY)===old){for(const k of [TOKEN_KEY,REFRESH_KEY,USER_KEY])localStorage.removeItem(k);}for(const k of [TOKEN_KEY,REFRESH_KEY,USER_KEY])sessionStorage.removeItem(k);}
  function statusBadge(value) {
    const raw = String(value || 'Unknown');
    const text = raw.charAt(0).toUpperCase()+raw.slice(1);
    const key = slug(raw);
    return `<span class="status-badge ${esc(key)}">${esc(text)}</span>`;
  }
  function displayPayment(orderStatus, raw) {
    const payment=String(raw||'unknown').toLowerCase();
    if(orderStatus==='Cancelled'&&['pending','rejected','submitted'].includes(payment))return 'cancelled';
    if(payment==='submitted')return 'pending';
    if(payment==='paid')return 'verified';
    return payment;
  }
  function addModal(id, title, body) {
    if (document.getElementById(id)) return;
    const wrap = document.createElement('div');
    wrap.className = 'modal-overlay'; wrap.id = id;
    wrap.innerHTML = `<div class="modal-card"><div class="modal-header"><h3>${esc(title)}</h3><button type="button" class="close-btn" data-close-modal="${id}">&times;</button></div>${body}</div>`;
    document.body.appendChild(wrap);
  }
  function buildModals() {
    addModal('new-order-modal', 'Create Walk-in Transaction', `<form id="walkin-form">
      <div class="form-row"><div class="form-group"><label>Service</label><select name="service_type" id="walkin-service-type" required><option value="Water">Water</option><option value="Laundry">Laundry</option></select></div><div class="form-group"><label>Service Item</label><select name="service_id" id="walkin-service-id" required><option value="">Load services first</option></select></div></div>
      <div class="form-group"><label>Service Arrangement</label><select name="service_arrangement" id="walkin-arrangement" required></select></div>
      <div class="form-group"><label>Link Existing Customer (optional)</label><select name="customer_id" id="walkin-customer-id"><option value="">Walk-in / unregistered customer</option></select></div>
      <div class="form-row"><div class="form-group"><label>Customer Name</label><input name="customer_name" required maxlength="120"></div><div class="form-group"><label>Phone (optional)</label><input name="customer_phone" inputmode="tel" maxlength="20"></div></div>
      <div class="form-row"><div class="form-group" id="water-quantity-wrap"><label>Quantity (gallons / units)</label><input name="quantity" type="number" min="1" step="1" value="1"></div><div class="form-group" id="laundry-weight-wrap" style="display:none"><label>Laundry Weight (kg)</label><input name="weight_kg" type="number" min="0.1" step="0.1"></div></div>
      <div id="walkin-laundry-products" style="display:none">
        <div class="form-row"><div class="form-group"><label>Detergent (optional)</label><select name="detergent_id" id="walkin-detergent-id"><option value="">No preference</option></select></div><div class="form-group"><label>Fabric Conditioner (optional)</label><select name="fabric_conditioner_id" id="walkin-conditioner-id"><option value="">No preference</option></select></div></div>
        <div class="form-row"><div class="form-group"><label>Use Bleach?</label><select name="bleach_requested" id="walkin-bleach-requested"><option value="false">No</option><option value="true">Yes</option></select></div><div class="form-group" id="walkin-bleach-product-wrap" style="display:none"><label>Bleach Product</label><select name="bleach_id" id="walkin-bleach-id"><option value="">Select bleach</option></select></div></div>
      </div>
      <div class="form-row"><div class="form-group" id="pickup-address-wrap" style="display:none"><label>Pickup Address</label><input name="pickup_address"></div><div class="form-group" id="delivery-address-wrap" style="display:none"><label>Delivery Address</label><input name="delivery_address"></div></div>
      <div class="form-row"><div class="form-group"><label>Payment Method</label><select name="payment_method"><option>Cash</option><option>Cash on Delivery (COD)</option><option>GCash Online Payment</option></select></div><div class="form-group"><label>GCash Reference (if applicable)</label><input name="reference_number" inputmode="numeric" maxlength="20"></div></div>
      <p class="small-muted">Cash and COD are pending until actual receipt is verified in Payment Management. GCash requires review.</p><div class="form-group"><label>Schedule (optional)</label><input name="scheduled_at" type="datetime-local"></div>
      <div class="form-group"><label>Notes</label><textarea name="notes" rows="2"></textarea></div>
      <div class="modal-actions"><button type="button" class="action-btn secondary" data-close-modal="new-order-modal">Cancel</button><button class="action-btn primary" type="submit">Save Transaction</button></div>
    </form>`);
    addModal('new-service-modal', 'Add Service / Price Item', `<form id="new-service-form">
      <div class="form-group"><label>Service Name</label><input name="item_name" required></div>
      <div class="form-row"><div class="form-group"><label>Service Type</label><select name="service_type"><option>Water</option><option>Laundry</option></select></div><div class="form-group"><label>Unit</label><input name="unit" placeholder="gallon / kg / load" required></div></div>
      <div class="form-row"><div class="form-group"><label>Price (₱)</label><input name="selling_price" type="number" min="0" step="0.01" required></div><div class="form-group"><label>Initial Stock</label><input name="stock_quantity" type="number" min="0" step="1" value="0"></div></div>
      <div class="form-group"><label>Category (optional)</label><input name="category"></div><div class="form-group"><label>Description (optional)</label><textarea name="description" rows="2"></textarea></div>
      <div class="modal-actions"><button type="button" class="action-btn secondary" data-close-modal="new-service-modal">Cancel</button><button class="action-btn primary" type="submit">Save Service</button></div>
    </form>`);
    addModal('new-customer-modal', 'Invite Customer Account', `<form id="new-customer-form"><p class="small-muted">Account invitations are restricted to Admin accounts by the backend.</p>
      <div class="form-group"><label>Full Name</label><input name="full_name" required></div><div class="form-group"><label>Email</label><input name="email" type="email" required></div>
      <div class="form-row"><div class="form-group"><label>Phone</label><input name="phone"></div><div class="form-group"><label>Address</label><input name="default_address"></div></div>
      <div class="modal-actions"><button type="button" class="action-btn secondary" data-close-modal="new-customer-modal">Cancel</button><button class="action-btn primary" type="submit">Send Invitation</button></div></form>`);
    addModal('order-details-modal', 'Order Details & Payment Review', `<div id="order-details-content">Loading…</div><div id="payment-verification-area" style="margin-top:1rem"></div><div class="modal-actions"><button type="button" class="action-btn secondary" data-close-modal="order-details-modal">Close</button></div>`);
  }
  // Fulfillment and settlement are separate. Only staff may cancel started unpaid orders.
  function validNext(order) {
    const status = order.status;
    const mode = order.fulfillment_mode || order.fulfillment_type;
    const review = order.payment?.payment_status || state.payments.find(p=>p.order_id===order.id)?.payment_status;
    const next = ({ 'Pending':['In Progress'], 'In Progress':['Out for Delivery','Ready for Station Pickup','Completed'], 'Out for Delivery':['In Progress','Completed'], 'Ready for Station Pickup':['In Progress','Completed'], 'Completed':[], 'Cancelled':[] })[status] || [];
    const choices = next.filter(x => (x !== 'Out for Delivery' || mode === 'delivery') && (x !== 'Ready for Station Pickup' || mode === 'station_pickup'));
    if (['Pending','In Progress','Out for Delivery','Ready for Station Pickup'].includes(status)) {
      if (order.payment_status === 'refunded' || review === 'refunded') return ['Cancelled'];
      // Always expose cancellation; paid/submitted orders open payment review instead of bypassing the database guard.
      choices.push('Cancelled');
    }
    return choices;
  }
  const busyForms = new WeakSet();
  const busyOrders = new Set();
  const busyPayments = new Set();
  // Capture the form synchronously: Event.currentTarget becomes null after dispatch.
  async function withFormSubmit(form, operation) {
    if (!form || busyForms.has(form)) return;
    busyForms.add(form);
    const buttons = Array.from(form.querySelectorAll('[type="submit"]'));
    const disabled = buttons.map(b => b.disabled);
    buttons.forEach(b => { b.disabled = true; });
    try { await operation(form); }
    catch (e) { message(e.message || 'Request failed.', 'error'); }
    finally { busyForms.delete(form); buttons.forEach((b,i) => { b.disabled = disabled[i]; }); }
  }
  const renderedRows=new Map(), resourceVersions=new Map();
  function setRows(id, html){const node=document.getElementById(id);if(node&&renderedRows.get(id)!==html){node.innerHTML=html;renderedRows.set(id,html);}}
  function beginResource(name){const v=(resourceVersions.get(name)||0)+1;resourceVersions.set(name,v);return ()=>resourceVersions.get(name)===v&&!staffStopped;}

  async function verifySession() {
    if (!token()) { window.location.href = './index.html'; return false; }
    const result = await api('/api/auth/session');
    state.user = result.user;
    if (!state.user || !['staff','admin'].includes(state.user.role)) { alert('Staff account required.'); window.location.href = './index.html'; return false; }
    sessionStorage.setItem(USER_KEY,JSON.stringify(state.user));
    const support=$('#staff-chat-link'); if(support)support.hidden=false;
    
    const name = document.querySelector('.user-name'); if (name) name.textContent = state.user.full_name || 'Staff User';
    const role = document.querySelector('.user-role'); if (role) role.textContent = state.user.role === 'admin' ? 'Administrator' : 'Operations Staff';
    const inviteButton=document.querySelector('[onclick*="new-customer-modal"]'); if(inviteButton && state.user.role!=='admin'){inviteButton.disabled=true;inviteButton.title='Only Admin accounts can invite customer accounts';inviteButton.style.opacity='.55';}
    return true;
  }
  async function loadOrders(silent=false) {
    const latest=beginResource('Orders');
    if(!silent)setRows('orders-table-body','<tr><td colspan="7">Loading orders…</td></tr>');
    try { const r = await api('/api/transactions'); if(!latest())return; state.orders = r.data || []; renderOrders(); state.loaded.add('orders'); }
    catch (e) { if(silent)return;setRows('orders-table-body', `<tr><td colspan="7">${esc(e.message)}</td></tr>`); }
  }
  function renderOrders() {
    const term = ($('#order-search')?.value || '').toLowerCase().trim();
    const svc = $('#order-service-filter')?.value || 'ALL'; const status = $('#order-status-filter')?.value || 'ALL';
    const rows = state.orders.filter(o => (!term || [o.id,o.customer_name,o.customer_phone,o.service_name,o.transaction_source].some(v => String(v||'').toLowerCase().includes(term))) && (svc==='ALL'||o.service_type===svc) && (status==='ALL'||o.status===status));
    setRows('orders-table-body', rows.length ? rows.map(o => {
      const details = o.service_type==='Laundry' ? `${esc(o.weight_kg ?? '—')} kg • ${esc(o.load_count ?? '—')} load(s)` : `${esc(o.quantity ?? '—')} ${esc(o.service_name || '')}`;
      const actions = validNext(o).length ? `<select class="form-select-sm order-status-action" data-id="${esc(o.id)}"><option value="">Update Status…</option>${validNext(o).map(x=>`<option value="${esc(x)}">${esc(x)}</option>`).join('')}</select>` : '<span class="small-muted">Final status</span>';
      return `<tr><td><strong>${esc(shortId(o.id))}</strong><br><small>${esc(o.transaction_source || '')}</small></td><td>${esc(o.customer_name || 'Customer')}<br><small>${esc(o.customer_phone || '')}</small></td><td>${esc(o.service_type)}</td><td>${details}<br><small>${esc((o.service_arrangement||'').replaceAll('_',' '))}</small></td><td><strong>${money(o.total_price)}</strong></td><td>${statusBadge(o.status)}</td><td><div class="staff-actions">${actions}<button type="button" class="action-btn secondary sm order-details-btn" data-id="${esc(o.id)}">Details</button></div></td></tr>`;
    }).join('') : '<tr><td colspan="7">No transactions found.</td></tr>');
  }
  async function loadPayments(silent=false) {
    const latest=beginResource('Payments');
    if(!silent)setRows('payments-table-body','<tr><td colspan="7">Loading payments…</td></tr>');
    try { const r = await api('/api/payments'); if(!latest())return; state.payments = r.data || []; renderPayments(); state.loaded.add('payments'); if(state.loaded.has('orders'))renderOrders(); }
    catch (e) { if(silent)return;setRows('payments-table-body',`<tr><td colspan="7">${esc(e.message)}</td></tr>`); }
  }
  function renderPayments() {
    const term = ($('#payment-search')?.value||'').toLowerCase().trim(); const status = ($('#payments-status-filter')?.value||'ALL').toLowerCase();
    const rows = state.payments.filter(p => (!term || [p.order_id,p.customer_name,p.customer_phone,p.payment_method,p.reference_number,p.service_type].some(v=>String(v||'').toLowerCase().includes(term))) && (status==='all'||status==='ALL'||displayPayment(p.order_status,p.payment_status)===status));
    setRows('payments-table-body', rows.length ? rows.map(p => `<tr><td><strong>${esc(shortId(p.order_id))}</strong><br><small>${esc(p.transaction_source||'')}</small></td><td>${esc(p.customer_name||'Customer')}</td><td>${esc(p.service_type||'—')}</td><td>${esc(p.payment_method||'—')}<br><small>${esc(p.reference_number||'')}</small></td><td><strong>${money(p.amount)}</strong></td><td>${statusBadge(displayPayment(p.order_status,p.payment_status))}${p.order_status==='Cancelled'&&displayPayment(p.order_status,p.payment_status)!=='cancelled'?'<span class="payment-state-note">Order cancelled</span>':p.order_status==='Cancelled'&&p.payment_status==='submitted'?'<span class="payment-state-note">Check historical GCash receipt</span>':''}</td><td><button class="action-btn secondary sm payment-details-btn" data-id="${esc(p.id)}">${p.order_status==='Cancelled'||p.payment_status==='refunded'?'Details':'Review'}</button></td></tr>`).join('') : '<tr><td colspan="7">No payment records match this filter.</td></tr>');
  }
  async function loadServices(silent=false) {
    const latest=beginResource('Services');
    if(!silent)setRows('services-grid','<div class="service-card">Loading services…</div>');
    try { const r = await api('/api/services'); if(!latest())return; state.services = r.data || []; renderServices(); state.loaded.add('services'); }
    catch(e) { if(silent)return;setRows('services-grid',`<div class="service-card">${esc(e.message)}</div>`); }
  }
  function renderServices() {
    setRows('services-grid', state.services.length ? state.services.map(item=>`<div class="service-card"><div><div class="service-card-header"><div class="service-icon"><i class="fa-solid ${item.service_type==='Laundry'?'fa-shirt':'fa-droplet'}"></i></div><span class="status-badge ready">${esc(item.service_type)}</span></div><h4>${esc(item.item_name)}</h4><div class="service-price">${money(item.selling_price)} <span style="font-size:.75rem;color:var(--text-muted)">per ${esc(item.unit||'unit')}</span></div><small>${item.stock_tracked===false?'Service rate (no physical stock)':`Available: ${Number(item.stock_quantity||0)} ${esc(item.unit||'')}`}</small></div><div style="margin-top:1rem"><button class="action-btn secondary sm edit-service-price" data-id="${esc(item.id)}"><i class="fa-solid fa-pen"></i> Update Price</button> <button type="button" class="action-btn secondary sm toggle-service-availability" data-id="${esc(item.id)}">${item.availability===false?'Enable':'Disable'}</button> ${statusBadge(item.availability===false?'Unavailable':'Available')}</div></div>`).join('') : '<div class="service-card">No active Water or Laundry services are configured.</div>');
  }
  async function loadCustomers(silent=false) {
    const latest=beginResource('Customers');
    if(!silent)setRows('customers-table-body','<tr><td colspan="7">Loading customers…</td></tr>');
    try { const r = await api('/api/customers'); if(!latest())return; state.customers = r.data || []; renderCustomers(); state.loaded.add('customers'); }
    catch(e) { if(silent)return;setRows('customers-table-body',`<tr><td colspan="7">${esc(e.message)}</td></tr>`); }
  }
  function renderCustomers() {
    const term = ($('#customer-search')?.value||'').toLowerCase().trim();
    const rows = state.customers.filter(c=>[c.full_name,c.phone,c.email,c.default_address].some(v=>String(v||'').toLowerCase().includes(term)));
    setRows('customers-table-body',rows.length?rows.map(c=>`<tr><td><strong>${esc(shortId(c.id))}</strong></td><td>${esc(c.full_name||'—')}</td><td>${esc(c.phone||'—')}</td><td>${esc(c.email||'—')}</td><td>${esc(c.default_address||'—')}</td><td><strong>${Number(c.order_count||0)} orders</strong></td><td><button class="action-btn secondary sm customer-history-btn" data-id="${esc(c.id)}">View Record</button></td></tr>`).join(''):'<tr><td colspan="7">No customer records found.</td></tr>');
  }
  async function loadSchedules() {
    const latest=beginResource('Schedules');
    try {
      const r = await api('/api/delivery-schedules'); if(!latest())return;state.schedules = r.data || [];
      const delivery = state.schedules.filter(o=>o.status==='Out for Delivery' || (['Pending','In Progress'].includes(o.status) && ['walk_in_refill_delivery','home_pickup_delivery','drop_off_home_delivery','home_pickup_return_delivery','home_pickup_station_pickup'].includes(o.service_arrangement))); const pickup = state.schedules.filter(o=>o.status==='Ready for Station Pickup' || (o.scheduled_at && ['Pending','In Progress'].includes(o.status) && ['walk_in_refill_pickup','drop_off_pickup'].includes(o.service_arrangement)));
      setRows('delivery-schedule-list',delivery.length?delivery.map(o=>scheduleRow(o,'delivery')).join(''):'<p class="small-muted">No active delivery or home pickup schedules.</p>');
      setRows('pickup-schedule-list',pickup.length?pickup.map(o=>scheduleRow(o,'pickup')).join(''):'<p class="small-muted">No active station pickup schedules.</p>'); state.loaded.add('schedules');
    } catch(e) { setRows('delivery-schedule-list',`<p>${esc(e.message)}</p>`); setRows('pickup-schedule-list',''); }
  }
  function scheduleRow(o, mode) { return `<div class="schedule-item"><div><strong>${esc(shortId(o.id))} — ${esc(o.customer_name||'Customer')}</strong><p>${esc(o.service_type)} • ${statusBadge(o.status)}<br>${o.scheduled_at?esc(new Date(o.scheduled_at).toLocaleString()):'No time set'}</p></div><div class="staff-actions"><button class="action-btn secondary sm schedule-detail-btn" data-id="${esc(o.id)}">Details</button><button class="action-btn secondary sm schedule-reschedule-btn" data-id="${esc(o.id)}">${o.scheduled_at?'Reschedule':'Set Time'}</button><button class="action-btn secondary sm schedule-clear-btn" data-id="${esc(o.id)}">Clear Time</button>${['Out for Delivery','Ready for Station Pickup'].includes(o.status)&&o.payment_status!=='refunded'&&!state.payments.some(p=>p.order_id===o.id&&p.payment_status==='refunded')?`<button class="action-btn primary sm schedule-complete-btn" data-id="${esc(o.id)}">${mode==='delivery'?'Mark Delivered':'Handover'}</button>`:''}</div></div>`; }
  async function loadInventory(silent=false) {
    const latest=beginResource('Inventory');
    if(!silent)setRows('inventory-table-body','<tr><td colspan="7">Loading inventory…</td></tr>');
    try { const r = await api('/api/inventory'); if(!latest())return; state.inventory = r.data || []; renderInventory(); state.loaded.add('inventory'); if(!silent)populateMovementItems(); }
    catch(e) { if(silent)return;setRows('inventory-table-body',`<tr><td colspan="7">${esc(e.message)}</td></tr>`); }
  }
  function renderInventory() {
    const term=($('#inventory-search')?.value||'').toLowerCase().trim(), type=$('#inventory-service-filter')?.value||'ALL', stock=$('#inventory-status-filter')?.value||'ALL';
    const rows=state.inventory.filter(i=>(!term||[i.item_name,i.category,i.service_type].some(v=>String(v||'').toLowerCase().includes(term)))&&(type==='ALL'||i.service_type===type)&&(stock==='ALL'||(stock==='In Stock'&&i.stock_status==='in_stock')||(stock==='Low Stock'&&i.stock_status==='low_stock')||(stock==='Out of Stock'&&i.stock_status==='out_of_stock')));
    setRows('inventory-table-body',rows.length?rows.map(i=>`<tr><td><strong>${esc(shortId(i.id))}</strong></td><td>${esc(i.item_name)}${i.category?`<br><small>${esc(i.category)}</small>`:''}</td><td>${statusBadge(i.service_type)}</td><td><strong>${i.stock_tracked===false?'—':`${Number(i.stock_quantity||0)} ${esc(i.unit==='selection'?'portion(s)':i.unit||'')}`}</strong></td><td>${i.stock_tracked===false?'—':`${Number(i.low_stock_threshold??5)} ${esc(i.unit==='selection'?'portion(s)':i.unit||'')}`}</td><td>${statusBadge(i.stock_status==='not_tracked'?'Service only':i.stock_status==='in_stock'?'In Stock':i.stock_status==='low_stock'?'Low Stock':'Out of Stock')}</td><td>${i.stock_tracked===false?'<span class="small-muted">Not applicable</span>':`<div class="staff-actions"><button ${Number(i.stock_quantity)<=0?'disabled':''} class="action-btn secondary sm quick-stock-btn" data-id="${esc(i.id)}" data-direction="OUT">Deduct</button><button class="action-btn primary sm quick-stock-btn" data-id="${esc(i.id)}" data-direction="IN">Restock</button></div>`}</td></tr>`).join(''):'<tr><td colspan="7">No inventory items match this filter.</td></tr>');
    const count = typeName => state.inventory.filter(i=>i.service_type===typeName&&i.stock_tracked!==false).length;
    if ($('#water-inventory-count')) $('#water-inventory-count').textContent=`${count('Water')} Items`;
    if ($('#laundry-inventory-count')) $('#laundry-inventory-count').textContent=`${count('Laundry')} Items`;
    if ($('#printing-inventory-count')) $('#printing-inventory-count').textContent=`${count('Printing')} Items`;
    const low=state.inventory.filter(i=>i.stock_tracked!==false&&i.stock_status==='low_stock').length, out=state.inventory.filter(i=>i.stock_tracked!==false&&i.stock_status==='out_of_stock').length;
    const alert=$('#inventory-stock-alert'); if(alert){alert.textContent=out?`${out} item(s) out of stock and ${low} low-stock item(s). Replenish supplies.`:low?`${low} item(s) are running low.`:'All tracked supplies are above the low-stock threshold.';alert.className=`staff-message show ${out||low?'error':'success'}`;}
  }
  function populateMovementItems() {
    const select=$('#movement-item-id'); if(!select)return;
    select.innerHTML='<option value="">Select inventory item</option>'+state.inventory.filter(i=>i.stock_tracked!==false).map(i=>`<option value="${esc(i.id)}">${esc(i.item_name)} (${esc(i.service_type)}${i.category?` / ${esc(i.category)}`:''} · ${Number(i.stock_quantity||0)} ${esc(i.unit==='selection'?'portion(s)':i.unit||'')})</option>`).join('');
  }
  function configureStockModal(direction, id='') {
    const form=$('#stock-movement-form'); if(!form || busyForms.has(form)) return;
    form.reset();
    const select=$('#movement-item-id');
    if(select)select.value=id;
    form.elements.namedItem('direction').value=direction;
    const item=state.inventory.find(i=>i.id===id);
    form.elements.namedItem('service_type').value=item?.service_type||'Water';
    $('#log-usage-modal h3').textContent=direction==='IN'?'Restock Supply Item':'Record Used Supply Item';
    const label=$('#stock-movement-form [name="quantity"]')?.parentElement?.querySelector('label');
    if(label)label.textContent=direction==='IN'?'Quantity to Restock':'Quantity Used (to Deduct)';
    $('#stock-movement-form button[type="submit"]').textContent=direction==='IN'?'Confirm Restock':'Confirm Deduction';
    openModal('log-usage-modal');
  }
  async function loadMovements() {
    const latest=beginResource('Movements');
    try { const r=await api('/api/inventory/movements'); if(!latest())return;state.movements=r.data||[]; setRows('inventory-movements-body',state.movements.length?state.movements.slice(0,20).map(m=>`<li><span><strong>${esc(m.item_name)}</strong> • ${esc(m.note||m.action||'Stock movement')}<br><small>${m.created_at?esc(new Date(m.created_at).toLocaleString()):''}</small></span><span class="status-badge ${m.direction==='OUT'?'low-stock':'in-stock'}">${m.direction==='OUT'?'−':'+'}${Number(m.quantity)} ${esc(m.unit||'')}</span></li>`).join(''):'<li>No stock movements recorded yet.</li>'); }
    catch(e){setRows('inventory-movements-body',`<li>${esc(e.message)}</li>`);}
  }
  async function reviewPayment(id){
    try{const result=await api(`/api/payments/${encodeURIComponent(id)}`);if(!result.data?.order_id)throw new Error('Payment not found.');await openOrderDetails(result.data.order_id);}
    catch(e){message(e.message,'error');}
  }
  async function openOrderDetails(id) {
    $('#order-details-content').textContent='Loading order…'; $('#payment-verification-area').innerHTML=''; openModal('order-details-modal');
    try {
      const r=await api(`/api/orders/${encodeURIComponent(id)}`); const o=r.data||{}; const p=o.payment||null;
      $('#order-details-content').dataset.orderId=id;
      $('#order-details-content').innerHTML=`<div class="detail-grid"><div><small>Order ID</small><strong>${esc(o.id)}</strong></div><div><small>Customer</small><strong>${esc(o.customer_name||'Customer')}</strong></div><div><small>Service</small><strong>${esc(o.service_type)} / ${statusBadge(o.status)}</strong></div><div><small>Total</small><strong>${money(o.total_price)}</strong></div><div><small>Arrangement</small><strong>${esc((o.service_arrangement||'').replaceAll('_',' ')||'—')}</strong></div><div><small>Source</small><strong>${esc(o.transaction_source||'—')}</strong></div><div><small>Schedule</small><strong>${o.scheduled_at?esc(new Date(o.scheduled_at).toLocaleString()):'Not scheduled'}</strong></div><div><small>Payment</small><strong>${esc(p?.payment_method||'—')} / ${statusBadge(displayPayment(o.status,p?.payment_status||o.payment_status))}</strong></div><div><small>Reference</small><strong>${esc(p?.reference_number||'—')}</strong></div></div>${o.service_type==='Laundry'?`<p><strong>Detergent:</strong> ${esc(o.detergent?.item_name||'No preference — record actual usage')}<br><strong>Conditioner:</strong> ${esc(o.fabric_conditioner?.item_name||'No preference — record actual usage if used')}<br><strong>Bleach:</strong> ${esc(o.bleach_requested?(o.bleach?.item_name||'Requested'):'No')}</p>`:''}${o.status==='Ready for Station Pickup'&&o.unclaimed_after?`<p><strong>Collection deadline:</strong> ${esc(new Date(o.unclaimed_after).toLocaleString())}${o.is_unclaimed?' — overdue; review storage policy':''}</p>`:''}<p><strong>Pickup:</strong> ${esc(o.pickup_address||'—')}<br><strong>Delivery:</strong> ${esc(o.delivery_address||'—')}<br><strong>Notes:</strong> ${esc(o.order_details?.notes||o.special_instructions||'—')}</p><div><strong>Payment History</strong>${(o.payment_history||[]).map(h=>`<p class="small-muted">${esc(h.action)} · ${h.created_at?esc(new Date(h.created_at).toLocaleString()):''}<br>${esc(h.details?.verification_note||'')}</p>`).join('')||'<p class="small-muted">No payment history available.</p>'}</div><div><strong>Receipt / proof:</strong> ${(() => { const raw=[...(o.payment_history||[])].reverse().map(h=>h.details?.receipt_url).find(Boolean); try { const u=new URL(raw); return ['http:','https:'].includes(u.protocol)?`<a href="${esc(u.href)}" target="_blank" rel="noopener noreferrer">Open receipt</a>`:'Not provided'; } catch(_) { return 'Not provided'; } })()}</div><div><strong>Status history</strong>${(o.status_history||[]).map(h=>`<p class="small-muted">${esc(h.action)} · ${h.created_at?esc(new Date(h.created_at).toLocaleString()):''} ${esc(h.details?.note||'')}</p>`).join('')||'<p class="small-muted">No history available.</p>'}</div>`;
      const ps=String(p?.payment_status||o.payment_status||'pending').toLowerCase();
      if(o.status==='Cancelled') $('#payment-verification-area').innerHTML=`<p class="small-muted">${['pending','rejected'].includes(ps)?'Closed without payment. No money was received or refunded.':ps==='refunded'?'Full refund recorded; order is closed.':'Order closed. Review the historical payment record with an administrator; no automatic refund was issued.'}</p>`;
      else if(!p) $('#payment-verification-area').innerHTML='<p class="small-muted">No payment row is linked to this order.</p>';
      else if(['pending','submitted'].includes(ps)) $('#payment-verification-area').innerHTML=`<p class="small-muted">${ps==='pending'?'Confirm actual payment receipt before verifying.':'Check the GCash reference/receipt before verifying.'} Rejecting a payment does not cancel the order; use Cancel Order separately.</p><div class="form-group"><label>Verification / rejection note (required)</label><textarea id="payment-verification-note" rows="2"></textarea></div><div class="modal-actions"><button class="action-btn secondary" id="reject-payment-btn" data-id="${esc(p.id)}">Reject Payment</button><button class="action-btn primary" id="verify-payment-btn" data-id="${esc(p.id)}">Verify / Confirm Received</button></div>`;
      else if(ps==='verified' && !['Completed','Cancelled'].includes(o.status)) $('#payment-verification-area').innerHTML=`<p class="small-muted">${statusBadge(ps)} — To cancel this paid order, first return the full payment to the customer outside ACS, then record the actual refund below.</p><div class="form-group"><label>Refund reference / reason (required)</label><textarea id="payment-verification-note" rows="2" maxlength="500"></textarea></div><div class="modal-actions"><button type="button" class="action-btn secondary" id="refund-payment-btn" data-id="${esc(p.id)}">Mark Refunded</button></div>`;
      else $('#payment-verification-area').innerHTML=`<p>${statusBadge(ps)} ${ps==='rejected'?'Order remains open until cancelled; corrected payment may be submitted separately.':ps==='refunded'?'Refund recorded. Cancel the order to close fulfillment.':'No further verification action is available.'}</p>`;
      if (validNext(o).includes('Cancelled') && !['verified','submitted'].includes(ps) && o.payment_status!=='paid') $('#payment-verification-area').insertAdjacentHTML('beforeend',`<div class="modal-actions"><button type="button" class="action-btn secondary cancel-order-btn" data-id="${esc(o.id)}">Cancel Order</button></div><p class="small-muted">Pending orders with known stock lines restore stock once. Started or legacy orders require manual stock reconciliation.</p>`);
      else if (!['Completed','Cancelled'].includes(o.status)) $('#payment-verification-area').insertAdjacentHTML('beforeend',`<p class="small-muted">${ps==='submitted'?'Review the submitted payment before cancellation.':o.payment_status==='paid'?'Paid orders require refund review before cancellation.':''}</p>`);
    } catch(e) { $('#order-details-content').textContent=e.message; }
  }
  async function updatePayment(id,status) {
    if (busyPayments.has(id)) return;
    const note=($('#payment-verification-note')?.value||'').trim(); if(!note||note.length>500){alert('Enter a payment decision note (1–500 characters).');return;}
    if(status==='refunded'&&!confirm('Confirm the FULL payment has already been returned to the customer. ACS does not send money. Record this refund?'))return;
    busyPayments.add(id);
    const buttons = [$('#verify-payment-btn'),$('#reject-payment-btn'),$('#refund-payment-btn')].filter(Boolean);
    buttons.forEach(b=>{b.disabled=true;});
    try {
      const result=await api(`/api/payments/${encodeURIComponent(id)}/status`,{method:'PATCH',body:JSON.stringify({payment_status:status,verification_note:note})});
      const orderId=result.data?.order_id || state.payments.find(p=>p.id===id)?.order_id || $('#order-details-content')?.dataset.orderId;
      closeModal('order-details-modal');
      message(status==='refunded'?'Full refund recorded. You can now cancel the order.':status==='rejected'?'Payment rejected. Order remains open; cancel it separately if needed.':'Payment verified. Order marked paid.','success');
      await Promise.all([loadPayments(),loadOrders()]);
      if(orderId) await openOrderDetails(orderId);
    } catch(e){message(e.message,'error');}
    finally {busyPayments.delete(id);buttons.forEach(b=>{b.disabled=false;});}
  }
  async function changeOrderStatus(id,status) {
    if(!status || busyOrders.has(id))return;
    busyOrders.add(id);
    try {
      if(status==='Cancelled') {
        const fresh=await api(`/api/orders/${encodeURIComponent(id)}`);const order=fresh.data;
        if(!order)throw new Error('Order not found.');
        const ps=order.payment?.payment_status;
        if(order.payment_status==='paid'||['verified','submitted'].includes(ps)){await openOrderDetails(id);message(ps==='submitted'?'Review the submitted payment before cancelling.':'Record a confirmed full refund before cancelling this paid order.','error');return;}
        const warning=order.status==='Pending'?'Cancel this order? Known, eligible stock will be restored once. Legacy stock may need manual reconciliation.':'Cancel this started order? Stock will NOT be restored automatically; reconcile actual unused supplies manually.';
        if(!confirm(warning)) return;
        const r=await api(`/api/orders/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({status:'Cancelled'})});
        closeModal('order-details-modal');
        const action=r.data?.order_details?.cancellation_inventory_action;
        message(action==='manual_review'?'Order cancelled. Review actual stock and record any returned supplies manually.':'Order cancelled successfully.','success');
      } else {
        const correction=status==='In Progress'&&['Out for Delivery','Ready for Station Pickup'].includes(state.orders.find(o=>o.id===id)?.status);
        const note=prompt(correction?'Reason for returning to In Progress (required):':`Add a note for ${status} (optional):`,'');
        if(note===null)return;
        if(correction&&!note.trim()){message('A reason is required for a fulfillment correction.','error');return;}
        await api(`/api/orders/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({status,note})});
        message(`Order updated: ${status}.`,'success');
      }
      await Promise.all([loadOrders(),loadPayments(),loadSchedules(),loadInventory(),loadMovements(),loadServices()]);
    } catch(e){message(e.message,'error');await loadOrders();}
    finally{busyOrders.delete(id);renderOrders();}
  }
  async function submitWalkIn(event) {
    event.preventDefault(); const form=event.currentTarget;
    return withFormSubmit(form, async () => {
     const data=new FormData(form), type=data.get('service_type');
    const payload={service_type:type,service_id:data.get('service_id'),service_arrangement:data.get('service_arrangement'),customer_id:String(data.get('customer_id')||'').trim()||null,customer_name:String(data.get('customer_name')||'').trim(),customer_phone:String(data.get('customer_phone')||'').trim()||null,payment_method:data.get('payment_method'),reference_number:String(data.get('reference_number')||'').trim()||null,pickup_address:String(data.get('pickup_address')||'').trim()||null,delivery_address:String(data.get('delivery_address')||'').trim()||null,notes:String(data.get('notes')||'').trim()||null};
    if(payload.customer_phone&&!/^(?:\+63|0)9\d{9}$/.test(payload.customer_phone.replace(/[ ()-]/g,'')))throw new Error('Enter a valid Philippine mobile number or leave it blank.');
    if(payload.payment_method==='GCash Online Payment'&&!/^\d{8,20}$/.test(payload.reference_number||''))throw new Error('Enter a valid numeric GCash reference (8–20 digits).');
    if(type==='Water')payload.quantity=Number(data.get('quantity'));else {
      payload.weight_kg=Number(data.get('weight_kg'));
      payload.detergent_id=String(data.get('detergent_id')||'').trim()||null;
      payload.fabric_conditioner_id=String(data.get('fabric_conditioner_id')||'').trim()||null;
      payload.bleach_requested=data.get('bleach_requested')==='true';
      payload.bleach_id=payload.bleach_requested?String(data.get('bleach_id')||'').trim()||null:null;
      if(payload.bleach_requested&&!payload.bleach_id){message('Select a bleach product when bleach is requested.','error');return;}
    }
    if(!$('#pickup-address-wrap')||$('#pickup-address-wrap').style.display==='none')payload.pickup_address=null;
    if(!$('#delivery-address-wrap')||$('#delivery-address-wrap').style.display==='none')payload.delivery_address=null;
    const scheduled=data.get('scheduled_at'); if(scheduled){const d=new Date(scheduled);if(Number.isNaN(d.getTime())||d<=new Date()){message('Schedule must be a future date/time.','error');return;}payload.scheduled_at=d.toISOString();}
    try { await api('/api/transactions',{method:'POST',body:JSON.stringify(payload)}); closeModal('new-order-modal');form.reset();message('Walk-in saved. Review actual payment receipt in Payment Management.','success');await Promise.all([loadOrders(),loadPayments(),loadSchedules(),loadCustomers(),loadInventory(),loadServices()]); }
    catch(e){message(e.message,'error');}
    });
  }
  function updateWalkInFields() {
    const type=$('#walkin-service-type')?.value||'Water'; const opts=type==='Water'?[['walk_in_refill_pickup','Walk-in Refill & Pickup'],['walk_in_refill_delivery','Walk-in Refill & Delivery'],['home_pickup_delivery','Home Pickup & Delivery'],['home_pickup_station_pickup','Home Pickup & Station Pickup']]:[['drop_off_pickup','Drop-off & Pickup'],['drop_off_home_delivery','Drop-off & Home Delivery'],['home_pickup_return_delivery','Home Pickup & Return Delivery'],['home_pickup_station_pickup','Home Pickup & Station Pickup']];
    $('#walkin-arrangement').innerHTML=opts.map(([v,l])=>`<option value="${v}">${l}</option>`).join('');
    $('#water-quantity-wrap').style.display=type==='Water'?'block':'none';$('#laundry-weight-wrap').style.display=type==='Laundry'?'block':'none';
    $('#walkin-laundry-products').style.display=type==='Laundry'?'block':'none';
    $('#walkin-form [name="quantity"]').required=type==='Water';$('#walkin-form [name="weight_kg"]').required=type==='Laundry';
    updateArrangementFields(); populateWalkInServices(); populateWalkInLaundryProducts(); updateWalkInBleachFields();
  }
  function updateArrangementFields() {
    const type=$('#walkin-service-type').value, arrangement=$('#walkin-arrangement').value;
    const pickup=type==='Water'?['home_pickup_delivery','home_pickup_station_pickup'].includes(arrangement):['home_pickup_return_delivery','home_pickup_station_pickup'].includes(arrangement);
    const delivery=type==='Water'?['walk_in_refill_delivery','home_pickup_delivery'].includes(arrangement):['drop_off_home_delivery','home_pickup_return_delivery'].includes(arrangement);
    $('#pickup-address-wrap').style.display=pickup?'block':'none';$('#delivery-address-wrap').style.display=delivery?'block':'none';
    $('#walkin-form [name="pickup_address"]').required=pickup;$('#walkin-form [name="delivery_address"]').required=delivery; populateWalkInServices();
  }
  function populateWalkInServices() {
    const type=$('#walkin-service-type')?.value||'Water';
    const list=state.services.filter(s=>{
      if(s.service_type!==type||s.availability===false)return false;
      if(type==='Laundry')return s.catalog_kind==='laundry_service';
      const delivery=['walk_in_refill_delivery','home_pickup_delivery'].includes($('#walkin-arrangement').value);
      return s.catalog_kind==='water_product' ? Number(s.stock_quantity)>0 : delivery ? s.catalog_kind==='water_delivery' : ['water_refill','water_bulk'].includes(s.catalog_kind);
    });
    const serviceSelect=$('#walkin-service-id');const previous=serviceSelect.value;serviceSelect.innerHTML='<option value="">Select service item</option>'+list.map(s=>`<option value="${esc(s.id)}">${esc(s.item_name)} — ${money(s.selling_price)} / ${esc(s.unit||'unit')}</option>`).join('');if(list.some(x=>x.id===previous))serviceSelect.value=previous;
  }
  function populateWalkInLaundryProducts() {
    const laundryItems=state.services.filter(item=>item.service_type==='Laundry'&&item.availability!==false);
    const byKind=kind=>laundryItems.filter(item=>Number(item.stock_quantity)>0 && `${item.category||''} ${item.item_name||''}`.toLowerCase().includes(kind));
    const fill=(selector,kind,label)=>{
      const select=$(selector); if(!select)return;
      const current=select.value;
      const items=byKind(kind);
      select.innerHTML=`<option value="">${label}</option>`+items.map(item=>`<option value="${esc(item.id)}">${esc(item.item_name)} · ${Number(item.stock_quantity||0)} ${esc(item.unit||'units')} available</option>`).join('');
      if(items.some(item=>item.id===current))select.value=current;
    };
    fill('#walkin-detergent-id','detergent','No preference');
    fill('#walkin-conditioner-id','conditioner','No preference');
    fill('#walkin-bleach-id','bleach','Select bleach');
  }
  function updateWalkInBleachFields() {
    const requested=$('#walkin-bleach-requested')?.value==='true';
    const wrap=$('#walkin-bleach-product-wrap');
    if(wrap)wrap.style.display=requested?'block':'none';
    const bleach=$('#walkin-bleach-id');
    if(bleach)bleach.required=requested;
    if(!requested&&bleach)bleach.value='';
  }
  function populateWalkInCustomers() { const select=$('#walkin-customer-id'); if(!select)return; select.innerHTML='<option value="">Walk-in / unregistered customer</option>'+state.customers.map(c=>`<option value="${esc(c.id)}">${esc(c.full_name)}${c.phone?` — ${esc(c.phone)}`:''}</option>`).join(''); }
  async function openWalkIn() { try { await Promise.all([loadServices(true),loadCustomers(true)]); $('#walkin-form').reset();$('#walkin-service-type').value='Water';populateWalkInCustomers();updateWalkInFields();openModal('new-order-modal'); } catch(e){message(e.message,'error');} }
  async function submitInventory(event) {
    event.preventDefault(); const form=event.currentTarget;
    return withFormSubmit(form, async () => {
    const d=new FormData(form);const payload={item_name:String(d.get('item_name')).trim(),service_type:d.get('service_type'),unit:String(d.get('unit')).trim(),stock_quantity:Number(d.get('stock_quantity')),selling_price:Number(d.get('selling_price')||0),category:String(d.get('category')||'').trim()||null,availability:true};
    try{await api('/api/inventory',{method:'POST',body:JSON.stringify(payload)});closeModal('new-inventory-modal');form.reset();message('Inventory item added.','success');await Promise.all([loadInventory(),loadServices()]);}catch(e){message(e.message,'error');}
    });
  }
  async function submitStock(event) {
    event.preventDefault(); const form=event.currentTarget;
    return withFormSubmit(form, async () => {
    const d=new FormData(form);const id=d.get('item_id');const direction=d.get('direction')||'OUT';
    const quantity=Number(d.get('quantity'));
    const item=id?(await api(`/api/inventory/${encodeURIComponent(id)}`)).data:null;
    if(!item || item.stock_tracked===false || !Number.isSafeInteger(quantity) || quantity<1 || quantity>2147483647 || !['IN','OUT'].includes(direction)) throw new Error('Select a tracked supply and enter a positive whole quantity.');
    if(direction==='OUT' && quantity>Number(item.stock_quantity)) throw new Error('Deduction exceeds the displayed stock. Wait for inventory synchronization or reopen this section.');
    try{await api(`/api/inventory/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({direction,quantity:Number(d.get('quantity')),note:String(d.get('note')||'').trim()||null})});form.reset();closeModal('log-usage-modal');message(`Stock ${direction==='IN'?'restocked':'deducted'} successfully.`,'success');await Promise.all([loadInventory(),loadMovements(),loadServices()]);}catch(e){message(e.message+' Check the current stock and movement history before retrying.','error');await Promise.all([loadInventory(),loadMovements()]);}
    });
  }
  async function submitService(event) {
    event.preventDefault(); const form=event.currentTarget;
    return withFormSubmit(form, async () => {
    const d=new FormData(form);const payload={item_name:String(d.get('item_name')).trim(),service_type:d.get('service_type'),unit:String(d.get('unit')).trim(),selling_price:Number(d.get('selling_price')),stock_quantity:Number(d.get('stock_quantity')||0),category:String(d.get('category')||'').trim()||null,description:String(d.get('description')||'').trim()||null,availability:true};
    try{await api('/api/services',{method:'POST',body:JSON.stringify(payload)});closeModal('new-service-modal');form.reset();message('Service added to the catalog.','success');await loadServices();}catch(e){message(e.message,'error');}
    });
  }
  async function editServicePrice(id) {
    let item;try{item=(await api(`/api/services/${encodeURIComponent(id)}`)).data;}catch(e){message(e.message,'error');return;}if(!item?.id)return;const raw=prompt(`New price for ${item.item_name}:`,item.selling_price);if(raw===null)return;const price=Number(raw);if(!raw.trim()||!Number.isFinite(price)||price<0){alert('Enter a valid non-negative price.');return;}
    try{await api(`/api/services/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({selling_price:price})});message('Service price updated.','success');await loadServices();}catch(e){message(e.message,'error');}
  }
  async function toggleServiceAvailability(id) {
    try {
      const item=(await api(`/api/services/${encodeURIComponent(id)}`)).data;
      if(!item?.id)throw new Error('Service not found.');
      const next=item.availability===false;
      if(!confirm(`${next?'Enable':'Disable'} ${item.item_name} in the catalog?`))return;
      await api(`/api/services/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({availability:next})});
      message(next?'Catalog item enabled.':'Catalog item disabled.','success');
      await Promise.all([loadServices(),loadInventory()]);
    }catch(e){message(e.message,'error');}
  }
  async function viewCustomerOrders(id) {
    try{const r=await api(`/api/customers/${encodeURIComponent(id)}/orders`);const rows=r.data||[];$('#order-details-content').innerHTML=`<h4>Customer Order History (${rows.length})</h4>${rows.length?`<div class="table-card"><table class="data-table"><thead><tr><th>Order</th><th>Service</th><th>Total</th><th>Status</th></tr></thead><tbody>${rows.map(o=>`<tr><td>${esc(shortId(o.id))}</td><td>${esc(o.service_type)}</td><td>${money(o.total_price)}</td><td>${statusBadge(o.status)}</td></tr>`).join('')}</tbody></table></div>`:'<p>No orders found.</p>'}`;$('#payment-verification-area').innerHTML='';openModal('order-details-modal');}catch(e){message(e.message,'error');}
  }
  async function reschedule(id) {
    const order=state.schedules.find(o=>o.id===id);const suggested=order?.scheduled_at?new Date(new Date(order.scheduled_at).getTime()-new Date(order.scheduled_at).getTimezoneOffset()*60000).toISOString().slice(0,16):'';const raw=prompt('New schedule (YYYY-MM-DDTHH:MM):',suggested);if(raw===null)return;const date=new Date(raw);if(!raw||Number.isNaN(date.getTime())||date<=new Date()){alert('Enter a valid future date/time.');return;}
    try{await api(`/api/delivery-schedules/${encodeURIComponent(id)}`,{method:'PATCH',body:JSON.stringify({scheduled_at:date.toISOString()})});message('Schedule updated.','success');await Promise.all([loadSchedules(),loadOrders()]);}catch(e){message(e.message,'error');}
  }
  async function clearSchedule(id) { if(!confirm('Clear this order schedule?'))return;try{await api(`/api/delivery-schedules/${encodeURIComponent(id)}`,{method:'DELETE'});message('Schedule cleared.','success');await Promise.all([loadSchedules(),loadOrders()]);}catch(e){message(e.message,'error');} }
  async function logout(){
    if(staffStopped||staffLoggingOut)return;
    staffLoggingOut=true;clearTimeout(staffSyncTimer);
    const chat=$(`#staff-chat-link`);if(chat)chat.hidden=true;
    const modal=$('#logout-modal'), heading=modal.querySelector('h2'), bodyHeading=modal.querySelector('h3'), detail=modal.querySelector('p'), button=modal.querySelector('.logout-signin-btn'), close=modal.querySelector('.logout-modal-close');
    heading.textContent='Signing out…';bodyHeading.textContent='Ending your session';detail.textContent='Please keep this page open.';button.hidden=true;close.hidden=true;
    openModal('logout-modal');document.querySelector('.app-layout')?.setAttribute('inert','');document.querySelector('.top-nav')?.setAttribute('inert','');
    try{if(refreshInFlight)await refreshInFlight;}catch(_){}
    staffStopped=true;
    const result=await window.acsRevokeSession(API_BASE,token(),sessionStorage.getItem(REFRESH_KEY));
    clearStaffSession();heading.textContent='Signed Out';bodyHeading.textContent=result.confirmed?'You have logged out':'Signed out on this device';detail.textContent=result.confirmed?'Thank you for using Alavanza Commercial Space Portal.':'The server could not confirm session revocation. Your local credentials have been cleared.';
    button.hidden=false;close.hidden=false;button.focus();sessionStorage.setItem('acs_login_notice',result.confirmed?'Signed out successfully.':'Signed out locally. Server revocation could not be confirmed.');
  }
  async function submitCustomerInvite(event) {
    event.preventDefault(); const form=event.currentTarget;
    return withFormSubmit(form, async () => {
    if(state.user?.role!=='admin'){message('Only Admin accounts can invite customer accounts.','error');return;}
    const d=new FormData(form);const payload={full_name:String(d.get('full_name')).trim(),email:String(d.get('email')).trim(),phone:String(d.get('phone')||'').trim()||null,default_address:String(d.get('default_address')||'').trim()||null,role:'customer'};
    try{await api('/api/users',{method:'POST',body:JSON.stringify(payload)});closeModal('new-customer-modal');form.reset();message('Customer invitation sent.','success');await loadCustomers();}catch(e){message(e.message,'error');}
    });
  }
  let currentStaffSection='orders';
  const sectionLoaders={orders:()=>Promise.all([loadOrders(true),loadPayments(true)]),payments:()=>loadPayments(true),services:()=>loadServices(true),customers:()=>loadCustomers(true),schedules:()=>loadSchedules(),inventory:()=>Promise.all([loadInventory(true),loadMovements()])};
  function loadSection(section) {currentStaffSection=section;if(state.user)sectionLoaders[section]?.();}
  async function syncStaff(){
    if(staffStopped||staffLoggingOut||staffSyncRunning||!state.user)return;
    clearTimeout(staffSyncTimer);staffSyncRunning=true;
    try{if(!document.hidden&&!document.querySelector('.modal-overlay.active')&&!document.activeElement?.matches('.order-status-action')&&!busyOrders.size&&!busyPayments.size)await sectionLoaders[currentStaffSection]?.();}
    catch(e){console.warn('Staff refresh:',e.message);}
    finally{staffSyncRunning=false;if(!staffStopped&&!staffLoggingOut)staffSyncTimer=setTimeout(syncStaff,4500);}
  }
  window.loadStaffSection=loadSection;
  window.loadPayments=loadPayments;
  window.logoutStaff=logout;
  window.addEventListener('DOMContentLoaded', async () => {
    buildModals();
    // Existing modal forms now submit to the inventory API.
    const typeSelect=$('#new-inventory-form select'); if(typeSelect){typeSelect.name='service_type';typeSelect.disabled=false;typeSelect.innerHTML='<option value="Water">Water</option><option value="Laundry">Laundry</option><option value="Printing">Printing</option>';}
    const stockType=$('#stock-movement-form select'); if(stockType){stockType.name='service_type';stockType.disabled=true;}
    const movementForm=$('#stock-movement-form');
    if(movementForm){const direction=document.createElement('input');direction.type='hidden';direction.name='direction';direction.value='OUT';movementForm.appendChild(direction);movementForm.addEventListener('submit',submitStock);$('#movement-item-id')?.addEventListener('change',e=>{const item=state.inventory.find(x=>x.id===e.target.value);$('#stock-movement-form [name="service_type"]').value=item?.service_type||'Water';});}
    $('#new-inventory-form')?.addEventListener('submit',submitInventory);
    $('#new-order-modal #walkin-form')?.addEventListener('submit',submitWalkIn);
    $('#new-service-form')?.addEventListener('submit',submitService);
    $('#new-customer-form')?.addEventListener('submit',submitCustomerInvite);
    $('#walkin-service-type')?.addEventListener('change',updateWalkInFields);
    $('#walkin-bleach-requested')?.addEventListener('change',updateWalkInBleachFields);
    $('#walkin-customer-id')?.addEventListener('change',e=>{const c=state.customers.find(x=>x.id===e.target.value);if(c){$('#walkin-form [name="customer_name"]').value=c.full_name||'';$('#walkin-form [name="customer_phone"]').value=c.phone||'';}});
    $('#walkin-arrangement')?.addEventListener('change',updateArrangementFields);
    document.addEventListener('input',e=>{if(['order-search','customer-search','payment-search','inventory-search'].includes(e.target.id)){({ 'order-search':renderOrders,'customer-search':renderCustomers,'payment-search':renderPayments,'inventory-search':renderInventory })[e.target.id]();}});
    document.addEventListener('change',e=>{
      if(e.target.matches('.order-status-action'))changeOrderStatus(e.target.dataset.id,e.target.value);
      if(['order-service-filter','order-status-filter'].includes(e.target.id))renderOrders();
      if(e.target.id==='payments-status-filter')renderPayments();
      if(['inventory-service-filter','inventory-status-filter'].includes(e.target.id))renderInventory();
    });
    document.addEventListener('click',e=>{
      const close=e.target.closest('[data-close-modal]');if(close){closeModal(close.dataset.closeModal);return;}
      const detail=e.target.closest('.order-details-btn');if(detail){openOrderDetails(detail.dataset.id);return;}
      const payment=e.target.closest('.payment-details-btn');if(payment){reviewPayment(payment.dataset.id);return;}
      const history=e.target.closest('.customer-history-btn');if(history){viewCustomerOrders(history.dataset.id);return;}
      const price=e.target.closest('.edit-service-price');if(price){editServicePrice(price.dataset.id);return;}
      const availability=e.target.closest('.toggle-service-availability');if(availability){toggleServiceAvailability(availability.dataset.id);return;}
      const stock=e.target.closest('.quick-stock-btn');if(stock){if(!stock.disabled)configureStockModal(stock.dataset.direction,stock.dataset.id);return;}
      const cancel=e.target.closest('.cancel-order-btn');if(cancel){changeOrderStatus(cancel.dataset.id,'Cancelled');return;}
      const schedule=e.target.closest('.schedule-detail-btn');if(schedule){openOrderDetails(schedule.dataset.id);return;}
      const complete=e.target.closest('.schedule-complete-btn');if(complete){changeOrderStatus(complete.dataset.id,'Completed');return;}
      const rescheduleBtn=e.target.closest('.schedule-reschedule-btn');if(rescheduleBtn){reschedule(rescheduleBtn.dataset.id);return;}
      const clearBtn=e.target.closest('.schedule-clear-btn');if(clearBtn){clearSchedule(clearBtn.dataset.id);return;}
      const verify=e.target.closest('#verify-payment-btn');if(verify){updatePayment(verify.dataset.id,'verified');return;}
      const reject=e.target.closest('#reject-payment-btn');if(reject){updatePayment(reject.dataset.id,'rejected');return;}
      const refund=e.target.closest('#refund-payment-btn');if(refund){updatePayment(refund.dataset.id,'refunded');return;}
    });
    const usageButton=document.querySelector('[onclick*="openModal(\'log-usage-modal\')"]');
    if(usageButton){usageButton.removeAttribute('onclick');usageButton.addEventListener('click',()=>configureStockModal('OUT'));}
    // Make existing top-level controls functional without changing their visual style.
    document.querySelector('[onclick*="new-order-modal"]')?.addEventListener('click',e=>{e.preventDefault();openWalkIn();});
    document.querySelector('[onclick*="new-service-modal"]')?.addEventListener('click',()=>openModal('new-service-modal'));
    document.querySelector('[onclick*="new-customer-modal"]')?.addEventListener('click',()=>openModal('new-customer-modal'));
    document.querySelector('#staff-logout-button')?.addEventListener('click',e=>{e.preventDefault();logout();});
    window.addEventListener('pageshow',e=>{if(e.persisted&&!token())window.location.replace('./index.html');});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)syncStaff();});
    window.addEventListener('online',syncStaff);
    try { if(await verifySession()){ await Promise.all([loadOrders(),loadPayments(),loadServices(),loadCustomers(),loadSchedules(),loadInventory(),loadMovements()]); syncStaff(); } }
    catch(e){message(e.message,'error');}
  });
})();
