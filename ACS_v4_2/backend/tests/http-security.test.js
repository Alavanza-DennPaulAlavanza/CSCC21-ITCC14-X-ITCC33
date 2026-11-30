'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
// No live credentials or outbound calls. All tested requests should terminate before DB access.
process.env.SUPABASE_URL = 'https://example.invalid';
process.env.SUPABASE_ANON_KEY = 'test-public-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-server-key';
const app = require('../server');
test('central Express server exposes core routes and rejects unauthenticated protected calls', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const root = await fetch(base);
    assert.equal(root.status,200);
    assert.equal((await root.json()).modules.length,5);
    for (const [method,path] of [['GET','/api/orders'],['POST','/api/orders'],['POST','/api/transactions'],['GET','/api/payments'],['GET','/api/inventory'],['GET','/api/customers'],['GET','/api/analytics/overview'],['GET','/api/audit-logs'],['GET','/api/users/me'],['GET','/api/notifications']]) {
      const r = await fetch(base+path,{method});
      assert.equal(r.status,401,`${method} ${path}`);
    }
    assert.equal((await fetch(base+'/api/nonexistent')).status,404);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});
