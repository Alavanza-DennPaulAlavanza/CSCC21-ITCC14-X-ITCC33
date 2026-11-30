// v4.3: a tab-scoped session, single-flight refresh, and one background sync loop.
const CUSTOMER_API = window.ACS_API_BASE || 'http://localhost:3000';
let customerRefresh = null, customerStopped = false, customerTimer, customerReady = false, customerSyncRunning = false;
const customerToken = () => sessionStorage.getItem('acs_access_token');
function endCustomerSession(message) {
    customerStopped = true; clearTimeout(customerTimer);
    window.acsStopSupport?.();
    const old = customerToken();
    let ownId=null, localUser=null;try{ownId=JSON.parse(sessionStorage.getItem('acs_user')||'null')?.id;localUser=JSON.parse(localStorage.getItem('acs_user')||'null');}catch(_){}
    for (const key of ['acs_access_token','acs_refresh_token','acs_user']) {
        sessionStorage.removeItem(key);
        
    }
    if ((old && localStorage.getItem('acs_access_token') === old)||(ownId&&localUser?.id===ownId&&localUser.role==='customer')) {
        for (const key of ['acs_access_token','acs_refresh_token','acs_user']) localStorage.removeItem(key);
    }
    if (message) { sessionStorage.setItem('acs_login_notice', message); window.location.replace('./index.html'); }
}
async function refreshCustomerToken() {
    if (customerStopped) return false;
    if (customerRefresh) return customerRefresh;
    const token = sessionStorage.getItem('acs_refresh_token');
    const old = customerToken();
    if (!token) return false;
    customerRefresh = (async () => {
        const r = await fetch(`${CUSTOMER_API}/api/auth/refresh`, {signal:AbortSignal.timeout(10000),method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({refresh_token:token})});
        if (r.status === 401 || r.status === 400) return false;
        if (!r.ok) throw new Error('Session refresh temporarily unavailable.');
        const data = await r.json();
        if (customerStopped || customerToken() !== old || !data.access_token || !data.refresh_token) return false;
        sessionStorage.setItem('acs_access_token',data.access_token);
        sessionStorage.setItem('acs_refresh_token',data.refresh_token);
        return true;
    })();
    try { return await customerRefresh; } finally { customerRefresh = null; }
}
async function customerFetch(url, options = {}, retry = true) {
    if(customerStopped||customerLoggingOut)throw new Error('Session is ending.');
    const path = url.startsWith('/') ? url : new URL(url).pathname + new URL(url).search;
    const token = customerToken();
    const headers = {...options.headers};
    if (headers.Authorization) {
        if (customerStopped || customerLoggingOut || !token) throw new Error('Please sign in again.');
        headers.Authorization = `Bearer ${token}`;
    }
    const r = await fetch(`${CUSTOMER_API}${path}`, {signal:AbortSignal.timeout(20000),...options,headers,cache:'no-store'});
    if (r.status === 403 && headers.Authorization) {
        const data=await r.clone().json().catch(()=>({}));
        if (!customerLoggingOut && /deactivated|no accessible profile|no recognized application role/i.test(data.message||'')) {endCustomerSession(data.message);throw new Error(data.message);}
    }
    if(customerLoggingOut||customerStopped)throw new Error('Session is ending.');
    if (r.status !== 401 || !headers.Authorization) return r;
    // Wrong current password is a credential error, not an expired session.
    if (path === '/api/users/me/password') {
        const data = await r.clone().json().catch(()=>({}));
        if (data.code === 'CURRENT_PASSWORD_INVALID' || /current password/i.test(data.message || '')) return r;
    }
    if (retry && !customerStopped && !customerLoggingOut && ((customerToken() && customerToken() !== token) || await refreshCustomerToken())) return customerFetch(path,options,false);
    if (!customerStopped&&!customerLoggingOut) endCustomerSession('Your session expired. Please sign in again.');
    throw new Error('Your session expired. Please sign in again.');
}
// One non-blocking toast, no stacked notification HTML. Durable read flags are acknowledged after display.
const customerToastQueue = []; let customerToastActive = false;
function customerToast(text, tone='blue', onShown=null, key=null) {
    if(customerStopped||customerLoggingOut)return;
    const existing=key&&customerToastQueue.find(x=>x.key===key);
    if(existing){const old=existing.onShown;Object.assign(existing,{text,tone,onShown:()=>{old?.();onShown?.();}});}
    else if(onShown || !customerToastQueue.some(x=>x.text===text&&x.tone===tone))customerToastQueue.push({text,tone,onShown,key});
    showNextCustomerToast();
}
function showNextCustomerToast() {
    if (customerToastActive || !customerToastQueue.length || document.hidden || customerStopped || customerLoggingOut) return;
    customerToastActive = true;
    const item = customerToastQueue.shift();
    let node = document.getElementById('acs-customer-toast');
    if (!node) {
        node = document.createElement('div'); node.id='acs-customer-toast';
        node.setAttribute('role','status'); node.setAttribute('aria-live','polite');
        document.body.append(node);
    }
    node.className=`acs-toast acs-toast-${item.tone}`;
    node.replaceChildren();
    const text=document.createElement('span'); text.textContent=item.text;
    const close=document.createElement('button'); close.type='button'; close.textContent='×'; close.setAttribute('aria-label','Dismiss notification');
    node.append(text,close); node.hidden=false;
    let timer; const finish=()=>{clearTimeout(timer);node.hidden=true;customerToastActive=false;showNextCustomerToast();};
    close.onclick=finish; timer=setTimeout(finish,3200);
    if(item.onShown) item.onShown();
}
const seenNotifications = new Set(), pendingNotificationAcks = new Set(), latestNotificationTime = new Map();
let notificationAckRequest=null;
async function flushNotificationAcks(){
 if(notificationAckRequest||customerStopped||customerLoggingOut||!customerToken())return notificationAckRequest;
 notificationAckRequest=(async()=>{for(const id of [...pendingNotificationAcks]){try{const r=await customerFetch(`/api/notifications/${encodeURIComponent(id)}/read`,{method:'PATCH',headers:{Authorization:`Bearer ${customerToken()}`}});if(r.ok||r.status===404)pendingNotificationAcks.delete(id);}catch(e){console.warn('Notification acknowledgement:',e.message);}}})();
 try{await notificationAckRequest;}finally{notificationAckRequest=null;}
}
function customerStatusBadge(value) {
    const raw=String(value||'Unknown');const key=raw.toLowerCase().replace(/[^a-z0-9]+/g,'-');
    if(key==='closed-unpaid')return '<span class="status-badge cancelled">Cancelled</span>';
    if(key==='submitted')return '<span class="status-badge pending">Pending</span>';
    if(key==='paid')return '<span class="status-badge verified">Verified</span>';
    return `<span class="status-badge ${key}">${escapeCustomerText(raw.charAt(0).toUpperCase()+raw.slice(1))}</span>`;
}
function notificationTone(title) {
    if (/cancel|reject|fail/i.test(title)) return 'red';
    if (/complete|verified|paid/i.test(title)) return 'green';
    if (/pending|submitted/i.test(title)) return 'orange';
    return 'blue';
}
let customerNotificationRequest = null, customerCatalogRequest = null, customerOrdersRequest = null;
let catalogSignature = '', orderSignature = '', activeOrderDetail = null, detailRequest = 0;
async function syncCustomer() {
    if (customerStopped || customerLoggingOut || !customerReady || customerSyncRunning) return;
    clearTimeout(customerTimer);customerSyncRunning=true;
    try{
      if(!document.hidden&&customerToken())await Promise.allSettled([loadServiceCatalogs(true),loadCustomerNotifications(),...(document.getElementById('order-tracker')?.classList.contains('active')?[loadCustomerOrders(true)]:[])]);
    } finally {customerSyncRunning=false;if(!customerStopped&&!customerLoggingOut)customerTimer=setTimeout(syncCustomer,3500);}
}
function validCustomerPhone(value) { return !value || /^(?:\+63|0)9\d{9}$/.test(value.replace(/[ ()-]/g,'')); }
function preserveCatalogSelection(dropdown, previous, previousLabel) {
    if (!previous) return;
    if ([...dropdown.options].some(o=>o.value===previous)) { dropdown.value=previous; return; }
    // Do not silently convert a selected consumable into "No preference".
    const unavailable=document.createElement('option'); unavailable.value=previous;
    unavailable.textContent=`${previousLabel.replace(/ \(unavailable\)$/,'')} (unavailable)`;
    unavailable.disabled=true; dropdown.append(unavailable); dropdown.value=previous;
}
// Store services retrieved from the backend.
let waterServices = [];
let laundryServices = [];
let laundryProducts = [];

function switchView(viewId, event) {
    document.querySelectorAll('.panel-section').forEach(sec => sec.classList.remove('active'));
    document.querySelectorAll('.sidebar-nav .nav-item').forEach(btn => btn.classList.remove('active'));

    document.getElementById(viewId).classList.add('active');
    if (event && event.currentTarget) {
        event.currentTarget.classList.add('active');
    }

    const titles = {
        'choose-service': ['HOME', 'Select your service, fill out order details, and track your requests.'],
        'order-tracker': ['Track Order Status', 'Monitor active water orders and laundry turnaround states.'],
        'account-settings': ['Account Settings', 'Manage your profile and account preferences.']
    };
    document.getElementById('header-title').innerText = titles[viewId][0];
    document.getElementById('header-desc').innerText = titles[viewId][1];

    if (viewId === 'order-tracker') {
        loadCustomerOrders();
        loadCustomerNotifications();
    }
}

function selectServiceTab(type) {
    const promptBox = document.getElementById('no-service-prompt');
    if (promptBox) {
        promptBox.style.display = 'none';
    }

    document.getElementById('tab-water-btn').classList.remove('active');
    document.getElementById('tab-laundry-btn').classList.remove('active');

    document.getElementById('water-form-content').classList.remove('active');
    document.getElementById('laundry-form-content').classList.remove('active');

    if (type === 'water') {
        document.getElementById('tab-water-btn').classList.add('active');
        document.getElementById('water-form-content').classList.add('active');
    } else if (type === 'laundry') {
        document.getElementById('tab-laundry-btn').classList.add('active');
        document.getElementById('laundry-form-content').classList.add('active');
    }
}



function bookingRequirements(service, arrangement) {
    const pickup = arrangement.startsWith('home_pickup_');
    const delivery = ['home_pickup_delivery','walk_in_refill_delivery','drop_off_home_delivery','home_pickup_return_delivery'].includes(arrangement);
    for (const [suffix, required, label] of [['PickupAddress',pickup,'Pickup Address'],['DeliveryAddress',delivery,'Delivery Address'],['ScheduledAt',false,pickup?'Pickup Date & Time (Optional)':'Select Date & Time (Optional)']]) {
        const field=document.getElementById(service+suffix);
        if (!field) continue;
        field.required=required;
        if(suffix!=='ScheduledAt') field.disabled=!required;
        const el=field.closest('.form-group')?.querySelector('label');
        if(el){el.htmlFor=field.id;el.textContent=label+(required?' *':'');}
    }
}
function validateBookingFields(service, arrangement, paymentMethod) {
    const allowed=service==='water'?['home_pickup_delivery','walk_in_refill_delivery','home_pickup_station_pickup']:['drop_off_home_delivery','home_pickup_return_delivery','home_pickup_station_pickup'];
    const fail=(message,id)=>{customerToast(message,'red');if(id)document.getElementById(id)?.focus();return false;};
    if(!allowed.includes(arrangement))return fail('Choose a fulfillment arrangement.',service+'DeliveryToggle');
    bookingRequirements(service,arrangement);
    for(const suffix of ['PickupAddress','DeliveryAddress']){
        const field=document.getElementById(service+suffix),value=field.value.trim();
        if(field.required&&(!value||value.length>500))return fail(`Enter a valid ${suffix==='PickupAddress'?'pickup':'delivery'} address.`,field.id);
    }
    const date=document.getElementById(service+'ScheduledAt');
    if(date.value&&(!Number.isFinite(new Date(date.value).getTime())||new Date(date.value)<=new Date()))return fail('Select a future date and time.',date.id);
    if(!['Cash on Delivery (COD)','GCash Online Payment'].includes(paymentMethod))return fail('Choose a payment method.',service+'PaymentMethod');
    const phone=String(window.acsCustomer?.phone||'').trim().replace(/[ ()-]/g,'');
    if(!/^(?:\+63|0)9\d{9}$/.test(phone))return fail('Enter a valid mobile number in Account Settings before booking.');
    if(document.getElementById(service+'Notes').value.length>2000)return fail('Special instructions must be 2,000 characters or fewer.',service+'Notes');
    return true;
}
function toggleSchedule(service) {
    if (service === 'water') {
        const arrangement = document.getElementById('waterDeliveryToggle').value;
        bookingRequirements('water',arrangement);
        const deliveryBox = document.getElementById('waterAddressBox');

        if (deliveryBox) {
            deliveryBox.style.display =
                ['home_pickup_delivery','walk_in_refill_delivery'].includes(arrangement) ? 'flex' : 'none';
        }

        const pickup = document.getElementById('waterPickupAddress');
        if (pickup) pickup.closest('.form-group').style.display = arrangement === 'walk_in_refill_delivery' ? 'none' : '';
        populateWaterOptions(true);
        return;
    }

    if (service === 'laundry') {
        const arrangement = document.getElementById('laundryDeliveryToggle').value;
        bookingRequirements('laundry',arrangement);

        const scheduleBox = document.getElementById('laundryScheduleBox');
        const pickupBox = document.getElementById('laundryPickupAddressBox');
        const deliveryBox = document.getElementById('laundryAddressBox');

        // Keep the optional scheduling field visible.
        if (scheduleBox) {
            scheduleBox.style.display = 'flex';
        }

        // Show pickup address only when the customer requests home pickup.
        if (pickupBox) {
            pickupBox.style.display =
                arrangement === 'home_pickup_return_delivery' ||
                    arrangement === 'home_pickup_station_pickup'
                    ? 'flex'
                    : 'none';
        }

        // Show delivery address when home delivery is selected.
        if (deliveryBox) {
            deliveryBox.style.display =
                arrangement === 'drop_off_home_delivery' ||
                    arrangement === 'home_pickup_return_delivery'
                    ? 'flex'
                    : 'none';
        }
    }
}

let signinRedirectUrl = "customer.html";

function openSigninModal(redirectUrl = "customer.html", autoRedirectMs = 0) {
    signinRedirectUrl = redirectUrl;

    const modal = document.getElementById("signin-modal-backdrop");
    const continueBtn = document.getElementById("signin-continue-btn");

    if (continueBtn) {
        continueBtn.href = signinRedirectUrl;
    }

    if (modal) {
        modal.hidden = false;
    }

    if (autoRedirectMs > 0) {
        setTimeout(() => {
            window.location.href = signinRedirectUrl;
        }, autoRedirectMs);
    }
}

function closeSigninModal() {
    const modal = document.getElementById("signin-modal-backdrop");
    if (modal) {
        modal.hidden = true;
    }
}

document.addEventListener("click", function (event) {
    const modal = document.getElementById("signin-modal-backdrop");
    if (modal && !modal.hidden && event.target === modal) {
        closeSigninModal();
    }
});

document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
        closeSigninModal();
    }
});

let customerLoggingOut=false;
async function openLogoutModal(event) {
    event?.preventDefault();
    if(customerLoggingOut||customerStopped)return;
    customerLoggingOut=true;clearTimeout(customerTimer);
    window.acsStopSupport?.();
    const modal=document.getElementById('logout-modal-backdrop');
    const title=modal.querySelector('h2'), heading=modal.querySelector('h3'), detail=modal.querySelector('p');
    const button=modal.querySelector('.logout-signin-btn'), close=modal.querySelector('.logout-modal-close');
    title.textContent='Signing out…';heading.textContent='Ending your session';detail.textContent='Please keep this page open.';
    button.hidden=true;close.hidden=true;modal.hidden=false;
    document.querySelector('.sidebar')?.setAttribute('inert','');
    document.querySelector('.main-content')?.setAttribute('inert','');
    document.body.classList.add('acs-logging-out');
    // Let an existing single-flight refresh finish before revoking its current token.
    try{if(customerRefresh)await customerRefresh;}catch(_){}
    customerStopped=true;
    const result=await window.acsRevokeSession(CUSTOMER_API,customerToken(),sessionStorage.getItem('acs_refresh_token'));
    endCustomerSession();
    title.textContent='Signed Out';heading.textContent=result.confirmed?'You have logged out':'Signed out on this device';
    detail.textContent=result.confirmed?'Thank you for using Alavanza Commercial Space Portal.':'The server could not confirm session revocation. Your local credentials have been cleared.';
    button.hidden=false;close.hidden=false;button.focus();
    sessionStorage.setItem('acs_login_notice',result.confirmed?'Signed out successfully.':'Signed out locally. Server revocation could not be confirmed.');
}
function closeLogoutModal() {
    const button=document.querySelector('#logout-modal-backdrop .logout-signin-btn');
    if(customerLoggingOut&&button&&!button.hidden)window.location.replace('./index.html');
}
window.addEventListener('pageshow',event=>{if(event.persisted&&!customerToken())window.location.replace('./index.html');});

// Load the authenticated customer's profile.

async function initializeCustomerProfile() {
    if(customerReady||customerStopped)return;
    const accessToken = sessionStorage.getItem("acs_access_token");
    const savedUser = sessionStorage.getItem("acs_user");

    if (!accessToken || !savedUser) {
        window.location.href = "./index.html";
        return;
    }

    try {
        // Retrieve the latest customer profile from the backend.
        const response = await customerFetch("http://localhost:3000/api/users/me", {
            method: "GET",
            headers: {
                "Authorization": `Bearer ${accessToken}`,
                "Content-Type": "application/json"
            }
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            if (response.status === 401) {
                sessionStorage.removeItem("acs_access_token");
                sessionStorage.removeItem("acs_refresh_token");
                sessionStorage.removeItem("acs_user");
                window.location.href = "./index.html";
                return;
            }

            throw new Error(result.message || "Unable to retrieve customer profile.");
        }

        const user = result.user;
        if (user?.role !== "customer") { endCustomerSession("Customer account required."); return; }

        // Update the locally saved customer information.
        sessionStorage.setItem("acs_user", JSON.stringify(user));
        window.acsCustomer = user;

        // Update sidebar.
        document.getElementById("customer-sidebar-name").textContent =
            user.full_name || user.email;

        document.getElementById("customer-sidebar-role").textContent =
            user.role || "Account";

        // Update Account Settings.
        document.getElementById("customer-full-name").value =
            user.full_name || "";

        document.getElementById("customer-email").value =
            user.email || "";

        document.getElementById("customer-phone").value =
            user.phone || "";

        document.getElementById("customer-address").value =
            user.default_address || "";

        customerReady = true;
        syncCustomer();

    } catch (error) {
        console.error("Profile loading failed:", error);
        if (!customerStopped) {customerToast(error.message || "Unable to load customer profile.","red");customerTimer=setTimeout(initializeCustomerProfile,5000);}
    }
}
document.addEventListener("DOMContentLoaded",initializeCustomerProfile);

document.addEventListener("DOMContentLoaded", function () {
    const saveProfileButton = document.getElementById("save-customer-profile");

    if (!saveProfileButton) return;

    saveProfileButton.addEventListener("click", async function () {
        if(saveProfileButton.disabled)return;
        const accessToken = sessionStorage.getItem("acs_access_token");

        const fullName = document.getElementById("customer-full-name").value.trim();
        const phone = document.getElementById("customer-phone").value.trim();
        const address = document.getElementById("customer-address").value.trim();
        const currentPassword = document.getElementById('customer-current-password')?.value || '';
        const newPassword = document.getElementById('customer-new-password')?.value || '';

        if (Boolean(currentPassword) !== Boolean(newPassword)) {
            customerToast('Enter both your current password and new password to change your password.',"red");
            return;
        }
        if (newPassword && (newPassword.length < 8 || new TextEncoder().encode(newPassword).length > 72 || newPassword === currentPassword)) {
            customerToast('Use a different password with 8–72 characters.',"red");
            return;
        }

        if (!validCustomerPhone(phone)) { customerToast("Enter a valid Philippine mobile number (09XXXXXXXXX or +639XXXXXXXXX).", "red"); return; }
        if (!fullName || fullName.length > 120) {
            customerToast("Please enter your full name.","red");
            return;
        }

        saveProfileButton.disabled = true;
        saveProfileButton.innerHTML = "Saving...";

        try {
            const response = await customerFetch("http://localhost:3000/api/users/me", {
                method: "PUT",
                headers: {
                    "Authorization": `Bearer ${accessToken}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    full_name: fullName,
                    phone: phone,
                    default_address: address
                })
            });

            const result = await response.json();

            if (!response.ok || !result.success) {
                throw new Error(result.message || "Unable to update profile.");
            }

            const updatedUser = result.user;

            sessionStorage.setItem("acs_user", JSON.stringify(updatedUser));
            window.acsCustomer = updatedUser;

            document.getElementById("customer-sidebar-name").textContent =
                updatedUser.full_name || updatedUser.email;

            if (newPassword) {
                const passwordResponse = await customerFetch('http://localhost:3000/api/users/me/password', {
                    method: 'PATCH',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword })
                });
                const passwordResult = await passwordResponse.json().catch(() => ({}));
                if (!passwordResponse.ok || !passwordResult.success) {
                    throw new Error(`Profile saved, but password was not changed: ${passwordResult.message || 'Password update failed.'}`);
                }
                document.getElementById('customer-current-password').value = '';
                document.getElementById('customer-new-password').value = '';
                endCustomerSession('Password changed successfully. Sign in using your new password.');
                return;
            } else {
                customerToast('Profile updated successfully','green');
            }

            

        } catch (error) {
            console.error("Profile update failed:", error);
            if(!customerStopped) customerToast(error.message || "Unable to save profile.","red");
        } finally {
            saveProfileButton.disabled = false;
            saveProfileButton.innerHTML =
                '<i class="fa-solid fa-floppy-disk"></i> Save Changes';
        }
    });
});

// Single-flight catalog fetch. Rebuild only when actual data changes.
async function loadServiceCatalogs(silent=false) {
    if (customerCatalogRequest) return customerCatalogRequest;
    customerCatalogRequest=(async()=>{
      try {
        const response=await customerFetch('/api/services?available=true');
        const result=await response.json();
        if(!response.ok || !result.success || !Array.isArray(result.data)) throw new Error('Unable to load services.');
        const rows=result.data.filter(i=>i.availability!==false);
        const sig=JSON.stringify(rows); if(sig===catalogSignature)return;
        catalogSignature=sig;
        waterServices=rows.filter(i=>i.service_type==='Water' && i.catalog_kind!=='water_bulk' && (i.catalog_kind!=='water_product'||Number(i.stock_quantity)>0));
        laundryServices=rows.filter(i=>i.service_type==='Laundry'&&i.catalog_kind==='laundry_service');
        laundryProducts=rows.filter(i=>i.service_type==='Laundry'&&['detergent','conditioner','bleach'].includes(String(i.category||'').toLowerCase()));
        populateWaterOptions();
        populateServiceDropdown('laundryService',laundryServices,'Select a Laundry Service');
        populateLaundryProductDropdown('laundryDetergent','detergent','No preference — staff selects');
        populateLaundryProductDropdown('laundryConditioner','conditioner','No preference — staff selects');
        populateLaundryProductDropdown('laundryBleachProduct','bleach','Select Bleach Product');
        calculateLaundryTotal();
      } catch(error) { console.warn('Catalog refresh:',error.message); if(!silent&&!customerStopped)customerToast(error.message,'red'); }
    })();
    try {await customerCatalogRequest;} finally {customerCatalogRequest=null;}
}

async function refreshCatalogAfterMutation(){if(customerCatalogRequest)await customerCatalogRequest;await loadServiceCatalogs(true);}
function populateServiceDropdown(elementId, services, placeholder) {
    const dropdown = document.getElementById(elementId);

    if (!dropdown) return;

    const previous=dropdown.value, previousLabel=dropdown.selectedOptions[0]?.textContent||'Previous selection';
    dropdown.innerHTML = `<option value="">${placeholder}</option>`;

    services.forEach(service => {
        const option = document.createElement("option");

        option.value = service.id;
        option.textContent =
            `${service.item_name} - ₱${Number(service.selling_price).toFixed(2)}`;

        dropdown.appendChild(option);
    });
    preserveCatalogSelection(dropdown,previous,previousLabel);
}

function populateLaundryProductDropdown(elementId, category, placeholder) {
    const dropdown = document.getElementById(elementId);

    if (!dropdown) return;

    const products = laundryProducts.filter(
        item => (item.category || "").toLowerCase() === category && Number(item.stock_quantity) > 0
    );

    const previous=dropdown.value, previousLabel=dropdown.selectedOptions[0]?.textContent||'Previous selection';
    dropdown.innerHTML = `<option value="">${placeholder}</option>`;

    products.forEach(product => {
        const option = document.createElement("option");

        option.value = product.id;
        option.textContent = `${product.item_name} (${Number(product.stock_quantity)} available)`;

        dropdown.appendChild(option);
    });
    preserveCatalogSelection(dropdown,previous,previousLabel);
}

function calculateLaundryTotal() {
    const serviceId = document.getElementById("laundryService").value;
    const weightKg = Number(document.getElementById("laundryLoads").value);
    const displayTotal = document.getElementById("laundryDisplayTotal");

    const selectedService = laundryServices.find(
        service => service.id === serviceId
    );

    if (!selectedService || weightKg <= 0 || !Number.isFinite(weightKg)) {
        displayTotal.textContent = "₱0.00";
        const hint=document.getElementById("laundry-load-hint"); if(hint && displayTotal.id==="laundryDisplayTotal")hint.textContent="Maximum 7 kg per load";
        return;
    }

    const pricePerLoad = Number(selectedService.selling_price);
    const numberOfLoads = Math.ceil(weightKg / 7);
    const total = numberOfLoads * pricePerLoad;
    const hint=document.getElementById("laundry-load-hint"); if(hint) hint.textContent=`${numberOfLoads} load${numberOfLoads===1?"":"s"} · maximum 7 kg per load`;

    displayTotal.textContent = `₱${total.toFixed(2)}`;
}

function calculateWaterTotal() {
    const serviceId = document.getElementById("waterType").value;
    const quantity = Number(document.getElementById("waterQty").value);
    const displayTotal = document.getElementById("waterDisplayTotal");

    const selectedService = waterServices.find(
        service => service.id === serviceId
    );

    if (!selectedService || quantity <= 0 || !Number.isFinite(quantity)) {
        displayTotal.textContent = "₱0.00";
        const hint=document.getElementById("laundry-load-hint"); if(hint && displayTotal.id==="laundryDisplayTotal")hint.textContent="Maximum 7 kg per load";
        return;
    }

    const unitPrice = Number(selectedService.selling_price);
    const total = quantity * unitPrice;

    displayTotal.textContent = `₱${total.toFixed(2)}`;
}


document.addEventListener("DOMContentLoaded", function () {
    const waterSubmitButton = document.getElementById("submit-water-order");

    if (waterSubmitButton) {
        waterSubmitButton.addEventListener("click", submitWaterOrder);
    }
});

async function submitWaterOrder() {
    const waterSubmitButton = document.getElementById("submit-water-order");
    if(waterSubmitButton.disabled)return;
    const accessToken = sessionStorage.getItem("acs_access_token");

    const serviceId = document.getElementById("waterType").value;
    const arrangement = document.getElementById("waterDeliveryToggle").value;
    const quantity = Number(document.getElementById("waterQty").value);

    const pickupAddress = document.getElementById("waterPickupAddress").value.trim();
    const deliveryAddress = document.getElementById("waterDeliveryAddress").value.trim();

    const scheduledValue = document.getElementById("waterScheduledAt").value;
    const paymentMethod = document.getElementById("waterPaymentMethod").value;
    const paymentReference = document.getElementById("waterPaymentReference").value.trim();
    const notes = document.getElementById("waterNotes").value.trim();

    // Basic validation
    if (!accessToken) {
        customerToast("Your session has expired. Please sign in again.","red");
        window.location.href = "index.html";
        return;
    }

    if (!validateBookingFields("water",arrangement,paymentMethod)) return;

    if (!serviceId || !waterServices.some(i=>i.id===serviceId && (i.catalog_kind==='water_product'||i.catalog_kind===(['home_pickup_delivery','walk_in_refill_delivery'].includes(arrangement)?'water_delivery':'water_refill')))) {
        customerToast("Please select an available Water service for this arrangement.","red");
        return;
    }

    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647) {
        customerToast("Please enter a valid quantity.","red");
        return;
    }

    const selectedWater=waterServices.find(i=>i.id===serviceId);
    if(selectedWater?.catalog_kind==='water_product' && Number(selectedWater.stock_quantity)<quantity){customerToast("Not enough water stock available.","red");return;}
    if (arrangement !== "walk_in_refill_delivery" && !pickupAddress) {
        customerToast("Please enter your pickup address.","red");
        return;
    }

    if (["home_pickup_delivery", "walk_in_refill_delivery"].includes(arrangement) && !deliveryAddress) {
        customerToast("Please enter your delivery address.","red");
        return;
    }

    if (paymentMethod === "GCash Online Payment" && !/^\d{8,20}$/.test(paymentReference)) {
        customerToast("Enter a valid numeric GCash reference number (8–20 digits).","red");
        return;
    }

    // Convert the optional schedule to ISO format.
    let scheduledAt = null;

    if (scheduledValue) {
        const selectedDate = new Date(scheduledValue);

        if (Number.isNaN(selectedDate.getTime()) || selectedDate <= new Date()) {
            customerToast("Please select a future date and time.","red");
            return;
        }

        scheduledAt = selectedDate.toISOString();
    }

    const orderData = {
        service_type: "Water",
        service_arrangement: arrangement,
        service_id: serviceId,
        quantity: quantity,
        expected_total: Number((quantity*Number(selectedWater.selling_price)).toFixed(2)),
        pickup_address: arrangement === "walk_in_refill_delivery" ? null : pickupAddress,
        delivery_address: ["home_pickup_delivery", "walk_in_refill_delivery"].includes(arrangement) ? deliveryAddress : null,
        scheduled_at: scheduledAt,
        payment_method: paymentMethod,
        notes: notes
    };

    if (paymentMethod === "GCash Online Payment") {
        orderData.reference_number = paymentReference;
    }

    try {
        waterSubmitButton.disabled = true;
        waterSubmitButton.textContent = "Submitting...";

        const response = await customerFetch("http://localhost:3000/api/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
            },
            body: JSON.stringify(orderData)
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            if(response.status===409)refreshCatalogAfterMutation();
            throw new Error(result.message || "Unable to submit Water order.");
        }

        customerToast("Order pending", "orange");
        // Clear only purchased selection; keep addresses and other user-entered details.
        document.getElementById("waterType").value=""; calculateWaterTotal();
        await loadCustomerOrders();
        await refreshCatalogAfterMutation();

        

    } catch (error) {
        console.error("Water order submission failed:", error);
        customerToast(error.message,"red");
    } finally {
        waterSubmitButton.disabled = false;
        waterSubmitButton.innerHTML =
            '<i class="fa-solid fa-paper-plane"></i> Submit Water Order';
    }
}

function toggleBleachOption() {
    const bleachRequested = document.getElementById("laundryBleach").value;
    const bleachProductBox = document.getElementById("laundryBleachProductBox");
    const bleachProduct = document.getElementById("laundryBleachProduct");

    bleachProduct.required=bleachRequested === "true";
    bleachProduct.disabled=bleachRequested !== "true";
    if (bleachRequested === "true") {
        bleachProductBox.style.display = "flex";
    } else {
        bleachProductBox.style.display = "none";
        bleachProduct.value = "";
    }
}


// Submit Laundry orders.
document.addEventListener("DOMContentLoaded", function () {
    const laundrySubmitButton = document.getElementById("submit-laundry-order");

    if (laundrySubmitButton) {
        laundrySubmitButton.addEventListener("click", submitLaundryOrder);
    }
});

async function submitLaundryOrder() {
    const laundrySubmitButton = document.getElementById("submit-laundry-order");
    if(laundrySubmitButton.disabled)return;
    const accessToken = sessionStorage.getItem("acs_access_token");

    const serviceId = document.getElementById("laundryService").value;
    const arrangement = document.getElementById("laundryDeliveryToggle").value;
    const weightKg = Number(document.getElementById("laundryLoads").value);

    const detergentId = document.getElementById("laundryDetergent").value;
    const conditionerId = document.getElementById("laundryConditioner").value;

    const bleachRequested =
        document.getElementById("laundryBleach").value === "true";

    const bleachId = document.getElementById("laundryBleachProduct").value;

    const pickupAddress =
        document.getElementById("laundryPickupAddress").value.trim();

    const deliveryAddress =
        document.getElementById("laundryDeliveryAddress").value.trim();

    const scheduledValue =
        document.getElementById("laundryScheduledAt").value;

    const paymentMethod =
        document.getElementById("laundryPaymentMethod").value;

    const paymentReference =
        document.getElementById("laundryPaymentReference").value.trim();

    // Validate customer session.
    if (!accessToken) {
        customerToast("Your session has expired. Please sign in again.","red");
        window.location.href = "index.html";
        return;
    }

    if (!validateBookingFields("laundry",arrangement,paymentMethod)) return;

    // Validate selected service.
    if (!serviceId || !laundryServices.some(i=>i.id===serviceId)) {
        customerToast("Please select an available Laundry service.","red");
        return;
    }

    if (!Number.isFinite(weightKg) || weightKg < 0.1 || weightKg > 100000 || Math.abs(weightKg*10-Math.round(weightKg*10))>1e-7) {
        customerToast("Please enter a valid laundry weight.","red");
        return;
    }

    // Validate addresses according to the selected arrangement.
    const requiresPickupAddress = [
        "home_pickup_return_delivery",
        "home_pickup_station_pickup"
    ].includes(arrangement);

    const requiresDeliveryAddress = [
        "drop_off_home_delivery",
        "home_pickup_return_delivery"
    ].includes(arrangement);

    if (requiresPickupAddress && !pickupAddress) {
        customerToast("Please enter your pickup address.","red");
        return;
    }

    if (requiresDeliveryAddress && !deliveryAddress) {
        customerToast("Please enter your delivery address.","red");
        return;
    }

    // Validate bleach selection.
    if (bleachRequested && !bleachId) {
        customerToast("Please select a bleach product.","red");
        return;
    }

    for(const [id,kind] of [[detergentId,'detergent'],[conditionerId,'conditioner'],[bleachRequested?bleachId:null,'bleach']]){
        if(id && !laundryProducts.some(i=>i.id===id&&i.category?.toLowerCase()===kind&&Number(i.stock_quantity)>0)){customerToast(`Selected ${kind} is unavailable. Choose another product.`, 'red');return;}
    }
    // Validate GCash reference.
    if (paymentMethod === "GCash Online Payment" && !/^\d{8,20}$/.test(paymentReference)) {
        customerToast("Enter a valid numeric GCash reference number (8–20 digits).","red");
        return;
    }

    // Convert optional schedule to ISO format.
    let scheduledAt = null;

    if (scheduledValue) {
        const selectedDate = new Date(scheduledValue);

        if (
            Number.isNaN(selectedDate.getTime()) ||
            selectedDate <= new Date()
        ) {
            customerToast("Please select a future date and time.","red");
            return;
        }

        scheduledAt = selectedDate.toISOString();
    }

    // Prepare the order information.
    const orderData = {
        service_type: "Laundry",
        service_arrangement: arrangement,
        service_id: serviceId,
        weight_kg: weightKg,
        expected_total: Number((Math.ceil(weightKg/7)*Number(laundryServices.find(i=>i.id===serviceId).selling_price)).toFixed(2)),

        detergent_id: detergentId || null,
        fabric_conditioner_id: conditionerId || null,

        bleach_requested: bleachRequested,
        bleach_id: bleachRequested ? bleachId : null,

        pickup_address: requiresPickupAddress ? pickupAddress : null,
        delivery_address: requiresDeliveryAddress ? deliveryAddress : null,

        scheduled_at: scheduledAt,
        payment_method: paymentMethod,

        notes: document.getElementById("laundryNotes").value.trim(),
    };

    if (paymentMethod === "GCash Online Payment") {
        orderData.reference_number = paymentReference;
    }

    try {
        laundrySubmitButton.disabled = true;
        laundrySubmitButton.textContent = "Submitting...";

        const response = await customerFetch("http://localhost:3000/api/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
            },
            body: JSON.stringify(orderData)
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            if(response.status===409)refreshCatalogAfterMutation();
            throw new Error(
                result.message || "Unable to submit Laundry booking."
            );
        }

        customerToast("Order pending", "orange");
        for(const id of ["laundryService","laundryDetergent","laundryConditioner","laundryBleachProduct"])document.getElementById(id).value="";
        document.getElementById("laundryBleach").value="false";toggleBleachOption();calculateLaundryTotal();
        await loadCustomerOrders();
        await refreshCatalogAfterMutation();

        

    } catch (error) {
        console.error("Laundry order submission failed:", error);
        customerToast(error.message,"red");

    } finally {
        laundrySubmitButton.disabled = false;
        laundrySubmitButton.innerHTML =
            '<i class="fa-solid fa-paper-plane"></i> Submit Laundry Booking';
    }
}

async function loadCustomerOrders(silent=false) {
    if(customerOrdersRequest) return customerOrdersRequest;
    customerOrdersRequest=fetchCustomerOrders(silent);
    try {await customerOrdersRequest;} finally {customerOrdersRequest=null;}
}
async function fetchCustomerOrders(silent=false) {
    const tableBody = document.getElementById("order-tracker-body");
    const accessToken = sessionStorage.getItem("acs_access_token");

    if (!accessToken) {
        tableBody.innerHTML = `
            <tr>
                <td colspan="5">Please sign in to view your orders.</td>
            </tr>
        `;
        return;
    }

    try {
        const response = await customerFetch("http://localhost:3000/api/orders", {
            headers: {
                "Authorization": `Bearer ${accessToken}`
            }
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(result.message || "Unable to load orders.");
        }

        const sig=JSON.stringify(result.data||[]);
        if(sig===orderSignature)return;
        orderSignature=sig;
        if(activeOrderDetail && !document.getElementById("customer-retry-payment")?.matches(":focus-within")) await viewOrderDetails(activeOrderDetail,true);
        if (!result.data || result.data.length === 0) {
            tableBody.innerHTML = `
                <tr>
                    <td colspan="5">You don't have any orders yet.</td>
                </tr>
            `;
            return;
        }

        

        tableBody.innerHTML = result.data.map(order => `
            <tr>
                <td>${order.id}</td>
                <td>${escapeCustomerText(order.service_type)}</td>
                <td>${escapeCustomerText(order.service_arrangement || "Not specified")}</td>
                <td>${customerStatusBadge(order.status)}</td>
                <td>
                    <button type="button" onclick="viewOrderDetails('${order.id}')">
                        View Details
                    </button>
                </td>
            </tr>
        `).join("");

    } catch (error) {
        console.error("Error loading customer orders:", error);
        if(silent)return;

        tableBody.innerHTML = `
            <tr>
                <td colspan="5">Unable to load your orders. Please try again.</td>
            </tr>
        `;
    }
}

async function viewOrderDetails(orderId, background=false) {
    activeOrderDetail=orderId; const request=++detailRequest;
    const accessToken = sessionStorage.getItem("acs_access_token");
    const detailsPanel = document.getElementById("order-details-panel");
    const detailsContent = document.getElementById("order-details-content");

    document.querySelector(".order-table-wrapper").style.display = "none";
    detailsPanel.style.display = "block";
    if(!background) detailsContent.innerHTML = "<p>Loading order details...</p>";

    try {
        const response = await customerFetch(`http://localhost:3000/api/orders/${orderId}`, {
            headers: {
                "Authorization": `Bearer ${accessToken}`
            }
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(result.message || "Unable to load order details.");
        }


        if(request!==detailRequest || activeOrderDetail!==orderId)return;
        const order = result.data;

        const formatDate = (date) => {
            if (!date) return "Not specified";

            return new Date(date).toLocaleString("en-PH", {
                dateStyle: "medium",
                timeStyle: "short"
            });
        };

        const details = [
            ["Tracking ID", order.id],
            ["Service", order.service_name || order.service_type],
            ["Service Type", order.service_type],
            ["Status", order.status],
            ["Date Ordered", formatDate(order.created_at)],
            ["Fulfillment Arrangement", order.service_arrangement || "Not specified"],
            ["Pickup Address", order.pickup_address || "Not applicable"],
            ["Delivery Address", order.delivery_address || "Not applicable"],
            ["Scheduled Date", formatDate(order.scheduled_at)],
            ["Quantity", order.quantity ?? "Not applicable"],
            ["Laundry Weight", order.weight_kg ? `${order.weight_kg} kg` : "Not applicable"],
            ["Laundry Loads", order.load_count ?? "Not applicable"],
            ["Detergent", order.detergent?.item_name || "No preference"],
            ["Fabric Conditioner", order.fabric_conditioner?.item_name || "No preference"],
            ["Bleach", order.bleach_requested ? order.bleach?.item_name || "Requested" : "No"],
            ["Special Instructions", order.special_instructions || "None"],
            ["Payment Method", order.payment?.payment_method || "Not specified"],
            ["Payment Status", order.status==='Cancelled' && ['pending','rejected','submitted'].includes(order.payment?.payment_status || order.payment_status) ? 'Cancelled' : order.payment?.payment_status || order.payment_status || "Not specified"],
            ["Total Amount", `₱${Number(order.total_price || 0).toFixed(2)}`]
        ];

        detailsContent.innerHTML = `
    <div class="order-details-grid">
        ${details.map(([label, value]) => `
            <div class="form-group">
                <label>${label}</label>
                <p>${['Status','Payment Status'].includes(label)?customerStatusBadge(value):escapeCustomerText(value)}</p>
            </div>
        `).join("")}
    </div>

    <div class="divider-line"></div>

    ${order.payment?.payment_status==='rejected' && !['Cancelled','Completed'].includes(order.status) ? `<form id="customer-retry-payment" class="form-group"><h3>Correct rejected payment</h3><label for="retry-payment-method">Payment method</label><select id="retry-payment-method"><option value="gcash">GCash</option><option value="cod">Cash on Delivery</option></select><label for="retry-payment-reference">GCash reference</label><input id="retry-payment-reference" inputmode="numeric" maxlength="20" pattern="[0-9]{8,20}" required><button class="btn-submit-order" type="submit">Submit corrected payment</button></form>` : ''}
    ${order.status==='Pending' && order.payment_status==='pending' && ['pending','rejected'].includes(order.payment?.payment_status) ? '<button class="btn-submit-order" id="customer-cancel-order" type="button" style="background:#b91c1c;margin:10px 0">Cancel pending order</button>' : ''}
    <h3>Order Status History</h3>
    <div class="order-status-history">
        ${(order.status_history || []).map(history => `
            <div class="form-group">
                <strong>${escapeCustomerText(history.action)}</strong>
                <p>${formatDate(history.created_at)}</p>
            </div>
        `).join("") || "<p>No status history available.</p>"}
    </div>
`;
        const retryForm=document.getElementById('customer-retry-payment');
        if(retryForm){const method=document.getElementById('retry-payment-method'),ref=document.getElementById('retry-payment-reference');method.addEventListener('change',()=>{ref.disabled=method.value!=='gcash';ref.required=!ref.disabled;if(ref.disabled)ref.value='';});retryForm.addEventListener('submit',async event=>{event.preventDefault();const button=retryForm.querySelector('button[type=submit]');if(button.disabled)return;button.disabled=true;try{if(method.value==='gcash'&&!/^\d{8,20}$/.test(ref.value.trim()))throw new Error('Enter a valid GCash reference.');const r=await customerFetch('/api/payments',{method:'POST',headers:{Authorization:`Bearer ${customerToken()}`,'Content-Type':'application/json'},body:JSON.stringify({order_id:orderId,payment_method:method.value,reference_number:method.value==='gcash'?ref.value.trim():null})});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Payment could not be submitted.');customerToast(method.value==='gcash'?'Payment pending verification':'Payment method updated','orange');await loadCustomerOrders(true);if(activeOrderDetail===orderId)await viewOrderDetails(orderId,true);}catch(e){customerToast(e.message,'red');}finally{button.disabled=false;}});}
        const cancel=document.getElementById('customer-cancel-order');if(cancel)cancel.onclick=async()=>{if(cancel.disabled||!confirm('Cancel this pending unpaid order?'))return;cancel.disabled=true;try{const r=await customerFetch(`/api/orders/${encodeURIComponent(orderId)}`,{method:'DELETE',headers:{Authorization:`Bearer ${customerToken()}`}});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Order could not be cancelled.');await Promise.all([loadCustomerOrders(true),refreshCatalogAfterMutation(),loadCustomerNotifications()]);if(activeOrderDetail===orderId)await viewOrderDetails(orderId,true);}catch(e){customerToast(e.message,'red');}finally{cancel.disabled=false;}};

    } catch (error) {
        console.error("Error loading order details:", error);
        if(background||request!==detailRequest||activeOrderDetail!==orderId)return;
        detailsContent.innerHTML = "<p>Unable to load order details. Please try again.</p>";
    }
}


function closeOrderDetails() {
    activeOrderDetail=null; detailRequest++;
    const detailsPanel = document.getElementById("order-details-panel");
    const ordersTable = document.querySelector(".order-table-wrapper");

    if (detailsPanel) {
        detailsPanel.style.display = "none";
    }

    if (ordersTable) {
        ordersTable.style.display = "block";
    }
}

function escapeCustomerText(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
async function loadCustomerNotifications() {
    if(customerNotificationRequest || customerStopped || customerLoggingOut || !customerToken() || document.hidden)return customerNotificationRequest;
    customerNotificationRequest=(async()=>{
      try {
        await flushNotificationAcks();
        const response=await customerFetch('/api/notifications?unread=true',{headers:{Authorization:`Bearer ${customerToken()}`}});
        const result=await response.json();
        if(!response.ok)throw new Error(result.message||'Unable to load notifications.');
        const groups=new Map();
        for(const n of result.data||[]) {
          if(seenNotifications.has(n.id))continue;
          const family=/^payment/i.test(n.title||'')?'payment':'order';
          const key=`${n.order_id||n.id}:${family}`;
          if(latestNotificationTime.has(key)&&Date.parse(n.created_at)<latestNotificationTime.get(key)){seenNotifications.add(n.id);pendingNotificationAcks.add(n.id);continue;}
          if(!groups.has(key))groups.set(key,[]);
          groups.get(key).push(n);
        }
        // Newest state per order/type; obsolete unread states are acknowledged only once latest is shown.
        for(const [key,group] of [...groups.entries()].reverse()) {
          group.sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
          const n=group[0]; group.forEach(x=>seenNotifications.add(x.id));
          const raw=String(n.title||'Order updated').replace(/^payment submitted$/i,"Payment pending verification");const title=raw.charAt(0).toUpperCase()+raw.slice(1).toLowerCase();
          customerToast(title,notificationTone(title),()=>{latestNotificationTime.set(key,Date.parse(n.created_at));group.forEach(x=>pendingNotificationAcks.add(x.id));flushNotificationAcks();},key);
        }
      } catch(e){console.warn('Notification refresh:',e.message);}
    })();
    try{await customerNotificationRequest;}finally{customerNotificationRequest=null;}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden){showNextCustomerToast();syncCustomer();}});
window.addEventListener('online',()=>customerReady?syncCustomer():initializeCustomerProfile());
document.addEventListener('DOMContentLoaded',()=>{
  for(const prefix of ['water','laundry']) {
    const method=document.getElementById(`${prefix}PaymentMethod`), ref=document.getElementById(`${prefix}PaymentReference`);
    const sync=()=>{if(!method||!ref)return;const gcash=method.value==='GCash Online Payment';ref.disabled=!gcash;ref.required=gcash; if(!gcash)ref.value='';};
    method?.addEventListener('change',sync);sync();
    toggleSchedule(prefix);
  }
  toggleBleachOption();
});

function populateWaterOptions(arrangementChanged=false) {
    const field = document.getElementById('waterType');
    if (!field) return;
    const delivery = ['home_pickup_delivery','walk_in_refill_delivery'].includes(document.getElementById('waterDeliveryToggle').value);
    const previous = field.value;
    const items = waterServices.filter(i=>i.catalog_kind==='water_product' || i.catalog_kind===(delivery?'water_delivery':'water_refill'));
    if(arrangementChanged&&!items.some(i=>i.id===previous))field.value='';
    populateServiceDropdown('waterType',items,'Select a Water Service');
    if(items.some(i=>i.id===previous)) field.value=previous;
    calculateWaterTotal();
}
