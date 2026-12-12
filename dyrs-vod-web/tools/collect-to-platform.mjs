// 驱动平台侧全量采集：循环调用后台 /api/admin/collect，把上游片源逐页落到平台 PostgreSQL。
// 用法：node tools/collect-to-platform.mjs --base=http://127.0.0.1:5000 --password=xxx [--pages=6] [--max-batches=0] [--reset]
//   --reset        先把 collect_cursor 重置到起点（从第 1 页开始补全）
//   --max-batches  最多跑多少批，0 表示跑到一轮完整周期结束
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const flag = (name) => args.includes(`--${name}`);

const base = arg('base', 'http://127.0.0.1:5000').replace(/\/$/, '');
const password = arg('password', process.env.ADMIN_PASSWORD || '');
const pages = Number(arg('pages', '6')) || 6;
const maxBatches = Number(arg('max-batches', '0')) || 0;

if (!password) {
  console.error('缺少管理员密码：--password=xxx 或 ADMIN_PASSWORD 环境变量');
  process.exit(1);
}

async function login() {
  const res = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ password }),
  });
  const cookie = res.headers.get('set-cookie') || '';
  const token = cookie.match(/qy_admin=([^;]+)/)?.[1];
  if (!token) throw new Error(`管理员登录失败：${await res.text()}`);
  return `qy_admin=${token}`;
}

const cookie = await login();
const call = async (path, body) => {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(`${path} 失败：${JSON.stringify(data).slice(0, 200)}`);
  return data;
};

if (flag('reset')) {
  // 重置采集游标，让后续批次从第 1 页开始补全；直接改 settings 表，避免为一次性动作新增后台接口。
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.PGDATABASE_URL;
  if (!connectionString) throw new Error('--reset 需要 DATABASE_URL / PGDATABASE_URL 直连数据库');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 1 });
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('collect_cursor', '{"ci":0,"page":1}')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
  await pool.end();
  console.log('collect_cursor 已重置到起点');
}

const detailLimit = Number(arg('detail', '0')) || 0;
const detailOnly = flag('detail-only') && detailLimit > 0;

let batch = 0;
let stalled = 0;
for (; !detailOnly;) {
  batch += 1;
  const result = await call('/api/admin/collect', { pages });
  const { processed, skipped, cursor, cycleDone, total } = result.data || result;
  console.log(`批 ${batch}: 采集 ${processed} 页（跳过 ${skipped}） cursor=${JSON.stringify(cursor)} 累计 ${total}`);
  if (processed === 0) {
    stalled += 1;
    if (stalled >= 3) { console.log('连续 3 批无新增，停止'); break; }
  } else {
    stalled = 0;
  }
  if (cycleDone) { console.log('已完成一轮完整采集'); break; }
  if (maxBatches && batch >= maxBatches) { console.log(`达到批次上限 ${maxBatches}，停止`); break; }
}

// --detail=N：把平台侧还只有列表元数据的条目补成完整详情（含剧集/播放线路）。
// 详情接口要账号 token，这里用管理员接口开一个 1 天期的临时账号，跑完即删。
if (detailLimit > 0) {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.PGDATABASE_URL;
  if (!connectionString) throw new Error('--detail 需要 DATABASE_URL / PGDATABASE_URL 直连数据库');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 1 });
  const pending = await pool.query(
    'SELECT vod_id FROM vods WHERE detail_ready = 0 ORDER BY fetched_at DESC LIMIT $1',
    [detailLimit],
  );
  if (!pending.rows.length) {
    console.log('没有待补详情的条目');
    await pool.end();
    process.exit(0);
  }

  const username = `dcollect${Date.now().toString(36).slice(-4)}`;
  const userPassword = `Pw${Date.now().toString(36)}!`;
  const created = await call('/api/admin/accounts', { username, password: userPassword, days: 1, note: '详情补全临时账号' });
  const accountId = (created.data || created).account?.id ?? (created.data || created).id;

  let userToken = '';
  try {
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ username, password: userPassword }),
    });
    const loginData = await loginRes.json().catch(() => ({}));
    userToken = loginData.token || (loginRes.headers.get('set-cookie') || '').match(/qy_auth=([^;]+)/)?.[1] || '';
    if (!userToken) throw new Error(`临时账号登录失败：${JSON.stringify(loginData).slice(0, 200)}`);

    let done = 0;
    let failed = 0;
    for (const row of pending.rows) {
      // MacCMS 详情用 ids，兼容接口 /api/vod/detail 与 /api.php/provide/vod?ac=detail 同一分支。
      const res = await fetch(`${base}/api/vod/detail?ids=${encodeURIComponent(row.vod_id)}&token=${encodeURIComponent(userToken)}`);
      if (res.ok) done += 1; else failed += 1;
      if ((done + failed) % 20 === 0) console.log(`详情 ${done + failed}/${pending.rows.length}（失败 ${failed}）`);
    }
    console.log(`详情补全完成：成功 ${done}，失败 ${failed}`);
  } finally {
    if (accountId) {
      await fetch(`${base}/api/admin/accounts/${accountId}`, {
        method: 'DELETE',
        headers: { Origin: base, Cookie: cookie },
      }).catch(() => {});
    }
    await pool.end();
  }
}
