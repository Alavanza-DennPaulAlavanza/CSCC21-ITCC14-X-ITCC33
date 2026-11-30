'use strict';
const {catalogKind}=require('./catalog');

function positiveIntegerSetting(env, key, fallback = 1) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${key} must be a positive whole number.`);
  }
  return value;
}

function buildInventoryConsumption({
  serviceType,
  service,
  quantity,
  loadCount,
  detergent,
  conditioner,
  bleach,
  bleachRequested = false,
  env = process.env
}) {
  const rows = [];
  const push = (item, units, reason) => {
    if (!item?.id) return;
    if (!Number.isSafeInteger(units) || units < 1) {
      throw new RangeError(`Invalid stock quantity for ${item.item_name || item.id}.`);
    }
    const existing = rows.find(row => row.item_id === item.id);
    if (existing) {
      existing.quantity += units;
      existing.reasons.push(reason);
    } else {
      rows.push({ item_id: item.id, item_name: item.item_name || null, quantity: units, reasons: [reason] });
    }
  };

  if (serviceType === 'Water') {
    const stockTracked = catalogKind({...service,service_type:'Water'})==='water_product';
    if (stockTracked) push(service, Number(quantity), 'water_order_product');
    return rows;
  }

  if (serviceType !== 'Laundry') return rows;
  if (!Number.isSafeInteger(loadCount) || loadCount < 1) {
    throw new RangeError('Laundry loadCount must be a positive whole number.');
  }

  const detergentUnits = positiveIntegerSetting(env, 'LAUNDRY_DETERGENT_UNITS_PER_LOAD', 1) * loadCount;
  const conditionerUnits = positiveIntegerSetting(env, 'LAUNDRY_CONDITIONER_UNITS_PER_LOAD', 1) * loadCount;
  const bleachUnits = positiveIntegerSetting(env, 'LAUNDRY_BLEACH_UNITS_PER_LOAD', 1) * loadCount;
  push(detergent, detergentUnits, 'laundry_detergent');
  push(conditioner, conditionerUnits, 'laundry_conditioner');
  if (bleachRequested) push(bleach, bleachUnits, 'laundry_bleach');
  return rows;
}

module.exports = { buildInventoryConsumption, positiveIntegerSetting };
