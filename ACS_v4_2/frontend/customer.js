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



function toggleSchedule(service) {
    if (service === 'water') {
        const arrangement = document.getElementById('waterDeliveryToggle').value;
        const deliveryBox = document.getElementById('waterAddressBox');

        if (deliveryBox) {
            deliveryBox.style.display =
                ['home_pickup_delivery','walk_in_refill_delivery'].includes(arrangement) ? 'flex' : 'none';
        }

        const pickup = document.getElementById('waterPickupAddress');
        if (pickup) pickup.closest('.form-group').style.display = arrangement === 'walk_in_refill_delivery' ? 'none' : '';
        populateWaterOptions();
        return;
    }

    if (service === 'laundry') {
        const arrangement = document.getElementById('laundryDeliveryToggle').value;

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

async function openLogoutModal(event) {
    if (event) event.preventDefault();

    const accessToken = sessionStorage.getItem('acs_access_token') || localStorage.getItem('acs_access_token');
    try {
        if (accessToken) {
            const response = await fetch('http://localhost:3000/api/auth/logout', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({})
            });
            if (!response.ok) {
                const result = await response.json().catch(() => ({}));
                console.warn('Customer logout API did not confirm revocation:', result.message || response.status);
            }
        }
    } catch (error) {
        console.warn('Customer logout API could not be reached; clearing the local session:', error.message);
    } finally {
        ['acs_access_token', 'acs_refresh_token', 'acs_user'].forEach(key => {
            sessionStorage.removeItem(key);
            localStorage.removeItem(key);
        });
        const modal = document.getElementById('logout-modal-backdrop');
        if (modal) modal.hidden = false;
    }
}

function closeLogoutModal() {
    const modal = document.getElementById('logout-modal-backdrop');
    if (modal) {
        modal.hidden = true;
    }
}

document.addEventListener('click', function (event) {
    const modal = document.getElementById('logout-modal-backdrop');
    if (modal && !modal.hidden && event.target === modal) {
        closeLogoutModal();
    }
});

document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
        closeLogoutModal();
    }
});

// Load the authenticated customer's profile.

document.addEventListener("DOMContentLoaded", async function () {
    const accessToken = sessionStorage.getItem("acs_access_token");
    const savedUser = sessionStorage.getItem("acs_user");

    if (!accessToken || !savedUser) {
        window.location.href = "./index.html";
        return;
    }

    try {
        // Retrieve the latest customer profile from the backend.
        const response = await fetch("http://localhost:3000/api/users/me", {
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

        console.log("Customer profile retrieved from API:", user);

    } catch (error) {
        console.error("Profile loading failed:", error);
        alert(error.message || "Unable to load customer profile.");
    }
});

document.addEventListener("DOMContentLoaded", function () {
    const saveProfileButton = document.getElementById("save-customer-profile");

    if (!saveProfileButton) return;

    saveProfileButton.addEventListener("click", async function () {
        const accessToken = sessionStorage.getItem("acs_access_token");

        const fullName = document.getElementById("customer-full-name").value.trim();
        const phone = document.getElementById("customer-phone").value.trim();
        const address = document.getElementById("customer-address").value.trim();
        const currentPassword = document.getElementById('customer-current-password')?.value || '';
        const newPassword = document.getElementById('customer-new-password')?.value || '';

        if (Boolean(currentPassword) !== Boolean(newPassword)) {
            alert('Enter both your current password and new password to change your password.');
            return;
        }
        if (newPassword && newPassword.length < 8) {
            alert('Your new password must be at least 8 characters.');
            return;
        }

        if (!fullName) {
            alert("Please enter your full name.");
            return;
        }

        saveProfileButton.disabled = true;
        saveProfileButton.innerHTML = "Saving...";

        try {
            const response = await fetch("http://localhost:3000/api/users/me", {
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
                const passwordResponse = await fetch('http://localhost:3000/api/users/me/password', {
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
                alert('Profile and password updated successfully!');
            } else {
                alert('Profile updated successfully!');
            }

            console.log("Customer profile updated:", updatedUser);

        } catch (error) {
            console.error("Profile update failed:", error);
            alert(error.message || "Unable to save profile.");
        } finally {
            saveProfileButton.disabled = false;
            saveProfileButton.innerHTML =
                '<i class="fa-solid fa-floppy-disk"></i> Save Changes';
        }
    });
});

// Load Water and Laundry services from the backend.
document.addEventListener("DOMContentLoaded", async function () {
    await loadServiceCatalogs();
});

async function loadServiceCatalogs() {
    try {
        const [waterResponse, laundryResponse] = await Promise.all([
            fetch("http://localhost:3000/api/services?service_type=Water"),
            fetch("http://localhost:3000/api/services?service_type=Laundry")
        ]);

        const waterResult = await waterResponse.json();
        const laundryResult = await laundryResponse.json();

        if (!waterResponse.ok || !waterResult.success) {
            throw new Error("Unable to load Water services.");
        }

        if (!laundryResponse.ok || !laundryResult.success) {
            throw new Error("Unable to load Laundry services.");
        }

        waterServices = waterResult.data.filter(item => item.catalog_kind !== "water_bulk" && (item.catalog_kind !== "water_product" || Number(item.stock_quantity) > 0));
        laundryServices = laundryResult.data.filter(
            item => item.catalog_kind === "laundry_service"
        );

        laundryProducts = laundryResult.data.filter(
            item => ["detergent", "conditioner", "bleach"].includes(
                (item.category || "").toLowerCase()
            )
        );

        populateWaterOptions();

        populateServiceDropdown(
            "laundryService",
            laundryServices,
            "Select a Laundry Service"
        );

        populateLaundryProductDropdown(
            "laundryDetergent",
            "detergent",
            "No preference"
        );

        populateLaundryProductDropdown(
            "laundryConditioner",
            "conditioner",
            "No preference"
        );

        populateLaundryProductDropdown(
            "laundryBleachProduct",
            "bleach",
            "Select Bleach Product"
        );

        console.log("Water services loaded:", waterServices);
        console.log("Laundry services loaded:", laundryServices);

    } catch (error) {
        console.error("Service catalog loading failed:", error);
        alert(error.message);
    }
}

function populateServiceDropdown(elementId, services, placeholder) {
    const dropdown = document.getElementById(elementId);

    if (!dropdown) return;

    dropdown.innerHTML = `<option value="">${placeholder}</option>`;

    services.forEach(service => {
        const option = document.createElement("option");

        option.value = service.id;
        option.textContent =
            `${service.item_name} - ₱${Number(service.selling_price).toFixed(2)}`;

        dropdown.appendChild(option);
    });
}

function populateLaundryProductDropdown(elementId, category, placeholder) {
    const dropdown = document.getElementById(elementId);

    if (!dropdown) return;

    const products = laundryProducts.filter(
        item => (item.category || "").toLowerCase() === category && Number(item.stock_quantity) > 0
    );

    dropdown.innerHTML = `<option value="">${placeholder}</option>`;

    products.forEach(product => {
        const option = document.createElement("option");

        option.value = product.id;
        option.textContent = product.item_name;

        dropdown.appendChild(option);
    });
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
        return;
    }

    const pricePerLoad = Number(selectedService.selling_price);
    const numberOfLoads = Math.ceil(weightKg / 7);
    const total = numberOfLoads * pricePerLoad;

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
        alert("Your session has expired. Please sign in again.");
        window.location.href = "index.html";
        return;
    }

    if (!serviceId) {
        alert("Please select a Water service.");
        return;
    }

    if (!Number.isInteger(quantity) || quantity < 1) {
        alert("Please enter a valid quantity.");
        return;
    }

    if (arrangement !== "walk_in_refill_delivery" && !pickupAddress) {
        alert("Please enter your pickup address.");
        return;
    }

    if (["home_pickup_delivery", "walk_in_refill_delivery"].includes(arrangement) && !deliveryAddress) {
        alert("Please enter your delivery address.");
        return;
    }

    if (paymentMethod === "GCash Online Payment" && !paymentReference) {
        alert("Please enter your GCash reference number.");
        return;
    }

    // Convert the optional schedule to ISO format.
    let scheduledAt = null;

    if (scheduledValue) {
        const selectedDate = new Date(scheduledValue);

        if (Number.isNaN(selectedDate.getTime()) || selectedDate <= new Date()) {
            alert("Please select a future date and time.");
            return;
        }

        scheduledAt = selectedDate.toISOString();
    }

    const orderData = {
        service_type: "Water",
        service_arrangement: arrangement,
        service_id: serviceId,
        quantity: quantity,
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

        const response = await fetch("http://localhost:3000/api/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
            },
            body: JSON.stringify(orderData)
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(result.message || "Unable to submit Water order.");
        }

        alert("Water order submitted successfully! Pending staff approval.");
        await loadCustomerOrders();
        await loadServiceCatalogs();

        console.log("Water order response:", result);

    } catch (error) {
        console.error("Water order submission failed:", error);
        alert(error.message);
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
        alert("Your session has expired. Please sign in again.");
        window.location.href = "index.html";
        return;
    }

    // Validate selected service.
    if (!serviceId) {
        alert("Please select a Laundry service.");
        return;
    }

    if (!Number.isFinite(weightKg) || weightKg <= 0) {
        alert("Please enter a valid laundry weight.");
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
        alert("Please enter your pickup address.");
        return;
    }

    if (requiresDeliveryAddress && !deliveryAddress) {
        alert("Please enter your delivery address.");
        return;
    }

    // Validate bleach selection.
    if (bleachRequested && !bleachId) {
        alert("Please select a bleach product.");
        return;
    }

    // Validate GCash reference.
    if (paymentMethod === "GCash Online Payment" && !paymentReference) {
        alert("Please enter your GCash reference number.");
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
            alert("Please select a future date and time.");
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

        const response = await fetch("http://localhost:3000/api/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
            },
            body: JSON.stringify(orderData)
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(
                result.message || "Unable to submit Laundry booking."
            );
        }

        alert("Laundry booking submitted successfully! Pending staff approval.");
        await loadCustomerOrders();
        await loadServiceCatalogs();

        console.log("Laundry order response:", result);

    } catch (error) {
        console.error("Laundry order submission failed:", error);
        alert(error.message);

    } finally {
        laundrySubmitButton.disabled = false;
        laundrySubmitButton.innerHTML =
            '<i class="fa-solid fa-paper-plane"></i> Submit Laundry Booking';
    }
}

async function loadCustomerOrders() {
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
        const response = await fetch("http://localhost:3000/api/orders", {
            headers: {
                "Authorization": `Bearer ${accessToken}`
            }
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(result.message || "Unable to load orders.");
        }

        if (!result.data || result.data.length === 0) {
            tableBody.innerHTML = `
                <tr>
                    <td colspan="5">You don't have any orders yet.</td>
                </tr>
            `;
            return;
        }

        console.log("Orders received:", result.data.length);
        console.log("Tracker table body:", tableBody);

        tableBody.innerHTML = result.data.map(order => `
            <tr>
                <td>${order.id}</td>
                <td>${order.service_type}</td>
                <td>${escapeCustomerText(order.service_arrangement || "Not specified")}</td>
                <td>${order.status}</td>
                <td>
                    <button type="button" onclick="viewOrderDetails('${order.id}')">
                        View Details
                    </button>
                </td>
            </tr>
        `).join("");

    } catch (error) {
        console.error("Error loading customer orders:", error);

        tableBody.innerHTML = `
            <tr>
                <td colspan="5">Unable to load your orders. Please try again.</td>
            </tr>
        `;
    }
}

async function viewOrderDetails(orderId) {
    const accessToken = sessionStorage.getItem("acs_access_token");
    const detailsPanel = document.getElementById("order-details-panel");
    const detailsContent = document.getElementById("order-details-content");

    document.querySelector(".order-table-wrapper").style.display = "none";
    detailsPanel.style.display = "block";
    detailsContent.innerHTML = "<p>Loading order details...</p>";

    try {
        const response = await fetch(`http://localhost:3000/api/orders/${orderId}`, {
            headers: {
                "Authorization": `Bearer ${accessToken}`
            }
        });

        const result = await response.json();

        if (!response.ok || !result.success) {
            throw new Error(result.message || "Unable to load order details.");
        }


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
            ["Payment Status", order.payment?.payment_status || order.payment_status || "Not specified"],
            ["Total Amount", `₱${Number(order.total_price || 0).toFixed(2)}`]
        ];

        detailsContent.innerHTML = `
    <div class="order-details-grid">
        ${details.map(([label, value]) => `
            <div class="form-group">
                <label>${label}</label>
                <p>${escapeCustomerText(value)}</p>
            </div>
        `).join("")}
    </div>

    <div class="divider-line"></div>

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


    } catch (error) {
        console.error("Error loading order details:", error);
        detailsContent.innerHTML = "<p>Unable to load order details. Please try again.</p>";
    }
}


function closeOrderDetails() {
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
    const panel = document.getElementById('customer-notifications');
    const token = sessionStorage.getItem('acs_access_token');
    if (!panel || !token) return;
    try {
        const response = await fetch('http://localhost:3000/api/notifications?unread=true', {headers:{Authorization:`Bearer ${token}`}});
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || 'Unable to load notifications.');
        panel.replaceChildren();
        panel.hidden = !(result.data || []).length;
        for (const n of result.data || []) {
            const row = document.createElement('p');
            row.textContent = `${n.title}: ${n.message} `;
            const read = document.createElement('button');
            read.type = 'button'; read.textContent = 'Mark as read';
            read.onclick = async () => {
                try {
                    const r = await fetch(`http://localhost:3000/api/notifications/${encodeURIComponent(n.id)}/read`, {method:'PATCH',headers:{Authorization:`Bearer ${token}`}});
                    if (!r.ok) throw new Error('Unable to mark notification as read.');
                    await loadCustomerNotifications();
                } catch (e) { alert(e.message); }
            };
            row.append(read); panel.append(row);
        }
    } catch(e) { console.error('Notifications:', e.message); }
}

function populateWaterOptions() {
    const field = document.getElementById('waterType');
    if (!field) return;
    const delivery = ['home_pickup_delivery','walk_in_refill_delivery'].includes(document.getElementById('waterDeliveryToggle').value);
    const previous = field.value;
    const items = waterServices.filter(i=>i.catalog_kind==='water_product' || i.catalog_kind===(delivery?'water_delivery':'water_refill'));
    populateServiceDropdown('waterType',items,'Select a Water Service');
    if(items.some(i=>i.id===previous)) field.value=previous;
    calculateWaterTotal();
}
