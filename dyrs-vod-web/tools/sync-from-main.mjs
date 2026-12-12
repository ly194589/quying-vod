// 从主站（Cloudflare Worker）后台接口拉业务数据，落到平台侧 PostgreSQL，并把快照备份到对象存储。
// 用法：node tools/sync-from-main.mjs [--base=https://quying.de5.net] [--password=xxx] [--no-backup]
// 依赖环境变量：PGDATABASE_URL（目标库）；COZE_BUCKET_ENDPOINT_URL / COZE_BUCKET_NAME（备份，可选）
import pg from 'pg';

const args = process.argv.slice(2);
const flag = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const has = (name) => args.includes(`--${name}`);

const base = flag('base', 'https://quying.de5.net').replace(/\/$/, '');
const password = flag('password', process.env.ADMIN_PASSWORD || '');
if (!password) {
  console.error('缺少 --password（主站后台管理员密码）');
  process.exit(1);
}

async function adminLogin() {
  const res = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw new Error(`主站后台登录失败：HTTP ${res.status}`);
  const cookie = (res.headers.get('set-cookie') || '').match(/qy_admin=([^;]+)/);
  if (!cookie) throw new Error('主站后台登录未返回会话 Cookie');
  return `qy_admin=${cookie[1]}`;
}

async function main() {
  const cookie = await adminLogin();
  const get = async (path) => {
    const res = await fetch(`${base}${path}`, { headers: { Origin: base, Cookie: cookie } });
    if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
    return res.json();
  };

  const settings = await get('/api/admin/settings');
  const ads = await get('/api/admin/ads');
  const accounts = await get('/api/admin/accounts');
  const cards = await get('/api/admin/cards');
  const liveSources = await get('/api/admin/live/sources');

  const snapshot = {
    fetchedAt: new Date().toISOString(),
    base,
    settings: settings.data || {},
    ads: ads.list || [],
    accounts: accounts.data?.list || [],
    cards: cards.data?.list || [],
    liveSources: liveSources.list || [],
  };

  const pool = new pg.Pool({ connectionString: process.env.PGDATABASE_URL, max: 4 });
  const summary = { settings: 0, ads: 0, accounts: 0, cards: 0, liveSources: 0 };

  for (const [key, value] of Object.entries(snapshot.settings)) {
    if (key === 'admin_password_hash') continue;
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value == null ? '' : String(value)],
    );
    summary.settings += 1;
  }

  for (const ad of snapshot.ads) {
    await pool.query(
      `INSERT INTO ads (id, slot, title, image, link, sort, enabled, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET slot = EXCLUDED.slot, title = EXCLUDED.title, image = EXCLUDED.image,
         link = EXCLUDED.link, sort = EXCLUDED.sort, enabled = EXCLUDED.enabled`,
      [ad.id, ad.slot || '', ad.title || '', ad.image || '', ad.link || '', ad.sort || 0, ad.enabled ? 1 : 0, ad.createdAt || Date.now()],
    );
    summary.ads += 1;
  }

  for (const acc of snapshot.accounts) {
    // 后台接口不返回密码哈希：只同步非密码字段，已存在账号的密码保持平台侧既有值
    const existing = await pool.query('SELECT id, password_hash FROM accounts WHERE username_key = $1', [String(acc.username || '').trim().toLowerCase()]);
    if (existing.rows.length) {
      await pool.query(
        `UPDATE accounts SET status = $2, permanent = $3, expires_at = $4, note = $5,
           last_login_at = COALESCE($6, last_login_at), email = $7, email_verified = $8
         WHERE username_key = $1`,
        [
          String(acc.username || '').trim().toLowerCase(),
          acc.status || 'active',
          acc.permanent ? 1 : 0,
          acc.permanent ? null : acc.expiresAt || null,
          acc.note || '',
          acc.lastLoginAt || null,
          acc.email || '',
          acc.emailVerified ? 1 : 0,
        ],
      );
    } else {
      await pool.query(
        `INSERT INTO accounts (username, username_key, password_hash, status, permanent, expires_at, note, created_at, last_login_at, email, email_verified)
         VALUES ($1, $2, '', $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          acc.username,
          String(acc.username || '').trim().toLowerCase(),
          acc.status || 'active',
          acc.permanent ? 1 : 0,
          acc.permanent ? null : acc.expiresAt || null,
          acc.note || '',
          acc.createdAt || Date.now(),
          acc.lastLoginAt || null,
          acc.email || '',
          acc.emailVerified ? 1 : 0,
        ],
      );
      console.warn(`[sync] 主站账号 ${acc.username} 在平台侧新建，但没有密码哈希（后台接口不返回），需手动设密码`);
    }
    summary.accounts += 1;
  }

  for (const card of snapshot.cards) {
    await pool.query(
      `INSERT INTO card_keys (id, code, days, status, note, used_at, created_at, account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (code) DO UPDATE SET days = EXCLUDED.days, status = EXCLUDED.status, note = EXCLUDED.note,
         used_at = EXCLUDED.used_at, account_id = EXCLUDED.account_id`,
      [card.id, card.code, card.days ?? 0, card.status || 'unused', card.note || '', card.usedAt || null, card.createdAt || Date.now(), card.accountId || null],
    );
    summary.cards += 1;
  }

  for (const src of snapshot.liveSources) {
    await pool.query(
      `INSERT INTO live_custom_sources (name, url, always, enabled, entry_count, payload, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url, always = EXCLUDED.always, enabled = EXCLUDED.enabled,
         entry_count = EXCLUDED.entry_count, payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
      [src.name, src.url || '', src.always ? 1 : 0, src.enabled ? 1 : 0, src.entryCount || 0, src.payload || '', Date.now()],
    );
    summary.liveSources += 1;
  }

  const counts = await pool.query(
    `SELECT (SELECT count(*)::int FROM accounts) AS accounts, (SELECT count(*)::int FROM card_keys) AS cards,
            (SELECT count(*)::int FROM ads) AS ads, (SELECT count(*)::int FROM settings) AS settings`,
  );
  await pool.end();

  let backupKey = '';
  if (!has('no-backup') && process.env.COZE_BUCKET_ENDPOINT_URL && process.env.COZE_BUCKET_NAME) {
    const { S3Storage } = await import('coze-coding-dev-sdk');
    const bucket = new S3Storage({
      endpointUrl: process.env.COZE_BUCKET_ENDPOINT_URL,
      accessKey: '',
      secretKey: '',
      bucketName: process.env.COZE_BUCKET_NAME,
      region: process.env.COZE_BUCKET_REGION || 'cn-beijing',
    });
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    backupKey = `main-site-sync/${stamp}.json`;
    await bucket.uploadFile({
      fileContent: Buffer.from(JSON.stringify(snapshot), 'utf8'),
      fileName: backupKey,
      contentType: 'application/json',
    });
  }

  console.log('[sync] 主站 -> 平台侧完成');
  console.log('[sync] 拉取条数:', JSON.stringify(summary));
  console.log('[sync] 平台侧现状:', JSON.stringify(counts.rows[0]));
  console.log('[sync] 快照备份:', backupKey || '(已跳过)');
}

main().catch((err) => {
  console.error('[sync] 失败:', err?.message || err);
  process.exit(1);
});
