# ACS route inventory (actual Express declarations)

60 primary business method/path combinations. Five API modules; compatibility aliases remain for teammates and existing frontend code.

## auth-users-api

| Method | Path |
|---|---|
| POST | `/api/auth/register` |
| POST | `/api/auth/login` |
| POST | `/api/auth/logout` |
| GET | `/api/auth/session` |
| POST | `/api/auth/refresh` |
| GET | `/api/users/me` |
| PUT | `/api/users/me` |
| PATCH | `/api/users/me/password` |
| GET | `/api/users/staff` |
| POST | `/api/users/staff` |
| PUT | `/api/users/staff/:id` |
| GET | `/api/users/customers` |
| GET | `/api/users` |
| POST | `/api/users` |
| GET | `/api/users/:id` |
| PUT | `/api/users/:id` |
| PATCH | `/api/users/:id` |
| DELETE | `/api/users/:id` |

## services-pricing-api

| Method | Path |
|---|---|
| GET | `/api/services` |
| GET | `/api/services/:id` |
| POST | `/api/services` |
| PUT | `/api/services/:id` |
| PATCH | `/api/services/:id` |
| DELETE | `/api/services/:id` |

## orders-fulfillment-api

| Method | Path |
|---|---|
| GET | `/api/orders` |
| GET | `/api/transactions` |
| POST | `/api/orders` |
| POST | `/api/transactions` |
| GET | `/api/orders/:id` |
| GET | `/api/transactions/:id` |
| PATCH | `/api/orders/:id` |
| PATCH | `/api/transactions/:id` |
| PUT | `/api/orders/:id` |
| PUT | `/api/transactions/:id` |
| DELETE | `/api/orders/:id` |
| GET | `/api/delivery-schedules` |
| PATCH | `/api/delivery-schedules/:id` |
| DELETE | `/api/delivery-schedules/:id` |
| GET | `/api/notifications` |
| PATCH | `/api/notifications/:id/read` |
| POST | `/api/payments` |
| GET | `/api/payments` |
| GET | `/api/payments/:id` |
| PATCH | `/api/payments/:id/status` |

## inventory-customer-api

| Method | Path |
|---|---|
| GET | `/api/inventory/movements` |
| GET | `/api/inventory` |
| GET | `/api/inventory/:id` |
| POST | `/api/inventory` |
| PATCH | `/api/inventory/:id` |
| PUT | `/api/inventory/:id` |
| POST | `/api/inventory/:id/stock-movements` |
| POST | `/api/inventory/:id/restock` |
| POST | `/api/inventory/:id/stock-out` |
| DELETE | `/api/inventory/:id` |
| GET | `/api/customers` |
| GET | `/api/customers/:id/orders` |

## analytics-audit-api

| Method | Path |
|---|---|
| GET | `/api/analytics/overview` |
| GET | `/api/analytics/revenue` |
| GET | `/api/analytics/services` |
| GET | `/api/audit-logs` |

## Compatibility aliases

| Module | Method | Path |
|---|---|---|
| services-pricing-api | GET | `/services` |
| services-pricing-api | GET | `/services/:id` |
| services-pricing-api | POST | `/services` |
| services-pricing-api | PUT | `/services/:id` |
| services-pricing-api | PATCH | `/services/:id` |
| services-pricing-api | DELETE | `/services/:id` |
| orders-fulfillment-api | GET | `/delivery-schedules` |
| orders-fulfillment-api | PATCH | `/delivery-schedules/:id` |
| orders-fulfillment-api | DELETE | `/delivery-schedules/:id` |
| orders-fulfillment-api | GET | `/notifications` |
| orders-fulfillment-api | PATCH | `/notifications/:id/read` |
| orders-fulfillment-api | POST | `/payments` |
| orders-fulfillment-api | GET | `/payments/:id` |
| orders-fulfillment-api | PATCH | `/payments/:id/status` |
| inventory-customer-api | GET | `/api/supplies` |
| inventory-customer-api | GET | `/api/supplies/:id` |
| inventory-customer-api | POST | `/api/supplies` |
| inventory-customer-api | PATCH | `/api/supplies/:id` |
| inventory-customer-api | PUT | `/api/supplies/:id` |
| inventory-customer-api | POST | `/api/supplies/:id/stock-movements` |
| inventory-customer-api | POST | `/api/supplies/:id/restock` |
| inventory-customer-api | POST | `/api/supplies/:id/stock-out` |
| inventory-customer-api | DELETE | `/api/supplies/:id` |

## Supporting routes

Central `/`, `/health`, the five module health paths and `/config`. Tawk.to is external.

## v4.3 integration adjustments
- Staff UI now uses `PATCH /api/inventory/:id` with `{direction,quantity,note}` for restock/destock. PUT compatibility and POST stock-movements/restock/stock-out still invoke the same atomic RPC. Do not overwrite absolute stock quantities.
- Customer catalog: GET `/api/services?available=true` every ~3.5 seconds in visible tab. Notification reads: GET `/api/notifications?unread=true`, PATCH `/api/notifications/:id/read`. No new routes or tables.
- Analytics response fields added without removing legacy arrays: `service_breakdown` in revenue and `performance` in services.
