// 从对象存储读回最近的数据库快照并恢复到平台 PostgreSQL。
// 用法：node tools/restore-from-oss.mjs [--key=db-backups/xxx.json]
// 不加 --key 时取 db-backups/ 下字典序最大的快照。
import pg from 'pg';
import { S3Storage } from 'coze-coding-dev-sdk';

const PRIMARY_KEY = {
  accounts: ['username_key'],
  account_tokens: ['token'],
  admin_sessions: ['token'],
  ads: ['id'],
  card_devices: ['code', 'device_id'],
  card_keys: ['id'],
  live_custom_sources: ['id'],
  manual_vods: ['vod_id'],
  pay_orders: ['id'],
  settings: ['key'],
};

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.PGDATABASE_URL;
if (!connectionString) {
  console.error('缺少 DATABASE_URL / POSTGRES_URL / PGDATABASE_URL');
  process.exit(1);
}

const storage = new S3Storage({
  endpointUrl: process.env.COZE_BUCKET_ENDPOINT_URL,
  accessKey: '',
  secretKey: '',
  bucketName: process.env.COZE_BUCKET_NAME,
  region: 'cn-beijing',
});

const explicitKey = process.argv.find((a) => a.startsWith('--key='))?.slice(6);
const fileKey = explicitKey || (await storage.listFiles({ prefix: 'db-backups/' })).keys.sort().at(-1);
if (!fileKey) {
  console.error('对象存储中没有 db-backups/ 快照');
  process.exit(1);
}

const snapshot = JSON.parse((await storage.readFile({ fileKey })).toString('utf8'));
console.log(`恢复快照 ${fileKey}（创建于 ${snapshot.createdAt}）`);

const pool = new pg.Pool({ connectionString, max: 2 });
const client = await pool.connect();
try {
  await client.query('begin');
  for (const [table, rows] of Object.entries(snapshot.tables)) {
    const pk = PRIMARY_KEY[table];
    if (!pk || !rows.length) { console.log(`  ${table}: 跳过`); continue; }
    const cols = Object.keys(rows[0]);
    const updateCols = cols.filter((c) => !pk.includes(c));
    let count = 0;
    for (const row of rows) {
      const values = cols.map((c) => (row[c] === undefined ? null : row[c]));
      const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
      const conflict = updateCols.length
        ? `on conflict (${pk.join(', ')}) do update set ${updateCols.map((c) => `${c}=excluded.${c}`).join(', ')}`
        : `on conflict (${pk.join(', ')}) do nothing`;
      await client.query(`insert into ${table} (${cols.join(', ')}) values (${placeholders}) ${conflict}`, values);
      count++;
    }
    console.log(`  ${table}: 恢复 ${count} 行`);
  }
  for (const table of ['accounts', 'ads', 'card_keys', 'pay_orders']) {
    if (!snapshot.tables[table]?.length) continue;
    await client.query(
      `select setval(pg_get_serial_sequence('${table}', 'id'), coalesce((select max(id) from ${table}), 1))`,
    );
  }
  await client.query('commit');
  console.log('恢复完成');
} catch (error) {
  await client.query('rollback');
  console.error('恢复失败：', error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
