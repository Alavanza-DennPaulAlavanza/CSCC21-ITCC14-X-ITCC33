'use strict';
// Explicit categories take precedence; legacy names/units are fallback only.
function catalogKind(item) {
  const type=String(item?.service_type||'').toLowerCase(), category=String(item?.category||'').trim().toLowerCase(), name=String(item?.item_name||'').toLowerCase(), unit=String(item?.unit||'').toLowerCase();
  if(type==='printing') return 'supply';
  if(type==='laundry') {
    if(['detergent','conditioner','bleach'].includes(category)) return category;
    if(category==='laundry service' || unit==='load') return 'laundry_service';
    return 'supply';
  }
  if(type==='water') {
    if(category==='water product' || category==='accessory') return 'water_product';
    if(category==='water delivery' || name.includes('delivery')) return 'water_delivery';
    if(category==='water refill' || name.includes('refill')) return name.includes('bulk')?'water_bulk':'water_refill';
    if(/gallon|cap|inlet|handle|dispenser|accessor/.test(`${name} ${category}`)) return 'water_product';
  }
  return 'supply';
}
function isStockTracked(item) {return !['water_refill','water_bulk','water_delivery','laundry_service'].includes(catalogKind(item));}
function presentCatalog(item){return {...item,catalog_kind:catalogKind(item),stock_tracked:isStockTracked(item)};}
module.exports={catalogKind,isStockTracked,presentCatalog};
