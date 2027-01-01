// D1 主存储路径回归：D1AdminStore.loginSsoAccount 在真实 D1 语义（run/first/batch）下的行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from './sqlite-compat.mjs';
import { D1AdminStore } from './d1-store.mjs';

// 用 node:sqlite 模拟 d1-store 里 wrap(d1) 产出的查询封装。
function wrappedSqlite() {
  const db = new Database(':memory:');
  return {
    async first(sql, params = []) { return db.prepare(sql).get(...params) || null; },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
    async run(sql, params = []) {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes) || 0, lastInsertRowid: Number(r.lastInsertRowid) || 0 };
    },
    async batch(list) {
      return list.map(({ sql, params = [] }) => {
        if (/^\s*(select|pragma|with)/i.test(sql)) return { results: db.prepare(sql).all(...params), changes: 0, lastInsertRowid: 0 };
        const r = db.prepare(sql).run(...params);
        return { results: [], changes: Number(r.changes) || 0, lastInsertRowid: Number(r.lastInsertRowid) || 0 };
      });
    },
  };
}

test('D1AdminStore.loginSsoAccount：首次自动建号并绑定 sso 身份，二次登录复用同一账号', async () => {
  const store = new D1AdminStore(wrappedSqlite(), { initialPassword: 'admin-pass-123' });
  await store.init();
  const first = await store.loginSsoAccount({ subject: '11223344', username: 'carol', ua: 'node-test', ip: '127.0.0.1' });
  assert.equal(first.account.username, 'carol');
  assert.ok(first.token);
  const again = await store.loginSsoAccount({ subject: '11223344', username: 'carol', ua: 'node-test', ip: '127.0.0.1' });
  assert.equal(again.account.id, first.account.id);
  const byToken = await store.accountFromToken(again.token);
  assert.equal(byToken.id, first.account.id);
});

test('D1AdminStore.loginSsoAccount：同名老账号不被接管，新账号加 _sso 后缀', async () => {
  const store = new D1AdminStore(wrappedSqlite(), { initialPassword: 'admin-pass-123' });
  await store.init();
  const legacy = await store.createAccount({ username: 'dave', password: 'dave-pass-123', days: 30 });
  const sso = await store.loginSsoAccount({ subject: '55667788', username: 'dave', ua: 'node-test', ip: '127.0.0.1' });
  assert.notEqual(sso.account.id, legacy.id);
  assert.equal(sso.account.username, 'dave_sso1');
});
