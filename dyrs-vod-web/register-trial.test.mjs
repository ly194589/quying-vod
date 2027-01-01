// 注册体验回归：邮箱注册验证通过后自动开通 7 天免费体验，而不是要求先填激活码。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const adminSrc = fs.readFileSync(new URL('./admin-store.mjs', import.meta.url), 'utf8');
const d1Src = fs.readFileSync(new URL('./d1-store.mjs', import.meta.url), 'utf8');
const pgSrc = fs.readFileSync(new URL('./pg-store.mjs', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const serverSrc = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');

test('三套存储都在邮箱验证通过时赠送 7 天体验，并保留已有卡密到期时间', () => {
  for (const [name, source] of [['admin-store.mjs', adminSrc], ['d1-store.mjs', d1Src], ['pg-store.mjs', pgSrc]]) {
    assert.match(source, /REGISTER_TRIAL_DAYS = 7/, `${name} 缺少注册体验天数常量`);
    assert.match(source, /CASE WHEN permanent=0 AND expires_at IS NULL/, `${name} 未在激活邮箱时补体验到期时间`);
  }
  assert.match(serverSrc, /7 天免费体验/);
  assert.match(app, /7 天免费体验/);
});

test('支付下单与查单只要求登录会话，过期/未激活账号也能续期', () => {
  const createBlock = serverSrc.slice(serverSrc.indexOf("if (p === '/api/pay/create')"), serverSrc.indexOf("if (p === '/pay/notify')"));
  const statusBlock = serverSrc.slice(serverSrc.indexOf("if (p === '/api/pay/status')"), serverSrc.indexOf("if (p === '/pay/return'"));
  assert.match(createBlock, /sessionAccountFromToken\(token\)/);
  assert.doesNotMatch(createBlock, /accountFromToken\(token\)/);
  assert.match(statusBlock, /sessionAccountFromToken\(token\)/);
  assert.doesNotMatch(statusBlock, /accountFromToken\(token\)/);
});

test('邮箱注册 → 验证码验证后直接激活并拥有约 7 天有效期（SQLite 实测）', async () => {
  const { AdminStore } = await import('./admin-store.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qy-trial-'));
  const store = new AdminStore(path.join(dir, 'test.db'), { initialPassword: 'admin123' });
  try {
    const reg = store.registerAccount({
      username: 'trialuser',
      password: 'trial123456',
      email: 'trial@example.com',
      requireEmail: true,
    });
    assert.equal(reg.account.pending, true);
    assert.equal(reg.account.activated, false);
    assert.ok(reg.verify && reg.verify.code);
    // 注册建号时即写入体验到期时间，避免后续验证步骤遗漏导致没有体验期
    const pendingTrialMs = reg.account.expiresAt - Date.now();
    assert.ok(pendingTrialMs > 6 * 86400000 && pendingTrialMs <= 7 * 86400000, `注册时应写入 7 天体验到期时间，实际 ${pendingTrialMs}ms`);

    const verified = store.verifyEmailByCode('trial@example.com', reg.verify.code);
    assert.equal(verified.account.status, 'active');
    assert.equal(verified.account.emailVerified, true);
    assert.equal(verified.account.activated, true);
    const trialMs = verified.account.expiresAt - Date.now();
    assert.ok(trialMs > 6 * 86400000 && trialMs <= 7 * 86400000, `体验时长应为 7 天，实际 ${trialMs}ms`);

    // 验证后签发的 token 可以直接访问受保护接口（accountFromToken 要求账号可用）
    const fromToken = store.accountFromToken(verified.token);
    assert.equal(fromToken && fromToken.id, verified.account.id);
    assert.equal(fromToken.activated, true);

    // 体验到期后：登录会话仍然有效（可进个人中心、可下单续期），但受保护接口不再放行
    store.db.prepare('UPDATE accounts SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, verified.account.id);
    assert.equal(store.accountFromToken(verified.token), null);
    const session = store.sessionAccountFromToken(verified.token);
    assert.equal(session && session.id, verified.account.id);
    assert.equal(session.activated, false);
  } finally {
    try { store.db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('历史已激活但未设置到期时间的邮箱注册账号在启动时补发 7 天体验', async () => {
  const { AdminStore } = await import('./admin-store.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qy-trial-backfill-'));
  const dbPath = path.join(dir, 'test.db');
  const store = new AdminStore(dbPath, { initialPassword: 'admin123' });
  try {
    const reg = store.registerAccount({
      username: 'olduser',
      password: 'old123456',
      email: 'old@example.com',
      requireEmail: true,
    });
    const verified = store.verifyEmailByCode('old@example.com', reg.verify.code);
    // 模拟旧版本遗留数据：已激活、邮箱已验证、但 expires_at 为空
    store.db.prepare('UPDATE accounts SET expires_at = NULL WHERE id = ?').run(verified.account.id);
    store.db.close();
    const reopened = new AdminStore(dbPath, { initialPassword: 'admin123' });
    try {
      const fixed = reopened.getAccount(verified.account.id);
      assert.equal(fixed.activated, true);
      assert.ok(fixed.expiresAt > Date.now());
    } finally {
      reopened.db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
