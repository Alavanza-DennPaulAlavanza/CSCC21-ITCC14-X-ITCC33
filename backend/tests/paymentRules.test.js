'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePaymentMethod, initialPaymentStatus, canStaffFinalizePayment } = require('../shared/paymentRules');

test('normalizes COD aliases to the canonical payment method', () => {
  assert.equal(normalizePaymentMethod('cod'), 'Cash on Delivery (COD)');
  assert.equal(normalizePaymentMethod('cash_on_delivery'), 'Cash on Delivery (COD)');
  assert.equal(normalizePaymentMethod('Cash on Delivery (COD)'), 'Cash on Delivery (COD)');
});

test('normalizes GCash aliases and preserves Cash', () => {
  assert.equal(normalizePaymentMethod('gcash'), 'GCash Online Payment');
  assert.equal(normalizePaymentMethod('Cash'), 'Cash');
});

test('online COD remains pending until staff confirms collection', () => {
  assert.equal(initialPaymentStatus('Online', 'Cash on Delivery (COD)'), 'pending');
});

test('online GCash is submitted for staff review', () => {
  assert.equal(initialPaymentStatus('Online', 'GCash Online Payment'), 'submitted');
});

test('walk-in cash remains pending until receipt confirmation', () => {
  assert.equal(initialPaymentStatus('Walk-in', 'Cash'), 'pending');
});

test('only pending and submitted payments may be finalized by staff', () => {
  assert.equal(canStaffFinalizePayment('pending'), true);
  assert.equal(canStaffFinalizePayment('submitted'), true);
  assert.equal(canStaffFinalizePayment('verified'), false);
  assert.equal(canStaffFinalizePayment('rejected'), false);
});

const { databasePaymentMethod, orderPaymentStatus } = require('../shared/paymentRules');
test('database payment methods use canonical codes without conflating walk-in cash with COD', () => {
  assert.equal(databasePaymentMethod('Cash on Delivery (COD)'), 'cod');
  assert.equal(databasePaymentMethod('GCash Online Payment'), 'gcash');
  assert.equal(databasePaymentMethod('Cash'), 'cash');
  assert.equal(databasePaymentMethod('unsupported'), null);
});
test('settlement status is separate from verification status', () => {
  assert.equal(orderPaymentStatus('verified'), 'paid');
  for (const state of ['pending','submitted','rejected']) assert.equal(orderPaymentStatus(state), 'pending');
  assert.equal(orderPaymentStatus('refunded'), 'refunded');
  assert.throws(()=>orderPaymentStatus('bad'));
});

test('cancelled payment display never manufactures a refund or overwrites settlement',()=>{
 const {paymentDisplayStatus}=require('../shared/paymentRules');
 for(const raw of ['pending','rejected','submitted']) assert.equal(paymentDisplayStatus('Cancelled',raw),'cancelled');
 for(const raw of ['verified','paid']) assert.equal(paymentDisplayStatus('Cancelled',raw),'verified');
 assert.equal(paymentDisplayStatus('Pending','submitted'),'pending');
 assert.equal(paymentDisplayStatus('Cancelled','refunded'),'refunded');
 assert.equal(paymentDisplayStatus('Pending','pending'),'pending');
 assert.equal(paymentDisplayStatus('In Progress','verified'),'verified');
 assert.equal(paymentDisplayStatus('Pending','rejected'),'rejected');
});
