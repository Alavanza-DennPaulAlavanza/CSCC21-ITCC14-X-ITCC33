'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {validPhone,validEmail,validName,validReference,numeric,stockQuantity,money,weight}=require('../shared/validation');
test('Philippine mobile validation allows optional contact, rejects placeholder numbers',()=>{
 for(const v of [null,'','09123456789','+639123456789','0912-345-6789'])assert.ok(validPhone(v));
 for(const v of ['12345678','09123','letters',12345678901])assert.equal(validPhone(v),false);
});
test('number validation rejects boolean, null, malformed and overflow values',()=>{
 for(const v of [null,true,false,'',' ','1e5',{},[]])assert.equal(numeric(v),false);
 assert.ok(stockQuantity('0'));assert.ok(stockQuantity(2147483647));assert.equal(stockQuantity(2147483648),false);assert.equal(stockQuantity(0.5),false);
 assert.ok(money(99999999.99));assert.equal(money(100000000),false);assert.equal(money(1.001),false);
 assert.ok(weight(7.1));assert.equal(weight(7.11),false);assert.equal(weight(0),false);
});
test('identity and reference validation',()=>{assert.ok(validEmail('person@example.invalid'));assert.equal(validEmail('no@domain'),false);assert.ok(validName('Juan Dela Cruz'));assert.equal(validName('   '),false);assert.ok(validReference('1234567890123'));assert.equal(validReference('TEST'),false);});
