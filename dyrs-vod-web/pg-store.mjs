// 趣影外部 PostgreSQL 数据层：异步接口，表结构与本地 SQLite 版保持一致，
// 供 Vercel + Neon 等环境使用。连接串优先读 DATABASE_URL，其次 POSTGRES_URL / POSTGRES_URL_NON_POOLING；
// 也可用 PGHOST/PGUSER/PGPASSWORD/PGDATABASE 组合配置。
// 实现后台设置、广告、卡密、会话与目录缓存的跨实例/跨重启持久化。
import crypto from 'node:crypto';
import pg from 'pg';
import { hashPassword, verifyPassword } from './password.mjs';
import { nextExpiry, generateCardCode, normalizeCardCode, isValidCardCode, sanitizeRenewDays } from './card-renew.mjs';

// pg 默认把 BIGINT 解析成字符串；这里的时间戳都是 epoch 毫秒（安全整数范围内），
// 转成 number 以保持与 MySQL / SQLite 后端一致的返回类型。
pg.types.setTypeParser(20, (value) => Number(value));

const MEDIA_RE = /\.(m3u8|mp4|m4v|mpd)(?:[?#]|$)/i;
const EPISODE_PAGE_RE = /^\/v_play\/[A-Za-z0-9_=-]+\.html$/;
const URL_FIELDS = /^(?:vod_(?:play|down)_(?:url|from|server|note))$/i;

const DEFAULT_SETTINGS = {
  site_name: '趣影',
  site_subtitle: '高清影视 · 即搜即看',
  site_notice: '',
  footer_text: '本站仅聚合公开影视元数据与播放源信息，不存储任何影片文件。数据来源于公开接口，仅供学习交流。',
  ads_enabled: '1',
  carousel_interval: '5000',
  blocked_words: '',
  collect_token: '',
  collect_cursor: '{"ci":0,"page":1}',
  collect_last_run: '',
  collect_total: '0',
};
const AD_SLOTS = new Set(['carousel', 'nav']);
const CAROUSEL_MAX = 5;
const NAV_MAX = 5;
const CARD_STATUS = new Set(['unused', 'used', 'disabled']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function text(value) { return String(value == null ? '' : value); }
function str(value, max = 500) { return String(value == null ? '' : value).trim().slice(0, max); }

// days === 0 表示永久，必须保留 0；仅缺省/非法值回落到 30 天。
function normDays(value, fallback = 30) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function nameKey(value) {
  return text(value).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}
function now() { return Date.now(); }
function hasValue(value) {
  return value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
}
function likePattern(value) {
  return `%${nameKey(value).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}
function cleanPayload(row) {
  const payload = {};
  for (const [key, value] of Object.entries(row || {})) {
    if (URL_FIELDS.test(key)) continue;
    payload[key] = value;
  }
  return payload;
}
function episodeGroups(playUrl) {
  const groups = [];
  let seq = 0;
  for (const raw of text(playUrl).split(/\${3,}/)) {
    const episodes = [];
    for (const pair of text(raw).split('#')) {
      const separator = pair.indexOf('$');
      if (separator < 0) continue;
      const url = pair.slice(separator + 1).trim();
      let episodePage = false;
      try { episodePage = EPISODE_PAGE_RE.test(new URL(url).pathname); } catch {}
      if (!url || (!MEDIA_RE.test(url) && !episodePage)) continue;
      episodes.push({ seq, name: pair.slice(0, separator) || '播放' });
      seq += 1;
    }
    if (episodes.length) groups.push(episodes);
  }
  return groups;
}
function rowToVod(row) {
  const payload = JSON.parse(row.payload_json);
  const groups = JSON.parse(row.episodes_json);
  const id = encodeURIComponent(row.vod_id);
  payload.vod_id = hasValue(payload.vod_id) ? payload.vod_id : row.vod_id;
  payload.vod_name = row.name;
  payload.type_id = row.type_id;
  payload.vod_year = row.year;
  payload.vod_area = row.area;
  payload.vod_play_from = groups.map((_g, i) => `趣影${i + 1}线`).join('$$$');
  payload.vod_play_url = groups.map((group) => group.map((ep) => `${ep.name}$/play.m3u8?id=${id}&p=${ep.seq}`).join('#')).join('$$$');
  return payload;
}
function randomCode(prefix = 'QY') {
  const seg = () => Array.from({ length: 4 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('');
  return `${prefix}-${seg()}-${seg()}-${seg()}`;
}
const DAY_MS = 86400000;
// 第三方账号首次登录自动建号时的体验时长。
const OAUTH_TRIAL_DAYS = 7;
// 邮箱注册并通过验证后赠送的免费体验时长。
const REGISTER_TRIAL_DAYS = 7;
function cardExpiry(row) {
  // days === 0 表示永久，不计算到期时间；未核销也返回 null
  if (!row || !row.used_at) return null;
  const days = Number(row.days);
  if (!days) return null;
  return row.used_at + days * DAY_MS;
}
// 授权语义评估：unused 未核销、used 在有效期内（含永久）→ 有效；disabled/过期 → 无效。
function assessCard(row, nowMs) {
  if (!row) return { valid: false, reason: '卡密不存在' };
  if (row.status === 'disabled') return { valid: false, reason: '卡密已停用', expiresAt: cardExpiry(row) };
  const exp = cardExpiry(row);
  // exp == null：未核销或永久卡，均不过期
  if (exp != null && exp <= nowMs) return { valid: false, reason: '卡密已过期', expiresAt: exp };
  return {
    valid: true,
    days: Number(row.days),
    expiresAt: exp,
    fresh: row.used_at == null,
  };
}
function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

const ACCOUNT_STATUS = new Set(['active', 'disabled']);
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const AUTH_TOKEN_TTL_MS = Math.max(1, Number(process.env.AUTH_TOKEN_TTL_DAYS) || 180) * 86400000;

function cardView(row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    days: row.days,
    status: row.status,
    note: row.note,
    createdAt: row.created_at,
    accountId: row.account_id == null ? null : row.account_id,
  };
}

function accountView(row) {
  if (!row) return null;
  const permanent = Number(row.permanent) === 1;
  const expiresAt = row.expires_at == null ? null : Number(row.expires_at);
  return {
    id: row.id,
    username: row.username,
    status: row.status,
    permanent,
    expiresAt,
    daysLeft: permanent ? null : expiresAt == null ? 0 : Math.max(0, Math.ceil((expiresAt - now()) / DAY_MS)),
    note: row.note,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || null,
    email: row.email || '',
    emailVerified: Number(row.email_verified) === 1,
    pending: row.status === 'pending',
    activated: accountUsable(row),
  };
}

function accountUsable(row, nowMs = now()) {
  if (!row) return false;
  if (row.status !== 'active') return false;
  if (Number(row.permanent) === 1) return true;
  return row.expires_at != null && Number(row.expires_at) > nowMs;
}

// 第三方身份来源：Google / GitHub 直连 OAuth。
function oauthProviderKey(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'google' || raw === 'github') return raw;
  return '';
}

function assertCredentials(username, password) {
  if (!USERNAME_RE.test(String(username || ''))) throw new Error('用户名需为 3-20 位字母、数字或下划线');
  const length = String(password == null ? '' : password).length;
  if (length < 6 || length > 72) throw new Error('密码需为 6-72 位');
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function normalizeEmail(value) {
  return str(value, 120).toLowerCase();
}
function assertEmail(email) {
  if (!EMAIL_RE.test(email)) throw new Error('请输入有效的邮箱地址');
}
function emailCode() {
  return String(crypto.randomInt(100000, 1000000));
}
function verificationSecrets() {
  const token = crypto.randomBytes(32).toString('hex');
  const code = emailCode();
  return { token, code, tokenHash: tokenHash(token) };
}
function codeHash(accountId, code) {
  return crypto.createHash('sha256').update(`${accountId}:${code}`).digest('hex');
}

function cardTerm(days, baseMs) {
  const n = Number(days);
  if (!n) return { permanent: 1, expiresAt: null };
  return { permanent: 0, expiresAt: baseMs + n * DAY_MS };
}
function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch { return false; }
}

// 逐条执行，避免依赖 multipleStatements；全部为幂等语句。
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS vods (
     vod_id VARCHAR(64) PRIMARY KEY,
     source VARCHAR(16) NOT NULL,
     name VARCHAR(255) NOT NULL DEFAULT '',
     name_key VARCHAR(255) NOT NULL DEFAULT '',
     type_id VARCHAR(16) NOT NULL DEFAULT '',
     year VARCHAR(16) NOT NULL DEFAULT '',
     area VARCHAR(64) NOT NULL DEFAULT '',
     payload_json TEXT NOT NULL,
     episodes_json TEXT NOT NULL,
     detail_ready SMALLINT NOT NULL DEFAULT 0,
     fetched_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_vods_name_key ON vods (name_key)',
  `CREATE TABLE IF NOT EXISTS queries (
     query_key VARCHAR(255) PRIMARY KEY,
     kind VARCHAR(32) NOT NULL,
     page INT NOT NULL DEFAULT 1,
     pagecount INT NOT NULL DEFAULT 1,
     total INT NOT NULL DEFAULT 0,
     ids_json TEXT NOT NULL,
     fetched_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS settings (
     "key" VARCHAR(64) PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS ads (
     id BIGSERIAL PRIMARY KEY,
     slot VARCHAR(16) NOT NULL DEFAULT 'carousel',
     title VARCHAR(80) NOT NULL DEFAULT '',
     image VARCHAR(800) NOT NULL DEFAULT '',
     link VARCHAR(800) NOT NULL DEFAULT '',
     sort INT NOT NULL DEFAULT 0,
     enabled SMALLINT NOT NULL DEFAULT 1,
     created_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS card_keys (
     id BIGSERIAL PRIMARY KEY,
     code VARCHAR(64) NOT NULL UNIQUE,
     days INT NOT NULL DEFAULT 30,
     status VARCHAR(16) NOT NULL DEFAULT 'unused',
     note VARCHAR(120) NOT NULL DEFAULT '',
     used_at BIGINT NULL,
     created_at BIGINT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_card_status ON card_keys (status, id)',
  `CREATE TABLE IF NOT EXISTS accounts (
     id BIGSERIAL PRIMARY KEY,
     username VARCHAR(64) NOT NULL,
     username_key VARCHAR(64) NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     status VARCHAR(16) NOT NULL DEFAULT 'active',
     permanent SMALLINT NOT NULL DEFAULT 0,
     expires_at BIGINT NULL,
     note VARCHAR(120) NOT NULL DEFAULT '',
     created_at BIGINT NOT NULL,
     last_login_at BIGINT NULL,
     email VARCHAR(120),
     email_key VARCHAR(120),
     email_verified SMALLINT NOT NULL DEFAULT 0,
     email_token VARCHAR(64),
     email_code VARCHAR(64),
     email_expires BIGINT,
     email_attempts INTEGER NOT NULL DEFAULT 0,
     email_sent_at BIGINT
   )`,
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email VARCHAR(120)',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_key VARCHAR(120)',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_verified SMALLINT NOT NULL DEFAULT 0',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_token VARCHAR(64)',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_code VARCHAR(64)',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_expires BIGINT',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_attempts INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE accounts ADD COLUMN IF NOT EXISTS email_sent_at BIGINT',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email_key) WHERE email_key IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS account_tokens (
     token VARCHAR(64) PRIMARY KEY,
     account_id BIGINT NOT NULL,
     created_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL,
     ua VARCHAR(200) NOT NULL DEFAULT '',
     ip VARCHAR(64) NOT NULL DEFAULT ''
   )`,
  'CREATE INDEX IF NOT EXISTS idx_account_tokens_account ON account_tokens (account_id)',
  `CREATE TABLE IF NOT EXISTS account_oauth (
     provider VARCHAR(16) NOT NULL,
     subject VARCHAR(128) NOT NULL,
     account_id BIGINT NOT NULL,
     email VARCHAR(120) NOT NULL DEFAULT '',
     created_at BIGINT NOT NULL,
     PRIMARY KEY (provider, subject)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_account_oauth_account ON account_oauth (account_id)',
  'ALTER TABLE card_keys ADD COLUMN IF NOT EXISTS account_id BIGINT NULL',
  'CREATE INDEX IF NOT EXISTS idx_card_account ON card_keys (account_id)',
  `CREATE TABLE IF NOT EXISTS card_devices (
     code VARCHAR(64) NOT NULL,
     device_id VARCHAR(64) NOT NULL,
     first_seen BIGINT NOT NULL,
     last_seen BIGINT NOT NULL,
     ua VARCHAR(200) NOT NULL DEFAULT '',
     ip VARCHAR(64) NOT NULL DEFAULT '',
     PRIMARY KEY (code, device_id)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_card_devices_seen ON card_devices (code, last_seen)',
  `CREATE TABLE IF NOT EXISTS admin_sessions (
     token VARCHAR(64) PRIMARY KEY,
     created_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS manual_vods (
     vod_id VARCHAR(64) PRIMARY KEY,
     updated_at BIGINT NOT NULL,
     payload TEXT NOT NULL
   )`,
  // 直播快照：单行 id=1 整包保存（频道+分组+源状态），冷启动/跨实例直接读库。
  `CREATE TABLE IF NOT EXISTS live_snapshots (
     id SMALLINT PRIMARY KEY,
     updated_at BIGINT NOT NULL,
     payload_json TEXT NOT NULL
   )`,
  // 后台自定义直播源：用户通过后台导入的 M3U 清单 URL，采集时会读取。
  `CREATE TABLE IF NOT EXISTS live_custom_sources (
     id SERIAL PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     url TEXT NOT NULL,
     always SMALLINT NOT NULL DEFAULT 0,
     enabled SMALLINT NOT NULL DEFAULT 1,
     entry_count INTEGER NOT NULL DEFAULT 0,
     payload TEXT NOT NULL DEFAULT '',
     updated_at BIGINT NOT NULL
   )`,
  // 兼容已建表的老库
  `ALTER TABLE live_custom_sources ADD COLUMN IF NOT EXISTS payload TEXT NOT NULL DEFAULT ''`,
  // 支付订单：记录用户支付请求，支付成功后自动生成卡密。
  `CREATE TABLE IF NOT EXISTS pay_orders (
     id BIGSERIAL PRIMARY KEY,
     pay_id VARCHAR(64) NOT NULL UNIQUE,
     order_id VARCHAR(64),
     type INT NOT NULL DEFAULT 1,
     price VARCHAR(32) NOT NULL DEFAULT '',
     really_price VARCHAR(32) NOT NULL DEFAULT '',
     param TEXT NOT NULL DEFAULT '',
     notify_url TEXT NOT NULL DEFAULT '',
     return_url TEXT NOT NULL DEFAULT '',
     state VARCHAR(16) NOT NULL DEFAULT 'unpaid',
     sign VARCHAR(64) NOT NULL DEFAULT '',
     card_code VARCHAR(64),
     account_id BIGINT,
     days INT NOT NULL DEFAULT 30,
     created_at BIGINT NOT NULL,
     updated_at BIGINT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_pay_state ON pay_orders (state, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_account ON pay_orders (account_id)',
  // 扫码登录会话：TV 端生成二维码，手机端扫码确认后由 TV 端换取 token。
  `CREATE TABLE IF NOT EXISTS qr_sessions (
     id VARCHAR(32) PRIMARY KEY,
     secret VARCHAR(64) NOT NULL,
     status VARCHAR(16) NOT NULL DEFAULT 'waiting',
     account_id BIGINT,
     token VARCHAR(64),
     created_at BIGINT NOT NULL,
     expires_at BIGINT NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS idx_qr_expires ON qr_sessions (expires_at)',
  // 观看记录：按账号 + 影片唯一，跨端同步续播进度。
  `CREATE TABLE IF NOT EXISTS watch_history (
     id BIGSERIAL PRIMARY KEY,
     account_id BIGINT NOT NULL,
     vod_id VARCHAR(64) NOT NULL,
     vod_name TEXT NOT NULL DEFAULT '',
     pic TEXT NOT NULL DEFAULT '',
     position BIGINT NOT NULL DEFAULT 0,
     duration BIGINT NOT NULL DEFAULT 0,
     episode VARCHAR(32) NOT NULL DEFAULT '',
     site VARCHAR(16) NOT NULL DEFAULT '',
     updated_at BIGINT NOT NULL,
     UNIQUE (account_id, vod_id)
   )`,
  'CREATE INDEX IF NOT EXISTS idx_history_account ON watch_history (account_id, updated_at DESC)',
];

function connectionUrl(env = process.env) {
  return env.DATABASE_URL
    || env.POSTGRES_URL
    || env.POSTGRES_URL_NON_POOLING
    || '';
}

export function postgresConfigured(env = process.env) {
  if (connectionUrl(env)) return true;
  return Boolean(env.PGHOST && env.PGUSER && env.PGDATABASE);
}

// Neon 等托管数据库会主动断开空闲连接；不监听该事件会导致进程崩溃。
function attachIdleErrorHandler(pool) {
  pool.on('error', (error) => {
    console.warn('[quying] postgres pool error:', error && error.message ? error.message : error);
  });
  return pool;
}

export function createPostgresPool(env = process.env) {
  const url = connectionUrl(env);
  if (url) {
    return attachIdleErrorHandler(new pg.Pool({
      connectionString: url,
      ssl: { rejectUnauthorized: false },
      max: 5,
      connectionTimeoutMillis: 8000,
    }));
  }
  const host = env.PGHOST;
  const config = {
    host,
    port: Number(env.PGPORT) || 5432,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
    max: Number(env.PG_CONNECTION_LIMIT) || 5,
    connectionTimeoutMillis: 8000,
  };
  const local = /^(localhost|127\.0\.0\.1|::1)$/i.test(String(host || ''));
  config.ssl = local || env.PGSSL === '0' ? false : { rejectUnauthorized: false };
  return attachIdleErrorHandler(new pg.Pool(config));
}

// Workers 专用：Cloudflare 禁止跨请求复用 I/O 对象，所以每个请求新建一条连接。
// 连接串优先取 Hyperdrive 绑定（env.HYPERDRIVE.connectionString），其次 Neon 直连串。
let workersSchemaReady = false;

export async function createWorkersPostgresStores(env, { initialPassword } = {}) {
  const connectionString = (env.HYPERDRIVE && env.HYPERDRIVE.connectionString) || connectionUrl(env);
  if (!connectionString) throw new Error('Cloudflare 未配置 HYPERDRIVE 或 DATABASE_URL');
  // Hyperdrive / Neon 都要求 TLS；Hyperdrive 使用 Cloudflare 自签证书，关闭链校验。
  const ssl = /sslmode=disable|sslmode=no-verify/i.test(connectionString) ? false : { rejectUnauthorized: false };
  const client = new pg.Client({ connectionString, ssl });
  await client.connect();
  const pool = {
    query: (sql, params) => client.query(sql, params),
    // PgCatalogStore 的事务方法会 pool.connect()，这里复用同一条连接。
    connect: async () => ({
      query: (sql, params) => client.query(sql, params),
      release: () => {},
    }),
    end: async () => { try { await client.end(); } catch {} },
  };
  try {
    const catalogStore = new PgCatalogStore(pool);
    const adminStore = new PgAdminStore(pool, { initialPassword });
    if (!workersSchemaReady) {
      // 线上库表已初始化过；冷启动每次重跑整套 DDL + 默认设置写入实测要 5 秒左右，
      // 并发冷启动还会超过 10 秒超时导致账号/播放接口 503。这里先查 settings 表是否存在，
      // 存在则直接视为就绪；仅首次建库或显式 PG_FORCE_INIT=1 时才执行完整初始化。
      let needsInit = String(env.PG_FORCE_INIT || '') === '1';
      if (!needsInit) {
        const check = await pool.query("SELECT to_regclass('public.settings') AS name");
        needsInit = !(check && check.rows && check.rows[0] && check.rows[0].name);
      }
      if (needsInit) {
        await catalogStore.initSchema();
        await adminStore.init();
      }
      workersSchemaReady = true;
    }
    return { catalogStore, adminStore, backend: 'postgres', close: async () => { await pool.end(); } };
  } catch (error) {
    await pool.end();
    throw error;
  }
}

// ---------------- Catalog ----------------

export class PgCatalogStore {
  constructor(pool) {
    this.pool = pool;
  }

  async _q(sql, params = []) {
    const result = await this.pool.query(sql, params);
    return result.rows;
  }

  async initSchema() {
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      // 建表语句并发执行时 IF NOT EXISTS 仍可能撞 PostgreSQL 系统表唯一键，
      // 用事务级 advisory lock 串行化（跨实例同样有效），避免冷启动并发请求 503。
      await conn.query('SELECT pg_advisory_xact_lock(20261212)');
      for (const stmt of SCHEMA) await conn.query(stmt);
      await conn.query('COMMIT');
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
  }

  async saveVod(row, ttl, time) {
    const id = text(row && row.vod_id);
    if (!id) return;
    const prevRows = await this._q('SELECT * FROM vods WHERE vod_id = $1', [id]);
    const previous = prevRows[0];
    const previousPayload = previous ? JSON.parse(previous.payload_json) : {};
    const previousEpisodes = previous ? JSON.parse(previous.episodes_json) : [];
    const incoming = cleanPayload(row);
    const payload = { ...previousPayload };
    for (const [key, value] of Object.entries(incoming)) {
      if (hasValue(value) || !hasValue(payload[key])) payload[key] = value;
    }
    const episodes = episodeGroups(row.vod_play_url);
    const storedEpisodes = episodes.length ? episodes : previousEpisodes;
    const detailReady = Boolean(
      (previous && previous.detail_ready) || storedEpisodes.length || (row.vod_content && row.vod_year),
    );
    const name = text(payload.vod_name);
    const expiresAt = detailReady && previous && previous.detail_ready && !episodes.length
      ? Math.max(previous.expires_at, time + ttl)
      : time + ttl;
    await this.pool.query(
      `INSERT INTO vods (vod_id, source, name, name_key, type_id, year, area, payload_json, episodes_json, detail_ready, fetched_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (vod_id) DO UPDATE SET
         source = EXCLUDED.source, name = EXCLUDED.name, name_key = EXCLUDED.name_key,
         type_id = EXCLUDED.type_id, year = EXCLUDED.year, area = EXCLUDED.area,
         payload_json = EXCLUDED.payload_json, episodes_json = EXCLUDED.episodes_json,
         detail_ready = EXCLUDED.detail_ready, fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at`,
      [
        id, /^(?:cz|4kcz)-/.test(id) ? 'cz' : 'bfzy', name, nameKey(name),
        text(payload.type_id), text(payload.vod_year), text(payload.vod_area),
        JSON.stringify(payload), JSON.stringify(storedEpisodes), detailReady ? 1 : 0, time, expiresAt,
      ],
    );
  }

  async saveQuery(key, value, ttl) {
    const time = now();
    const list = Array.isArray(value && value.list) ? value.list : [];
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      await this._saveVodsConn(conn, list, ttl, time);
      await conn.query(
        `INSERT INTO queries (query_key, kind, page, pagecount, total, ids_json, fetched_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (query_key) DO UPDATE SET
           kind = EXCLUDED.kind, page = EXCLUDED.page, pagecount = EXCLUDED.pagecount,
           total = EXCLUDED.total, ids_json = EXCLUDED.ids_json,
           fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at`,
        [
          key, key.split(':', 1)[0], Number(value && value.page) || 1,
          Number(value && value.pagecount) || 1, Number(value && value.total) || list.length,
          JSON.stringify(list.map((row) => text(row && row.vod_id)).filter(Boolean)), time, time + ttl,
        ],
      );
      await conn.query('COMMIT');
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
  }

  // 一次 INSERT ... 批量写入整页条目，避免每条两次往返（Neon/跨区时延敏感）。
  // payload 用 jsonb 合并，episodes 只在有新数据时覆盖，过期时间取较大值。
  async _saveVodsConn(conn, list, ttl, time) {
    const rows = [];
    for (const row of list) {
      const id = text(row && row.vod_id);
      if (!id) continue;
      const payload = cleanPayload(row);
      const name = text(payload.vod_name);
      const episodes = episodeGroups(row.vod_play_url);
      const detailReady = Boolean(episodes.length || (row.vod_content && row.vod_year));
      rows.push([
        id,
        /^(?:cz|4kcz)-/.test(id) ? 'cz' : 'bfzy',
        name, nameKey(name),
        text(payload.type_id), text(payload.vod_year), text(payload.vod_area),
        JSON.stringify(payload), JSON.stringify(episodes), detailReady ? 1 : 0,
        time, time + ttl,
      ]);
    }
    if (!rows.length) return;
    const params = [];
    const tuples = rows.map((row, index) => {
      const offset = index * row.length;
      for (const value of row) params.push(value);
      return `(${row.map((_, i) => `$${offset + i + 1}`).join(', ')})`;
    });
    await conn.query(
      `INSERT INTO vods (vod_id, source, name, name_key, type_id, year, area, payload_json, episodes_json, detail_ready, fetched_at, expires_at)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (vod_id) DO UPDATE SET
         source = EXCLUDED.source, name = EXCLUDED.name, name_key = EXCLUDED.name_key,
         type_id = EXCLUDED.type_id, year = EXCLUDED.year, area = EXCLUDED.area,
         -- EXCLUDED.payload_json 是最新采集结果，但精简列表可能只有部分字段（vod_pic=null 等）。
         -- 用 jsonb_strip_nulls 去掉新 payload 里的 null 键，避免 null 覆盖已有的完整值。
         payload_json = ((vods.payload_json::jsonb || jsonb_strip_nulls(EXCLUDED.payload_json::jsonb))::text),
         episodes_json = CASE WHEN EXCLUDED.episodes_json = '[]' THEN vods.episodes_json ELSE EXCLUDED.episodes_json END,
         detail_ready = GREATEST(vods.detail_ready, EXCLUDED.detail_ready),
         fetched_at = EXCLUDED.fetched_at,
         expires_at = GREATEST(vods.expires_at, EXCLUDED.expires_at)`,
      params,
    );
  }

  async getQuery(key) {
    const rows = await this._q('SELECT * FROM queries WHERE query_key = $1', [key]);
    const query = rows[0];
    if (!query) return null;
    const ids = JSON.parse(query.ids_json);
    const stale = query.expires_at <= Date.now();
    if (!ids.length) {
      return { stale, value: { page: query.page, pagecount: query.pagecount, total: query.total, list: [] } };
    }
    // 一次取回整页，替代逐条 SELECT（40 条会放大成 40 次往返）。
    const vrows = await this._q('SELECT * FROM vods WHERE vod_id = ANY($1::text[])', [ids]);
    const byId = new Map(vrows.map((v) => [v.vod_id, v]));
    const list = [];
    for (const id of ids) {
      const v = byId.get(id);
      if (!v) return null;
      list.push(rowToVod(v));
    }
    return {
      stale,
      value: { page: query.page, pagecount: query.pagecount, total: query.total, list },
    };
  }

  async loadLiveSnapshot() {
    const rows = await this._q('SELECT payload_json FROM live_snapshots WHERE id = 1');
    if (!rows.length) return null;
    try { return JSON.parse(rows[0].payload_json); } catch { return null; }
  }

  async saveLiveSnapshot(snapshot) {
    const updatedAt = Date.parse(snapshot && snapshot.updatedAt) || Date.now();
    await this._q(
      `INSERT INTO live_snapshots (id, updated_at, payload_json) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET updated_at = EXCLUDED.updated_at, payload_json = EXCLUDED.payload_json`,
      [updatedAt, JSON.stringify(snapshot)],
    );
  }

  async searchVods(wd, page = 1, withPlay = false) {
    const limit = 20;
    const key = nameKey(wd);
    // PostgreSQL 的 LIKE 默认转义字符即反斜杠，与 likePattern 的转义方式一致。
    const where = `name_key LIKE $1${withPlay ? " AND detail_ready = 1 AND episodes_json != '[]'" : ''}`;
    const params = [likePattern(key)];
    const countRows = await this._q(`SELECT count(*) AS n FROM vods WHERE ${where}`, params);
    const total = countRows[0].n;
    const rows = await this._q(
      `SELECT * FROM vods WHERE ${where}
       ORDER BY CASE WHEN name_key = $2 THEN 0 ELSE 1 END, fetched_at DESC, vod_id
       LIMIT $3 OFFSET $4`,
      [...params, key, limit, (page - 1) * limit],
    );
    return {
      page,
      pagecount: Math.max(1, Math.ceil(total / limit)),
      total,
      list: rows.map(rowToVod),
    };
  }

  // 频道候选池：与 SQLite 版 channelVods 同语义，供频道快照 localLoader 使用。
  // 评分/热度先正则校验再转数值，避免脏数据导致 ::float 报错。
  async channelVods(rule = {}) {
    const limit = Math.min(Math.max(Number(rule.limit) || 120, 1), 200);
    const scoreRaw = `payload_json::jsonb->>'vod_score'`;
    const hitsRaw = `payload_json::jsonb->>'vod_hits'`;
    const score = `CASE WHEN ${scoreRaw} ~ '^\\d+(\\.\\d+)?$' THEN (${scoreRaw})::float ELSE 0 END`;
    const hits = `CASE WHEN ${hitsRaw} ~ '^\\d+$' THEN (${hitsRaw})::bigint ELSE 0 END`;
    const actor = `payload_json::jsonb->>'vod_actor'`;
    const where = [];
    const params = [];
    const bind = (value) => { params.push(value); return `$${params.length}`; };
    let order = `${score} DESC, vod_id ASC`;

    if (rule.kind === 'score') {
      where.push(`${score} > 0`);
    } else if (rule.kind === 'praise') {
      where.push(`${score} >= 6`);
      order = `${hits} DESC, vod_id ASC`;
    } else if (rule.kind === 'hot') {
      where.push('TRUE');
      order = `${hits} DESC, vod_id ASC`;
    } else if (rule.kind === 'latest') {
      where.push('TRUE');
      order = `payload_json::jsonb->>'vod_time' DESC, vod_id ASC`;
    } else if (rule.kind === 'type') {
      const typeIds = (rule.typeIds || []).slice(0, 12).map(text).filter(Boolean);
      if (!typeIds.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`type_id IN (${typeIds.map((t) => bind(t)).join(',')})`);
    } else if (rule.kind === 'classic') {
      const maxYear = Number(rule.maxYear) || 2015;
      const yearRaw = `payload_json::jsonb->>'vod_year'`;
      where.push(`CASE WHEN ${yearRaw} ~ '^\\d{4}$' THEN (${yearRaw})::int ELSE 0 END <= ${bind(maxYear)}`);
      where.push(`${score} > 0`);
    } else if (rule.kind === 'series') {
      const keywords = (rule.keywords || []).slice(0, 10);
      if (!keywords.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`(${keywords.map((kw) => `name_key LIKE ${bind(likePattern(kw))}`).join(' OR ')})`);
    } else if (rule.kind === 'star' || rule.kind === 'guess') {
      const actors = (rule.actors || (rule.actor ? [rule.actor] : [])).slice(0, 6);
      const typeIds = rule.kind === 'guess' ? (rule.typeIds || []).slice(0, 8) : [];
      const or = [];
      for (const a of actors) or.push(`${actor} LIKE ${bind(likePattern(a))}`);
      if (typeIds.length) or.push(`type_id IN (${typeIds.map((t) => bind(text(t))).join(',')})`);
      if (!or.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`(${or.join(' OR ')})`);
      const exclude = (rule.exclude || []).slice(0, 30);
      if (exclude.length) where.push(`vod_id NOT IN (${exclude.map((id) => bind(text(id))).join(',')})`);
    } else if (rule.kind === 'guoman') {
      where.push(`(type_id = '40' OR (type_id IN ('4','41','42','43') AND area LIKE '%大陆%'))`);
    } else {
      return { page: 1, pagecount: 1, total: 0, list: [] };
    }

    const rows = await this._q(
      `SELECT * FROM vods WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${limit}`,
      params,
    );
    return { page: 1, pagecount: 1, total: rows.length, list: rows.map(rowToVod) };
  }

  async seedsInfo(ids) {
    const list = (Array.isArray(ids) ? ids : []).slice(0, 5).map(text).filter(Boolean);
    if (!list.length) return [];
    return this._q(
      `SELECT vod_id, type_id, payload_json::jsonb->>'vod_actor' AS actor
       FROM vods WHERE vod_id IN (${list.map((_, i) => `$${i + 1}`).join(',')})`,
      list,
    );
  }

  async flushQueries() {
    const result = await this.pool.query('DELETE FROM queries');
    return Number((result && result.rowCount) || 0);
  }

  // ---- 后台自定义直播源 ----
  async listCustomLiveSources() {
    // 不返回 payload（可能是整份 M3U 文本），后台列表只需要元信息
    const { rows } = await this.pool.query(
      'SELECT id, name, url, always, enabled, entry_count, updated_at FROM live_custom_sources ORDER BY id ASC'
    );
    return rows;
  }

  async addCustomLiveSource({ name, url, always = 0, entry_count = 0, payload = '' }) {
    const now = Date.now();
    const { rows } = await this.pool.query(
      `INSERT INTO live_custom_sources (name, url, always, enabled, entry_count, payload, updated_at)
       VALUES ($1, $2, $3, 1, $4, $5, $6)
       ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url, always = EXCLUDED.always,
         enabled = 1, entry_count = EXCLUDED.entry_count, payload = EXCLUDED.payload,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [String(name || '').trim(), String(url || '').trim(), always ? 1 : 0, entry_count, String(payload || ''), now]
    );
    return rows[0] || null;
  }

  async updateCustomLiveSource(id, patch) {
    const row = (await this.pool.query('SELECT * FROM live_custom_sources WHERE id = $1', [Number(id)])).rows[0];
    if (!row) return null;
    const merged = { ...row, ...patch, id: row.id, updated_at: Date.now() };
    const { rows } = await this.pool.query(
      `UPDATE live_custom_sources SET name=$1, url=$2, always=$3, enabled=$4, entry_count=$5, payload=$6, updated_at=$7
       WHERE id=$8 RETURNING *`,
      [merged.name, merged.url, merged.always, merged.enabled, merged.entry_count, merged.payload || '', merged.updated_at, merged.id]
    );
    return rows[0] || null;
  }

  async deleteCustomLiveSource(id) {
    const result = await this.pool.query('DELETE FROM live_custom_sources WHERE id = $1', [Number(id)]);
    return Number((result && result.rowCount) || 0);
  }

  async getEnabledCustomLiveSources() {
    const { rows } = await this.pool.query('SELECT name, url, always, payload FROM live_custom_sources WHERE enabled = 1 ORDER BY id ASC');
    return rows.map((r) => ({ name: r.name, url: r.url, always: Boolean(r.always), payload: r.payload || '' }));
  }

  async close() {
    await this.pool.end();
  }
}

// ---------------- Admin ----------------

export class PgAdminStore {
  constructor(pool, { initialPassword } = {}) {
    this.pool = pool;
    this.initialPassword = initialPassword;
  }

  async _q(sql, params = []) {
    const result = await this.pool.query(sql, params);
    return result.rows;
  }

  async init() {
    const insertSetting = 'INSERT INTO settings ("key", value) VALUES ($1, $2) ON CONFLICT ("key") DO NOTHING';
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      await this.pool.query(insertSetting, [key, value]);
    }
    const pwRows = await this._q('SELECT value FROM settings WHERE "key" = \'admin_password_hash\'');
    const password = pwRows[0];
    if (!password || !password.value) {
      await this.pool.query(
        'INSERT INTO settings ("key", value) VALUES (\'admin_password_hash\', $1) ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value',
        [hashPassword(this.initialPassword || 'admin123')],
      );
    }
    // 补发历史注册账号的 7 天免费体验：已激活但从未设置到期时间的邮箱注册账号，按注册时间起算。
    await this.pool.query(
      `UPDATE accounts SET expires_at = created_at + $1
       WHERE status='active' AND permanent=0 AND expires_at IS NULL AND email_verified=1`,
      [REGISTER_TRIAL_DAYS * DAY_MS],
    );
  }

  async getSettings() {
    const rows = await this._q('SELECT "key", value FROM settings');
    const result = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (row.key === 'admin_password_hash') continue;
      result[row.key] = row.value;
    }
    return result;
  }

  async updateSettings(patch = {}) {
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
    const entries = Object.entries(patch).filter(([key]) => allowed.has(key));
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      for (const [key, value] of entries) {
        await conn.query(
          'INSERT INTO settings ("key", value) VALUES ($1, $2) ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value',
          [key, str(value, 8000)],
        );
      }
      await conn.query('COMMIT');
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
    return this.getSettings();
  }

  async verifyPassword(password) {
    const rows = await this._q('SELECT value FROM settings WHERE "key" = \'admin_password_hash\'');
    const row = rows[0];
    return !!(row && verifyPassword(password, row.value));
  }

  async setPassword(password) {
    await this.pool.query(
      'INSERT INTO settings ("key", value) VALUES (\'admin_password_hash\', $1) ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value',
      [hashPassword(password)],
    );
  }

  // ---- 手动影片 ----
  async listManualVods() {
    const rows = await this._q('SELECT payload FROM manual_vods ORDER BY updated_at DESC');
    return rows
      .map((row) => { try { return JSON.parse(row.payload); } catch { return null; } })
      .filter(Boolean);
  }

  async saveManualVod(vod = {}) {
    const id = str(vod.vod_id, 64);
    if (!id) throw new Error('缺少影片 ID');
    await this.pool.query(
      'INSERT INTO manual_vods (vod_id, updated_at, payload) VALUES ($1, $2, $3) ON CONFLICT (vod_id) DO UPDATE SET updated_at = EXCLUDED.updated_at, payload = EXCLUDED.payload',
      [id, now(), JSON.stringify(vod)],
    );
    return vod;
  }

  async deleteManualVod(id) {
    await this.pool.query('DELETE FROM manual_vods WHERE vod_id = $1', [String(id || '')]);
    return true;
  }

  async createSession(ttlMs = 7 * 24 * 3600 * 1000) {
    const token = crypto.randomBytes(24).toString('hex');
    const created = now();
    await this.pool.query('INSERT INTO admin_sessions (token, created_at, expires_at) VALUES ($1, $2, $3)', [tokenHash(token), created, created + ttlMs]);
    await this.pool.query('DELETE FROM admin_sessions WHERE expires_at < $1', [created]);
    return token;
  }

  async validateSession(token) {
    if (!token) return false;
    const rows = await this._q('SELECT expires_at FROM admin_sessions WHERE token = $1', [tokenHash(token)]);
    const row = rows[0];
    return !!(row && row.expires_at > now());
  }

  async destroySession(token) {
    if (!token) return;
    await this.pool.query('DELETE FROM admin_sessions WHERE token = $1', [tokenHash(token)]);
  }

  normalizeAd(input = {}) {
    const slot = AD_SLOTS.has(input.slot) ? input.slot : 'carousel';
    const image = str(input.image, 800);
    const link = str(input.link, 800);
    if (image && !isHttpUrl(image)) throw new Error('图片地址必须是 http/https');
    if (link && !isHttpUrl(link) && !link.startsWith('/')) throw new Error('跳转链接必须是 http/https 或站内路径');
    return {
      slot,
      title: str(input.title, 80),
      image,
      link,
      sort: Number.isFinite(Number(input.sort)) ? Math.trunc(Number(input.sort)) : 0,
      enabled: input.enabled === false || input.enabled === 0 || input.enabled === '0' ? 0 : 1,
    };
  }

  async listAds(slot) {
    const where = slot && AD_SLOTS.has(slot) ? 'WHERE slot = $1' : '';
    const rows = await this._q(`SELECT * FROM ads ${where} ORDER BY sort ASC, id ASC`, where ? [slot] : []);
    return rows.map((row) => ({
      id: row.id, slot: row.slot, title: row.title, image: row.image, link: row.link,
      sort: row.sort, enabled: !!row.enabled, createdAt: row.created_at,
    }));
  }

  async publicAds(slot) {
    const settings = await this.getSettings();
    if (!settings.ads_enabled || settings.ads_enabled === '0') return [];
    const rows = await this._q('SELECT * FROM ads WHERE slot = $1 AND enabled = 1 ORDER BY sort ASC, id ASC', [slot]);
    const list = rows.map((row) => ({ id: row.id, title: row.title, image: row.image, link: row.link }));
    return slot === 'carousel' ? list.slice(0, CAROUSEL_MAX) : list;
  }

  async createAd(input) {
    const ad = this.normalizeAd(input);
    if (ad.slot === 'carousel') {
      const rows = await this._q("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1");
      if (rows[0].n >= CAROUSEL_MAX) throw new Error(`轮播广告最多 ${CAROUSEL_MAX} 条，请先停用或删除旧广告`);
    }
    if (ad.slot === 'nav') {
      const rows = await this._q("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1");
      if (rows[0].n >= NAV_MAX) throw new Error(`导航广告最多 ${NAV_MAX} 条，请先停用或删除旧广告`);
    }
    const result = await this.pool.query(
      'INSERT INTO ads (slot, title, image, link, sort, enabled, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, now()],
    );
    return { id: result.rows[0].id, ...ad, enabled: !!ad.enabled };
  }

  async updateAd(id, input) {
    const cur = await this._q('SELECT * FROM ads WHERE id = $1', [Number(id)]);
    const current = cur[0];
    if (!current) throw new Error('广告不存在');
    const merged = {
      slot: input.slot === undefined ? current.slot : input.slot,
      title: input.title === undefined ? current.title : input.title,
      image: input.image === undefined ? current.image : input.image,
      link: input.link === undefined ? current.link : input.link,
      sort: input.sort === undefined ? current.sort : input.sort,
      enabled: input.enabled === undefined ? !!current.enabled : input.enabled,
    };
    const ad = this.normalizeAd(merged);
    await this.pool.query('UPDATE ads SET slot = $1, title = $2, image = $3, link = $4, sort = $5, enabled = $6 WHERE id = $7', [ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, Number(id)]);
    return { id: Number(id), ...ad, enabled: !!ad.enabled };
  }

  async deleteAd(id) {
    const result = await this.pool.query('DELETE FROM ads WHERE id = $1', [Number(id)]);
    return result.rowCount > 0;
  }

  async generateCards({ count, days, prefix, note } = {}) {
    const total = Math.max(1, Math.min(500, Math.trunc(Number(count) || 1)));
    const rawDays = Math.trunc(Number(days));
    const validDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(3650, rawDays)) : 30;
    const safePrefix = str(prefix, 8).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'QY';
    const codes = [];
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      let guard = 0;
      while (codes.length < total && guard < total * 20) {
        guard += 1;
        const code = randomCode(safePrefix);
        // PostgreSQL 事务内唯一键冲突会中止整个事务，这里改用 ON CONFLICT 跳过重复。
        const inserted = await conn.query(
          'INSERT INTO card_keys (code, days, status, note, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (code) DO NOTHING RETURNING code',
          [code, validDays, 'unused', str(note, 120), now()],
        );
        // 极小概率重复，未插入则重新生成
        if (inserted.rowCount > 0) codes.push(code);
      }
      await conn.query('COMMIT');
    } catch (error) {
      await conn.query('ROLLBACK');
      throw error;
    } finally {
      conn.release();
    }
    return codes;
  }

  async listCards({ status, q, page = 1, pageSize = 20 } = {}) {
    const where = [];
    const params = [];
    if (CARD_STATUS.has(status)) { where.push(`status = $${params.length + 1}`); params.push(status); }
    const keyword = str(q, 40);
    if (keyword) { where.push(`code LIKE $${params.length + 1}`); params.push(`%${keyword.toUpperCase()}%`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || 20)));
    const current = Math.max(1, Math.trunc(Number(page) || 1));
    const countRows = await this._q(`SELECT count(*) AS n FROM card_keys ${clause}`, params);
    const total = countRows[0].n;
    const rows = await this._q(
      `SELECT * FROM card_keys ${clause} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, size, (current - 1) * size],
    );
    return {
      total, page: current, pagecount: Math.max(1, Math.ceil(total / size)),
      list: rows.map((row) => {
        const exp = cardExpiry(row);
        return {
          id: row.id, code: row.code, days: row.days, status: row.status, note: row.note,
          usedAt: row.used_at, createdAt: row.created_at,
          expiresAt: exp,
          expired: row.status === 'used' && exp != null && exp <= now(),
        };
      }),
    };
  }

  async exportCards() {
    const rows = await this._q('SELECT * FROM card_keys ORDER BY id DESC');
    return rows.map((row) => {
      const exp = cardExpiry(row);
      return {
        code: row.code, days: row.days, status: row.status, note: row.note,
        usedAt: row.used_at, createdAt: row.created_at,
        expiresAt: exp,
        expired: row.status === 'used' && exp != null && exp <= now(),
      };
    });
  }

  async setCardStatus(id, status) {
    if (!CARD_STATUS.has(status)) throw new Error('非法状态');
    const result = await this.pool.query('UPDATE card_keys SET status = $1 WHERE id = $2', [status, Number(id)]);
    return result.rowCount > 0;
  }

  async deleteCard(id) {
    const rows = await this._q('SELECT code FROM card_keys WHERE id = $1', [Number(id)]);
    if (rows[0]) await this.pool.query('DELETE FROM card_devices WHERE code = $1', [rows[0].code]);
    const result = await this.pool.query('DELETE FROM card_keys WHERE id = $1', [Number(id)]);
    return result.rowCount > 0;
  }

  // 查询卡密当前是否有效（不核销）。授权语义：未核销或已核销且在有效期内均有效。
  async verifyCard(code) {
    const rows = await this._q('SELECT * FROM card_keys WHERE code = $1', [str(code, 40).toUpperCase()]);
    return assessCard(rows[0], now());
  }

  // 旧版 ?code= 过渡鉴权：卡密存在、未停用、且（未核销或未绑定账号）视为有效。
  async _legacyCardValid(code) {
    const key = str(code, 64).toUpperCase();
    if (!key) return false;
    const rows = await this._q('SELECT * FROM card_keys WHERE code = $1', [key]);
    const row = rows[0];
    if (!row || row.status === 'disabled') return false;
    if (row.status === 'used' && row.account_id != null) return false;
    const exp = cardExpiry(row);
    return exp == null || exp > now();
  }

  // ---- 账号 ----
  async registerAccount({ username, password, code, email, requireEmail = false, verifyTtlMs = 30 * 60000, ua, ip } = {}) {
    const name = str(username, 64);
    assertCredentials(name, password);
    const key = name.toLowerCase();
    const emailValue = normalizeEmail(email);
    if (requireEmail) assertEmail(emailValue);
    const keyCode = str(code, 64).toUpperCase();
    const exists = await this._q('SELECT 1 AS x FROM accounts WHERE username_key = $1', [key]);
    if (exists[0]) throw new Error('用户名已存在');
    if (requireEmail) {
      const emailRows = await this._q('SELECT status FROM accounts WHERE email_key = $1', [emailValue]);
      if (emailRows[0]) {
        throw new Error(emailRows[0].status === 'pending' ? '该邮箱已注册，请查收验证邮件或重新发送' : '该邮箱已被使用');
      }
    }
    const nowMs = now();
    const secrets = requireEmail ? verificationSecrets() : null;
    const status = requireEmail ? 'pending' : 'active';
    const expiresAt = secrets ? nowMs + verifyTtlMs : null;
    const client = await this.pool.connect();
    let accountId = 0;
    try {
      await client.query('BEGIN');
      let card = null;
      if (keyCode) {
        const cards = await client.query('SELECT * FROM card_keys WHERE code = $1 FOR UPDATE', [keyCode]);
        card = cards.rows[0];
        if (!card) throw new Error('激活码不存在');
        if (card.status === 'disabled') throw new Error('激活码已停用');
        if (card.status === 'used' && card.account_id != null) throw new Error('激活码已被使用');
      }
      const inserted = await client.query(
        `INSERT INTO accounts (username, username_key, password_hash, status, permanent, expires_at, note, created_at,
           email, email_key, email_verified, email_token, email_code, email_expires, email_attempts, email_sent_at)
         VALUES ($1, $2, $3, $4, 0, $5, '', $6, $7, $8, $9, $10, NULL, $11, 0, $12) RETURNING id`,
        [name, key, hashPassword(password), status, nowMs + REGISTER_TRIAL_DAYS * DAY_MS, nowMs,
          emailValue || null, emailValue || null, requireEmail ? 0 : 1,
          secrets ? secrets.tokenHash : null, expiresAt, requireEmail ? nowMs : null],
      );
      accountId = Number(inserted.rows[0].id);
      if (secrets) {
        await client.query('UPDATE accounts SET email_code=$1 WHERE id=$2', [codeHash(accountId, secrets.code), accountId]);
      }
      if (card) {
        const consumed = await client.query(
          `UPDATE card_keys SET status='used', used_at=$1, account_id=$2
           WHERE code=$3 AND (status='unused' OR (status='used' AND account_id IS NULL))`,
          [nowMs, accountId, keyCode],
        );
        if (!consumed.rowCount) throw new Error('激活码已被使用');
        const term = cardTerm(card.days, nowMs);
        await client.query('UPDATE accounts SET permanent=$1, expires_at=$2 WHERE id=$3', [term.permanent, term.expiresAt, accountId]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      const message = String((error && error.message) || '');
      if (/email_key|idx_accounts_email/i.test(message)) throw new Error('该邮箱已被使用');
      if (/duplicate key|unique/i.test(message)) throw new Error('用户名已存在');
      throw error;
    } finally {
      client.release();
    }
    return {
      account: await this.getAccount(accountId),
      token: requireEmail ? null : await this._issueToken(accountId, { ua, ip }),
      verify: secrets ? { token: secrets.token, code: secrets.code, expiresAt } : null,
    };
  }

  async loginAccount(username, password, { ua, ip } = {}) {
    const key = str(username, 64).toLowerCase();
    if (!key) throw new Error('请输入用户名');
    const rows = await this._q('SELECT * FROM accounts WHERE username_key = $1', [key]);
    const row = rows[0];
    if (!row || !verifyPassword(password, row.password_hash)) throw new Error('用户名或密码错误');
    if (row.status === 'disabled') throw new Error('账号已停用');
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      const error = new Error('邮箱未验证，请查收验证邮件或重新发送');
      error.code = 'EMAIL_UNVERIFIED';
      error.email = row.email || '';
      throw error;
    }
    // 未激活或已过期也允许登录：登录后仅能进入个人中心填写激活码，片库等授权接口仍由 accountFromToken 拦截。
    await this.pool.query('UPDATE accounts SET last_login_at=$1 WHERE id=$2', [now(), row.id]);
    const token = await this._issueToken(row.id, { ua, ip });
    return { account: await this.getAccount(row.id), token };
  }

  // 第三方身份首次登录且未绑定账号时自动建号：无邮箱用「渠道_uid 片段」当用户名。
  async _provisionOAuthAccount({ provider, subject, email }) {
    const emailValue = email || '';
    const channel = provider;
    const uidPart = String(subject).replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 8);
    const rawBase = emailValue ? emailValue.split('@')[0] : `${channel}_${uidPart}`;
    let base = rawBase.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    if (base.length < 3) base = `${channel}_user`.slice(0, 16);
    let username = base;
    let suffix = 0;
    for (;;) {
      const exists = (await this._q('SELECT 1 AS x FROM accounts WHERE username_key = $1', [username.toLowerCase()]))[0];
      if (!exists) break;
      username = `${base}${suffix += 1}`;
    }
    const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
    const inserted = await this.pool.query(
      `INSERT INTO accounts (username, username_key, password_hash, status, permanent, expires_at, note, created_at, email, email_key, email_verified)
       VALUES ($1, $2, $3, 'active', 0, $4, '', $5, $6, $7, $8) RETURNING id`,
      [username, username.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, now(),
        emailValue || null, emailValue || null, emailValue ? 1 : 0],
    );
    return (await this._q('SELECT * FROM accounts WHERE id = $1', [inserted.rows[0].id]))[0];
  }

  // 第三方登录：已绑定身份直接登录；未绑定时按邮箱匹配，autoProvision 允许自动建号。
  async loginOAuthAccount({ provider, subject, email, emailVerified = false, ua, ip, autoProvision = false } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    const emailValue = emailVerified ? normalizeEmail(email) : '';
    let row = (await this._q(
      'SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id WHERE o.provider = $1 AND o.subject = $2',
      [prov, sub],
    ))[0];
    if (!row) {
      if (!emailValue && !autoProvision) {
        const error = new Error('第三方账号未提供已验证邮箱');
        error.code = 'OAUTH_NO_EMAIL';
        throw error;
      }
      if (emailValue) row = (await this._q('SELECT * FROM accounts WHERE email_key = $1', [emailValue]))[0];
      let created = null;
      if (!row) {
        created = await this._provisionOAuthAccount({ provider: prov, subject: sub, email: emailValue });
        row = created;
      }
      const bound = await this.pool.query(
        `INSERT INTO account_oauth (provider, subject, account_id, email, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider, subject) DO NOTHING RETURNING account_id`,
        [prov, sub, Number(row.id), emailValue, now()],
      );
      if (!bound.rowCount) {
        // 并发首次登录：另一请求已抢到该身份，回读并复用它的账号，避免重复建号。
        if (created) await this.pool.query('DELETE FROM accounts WHERE id = $1', [Number(created.id)]);
        row = (await this._q(
          'SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id WHERE o.provider = $1 AND o.subject = $2',
          [prov, sub],
        ))[0];
        if (!row) throw new Error('第三方账号绑定失败，请稍后重试');
      }
    }
    if (row.status === 'disabled') {
      const error = new Error('账号已停用');
      error.code = 'OAUTH_DISABLED';
      throw error;
    }
    // 第三方已证明邮箱归属：同邮箱的 pending 账号直接完成邮箱验证。
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      await this.pool.query(
        `UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
           email_code=NULL, email_expires=NULL, email_attempts=0 WHERE id=$1`,
        [Number(row.id)],
      );
      row = (await this._q('SELECT * FROM accounts WHERE id = $1', [Number(row.id)]))[0];
    }
    if (!accountUsable(row)) {
      const error = new Error('账号未激活或已过期，请使用激活码续期');
      error.code = 'OAUTH_NOT_ACTIVATED';
      throw error;
    }
    await this.pool.query('UPDATE accounts SET last_login_at=$1 WHERE id=$2', [now(), row.id]);
    return { account: await this.getAccount(row.id), token: await this._issueToken(row.id, { ua, ip }) };
  }

  // 统一账号 AICLAW ID（sso.aiclaw007.cn）登录：按 SSO uid 绑定本站账号，首次登录自动建号。
  // 用户名优先用统一账号用户名（重名加 _sso 后缀），试用期与第三方登录一致；老的本站同名账号不会被接管。
  async loginSsoAccount({ subject, username, ua, ip } = {}) {
    const sub = str(subject, 128);
    if (!sub) throw new Error('统一账号信息不完整');
    let rows = await this._q(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = 'sso' AND o.subject = $1`,
      [sub],
    );
    let row = rows[0];
    if (!row) {
      const cleaned = str(username, 32).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 14);
      const seed = cleaned.length >= 3 ? cleaned : 'sso_user';
      let candidate = seed;
      let suffix = 0;
      for (;;) {
        const exists = (await this._q('SELECT 1 AS x FROM accounts WHERE username_key = $1', [candidate.toLowerCase()]))[0];
        if (!exists) break;
        suffix += 1;
        candidate = `${seed.slice(0, 12)}_sso${suffix}`;
      }
      const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
      const inserted = await this.pool.query(
        `INSERT INTO accounts (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
         VALUES ($1, $2, $3, 'active', 0, $4, 'sso', $5) RETURNING id`,
        [candidate, candidate.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, now()],
      );
      const accountId = Number(inserted.rows[0].id);
      const bound = await this.pool.query(
        `INSERT INTO account_oauth (provider, subject, account_id, email, created_at)
         VALUES ('sso', $1, $2, '', $3)
         ON CONFLICT (provider, subject) DO NOTHING RETURNING account_id`,
        [sub, accountId, now()],
      );
      if (!bound.rowCount) {
        // 并发首次登录：另一请求已抢到该身份，回读并复用它的账号，避免重复建号。
        await this.pool.query('DELETE FROM accounts WHERE id = $1', [accountId]);
        rows = await this._q(
          `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
           WHERE o.provider = 'sso' AND o.subject = $1`,
          [sub],
        );
        row = rows[0];
        if (!row) throw new Error('统一账号绑定失败，请稍后重试');
      } else {
        row = (await this._q('SELECT * FROM accounts WHERE id = $1', [accountId]))[0];
      }
    }
    if (row.status === 'disabled') {
      const error = new Error('账号已停用');
      error.code = 'SSO_DISABLED';
      throw error;
    }
    if (!accountUsable(row)) {
      const error = new Error('账号未激活或已过期，请使用激活码续期');
      error.code = 'SSO_NOT_ACTIVATED';
      throw error;
    }
    await this.pool.query('UPDATE accounts SET last_login_at=$1 WHERE id=$2', [now(), row.id]);
    return { account: await this.getAccount(row.id), token: await this._issueToken(row.id, { ua, ip }) };
  }

  // 第三方身份绑定：记录第三方身份与本站账号的对应关系，登录时按绑定直接登录，账号面板可解绑。
  async findOAuthAccount(provider, subject) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) return null;
    const rows = await this._q(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = $1 AND o.subject = $2`,
      [prov, sub],
    );
    return rows[0] || null;
  }

  async bindOAuthAccount({ provider, subject, email = '', accountId } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    const account = Number(accountId);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    if (!Number.isFinite(account) || account <= 0) throw new Error('请先登录本站账号');
    const owner = (await this._q('SELECT * FROM accounts WHERE id = $1', [account]))[0];
    if (!owner) throw new Error('账号不存在');
    const existing = (await this._q(
      'SELECT * FROM account_oauth WHERE provider = $1 AND subject = $2',
      [prov, sub],
    ))[0];
    if (existing) {
      if (Number(existing.account_id) === account) return { provider: prov, subject: sub, accountId: account };
      const error = new Error('该第三方账号已绑定到其他本站账号');
      error.code = 'OAUTH_ALREADY_BOUND';
      throw error;
    }
    await this.pool.query(
      `INSERT INTO account_oauth (provider, subject, account_id, email, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [prov, sub, account, str(email, 120), now()],
    );
    return { provider: prov, subject: sub, accountId: account };
  }

  async listOAuthBindings(accountId) {
    const id = Number(accountId);
    if (!Number.isFinite(id) || id <= 0) return [];
    const rows = await this._q(
      `SELECT provider, subject, email, created_at FROM account_oauth
       WHERE account_id = $1 ORDER BY created_at DESC`,
      [id],
    );
    return rows.map((row) => ({
      provider: String(row.provider || ''),
      subject: String(row.subject || ''),
      email: String(row.email || ''),
      createdAt: Number(row.created_at) || 0,
    }));
  }

  async unbindOAuthAccount({ provider, subject, accountId } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    const account = Number(accountId);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    const info = await this.pool.query(
      'DELETE FROM account_oauth WHERE provider = $1 AND subject = $2 AND account_id = $3',
      [prov, sub, account],
    );
    if (!info.rowCount) throw new Error('未找到该绑定记录');
    return { provider: prov, subject: sub };
  }

  async resendEmailVerification(accountId, verifyTtlMs = 30 * 60000) {
    const id = Number(accountId);
    const rows = await this._q('SELECT * FROM accounts WHERE id = $1', [id]);
    const row = rows[0];
    if (!row) throw new Error('账号不存在');
    if (row.status !== 'pending') throw new Error('账号已激活，无需验证');
    const secrets = verificationSecrets();
    const nowMs = now();
    await this.pool.query(
      `UPDATE accounts SET email_token=$1, email_code=$2, email_expires=$3,
         email_attempts=0, email_sent_at=$4 WHERE id=$5`,
      [secrets.tokenHash, codeHash(id, secrets.code), nowMs + verifyTtlMs, nowMs, id],
    );
    return { account: await this.getAccount(id), token: secrets.token, code: secrets.code, email: row.email || '' };
  }

  async findPendingByEmail(email) {
    const key = normalizeEmail(email);
    if (!key) return null;
    const rows = await this._q("SELECT * FROM accounts WHERE email_key = $1 AND status = 'pending'", [key]);
    return rows[0] || null;
  }

  async _activateEmail(row) {
    // 邮箱验证通过即赠送 7 天免费体验；若注册时已用激活码/卡密开通，则保留原到期时间。
    await this.pool.query(
      `UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
         email_code=NULL, email_expires=NULL, email_attempts=0,
         expires_at = CASE WHEN permanent=0 AND expires_at IS NULL THEN $2 ELSE expires_at END
       WHERE id=$1`,
      [Number(row.id), now() + REGISTER_TRIAL_DAYS * DAY_MS],
    );
    return await this.getAccount(row.id);
  }

  async verifyEmailByToken(token, { ua, ip } = {}) {
    if (!token) throw new Error('验证链接无效或已过期');
    const rows = await this._q("SELECT * FROM accounts WHERE email_token = $1 AND status = 'pending'", [tokenHash(String(token))]);
    const row = rows[0];
    if (!row || !row.email_expires || Number(row.email_expires) <= now()) {
      throw new Error('验证链接无效或已过期，请重新发送验证邮件');
    }
    const account = await this._activateEmail(row);
    return { account, token: await this._issueToken(row.id, { ua, ip }) };
  }

  async verifyEmailByCode(email, code, { ua, ip } = {}) {
    const key = normalizeEmail(email);
    const value = str(code, 12).replace(/\s+/g, '');
    if (!key || !/^\d{6}$/.test(value)) throw new Error('请输入 6 位邮箱验证码');
    const rows = await this._q("SELECT * FROM accounts WHERE email_key = $1 AND status = 'pending'", [key]);
    const row = rows[0];
    if (!row) throw new Error('验证码无效或账号已激活');
    if (Number(row.email_attempts) >= 8) throw new Error('尝试次数过多，请重新发送验证邮件');
    if (!row.email_expires || Number(row.email_expires) <= now()) throw new Error('验证码已过期，请重新发送验证邮件');
    if (codeHash(Number(row.id), value) !== row.email_code) {
      await this.pool.query('UPDATE accounts SET email_attempts = email_attempts + 1 WHERE id=$1', [Number(row.id)]);
      throw new Error('验证码不正确');
    }
    const account = await this._activateEmail(row);
    return { account, token: await this._issueToken(row.id, { ua, ip }) };
  }

  async renewAccount(accountId, code) {
    const id = Number(accountId);
    const keyCode = str(code, 64).toUpperCase();
    if (!keyCode) throw new Error('请输入激活码');
    const nowMs = now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const accounts = await client.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [id]);
      const account = accounts.rows[0];
      if (!account) throw new Error('账号不存在');
      if (account.status !== 'active') throw new Error('账号已停用');
      const cards = await client.query('SELECT * FROM card_keys WHERE code = $1 FOR UPDATE', [keyCode]);
      const card = cards.rows[0];
      if (!card) throw new Error('激活码不存在');
      if (card.status === 'disabled') throw new Error('激活码已停用');
      if (card.status === 'used' && card.account_id != null) throw new Error('激活码已被使用');
      const consumed = await client.query(
        `UPDATE card_keys SET status='used', used_at=$1, account_id=$2
         WHERE code=$3 AND (status='unused' OR (status='used' AND account_id IS NULL))`,
        [nowMs, id, keyCode],
      );
      if (!consumed.rowCount) throw new Error('激活码已被使用');
      if (!Number(card.days)) {
        await client.query('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=$1', [id]);
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(nowMs, Number(account.expires_at) || 0);
        await client.query('UPDATE accounts SET expires_at=$1 WHERE id=$2', [base + Number(card.days) * DAY_MS, id]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return this.getAccount(id);
  }

  async _issueToken(accountId, { ua, ip } = {}) {
    const token = crypto.randomBytes(32).toString('hex');
    const created = now();
    await this.pool.query(
      'INSERT INTO account_tokens (token, account_id, created_at, expires_at, ua, ip) VALUES ($1, $2, $3, $4, $5, $6)',
      [tokenHash(token), Number(accountId), created, created + AUTH_TOKEN_TTL_MS, str(ua, 200), str(ip, 64)],
    );
    await this.pool.query('DELETE FROM account_tokens WHERE expires_at < $1', [created]);
    return token;
  }

  async accountFromToken(token) {
    if (!token) return null;
    const rows = await this._q(
      `SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
       WHERE t.token = $1 AND t.expires_at > $2`,
      [tokenHash(token), now()],
    );
    return accountUsable(rows[0]) ? accountView(rows[0]) : null;
  }

  // 个人中心会话：只要求 token 有效且账号为 active，未激活/已过期账号也可读取自身信息与填写激活码。
  async sessionAccountFromToken(token) {
    if (!token) return null;
    const rows = await this._q(
      `SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
       WHERE t.token = $1 AND t.expires_at > $2`,
      [tokenHash(token), now()],
    );
    return rows[0] && rows[0].status === 'active' ? accountView(rows[0]) : null;
  }

  // token 是否仍然存在（有效期内）：用于区分「未登录」与「账号未授权」。
  async tokenStatus(token) {
    if (!token) return 'none';
    const rows = await this._q(
      `UPDATE account_tokens SET token = token WHERE token = $1 AND expires_at > $2 RETURNING token`,
      [tokenHash(token), now()],
    );
    return rows.length ? 'known' : 'none';
  }

  async destroyAuthToken(token) {
    if (!token) return false;
    const result = await this.pool.query('DELETE FROM account_tokens WHERE token = $1', [tokenHash(token)]);
    return result.rowCount > 0;
  }

  // ---------------- Pay orders ----------------

  async createPayOrder({ payId, orderId, type, price, param, notifyUrl, returnUrl, accountId, days }) {
    const nowMs = now();
    const result = await this.pool.query(
      `INSERT INTO pay_orders (pay_id, order_id, type, price, really_price, param, notify_url, return_url, state, sign, card_code, account_id, days, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '', $5, $6, $7, 'unpaid', '', NULL, $8, $9, $10, $10)
       RETURNING id`,
      [str(payId, 64), orderId ? str(orderId, 64) : null, Number(type) || 1, str(price, 32), str(param, 2000), str(notifyUrl, 500), str(returnUrl, 500), accountId ? Number(accountId) : null, normDays(days), nowMs],
    );
    return result.rows[0];
  }

  async getPayOrderByPayId(payId) {
    const rows = await this._q('SELECT * FROM pay_orders WHERE pay_id = $1', [str(payId, 64)]);
    return rows[0] || null;
  }

  async getPayOrderByOrderId(orderId) {
    const rows = await this._q('SELECT * FROM pay_orders WHERE order_id = $1', [str(orderId, 64)]);
    return rows[0] || null;
  }

  // 查账号最近一笔订单：支付系统回跳时可能不携带订单号，用它兜底定位。
  async getLatestPayOrder(accountId) {
    if (!accountId) return null;
    const rows = await this._q('SELECT * FROM pay_orders WHERE account_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1', [Number(accountId)]);
    return rows[0] || null;
  }

  async markPayOrderPaid(payId, reallyPrice, orderId, cardCode, accountId, days) {
    const nowMs = now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rows = await client.query('SELECT * FROM pay_orders WHERE pay_id = $1 FOR UPDATE', [str(payId, 64)]);
      const row = rows[0];
      if (!row) throw new Error('支付订单不存在');
      if (row.state === 'paid') return row; // 幂等：已支付则不重复处理
      await client.query(
        `UPDATE pay_orders SET state='paid', really_price=$2, order_id=COALESCE($3, order_id), card_code=$4, account_id=COALESCE($5, account_id), days=$6, updated_at=$7 WHERE pay_id=$1`,
        [str(payId, 64), str(reallyPrice, 32), str(orderId, 64), str(cardCode, 64), accountId ? Number(accountId) : null, normDays(days), nowMs],
      );
      await client.query('COMMIT');
      return row;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async createCard(code, days, accountId, note) {
    const nowMs = now();
    try {
      await this.pool.query(
        'INSERT INTO card_keys (code, days, status, note, account_id, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (code) DO NOTHING',
        [str(code, 40).toUpperCase(), normDays(days), 'unused', str(note, 200), accountId ? Number(accountId) : null, nowMs],
      );
      return true;
    } catch {
      return false;
    }
  }

  async getAccount(id) {
    const rows = await this._q('SELECT * FROM accounts WHERE id = $1', [Number(id)]);
    return accountView(rows[0]);
  }

  async listAccounts({ q, page = 1, pageSize = 20 } = {}) {
    const where = [];
    const params = [];
    const keyword = str(q, 40);
    if (keyword) {
      params.push(`%${keyword.toLowerCase()}%`);
      params.push(`%${keyword}%`);
      params.push(`%${keyword.toLowerCase()}%`);
      where.push('(username_key LIKE $1 OR note LIKE $2 OR email_key LIKE $3)');
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || 20)));
    const current = Math.max(1, Math.trunc(Number(page) || 1));
    const countRows = await this._q(`SELECT count(*) AS n FROM accounts ${clause}`, params);
    const total = Number(countRows[0].n);
    const rows = await this._q(
      `SELECT * FROM accounts ${clause} ORDER BY id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, size, (current - 1) * size],
    );
    // 批量带出每个账号绑定的授权码（后台账号页内嵌管理用）
    const accountIds = rows.map((row) => row.id);
    const cardsByAccount = new Map();
    if (accountIds.length) {
      const cardRows = await this._q(
        'SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id = ANY($1::bigint[]) ORDER BY id DESC',
        [accountIds],
      );
      for (const card of cardRows) {
        const list = cardsByAccount.get(card.account_id) || [];
        list.push(cardView(card));
        cardsByAccount.set(card.account_id, list);
      }
    }
    return {
      total,
      page: current,
      pagecount: Math.max(1, Math.ceil(total / size)),
      list: rows.map((row) => ({ ...accountView(row), cards: cardsByAccount.get(row.id) || [] })),
    };
  }

  // ---------------- 扫码登录会话 ----------------

  async createQrSession({ id, secret, ttlMs } = {}) {
    const created = now();
    const expiresAt = created + Math.min(600000, Math.max(60000, Number(ttlMs) || 180000));
    await this.pool.query(
      `INSERT INTO qr_sessions (id, secret, status, account_id, created_at, expires_at)
       VALUES ($1, $2, 'waiting', NULL, $3, $4)`,
      [str(id, 32), str(secret, 64), created, expiresAt],
    );
    await this.pool.query('DELETE FROM qr_sessions WHERE expires_at < $1', [created]);
    return { id, secret, status: 'waiting', expiresAt };
  }

  async getQrSession(id) {
    // 走 UPDATE ... RETURNING：Hyperdrive 的查询缓存只缓存 SELECT，
    // 扫码状态刚被手机端写入，用 SELECT 读会命中 60 秒前的旧快照（一直 waiting）。
    const rows = await this._q(
      `UPDATE qr_sessions SET status = status WHERE id = $1
       RETURNING id, secret, status, account_id AS "accountId", created_at AS "createdAt", expires_at AS "expiresAt"`,
      [str(id, 32)],
    );
    const row = rows[0];
    if (!row) return null;
    if (Number(row.expiresAt) < now()) return { ...row, status: 'expired' };
    return row;
  }

  async markQrScanned(id, accountId) {
    const result = await this.pool.query(
      `UPDATE qr_sessions SET status = 'scanned', account_id = $2
       WHERE id = $1 AND status = 'waiting' AND expires_at > $3`,
      [str(id, 32), Math.trunc(Number(accountId)), now()],
    );
    return result.rowCount > 0;
  }

  async confirmQrSession(id, accountId, token) {
    const result = await this.pool.query(
      `UPDATE qr_sessions SET status = 'confirmed', account_id = $2, token = $3
       WHERE id = $1 AND account_id = $2 AND status IN ('waiting', 'scanned') AND expires_at > $4`,
      [str(id, 32), Math.trunc(Number(accountId)), str(token, 64), now()],
    );
    return result.rowCount > 0;
  }

  // 一次性领取二维码登录 token：取走即删，避免被重复换用。
  async consumeQrToken(id) {
    // 同样避开查询缓存：用 DELETE ... RETURNING 原子地取走 token。
    const rows = await this._q(
      `DELETE FROM qr_sessions WHERE id = $1 AND status = 'confirmed' AND token IS NOT NULL AND expires_at > $2
       RETURNING token`,
      [str(id, 32), now()],
    );
    if (rows[0] && rows[0].token) return { status: 'confirmed', token: rows[0].token };
    const left = await this._q(
      `UPDATE qr_sessions SET status = status WHERE id = $1 RETURNING status, expires_at AS "expiresAt"`,
      [str(id, 32)],
    );
    const row = left[0];
    if (!row) return { status: 'expired', token: null };
    if (Number(row.expiresAt) < now()) {
      await this.pool.query('DELETE FROM qr_sessions WHERE id = $1', [str(id, 32)]);
      return { status: 'expired', token: null };
    }
    return { status: row.status, token: null };
  }

  // ---------------- 观看记录 ----------------

  async upsertHistory(accountId, item = {}) {
    const updated = now();
    await this.pool.query(
      `INSERT INTO watch_history (account_id, vod_id, vod_name, pic, position, duration, episode, site, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (account_id, vod_id) DO UPDATE SET
         vod_name = EXCLUDED.vod_name, pic = EXCLUDED.pic, position = EXCLUDED.position,
         duration = EXCLUDED.duration, episode = EXCLUDED.episode, site = EXCLUDED.site,
         updated_at = EXCLUDED.updated_at`,
      [
        Math.trunc(Number(accountId)),
        str(item.vodId, 64),
        str(item.name, 200),
        str(item.pic, 500),
        Math.max(0, Math.trunc(Number(item.position) || 0)),
        Math.max(0, Math.trunc(Number(item.duration) || 0)),
        str(item.episode, 32),
        str(item.site, 16),
        updated,
      ],
    );
    // 每账号最多保留 100 条，超出按更新时间淘汰。
    await this.pool.query(
      `DELETE FROM watch_history WHERE account_id = $1 AND id NOT IN (
         SELECT id FROM watch_history WHERE account_id = $1 ORDER BY updated_at DESC, id DESC LIMIT 100
       )`,
      [Math.trunc(Number(accountId))],
    );
    return true;
  }

  async listHistory(accountId, limit = 60) {
    const rows = await this._q(
      `SELECT vod_id AS "vodId", vod_name AS name, pic, position, duration, episode, site, updated_at AS "updatedAt"
       FROM watch_history WHERE account_id = $1 ORDER BY updated_at DESC, id DESC LIMIT $2`,
      [Math.trunc(Number(accountId)), Math.min(100, Math.max(1, Math.trunc(Number(limit) || 60)))],
    );
    return rows;
  }

  async deleteHistory(accountId, vodId) {
    const result = await this.pool.query(
      'DELETE FROM watch_history WHERE account_id = $1 AND vod_id = $2',
      [Math.trunc(Number(accountId)), str(vodId, 64)],
    );
    return result.rowCount > 0;
  }

  // 前台账号中心用：列出某账号绑定的授权码。
  async accountCards(accountId) {    const rows = await this._q(
      'SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id = $1 ORDER BY id DESC',
      [Math.trunc(Number(accountId))],
    );
    return rows.map(cardView);
  }

  // 后台添加授权码前查询：按归一化 code 精确查卡密（不核销）。
  async lookupCard(code) {
    const key = str(normalizeCardCode(code), 64);
    if (!isValidCardCode(key)) return null;
    const rows = await this._q('SELECT code, days, status, account_id FROM card_keys WHERE code = $1', [key]);
    if (!rows.length) return null;
    const row = rows[0];
    return { code: row.code, days: Number(row.days), status: row.status, accountId: row.account_id == null ? null : Number(row.account_id) };
  }

  // 给账号添加授权码：code 已存在时直接绑定，并按该卡密自身天数续期；
  // 留空或新 code 时新建卡密，按 days 续期。
  async addAccountCard(accountId, { code, days } = {}) {
    const id = Math.trunc(Number(accountId));
    const rows = await this._q('SELECT id, username, permanent, expires_at AS "expiresAt" FROM accounts WHERE id = $1', [id]);
    if (!rows.length) throw new Error('账号不存在');
    const account = rows[0];
    const inputCode = code ? str(normalizeCardCode(code), 64) : '';
    if (inputCode && !isValidCardCode(inputCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const existingRows = inputCode ? await this._q('SELECT * FROM card_keys WHERE code = $1', [inputCode]) : [];
    if (existingRows.length) {
      const existing = existingRows[0];
      if (existing.status === 'disabled') throw new Error('授权码已停用');
      if (existing.status === 'used' && existing.account_id != null) throw new Error('授权码已被使用');
      // 按卡密自身天数续期：0 = 永久
      const cardDays = Number(existing.days) || 0;
      const nowMs = now();
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const consumed = await client.query(
          `UPDATE card_keys SET status='used', used_at=$1, account_id=$2
           WHERE code=$3 AND (status='unused' OR (status='used' AND account_id IS NULL))`,
          [nowMs, id, existing.code],
        );
        if (!consumed.rowCount) throw new Error('授权码已被使用');
        if (!cardDays) {
          await client.query('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=$1', [id]);
        } else if (Number(account.permanent) !== 1) {
          const base = Math.max(nowMs, Number(account.expiresAt) || 0);
          await client.query('UPDATE accounts SET expires_at=$1 WHERE id=$2', [base + cardDays * DAY_MS, id]);
        }
        await client.query('COMMIT');
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch {}
        throw error;
      } finally {
        client.release();
      }
      const after = await this._q('SELECT expires_at AS "expiresAt" FROM accounts WHERE id = $1', [id]);
      return { code: existing.code, days: cardDays, expiresAt: after.length ? after[0].expiresAt : null, bound: true };
    }
    const renewDays = sanitizeRenewDays(days);
    const cardCode = inputCode || generateCardCode();
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const dup = await this._q('SELECT 1 AS x FROM card_keys WHERE code = $1', [cardCode]);
    if (dup.length) throw new Error('授权码已存在');
    const expiresAt = nextExpiry(account, renewDays, now());
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO card_keys (code, days, status, note, used_at, account_id, created_at)
         VALUES ($1, $2, 'used', '后台添加', $3, $4, $5)`,
        [cardCode, renewDays, now(), id, now()],
      );
      // 永久账号到期时间保持不变；其余按续期规则写回
      await client.query('UPDATE accounts SET expires_at = $1 WHERE id = $2', [expiresAt, id]);
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally {
      client.release();
    }
    return { code: cardCode, days: renewDays, expiresAt };
  }

  // 修改账号下某张授权码的值（唯一性校验，天数不变）。
  async updateAccountCard(accountId, cardId, { code } = {}) {
    const id = Math.trunc(Number(accountId));
    const cid = Math.trunc(Number(cardId));
    const cardCode = str(normalizeCardCode(code), 64);
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const rows = await this._q('SELECT id FROM card_keys WHERE id = $1 AND account_id = $2', [cid, id]);
    if (!rows.length) throw new Error('授权码不存在');
    const dup = await this._q('SELECT 1 AS x FROM card_keys WHERE code = $1 AND id <> $2', [cardCode, cid]);
    if (dup.length) throw new Error('授权码已存在');
    await this._q('UPDATE card_keys SET code = $1 WHERE id = $2', [cardCode, cid]);
    return { code: cardCode };
  }

  async createAccount({ username, password, days, note } = {}) {
    const name = str(username, 64);
    assertCredentials(name, password);
    const key = name.toLowerCase();
    const exists = await this._q('SELECT 1 AS x FROM accounts WHERE username_key = $1', [key]);
    if (exists[0]) throw new Error('用户名已存在');
    const hasDays = days !== undefined && days !== null && days !== '';
    const n = hasDays ? Math.max(0, Math.min(3650, Math.trunc(Number(days)))) : null;
    const permanent = n === 0 ? 1 : 0;
    const expiresAt = n == null || n === 0 ? null : now() + n * DAY_MS;
    const inserted = await this.pool.query(
      `INSERT INTO accounts (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
       VALUES ($1, $2, $3, 'active', $4, $5, $6, $7) RETURNING id`,
      [name, key, hashPassword(password), permanent, expiresAt, str(note, 120), now()],
    );
    return this.getAccount(inserted.rows[0].id);
  }

  async updateAccount(id, patch = {}) {
    const accountId = Number(id);
    const rows = await this._q('SELECT * FROM accounts WHERE id = $1', [accountId]);
    const account = rows[0];
    if (!account) throw new Error('账号不存在');
    if (patch.status !== undefined) {
      if (!ACCOUNT_STATUS.has(patch.status)) throw new Error('非法状态');
      await this.pool.query('UPDATE accounts SET status=$1 WHERE id=$2', [patch.status, accountId]);
    }
    if (patch.note !== undefined) {
      await this.pool.query('UPDATE accounts SET note=$1 WHERE id=$2', [str(patch.note, 120), accountId]);
    }
    if (patch.password !== undefined && String(patch.password) !== '') {
      assertCredentials(account.username, patch.password);
      await this.pool.query('UPDATE accounts SET password_hash=$1 WHERE id=$2', [hashPassword(patch.password), accountId]);
      await this.pool.query('DELETE FROM account_tokens WHERE account_id=$1', [accountId]);
    }
    if (patch.days !== undefined && patch.days !== null && patch.days !== '') {
      const n = Math.max(0, Math.min(3650, Math.trunc(Number(patch.days))));
      if (!n) {
        await this.pool.query('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=$1', [accountId]);
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(now(), Number(account.expires_at) || 0);
        await this.pool.query('UPDATE accounts SET permanent=0, expires_at=$1 WHERE id=$2', [base + n * DAY_MS, accountId]);
      }
    }
    // 用 UPDATE ... RETURNING 回读，绕过 Hyperdrive 的 SELECT 结果缓存，避免后台改完看到旧状态
    const fresh = await this._q('UPDATE accounts SET id = id WHERE id = $1 RETURNING *', [accountId]);
    return fresh[0] ? accountView(fresh[0]) : this.getAccount(accountId);
  }

  async deleteAccount(id) {
    const accountId = Number(id);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM account_tokens WHERE account_id=$1', [accountId]);
      await client.query('DELETE FROM account_oauth WHERE account_id=$1', [accountId]);
      await client.query('UPDATE card_keys SET account_id=NULL WHERE account_id=$1', [accountId]);
      const result = await client.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      await client.query('COMMIT');
      return result.rowCount > 0;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async exportAccounts() {
    const rows = await this._q('SELECT * FROM accounts ORDER BY id DESC');
    return rows.map(accountView);
  }

  async overview() {
    const count = async (sql) => {
      try { const rows = await this._q(sql); return rows[0].n; } catch { return 0; }
    };
    const cardStats = await this._q('SELECT status, count(*) AS n FROM card_keys GROUP BY status');
    const cards = { unused: 0, used: 0, disabled: 0 };
    for (const row of cardStats) if (row.status in cards) cards[row.status] = row.n;
    const [vods, queries, ads, carousel, navAds, accountsTotal, accountsDisabled, accountsActive, accountsPending] = await Promise.all([
      count('SELECT count(*) AS n FROM vods'),
      count('SELECT count(*) AS n FROM queries'),
      count('SELECT count(*) AS n FROM ads'),
      count("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1"),
      count("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1"),
      count('SELECT count(*) AS n FROM accounts'),
      count("SELECT count(*) AS n FROM accounts WHERE status = 'disabled'"),
      count(`SELECT count(*) AS n FROM accounts WHERE status = 'active' AND (permanent = 1 OR (expires_at IS NOT NULL AND expires_at > ${now()}))`),
      count("SELECT count(*) AS n FROM accounts WHERE status = 'pending'"),
    ]);
    return {
      vods, queries, ads, carousel, navAds, cards,
      cardsTotal: cards.unused + cards.used + cards.disabled,
      accounts: {
        total: accountsTotal,
        active: accountsActive,
        pending: accountsPending,
        expired: Math.max(0, accountsTotal - accountsActive - accountsDisabled - accountsPending),
        disabled: accountsDisabled,
      },
    };
  }
}
