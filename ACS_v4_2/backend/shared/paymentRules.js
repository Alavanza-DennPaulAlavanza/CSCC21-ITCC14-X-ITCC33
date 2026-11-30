'use strict';

const PAYMENT_METHODS = Object.freeze(['Cash on Delivery (COD)', 'GCash Online Payment', 'Cash']);

function normalizePaymentMethod(value) {
  const raw = String(value || '').trim();
  const key = raw.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (['cod', 'cash on delivery', 'cash on delivery (cod)'].includes(key)) return 'Cash on Delivery (COD)';
  if (['gcash', 'g cash', 'gcash online payment'].includes(key)) return 'GCash Online Payment';
  if (key === 'cash') return 'Cash';
  return raw;
}

function initialPaymentStatus(source, paymentMethod) {
  if (source === 'Walk-in' && paymentMethod === 'Cash') return 'verified';
  if (paymentMethod === 'GCash Online Payment') return 'submitted';
  return 'pending';
}

function canStaffFinalizePayment(currentStatus) {
  return ['pending', 'submitted'].includes(String(currentStatus || '').toLowerCase());
}

function databasePaymentMethod(value) {
  return ({ 'Cash on Delivery (COD)': 'cod', 'GCash Online Payment': 'gcash', 'Cash': 'cash' })[normalizePaymentMethod(value)] || null;
}
function orderPaymentStatus(value) {
  if (value === 'verified') return 'paid';
  if (value === 'refunded') return 'refunded';
  if (['pending', 'submitted', 'rejected'].includes(value)) return 'pending';
  throw new RangeError('Invalid payment status');
}
module.exports = { PAYMENT_METHODS, normalizePaymentMethod, initialPaymentStatus, canStaffFinalizePayment, databasePaymentMethod, orderPaymentStatus };
