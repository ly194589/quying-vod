#!/usr/bin/env node
// 生成 Coze 平台侧"自有"的环境变量：主站 Worker 的 secret 读不到时，为平台实例生成独立凭据。
// 已有非空值不会被覆盖，可重复执行补齐缺失项。
//
// 用法：node tools/gen-platform-env.mjs [--public-url=https://xxx.coze.site]

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectDir = join(scriptDir, '..');
const envPath = join(projectDir, '.env.local');

const flag = (name) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : '';
};

const secret = (bytes) => randomBytes(bytes).toString('hex');

// 平台侧自有的固定取值：主站 secret 无法读取，这些项按平台实例独立生成。
const generated = {
  PAY_KEY: secret(32),
  COLLECT_TOKEN: secret(24),
};

const publicUrl = flag('public-url');
if (publicUrl) generated.PUBLIC_URL = publicUrl;

// 平台侧没有发信通道（Resend/DNSHE 都要真实账号），注册邮箱验证必须关闭，
// 否则注册会卡在"发信失败"。主站仍保持开启。
const emailVerify = flag('email-verify');
if (emailVerify) generated.EMAIL_VERIFY = emailVerify;

const text = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
const current = new Map();
for (const line of text.split('\n')) {
  const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
  if (m) current.set(m[1], m[2].trim());
}

const placed = [];
const kept = [];
// EMAIL_VERIFY 强制覆盖：平台侧无发信通道时保持开启会让注册卡在发信失败。
const forced = new Set(['EMAIL_VERIFY']);
for (const [key, value] of Object.entries(generated)) {
  const existing = current.get(key) ?? '';
  if (existing && !forced.has(key)) {
    kept.push(key);
    current.set(key, existing);
  } else {
    current.set(key, value);
    placed.push(key);
  }
}

// 保留模板顺序与注释：整文件重写会丢失分组，这里只替换已有键、追加缺失键。
const seen = new Set();
const out = text.split('\n').map((line) => {
  const m = /^\s*([A-Za-z0-9_]+)\s*=/.exec(line);
  if (!m) return line;
  const key = m[1];
  seen.add(key);
  return `${key}=${current.get(key) ?? ''}`;
});
const appended = [];
for (const [key, value] of current) {
  if (!seen.has(key) && placed.includes(key)) appended.push(`${key}=${value}`);
}
if (appended.length) {
  out.push('');
  out.push('# ---- Coze 平台侧自有凭据（主站 secret 无法读取，此实例独立生成）----');
  out.push(...appended);
}

writeFileSync(envPath, out.join('\n'));

const mask = (v) => (v ? `${v.slice(0, 6)}…(${v.length})` : '(空)');
console.log(`[env] ${envPath}`);
for (const key of placed) console.log(`[env] 已生成 ${key} = ${mask(current.get(key))}`);
for (const key of kept) console.log(`[env] 已存在 ${key} = ${mask(current.get(key))}`);
const pending = ['RESEND_API_KEY', 'RESEND_FROM', 'DNSHE_TOKEN', 'DNSHE_MAILBOX_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'].filter((k) => !current.get(k));
if (pending.length) console.log(`[env] 保持留空（需真实服务商凭据，COZE 侧不启用）：${pending.join(', ')}`);

// 库里的采集密钥同步为平台自有值，避免平台侧仍能使用主站密钥。
if (process.env.PGDATABASE_URL || process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: process.env.PGDATABASE_URL || process.env.DATABASE_URL, max: 1 });
  await pool.query(
    'insert into settings(key, value) values($1, $2) on conflict (key) do update set value = excluded.value',
    ['collect_token', current.get('COLLECT_TOKEN')],
  );
  await pool.end();
  console.log('[env] 已同步平台库 settings.collect_token');
}
