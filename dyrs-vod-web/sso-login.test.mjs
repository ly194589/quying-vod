// 统一账号 AICLAW ID 接入回归：AdminStore.loginSsoAccount 建号/绑定/续用，以及 server.mjs 的接入点。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdminStore } from './admin-store.mjs';

const server = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');

test('loginSsoAccount：首次自动建号，之后再登录复用同一账号', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qy-sso-'));
  const store = new AdminStore(path.join(dir, 'test.sqlite'), { initialPassword: 'admin-pass-123' });
  try {
    const first = store.loginSsoAccount({ subject: '12345678', username: 'alice', ua: 'node-test', ip: '127.0.0.1' });
    assert.equal(first.account.username, 'alice');
    assert.ok(first.token);
    const again = store.loginSsoAccount({ subject: '12345678', username: 'alice', ua: 'node-test', ip: '127.0.0.1' });
    assert.equal(again.account.id, first.account.id);
    const byToken = store.accountFromToken(again.token);
    assert.equal(byToken.id, first.account.id);
  } finally {
    try { store.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loginSsoAccount：同名老账号不被接管，新账号加 _sso 后缀', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qy-sso-'));
  const store = new AdminStore(path.join(dir, 'test.sqlite'), { initialPassword: 'admin-pass-123' });
  try {
    const legacy = store.createAccount({ username: 'bob', password: 'bob-pass-123', days: 30 });
    assert.ok(legacy && legacy.id);
    const sso = store.loginSsoAccount({ subject: '87654321', username: 'bob', ua: 'node-test', ip: '127.0.0.1' });
    assert.notEqual(sso.account.id, legacy.id);
    assert.equal(sso.account.username, 'bob_sso1');
  } finally {
    try { store.db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.mjs 接入点：父域 Cookie 验签 + /api/auth/me 自动登录 + 退出清父域 Cookie', () => {
  assert.match(server, /const SSO_SECRET = String\(ENV\.SSO_SECRET \|\| ''\)\.trim\(\)/);
  assert.match(server, /const SSO_COOKIE = 'aiclaw_sso'/);
  assert.match(server, /function verifySsoCookie\(req\)/);
  assert.match(server, /createHmac\('sha256', SSO_SECRET\)\.update\(payload\)\.digest\('base64url'\)/);
  assert.match(server, /loginSsoAccount\(\{ subject: String\(sso\.uid\), username: String\(sso\.u \|\| ''\)/);
  assert.match(server, /ssoClearCookie\(\)/);
  assert.match(server, /Domain=\$\{SSO_COOKIE_DOMAIN\}/);
});
