// 把 Neon 导出的 CSV 全量备份同步到平台 PostgreSQL（灾备库）。
// 用法：node tools/sync-platform-pg.mjs [csv目录]
// 目标库取 DATABASE_URL / POSTGRES_URL / PGDATABASE_URL；表不存在时跳过并提示。
// 幂等：按主键 upsert（accounts 用 username_key 匹配，避免 id 冲突）。
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const CSV_DIR = process.argv[2] || '/tmp/neon-csv';
const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.PGDATABASE_URL;
if (!connectionString) {
  console.error('缺少 DATABASE_URL / POSTGRES_URL / PGDATABASE_URL');
  process.exit(1);
}

const HEADER_SIGNATURE = [
  [['id', 'username', 'username_key', 'password_hash'], 'accounts'],
  [['token', 'account_id', 'created_at', 'expires_at', 'ua', 'ip'], 'account_tokens'],
  [['token', 'created_at', 'expires_at'], 'admin_sessions'],
  [['id', 'slot', 'title', 'image', 'link', 'sort'], 'ads'],
  [['code', 'device_id', 'first_seen'], 'card_devices'],
  [['id', 'code', 'days', 'status', 'note', 'used_at'], 'card_keys'],
  [['id', 'updated_at', 'payload_json'], 'live_snapshots'],
  [['id', 'pay_id', 'order_id'], 'pay_orders'],
  [['key', 'value'], 'settings'],
];

const PRIMARY_KEY = {
  accounts: ['id'],
  account_tokens: ['token'],
  admin_sessions: ['token'],
  ads: ['id'],
  card_devices: ['code', 'device_id'],
  card_keys: ['id'],
  live_snapshots: ['id'],
  pay_orders: ['id'],
  settings: ['key'],
};

const NULLABLE_ANY = new Set([
  'email_key', 'account_id', 'used_at', 'last_login_at', 'expires_at', 'email_expires', 'email_sent_at',
]);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); if (row.some((c) => c !== '')) rows.push(row); }
  return rows;
}

function loadCsv(dir, filename) {
  const text = fs.readFileSync(path.join(dir, filename), 'utf8');
  const rows = parseCsv(text);
  if (!rows.length) return null;
  return { header: rows[0].map((h) => h.trim()), dataRows: rows.slice(1) };
}

function cleanValue(column, value) {
  if (value === undefined || value === null) return null;
  if (value === '' && NULLABLE_ANY.has(column)) return null;
  return value;
}

const byTable = {};
for (const f of fs.readdirSync(CSV_DIR).filter((f) => f.endsWith('.csv'))) {
  const parsed = loadCsv(CSV_DIR, f);
  if (!parsed) continue;
  const sig = HEADER_SIGNATURE.find(([cols]) => cols.every((c) => parsed.header.includes(c)));
  if (sig) byTable[sig[1]] = parsed;
}

const pool = new pg.Pool({ connectionString, max: 2 });
const client = await pool.connect();

async function tableColumns(table) {
  const r = await client.query(
    `select column_name from information_schema.columns where table_schema='public' and table_name=$1`,
    [table],
  );
  return new Set(r.rows.map((row) => row.column_name));
}

async function upsert(table, rows) {
  const src = byTable[table];
  if (!src) { console.log(`  ${table}: 无源 CSV，跳过`); return; }
  const existing = await tableColumns(table);
  if (!existing.size) { console.log(`  ${table}: 目标库无此表，跳过`); return; }
  const cols = src.header.filter((c) => existing.has(c));
  const pkCols = PRIMARY_KEY[table];
  const updateCols = cols.filter((c) => !pkCols.includes(c));
  let count = 0;
  for (const raw of rows) {
    const obj = {};
    src.header.forEach((h, i) => { obj[h] = raw[i]; });
    const values = cols.map((c) => cleanValue(c, obj[c]));
    const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
    const conflictTarget = table === 'accounts' ? 'username_key' : pkCols.join(', ');
    const conflict = updateCols.length
      ? `on conflict (${conflictTarget}) do update set ${updateCols.map((c) => `${c}=excluded.${c}`).join(', ')}`
      : `on conflict (${conflictTarget}) do nothing`;
    await client.query(
      `insert into ${table} (${cols.join(', ')}) values (${placeholders}) ${conflict}`,
      values,
    );
    count++;
  }
  console.log(`  ${table}: 同步 ${count} 行`);
}

try {
  console.log(`从 ${CSV_DIR} 同步到平台 PostgreSQL`);
  await client.query('begin');
  const order = ['accounts', 'card_devices', 'card_keys', 'ads', 'settings', 'account_tokens', 'admin_sessions', 'pay_orders', 'live_snapshots'];
  for (const table of order) {
    const src = byTable[table];
    if (!src) { console.log(`  ${table}: 无源 CSV，跳过`); continue; }
    await upsert(table, src.dataRows);
  }
  // 显式写 id 后把序列推到最大值，避免后续插入主键冲突
  for (const table of ['accounts', 'ads', 'card_keys', 'pay_orders']) {
    if (!byTable[table]) continue;
    await client.query(
      `select setval(pg_get_serial_sequence('${table}', 'id'), coalesce((select max(id) from ${table}), 1))`,
    );
  }
  await client.query('commit');
  console.log('完成');
} catch (error) {
  await client.query('rollback');
  console.error('同步失败：', error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
