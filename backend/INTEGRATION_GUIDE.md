Base URL for local development: `http://localhost:3000`

All protected routes require:

```http
Authorization: Bearer <supabase_access_token>
Content-Type: application/json
```

Never put `SUPABASE_SERVICE_ROLE_KEY` in frontend code. The browser only receives the Supabase access token from login/register.

## Authentication and profile

|Method|Endpoint|Access|
|-|-|-|
|POST|`/api/auth/register`|Public customer registration|
|POST|`/api/auth/login`|Public login|
|POST|`/api/auth/refresh`|Refresh token|
|POST|`/api/auth/logout`|Authenticated|
|GET|`/api/auth/session`|Authenticated|
|GET|`/api/users/me`|Authenticated|
|PUT|`/api/users/me`|Authenticated|
|PATCH|`/api/users/me/password`|Customer; current password plus new password (minimum 8 characters)|
|GET|`/api/users/customers`|Staff/admin|
|GET|`/api/users/staff`|Admin|
|POST|`/api/users/staff`|Admin|

Register/login responses return `access_token`, `refresh_token`, and `user`. Store tokens securely according to the frontend's session design; send the access token as the Bearer token on protected requests.

## Client catalog

|Method|Endpoint|Access|
|-|-|-|
|GET|`/api/services?service_type=Water`|Public|
|GET|`/api/services?service_type=Laundry`|Public|
|GET|`/api/services/:id`|Public|

The public catalog returns only available Water/Laundry rows from `inventory`. Do not show Printing as a customer order service. Detergent, conditioner, and bleach options should be loaded from Laundry inventory and passed as their inventory IDs.

## Online orders (customer portal)

`POST /api/orders` creates an Online transaction. The API sets `transaction_source` to `Online` from the authenticated profile; do not send a Walk-in source from the browser.

Example Water order:

```json
{
  "service_type": "Water",
  "service_arrangement": "home_pickup_delivery",
  "service_id": "<water-inventory-uuid>",
  "quantity": 2,
  "pickup_address": "Customer pickup address",
  "delivery_address": "Delivery address",
  "scheduled_at": "2026-12-01T09:00:00+08:00",
  "payment_method": "Cash on Delivery (COD)",
  "notes": "Please call on arrival"
}
```

Example Laundry order:

```json
{
  "service_type": "Laundry",
  "service_arrangement": "drop_off_home_delivery",
  "service_id": "<laundry-service-inventory-uuid>",
  "weight_kg": 8,
  "delivery_address": "Delivery address",
  "scheduled_at": "2026-12-01T10:00:00+08:00",
  "payment_method": "Cash on Delivery (COD)",
  "detergent_id": "<laundry-detergent-inventory-uuid>",
  "fabric_conditioner_id": "<laundry-conditioner-inventory-uuid>",
  "bleach_requested": false,
  "notes": "Handle delicate fabrics carefully"
}
```

Laundry is priced by 7 kg loads; 8 kg is charged as two loads. `service_id` identifies the Laundry service/pricing row. Product choices must reference available Laundry inventory items. Bleach is optional and only accepted when `bleach_requested` is true.

The four valid Water arrangements are `walk_in_refill_pickup` (staff-only), `walk_in_refill_delivery`, `home_pickup_delivery`, and `home_pickup_station_pickup`. The four Laundry arrangements are `drop_off_pickup` (staff-only), `drop_off_home_delivery`, `home_pickup_return_delivery`, and `home_pickup_station_pickup`.

## Staff/admin transactions and orders

|Method|Endpoint|Access|
|-|-|-|
|POST|`/api/transactions`|Staff/admin; records Walk-in|
|GET|`/api/transactions`|Staff/admin; unified transaction list|
|GET|`/api/orders`|Customer's own orders; staff/admin can see all|
|GET|`/api/orders/:id`|Owner or staff/admin|
|PATCH/PUT|`/api/orders/:id`|Owner (own notes) or staff/admin (status/schedule)|
|DELETE|`/api/orders/:id`|Owner or staff/admin; cancellable statuses only|
|GET|`/api/delivery-schedules`|Staff/admin; queue derived from `orders.scheduled_at`|
|PATCH|`/api/delivery-schedules/:orderId`|Staff/admin; body `{ "scheduled_at": "..." }`|
|DELETE|`/api/delivery-schedules/:orderId`|Staff/admin; clears the order's schedule|

For Walk-in encoding, send the same Water/Laundry fields to `POST /api/transactions`, plus `customer_name` when there is no linked customer profile. `customer_id` is optional. The API sets `transaction_source` to `Walk-in`.

Transaction source and service arrangement are separate properties in the API response. In the database both are stored inside the existing `orders.order_details` JSONB object to avoid changing the original table columns.

## Payments and notifications

|Method|Endpoint|Access|
|-|-|-|
|POST|`/api/payments`|Owner or staff/admin|
|GET|`/api/payments/:id`|Owner or staff/admin|
|PATCH|`/api/payments/:id/status`|Staff/admin; `verification_note` required for verified/rejected|
|GET|`/api/notifications`|Authenticated customer|
|PATCH|`/api/notifications/:id/read`|Notification owner|

The `payments` table's existing columns are used as-is. Receipt URLs and verification notes are retained as JSON in `audit_logs.details`, not as new payment columns. Notification events/read state are represented in `audit_logs`.

## Inventory, customers, and reports

|Method|Endpoint|Access|
|-|-|-|
|GET/POST|`/api/inventory`|Staff/admin|
|GET/PATCH/PUT|`/api/inventory/:id`|Staff/admin|
|POST|`/api/inventory/:id/stock-movements`|Staff/admin; `{ "direction": "IN"|
|POST|`/api/inventory/:id/restock`|Staff/admin|
|POST|`/api/inventory/:id/stock-out`|Staff/admin|
|DELETE|`/api/inventory/:id`|Admin; archives by setting availability false|
|GET|`/api/customers`|Staff/admin|
|GET|`/api/customers/:id/orders`|Staff/admin|
|GET|`/api/analytics/overview`|Admin|
|GET|`/api/analytics/revenue`|Admin|
|GET|`/api/analytics/services`|Admin|
|GET|`/api/audit-logs`|Admin|

Low-stock status uses `LOW_STOCK_THRESHOLD` (default 5) because the original `inventory` table has no reorder-level column. Change the environment variable if the team agrees on another threshold.



1. Pull/use this backend folder and keep the existing frontend branch unchanged.
2. Add the local API base URL `http://localhost:3000` in frontend configuration.
3. On login/register, retain the returned access token and send it as `Authorization: Bearer ...` on protected requests.
4. Load Water/Laundry dropdown choices from `GET /api/services`; load detergent/conditioner/bleach from Laundry inventory choices rather than hardcoded generic values.
5. Submit online customer orders to `POST /api/orders`; staff-entered walk-ins go to `POST /api/transactions`.
6. Read customer tracking from `GET /api/orders` and staff transaction management from `GET /api/transactions`.
7. Use the order `id` returned by create for subsequent status/payment/notification requests.
8. Confirm CORS `CORS_ORIGINS` includes the frontend's local origin.
9. Do not expose the service-role secret in browser code.



## Laundry product stock consumption

Both `POST /api/orders` (Online) and `POST /api/transactions` (Walk-in) accept `detergent_id`, `fabric_conditioner_id`, `bleach_requested`, and `bleach_id`. The product IDs must point to available Laundry inventory rows. The backend stores the exact stock movements with the order and calls `acs_process_order_inventory` to deduct all selected product quantities atomically. Cancellation restores those quantities only once.

The current default is one inventory stock unit per 7 kg load for each selected product. The MasterFile confirms the 7 kg load capacity but does not specify consumable dosage or inventory unit size. Configure `LAUNDRY_DETERGENT_UNITS_PER_LOAD`, `LAUNDRY_CONDITIONER_UNITS_PER_LOAD`, and `LAUNDRY_BLEACH_UNITS_PER_LOAD` in the project-root `.env` to the real business amounts. Install migrations 03 and then 04 before testing.

## Live chat

The API design document lists `/api/messages` CRUD operations. The uploaded source archive does not contain those routes or a Tawk.to embed snippet. The current browser-local chat demo is not a Tawk integration. See the root `TAWK_LIVE_CHAT_SETUP.md`; the exact official Tawk property/widget snippet and the team's decision on whether Tawk replaces or coexists with `/api/messages` are required before implementing this module.

## v4.2 Staff cancellation and stock operations

`PATCH /api/orders/:id` with status `Cancelled` (staff/admin) and `DELETE /api/orders/:id` use the same `acs_cancel_order` RPC. Customers may cancel only their own eligible pending order. Staff/admin may cancel pending or started unpaid orders; pending known stock restores exactly once, started/legacy unknown stock is not returned automatically and `order_details.cancellation_inventory_action` is `manual_review`. Submitted payments must be reviewed; paid/refunded and completed orders cannot be automatically cancelled. Payment `rejected` is separate from order `Cancelled`. Closed orders cannot receive further payments or payment verification. The original payment record remains for history.

Stock movement routes share the same validation and RPC; quantity must be a positive PostgreSQL integer, note text/null. The UI refreshes quantities, history and catalog following a successful movement. If the response fails, check the actual stock/history before retrying.
