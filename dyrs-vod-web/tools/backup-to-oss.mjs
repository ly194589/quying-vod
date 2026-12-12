// 把平台 PostgreSQL 的业务数据导出成 JSON 快照并上传到对象存储（灾备）。
// 用法：node tools/backup-to-oss.mjs [--keep=N]
// 依赖平台注入的 COZE_BUCKET_ENDPOINT_URL / COZE_BUCKET_NAME，以及 PGDATABASE_URL。
import pg from 'pg';
import { S3Storage } from 'coze-coding-dev-sdk';

const TABLES = [
  'accounts', 'account_tokens', 'card_keys', 'card_devices', 'admin_sessions',
  'ads', 'settings', 'pay_orders', 'live_custom_sources', 'manual_vods',
];

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.PGDATABASE_URL;
if (!connectionString) {
  console.error('缺少 DATABASE_URL / POSTGRES_URL / PGDATABASE_URL');
  process.exit(1);
}
if (!process.env.COZE_BUCKET_NAME) {
  console.error('缺少 COZE_BUCKET_NAME（对象存储桶名）');
  process.exit(1);
}

const storage = new S3Storage({
  endpointUrl: process.env.COZE_BUCKET_ENDPOINT_URL,
  accessKey: '',
  secretKey: '',
  bucketName: process.env.COZE_BUCKET_NAME,
  region: 'cn-beijing',
});

const pool = new pg.Pool({ connectionString, max: 2 });
const snapshot = { createdAt: new Date().toISOString(), tables: {} };
const summary = [];
try {
  for (const table of TABLES) {
    try {
      const { rows } = await pool.query(`select * from ${table}`);
      snapshot.tables[table] = rows;
      summary.push(`${table}:${rows.length}`);
    } catch (error) {
      summary.push(`${table}:skip(${error.code || 'error'})`);
    }
  }
} finally {
  await pool.end();
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const fileName = `db-backups/quying-${stamp}.json`;
const body = JSON.stringify(snapshot);
const key = await storage.uploadFile({
  fileContent: Buffer.from(body, 'utf8'),
  fileName,
  contentType: 'application/json',
});
console.log(`${stamp} 备份完成`);
console.log(`  tables: ${summary.join(', ')}`);
console.log(`  bytes: ${body.length}`);
console.log(`  key: ${key}`);
