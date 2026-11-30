# Frontend Endpoint Audit — v4.5.4 Customer/Staff handoff

60 primary business operations remain mounted. Admin-specific UI calls are now reserved for Denn; the older 41 direct UI count is not applicable to this handoff. The 23 compatibility aliases remain mounted. **35 primary operations are directly called by Customer/Staff or shared login/registration, 1 by an Admin-authorized control on the Staff portal, 8 are reserved for Admin integration, and 16 are intentionally not directly called (alternatives, role-restricted, or redundant detail routes).** A correct REST client need not call every verb or duplicate route. Do not add destructive controls solely to inflate endpoint usage.

Every operation below and all 23 aliases passed an actual Express invalid-token or public-validation smoke test, using mocked Supabase. This is not evidence of every successful CRUD path or live database execution. Admin rows below are planned integration targets for Denn, not connected Admin UI in this release.

| Method | Endpoint | UI connection / rationale |
|---|---|---|
| POST | `/api/auth/register` | UI: Registration form |
| POST | `/api/auth/login` | UI: Shared login |
| POST | `/api/auth/logout` | UI: Customer and Staff logout dialogs await API response; Admin pending |
| GET | `/api/auth/session` | UI: Staff guard; Admin pending |
| POST | `/api/auth/refresh` | UI: Customer and Staff expired token recovery; Admin pending |
| GET | `/api/users/me` | UI: Customer profile |
| PUT | `/api/users/me` | UI: Customer profile save |
| PATCH | `/api/users/me/password` | UI: Customer password change |
| GET | `/api/users/staff` | Pending Admin integration: directory |
| POST | `/api/users/staff` | Pending Admin integration: invitation |
| PUT | `/api/users/staff/:id` | Pending Admin integration: edit |
| GET | `/api/users/customers` | Not directly called: Directory alternative; UI uses /api/customers |
| GET | `/api/users` | Not directly called: General user listing; UI uses dedicated staff/customer routes |
| POST | `/api/users` | Conditional UI: Staff portal customer invitation requires Admin credentials; ordinary Staff cannot call |
| GET | `/api/users/:id` | Not directly called: General profile lookup; UI uses current profile / directory data |
| PUT | `/api/users/:id` | Not directly called: General update alternative; UI uses PATCH /api/users/:id or specific profile routes |
| PATCH | `/api/users/:id` | Pending Admin integration: activation/deactivation |
| DELETE | `/api/users/:id` | Not directly called: Restricted account removal/deactivation; UI uses reversible PATCH is_active |
| GET | `/api/services` | UI: Customer and Staff catalog |
| GET | `/api/services/:id` | UI: Staff fetches current item before price or availability change |
| POST | `/api/services` | UI: Staff add service |
| PUT | `/api/services/:id` | Not directly called: Alternate update verb; UI uses PATCH |
| PATCH | `/api/services/:id` | UI: Staff update price and enable/disable catalog item |
| DELETE | `/api/services/:id` | Not directly called: Admin-only catalog removal; no matching approved UI control |
| GET | `/api/orders` | UI: Customer tracking; owner-scoped |
| GET | `/api/transactions` | UI: Staff orders |
| POST | `/api/orders` | UI: Customer water/laundry booking |
| POST | `/api/transactions` | UI: Staff walk-in |
| GET | `/api/orders/:id` | UI: Customer and Staff details |
| GET | `/api/transactions/:id` | Not directly called: Same detail handler as /api/orders/:id |
| PATCH | `/api/orders/:id` | UI: Staff status update and cancellation |
| PATCH | `/api/transactions/:id` | Not directly called: Same update handler as /api/orders/:id |
| PUT | `/api/orders/:id` | Not directly called: Same update handler as PATCH |
| PUT | `/api/transactions/:id` | Not directly called: Same update handler as PATCH |
| DELETE | `/api/orders/:id` | UI: Eligible Customer cancellation; Staff uses PATCH status Cancelled |
| GET | `/api/delivery-schedules` | UI: Staff scheduling |
| PATCH | `/api/delivery-schedules/:id` | UI: Staff reschedule |
| DELETE | `/api/delivery-schedules/:id` | UI: Staff clear schedule |
| GET | `/api/notifications` | UI: Customer global notification polling |
| PATCH | `/api/notifications/:id/read` | UI: Customer toast acknowledgement |
| POST | `/api/payments` | UI: Customer corrected rejected payment |
| GET | `/api/payments` | UI: Staff payments; filters display states; raw status retained; submitted maps to Pending, cancelled unverified to Cancelled |
| GET | `/api/payments/:id` | UI: Staff payment Review/Details opens individual payment then related order |
| PATCH | `/api/payments/:id/status` | UI: Staff verify/reject/mark actual full refund |
| GET | `/api/inventory/movements` | UI: Staff movement history |
| GET | `/api/inventory` | UI: Staff stock |
| GET | `/api/inventory/:id` | UI: Staff fetches fresh stock quantity before audited stock adjustment |
| POST | `/api/inventory` | UI: Staff add supply |
| PATCH | `/api/inventory/:id` | UI: Staff restock/deduct |
| PUT | `/api/inventory/:id` | Not directly called: Alternate stock/update verb; UI uses PATCH |
| POST | `/api/inventory/:id/stock-movements` | Not directly called: Compatibility stock adjustment route; same RPC |
| POST | `/api/inventory/:id/restock` | Not directly called: Compatibility stock-in route; same RPC |
| POST | `/api/inventory/:id/stock-out` | Not directly called: Compatibility stock-out route; same RPC |
| DELETE | `/api/inventory/:id` | Not directly called: Admin-only inventory removal; no matching approved UI control |
| GET | `/api/customers` | UI: Staff directory |
| GET | `/api/customers/:id/orders` | UI: Staff customer history |
| GET | `/api/analytics/overview` | Pending Admin integration: overview |
| GET | `/api/analytics/revenue` | Pending Admin integration: revenue breakdown |
| GET | `/api/analytics/services` | Pending Admin integration: service performance |
| GET | `/api/audit-logs` | Pending Admin integration: audit records |

Health/config/root are operational or testing routes, not required UI business actions. Customer Tawk.to widget is configured; Staff floating bottom-right chat launcher opens the official authenticated agent dashboard in a new tab. This is not an embedded agent inbox or an implemented `/api/messages` resource. See ROUTE_INVENTORY.md for compatibility routes.

## v4.5.3 re-audit
- Actual route declarations parsed from all module source files: 91 unique method/path combinations, exactly matching 83 business/alias entries plus 8 supporting routes. All 68 primary/support operations in OpenAPI match declarations; 23 compatibility aliases remain in the route inventory. Express smoke checks reached all 83 business/alias routes and all 8 supporting routes using test doubles. All seven runtime RPC names and named argument sets match the included 4.1/4.2/4.5 SQL definitions. No live SQL execution was performed.
- Customer POST /api/orders now rejects missing home pickup time/address, missing required delivery address, invalid/missing payment method, missing/invalid authenticated contact number, invalid or past timestamp, and missing online GCash reference. For station drop-off delivery, scheduling remains optional. No preference laundry selections remain valid. The schedule is a requested timestamp, not a reserved capacity slot. Frontend validation mirrors these checks. Both Water and Laundry were exercised in the browser and HTTP tests.
- Staff payments use 4 filters (Pending, Verified, Rejected, Refunded) plus All. Pending includes submitted GCash. Cancelled unverified records appear as Cancelled under All, not Pending. Raw statuses and financial history unchanged; actual refund recording remains available only in eligible payment review. Legacy cancelled verified/submitted rows retain explanatory information; no invented refund.
- Staff support launcher is a floating, authenticated link to the official agent dashboard. No embedded agent API or inbox supplied by the visitor widget. Actual external message delivery remains untested.
- No Admin frontend files modified. Browser tests use mock API responses; prior results are not live evidence. 80/80 Node tests, 45 syntax checks, 7 browser test scripts (including new targeted booking checks).

## Remaining scope and evidence

- The 83 business/alias combinations passed actual Express invalid-token/public validation smoke checks. Successful paths were exercised selectively with mocked responses, not live Supabase.
- The 8 supporting GET paths are operational; the health/config routes are not business UI buttons.
- No new database migration for 4.5.3 if database contract 4.5 is installed.
- MasterFile: printing is inventory-only; laundry charged per 7 kg load; storage fee amount and actual consumable portion size still unspecified. Distance-based pricing and per-item stock thresholds remain business/configuration gaps.
- ITCC14 report still lists Messages CRUD, while team assignment specifies Tawk.to. Instructor approval is required for the substitution. Admin frontend explicitly excluded.

## Compatibility and supporting routes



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

## v4.5.4 scheduling update
- Supersedes the v4.5.3 mandatory home-pickup datetime rule. Date/time is optional; provided timestamps must be valid and future. Required addresses remain enforced.
- GET /api/delivery-schedules also includes active unscheduled delivery/home-pickup orders, and Staff can set a time using the existing PATCH route. No endpoint count or database changes.
- Tests: 81 backend tests, 45 syntax checks, three targeted browser suites passed locally using test doubles.
