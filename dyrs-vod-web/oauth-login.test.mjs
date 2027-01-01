// 第三方登录回归：仅保留 Google / GitHub 直连 OAuth，狐狸聚合登录已移除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const server = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const admin = fs.readFileSync(new URL('./admin-store.mjs', import.meta.url), 'utf8');
const d1 = fs.readFileSync(new URL('./d1-store.mjs', import.meta.url), 'utf8');
const pg = fs.readFileSync(new URL('./pg-store.mjs', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const styles = fs.readFileSync(new URL('./public/styles.css', import.meta.url), 'utf8');
const index = fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');

test('狐狸聚合登录已从服务端、存储层和前端移除', () => {
  for (const [name, source] of [['server.mjs', server], ['admin-store.mjs', admin], ['d1-store.mjs', d1], ['pg-store.mjs', pg], ['public/app.js', app], ['public/styles.css', styles]]) {
    assert.doesNotMatch(source, /foxccs|FOXCCS|狐狸聚合|聚合登录/i, `${name} 仍残留狐狸聚合登录代码`);
  }
  assert.match(server, /p\.match\(\/\^\\\/api\\\/auth\\\/oauth\\\/\(google\|github\)\\\/\(start\|callback\)\$\/\)/);
  assert.doesNotMatch(server, /\/api\/auth\/oauth\/(foxccs|agg)\//);
});

test('providers 接口只返回 Google / GitHub 开关', () => {
  assert.match(server, /google: Boolean\(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET\)/);
  assert.match(server, /github: Boolean\(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET\)/);
  assert.doesNotMatch(server, /foxccs|FOXCCS/);
});

test('绑定列表与解绑接口只作用于当前账号', () => {
  assert.match(server, /\/api\/auth\/oauth\/bindings[\s\S]{0,400}listOAuthBindings\(account\.id\)/);
  assert.match(server, /\/api\/auth\/oauth\/unbind[\s\S]{0,600}unbindOAuthAccount\(\{[\s\S]{0,200}accountId: account\.id/);
  // 存储层解绑 SQL 必须带 account_id 归属条件，避免越权删除他人绑定。
  assert.match(admin, /DELETE FROM account_oauth WHERE provider = \? AND subject = \? AND account_id = \?/);
});

test('存储层 provider 白名单仅支持 google / github 且绑定冲突会报错', () => {
  assert.match(admin, /function oauthProviderKey\(value\)/);
  assert.match(admin, /if \(raw === 'google' \|\| raw === 'github'\) return raw;/);
  assert.doesNotMatch(admin, /foxccs/i);
  assert.match(admin, /OAUTH_ALREADY_BOUND/);
  assert.match(admin, /findOAuthAccount\(provider, subject\)/);
  assert.match(admin, /listOAuthBindings\(accountId\)/);
  assert.match(admin, /unbindOAuthAccount\(\{ provider, subject, accountId \}/);
  assert.match(admin, /_provisionOAuthAccount\(/);
  assert.match(admin, /autoProvision = false/);
});

test('Postgres 存储与 SQLite 白名单同步实现绑定方法', () => {
  const dbLayer = fs.readFileSync(new URL('./db-layer.mjs', import.meta.url), 'utf8');
  assert.match(pg, /function oauthProviderKey\(value\)/);
  assert.match(pg, /async findOAuthAccount\(provider, subject\)/);
  assert.match(pg, /async bindOAuthAccount\(\{ provider, subject, email = '', accountId \}/);
  assert.match(pg, /async listOAuthBindings\(accountId\)/);
  assert.match(pg, /async unbindOAuthAccount\(\{ provider, subject, accountId \}/);
  assert.match(pg, /OAUTH_ALREADY_BOUND/);
  assert.match(pg, /async _provisionOAuthAccount\(/);
  assert.match(pg, /autoProvision = false/);
  // 并发首次登录时靠唯一键回读，避免重复建号。
  assert.match(pg, /ON CONFLICT \(provider, subject\) DO NOTHING RETURNING account_id/);
  // SQLite 降级走 ADMIN_METHODS 白名单，漏登记会让接口直接 500。
  assert.match(dbLayer, /'findOAuthAccount', 'bindOAuthAccount', 'listOAuthBindings', 'unbindOAuthAccount'/);
});

test('前端只渲染 Google / GitHub 登录与账号绑定面板', () => {
  assert.match(app, /oauthConfig = \{ google: false, github: false \}/);
  assert.match(app, /\/api\/auth\/oauth\/google\/start/);
  assert.match(app, /\/api\/auth\/oauth\/github\/start/);
  assert.match(app, /\/api\/auth\/oauth\/bindings/);
  assert.match(app, /\/api\/auth\/oauth\/unbind/);
  assert.match(app, /oauthBindingsBlock\(\)/);
  assert.match(app, /oauthConfig\.google \|\| oauthConfig\.github/);
  assert.match(styles, /\.oauth-mark\.google/);
  assert.match(styles, /\.oauth-mark\.github/);
  assert.match(styles, /\.acct-bind-row/);
});

test('存储层绑定/冲突/解绑全链路（SQLite 实测）', async () => {
  const { AdminStore } = await import('./admin-store.mjs');
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'qy-oauth-'));
  const store = new AdminStore(pathMod.join(dir, 'test.db'), { initialPassword: 'admin123' });
  try {
    const alice = store.createAccount({ username: 'alice', password: 'alice123456', days: 30 });
    const bob = store.createAccount({ username: 'bob', password: 'bob123456', days: 30 });

    // 绑定并可按身份找回
    store.bindOAuthAccount({ provider: 'google', subject: 'UID-A', accountId: alice.id });
    assert.equal(store.findOAuthAccount('google', 'UID-A').id, alice.id);
    assert.equal(store.findOAuthAccount('github', 'UID-A'), null);

    // 同一账号重复绑定是幂等的
    store.bindOAuthAccount({ provider: 'google', subject: 'UID-A', accountId: alice.id });
    assert.equal(store.listOAuthBindings(alice.id).length, 1);

    // 已绑到别人的身份不能再绑定
    assert.throws(
      () => store.bindOAuthAccount({ provider: 'google', subject: 'UID-A', accountId: bob.id }),
      (error) => error.code === 'OAUTH_ALREADY_BOUND',
    );

    // 已绑定身份可直接登录
    const login = store.loginOAuthAccount({ provider: 'google', subject: 'UID-A' });
    assert.equal(login.account.id, alice.id);
    assert.ok(login.token);

    // 跨账号解绑被拒绝；本人解绑成功
    assert.throws(() => store.unbindOAuthAccount({ provider: 'google', subject: 'UID-A', accountId: bob.id }));
    store.unbindOAuthAccount({ provider: 'google', subject: 'UID-A', accountId: alice.id });
    assert.equal(store.findOAuthAccount('google', 'UID-A'), null);
    assert.equal(store.listOAuthBindings(alice.id).length, 0);

    // 非法 provider（含旧狐狸渠道）直接拒绝
    assert.throws(() => store.bindOAuthAccount({ provider: 'evil', subject: 'X', accountId: alice.id }));
    assert.throws(() => store.bindOAuthAccount({ provider: 'foxccs_qq', subject: 'X', accountId: alice.id }));

    // 未绑定的第三方身份首次登录：自动建号并绑定
    const created = store.loginOAuthAccount({ provider: 'github', subject: 'UID-NEW', email: 'new@example.com', emailVerified: true, autoProvision: true });
    assert.ok(created.token);
    assert.ok(created.account.id);
    assert.equal(store.findOAuthAccount('github', 'UID-NEW').id, created.account.id);
    // 自动建号给 7 天体验时长
    const trialMs = created.account.expiresAt - Date.now();
    assert.ok(trialMs > 6 * 86400000 && trialMs <= 7 * 86400000, `体验时长应为 7 天，实际 ${trialMs}ms`);
    // 再次登录复用同一账号，不重复建号
    const again = store.loginOAuthAccount({ provider: 'github', subject: 'UID-NEW', email: 'new@example.com', emailVerified: true, autoProvision: true });
    assert.equal(again.account.id, created.account.id);
    // 同渠道不同 UID 是不同账号
    const other = store.loginOAuthAccount({ provider: 'github', subject: 'UID-OTHER', email: 'other@example.com', emailVerified: true, autoProvision: true });
    assert.notEqual(other.account.id, created.account.id);
    // 未开启 autoProvision 且没有已验证邮箱时拒绝登录
    assert.throws(
      () => store.loginOAuthAccount({ provider: 'google', subject: 'UID-X' }),
      (error) => error.code === 'OAUTH_NO_EMAIL',
    );
  } finally {
    try { store.db.close(); } catch { /* ignore */ }
    fsMod.rmSync(dir, { recursive: true, force: true });
  }
});

test('静态资源版本串随前端改动更新', () => {
  assert.match(index, /app\.js\?v=20270101b/);
  assert.match(index, /styles\.css\?v=20270101b/);
});
