'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildInventoryConsumption, positiveIntegerSetting } = require('../shared/orderInventory');

const detergent = { id: 'detergent-id', item_name: 'Detergent A' };
const conditioner = { id: 'conditioner-id', item_name: 'Conditioner A' };
const bleach = { id: 'bleach-id', item_name: 'Bleach A' };

test('Laundry consumes selected detergent and conditioner once per load by default', () => {
  const result = buildInventoryConsumption({ serviceType: 'Laundry', loadCount: 3, detergent, conditioner, env: {} });
  assert.deepEqual(result.map(({ item_id, quantity }) => ({ item_id, quantity })), [
    { item_id: 'detergent-id', quantity: 3 },
    { item_id: 'conditioner-id', quantity: 3 }
  ]);
});

test('Laundry bleach is consumed only when bleach is requested', () => {
  const result = buildInventoryConsumption({ serviceType: 'Laundry', loadCount: 2, detergent, conditioner, bleach, bleachRequested: true, env: {} });
  assert.equal(result.find(row => row.item_id === 'bleach-id').quantity, 2);
});

test('Laundry per-load stock units can be configured', () => {
  const result = buildInventoryConsumption({
    serviceType: 'Laundry', loadCount: 2, detergent, conditioner, env: {
      LAUNDRY_DETERGENT_UNITS_PER_LOAD: '2',
      LAUNDRY_CONDITIONER_UNITS_PER_LOAD: '3'
    }
  });
  assert.deepEqual(result.map(row => row.quantity), [4, 6]);
});

test('Water accessories are tracked but Water refills are not', () => {
  const accessory = buildInventoryConsumption({ serviceType: 'Water', service: { id: 'cap-id', item_name: 'Gallon Caps', category: 'Accessory' }, quantity: 4 });
  const refill = buildInventoryConsumption({ serviceType: 'Water', service: { id: 'refill-id', item_name: 'Regular Water Refill' }, quantity: 4 });
  assert.equal(accessory[0].quantity, 4);
  assert.deepEqual(refill, []);
});

test('invalid per-load setting is rejected', () => {
  assert.throws(() => positiveIntegerSetting({ LAUNDRY_DETERGENT_UNITS_PER_LOAD: '0' }, 'LAUNDRY_DETERGENT_UNITS_PER_LOAD'), /positive whole number/);
});
