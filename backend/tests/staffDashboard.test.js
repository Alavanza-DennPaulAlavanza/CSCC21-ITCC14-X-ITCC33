'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(root, 'frontend', 'staff-dashboard.html'), 'utf8');
const staffScript = fs.readFileSync(path.join(root, 'frontend', 'staff-api.js'), 'utf8');
const sharedScript = fs.readFileSync(path.join(root, 'frontend', 'script.js'), 'utf8');

test('staff dashboard exposes all API-backed staff sections', () => {
  for (const id of ['orders-section', 'payments-section', 'services-section', 'customers-section', 'schedules-section', 'inventory-section']) {
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  }
  for (const id of ['orders-table-body', 'payments-table-body', 'customers-table-body', 'inventory-table-body', 'inventory-movements-body']) {
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  }
});

test('staff frontend calls the required protected API routes', () => {
  for (const route of [
    '/api/auth/session', '/api/transactions', '/api/orders/', '/api/payments',
    '/api/services', '/api/customers', '/api/customers/', '/api/delivery-schedules',
    '/api/inventory', '/api/inventory/movements', '/api/inventory/'
  ]) assert.ok(staffScript.includes(route), `missing route ${route}`);
});

test('staff and shared frontend scripts parse', () => {
  assert.doesNotThrow(() => new vm.Script(staffScript, { filename: 'staff-api.js' }));
  assert.doesNotThrow(() => new vm.Script(sharedScript, { filename: 'script.js' }));
});


test('staff SQL helpers atomically record stock movements and payment verification notes', () => {
  const sql = fs.readFileSync(path.join(root, 'backend', 'supabase', '06_align_five_table_contract.sql'), 'utf8');
  assert.match(sql, /acs_adjust_inventory_stock\(uuid,text,integer,uuid,text\)/);
  assert.match(sql, /acs_update_payment_status\(uuid,text,uuid,text\)/);
  assert.match(sql, /inventory_stock_movement/);
  assert.match(sql, /verification_note/);
  assert.match(sql, /REVOKE ALL ON FUNCTION/);
});
