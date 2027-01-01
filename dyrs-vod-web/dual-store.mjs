// 双库高可用层：Cloudflare D1 为主库、Neon(PostgreSQL) 为备库。
// - 读/写默认走 D1；D1 异常（非业务校验错误）时自动切到 PostgreSQL 并写入 pg_dirty 标记，
//   待后续对账（cron 每 10 分钟调用 runDualSync）把备库改动回灌 D1；
// - 账号/卡密/设置/广告等后台数据的写操作在 D1 成功后，把变动的表镜像到 PostgreSQL（后台任务，不阻塞响应）；
// - 镜像失败只记录状态（/api/health 的 mirror 字段），不影响线上接口；Neon 暂停期间会自动冷却重试。
import pg from 'pg';
import { createD1Stores } from './d1-store.mjs';
import { createWorkersPostgresStores } from './pg-store.mjs';

const MIRROR_RETRY_MS = 60_000; // 镜像失败后的冷却时间（同一 isolate 内不再重复尝试）
const SECONDARY_TIMEOUT_MS = 10_000; // 回退到 PostgreSQL 时单次操作上限
const MIRROR_TIMEOUT_MS = 15_000; // 单次后台镜像任务上限

// 同步的表（后台数据，按依赖顺序排列）；目录缓存（vods/queries/live_snapshots）不同步，各自独立回源。
const SYNC_TABLES = [
  'settings',
  'ads',
  'card_keys',
  'accounts',
  'account_oauth',
  'account_tokens',
  'card_devices',
  'admin_sessions',
  'manual_vods',
  'pay_orders',
  'watch_history',
];

// 主键与列（D1 与 PostgreSQL 列名完全一致）。serial 表示 PostgreSQL 侧是 BIGSERIAL，写入后要校准序列。
const TABLE_DEFS = {
  settings: { pk: ['key'], cols: ['key', 'value'] },
  ads: { pk: ['id'], cols: ['id', 'slot', 'title', 'image', 'link', 'sort', 'enabled', 'created_at'], serial: 'id' },
  card_keys: { pk: ['id'], cols: ['id', 'code', 'days', 'status', 'note', 'used_at', 'created_at', 'account_id'], serial: 'id' },
  accounts: {
    pk: ['id'],
    cols: [
      'id', 'username', 'username_key', 'password_hash', 'status', 'permanent', 'expires_at', 'note', 'created_at',
      'last_login_at', 'email', 'email_key', 'email_verified', 'email_token', 'email_code', 'email_expires',
      'email_attempts', 'email_sent_at',
    ],
    serial: 'id',
  },
  account_oauth: { pk: ['provider', 'subject'], cols: ['provider', 'subject', 'account_id', 'email', 'created_at'] },
  account_tokens: { pk: ['token'], cols: ['token', 'account_id', 'created_at', 'expires_at', 'ua', 'ip'] },
  card_devices: { pk: ['code', 'device_id'], cols: ['code', 'device_id', 'first_seen', 'last_seen', 'ua', 'ip'] },
  admin_sessions: { pk: ['token'], cols: ['token', 'created_at', 'expires_at'] },
  manual_vods: { pk: ['vod_id'], cols: ['vod_id', 'updated_at', 'payload'] },
  pay_orders: {
    pk: ['id'],
    cols: [
      'id', 'pay_id', 'order_id', 'type', 'price', 'really_price', 'param', 'notify_url', 'return_url', 'state', 'sign',
      'card_code', 'account_id', 'days', 'created_at', 'updated_at',
    ],
    serial: 'id',
  },
  watch_history: {
    pk: ['id'],
    cols: ['id', 'account_id', 'vod_id', 'vod_name', 'pic', 'position', 'duration', 'episode', 'site', 'updated_at'],
    serial: 'id',
  },
};

// 方法 → 写操作影响到的表（只有列在这里的方法才被视为写操作并镜像）。
const WRITE_SCOPE = {
  updateSettings: ['settings'],
  setPassword: ['settings'],
  createAd: ['ads'],
  updateAd: ['ads'],
  deleteAd: ['ads'],
  generateCards: ['card_keys'],
  createCard: ['card_keys'],
  setCardStatus: ['card_keys'],
  deleteCard: ['card_keys', 'card_devices'],
  registerAccount: ['accounts', 'card_keys', 'account_tokens'],
  loginAccount: ['account_tokens'],
  loginOAuthAccount: ['accounts', 'account_oauth', 'account_tokens'],
  loginSsoAccount: ['accounts', 'account_oauth', 'account_tokens'],
  renewAccount: ['accounts', 'card_keys'],
  resendEmailVerification: ['accounts'],
  verifyEmailByToken: ['accounts', 'account_tokens'],
  verifyEmailByCode: ['accounts', 'account_tokens'],
  _activateEmail: ['accounts'],
  bindOAuthAccount: ['account_oauth'],
  unbindOAuthAccount: ['account_oauth'],
  _issueToken: ['account_tokens'],
  destroyAuthToken: ['account_tokens'],
  addAccountCard: ['accounts', 'card_keys'],
  updateAccountCard: ['card_keys'],
  createAccount: ['accounts'],
  updateAccount: ['accounts', 'account_tokens'],
  deleteAccount: ['accounts', 'account_tokens', 'account_oauth', 'card_keys'],
  upsertHistory: ['watch_history'],
  deleteHistory: ['watch_history'],
  createPayOrder: ['pay_orders'],
  markPayOrderPaid: ['pay_orders'],
  saveManualVod: ['manual_vods'],
  deleteManualVod: ['manual_vods'],
  createSession: ['admin_sessions'],
  destroySession: ['admin_sessions'],
};

// 这些写方法会删除行，镜像时允许在备库删除“主库已不存在”的行；其余写方法只做 upsert，避免并发下的误删。
const DELETE_METHODS = new Set([
  'deleteAd', 'deleteCard', 'deleteAccount', 'deleteHistory', 'deleteManualVod',
  'unbindOAuthAccount', 'destroyAuthToken', 'destroySession', 'updateAccount',
]);

let mirrorDownUntil = 0;
let lastMirror = { at: 0, ok: null, error: '' };
let syncStateReady = false;
// D1 初始化（建表/查询设置）也会消耗行读额度；额度耗尽或初始化失败时冷却一段时间，
// 期间直接走 PostgreSQL，避免每个请求都先撞一次 D1 再回退导致账号接口整体 503。
let d1InitDownUntil = 0;
let lastD1InitError = '';
const D1_INIT_COOLDOWN_MS = 60_000;

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function normValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return String(value.getTime());
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return String(value);
}

function dbValue(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function pgValue(value) {
  return dbValue(value);
}

function isBusinessError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (/^(EMAIL_UNVERIFIED|OAUTH_|SSO_|EMAIL_SEND_FAILED)/.test(code)) return true;
  const message = String(error.message || '');
  if (!/[\u4e00-\u9fff]/.test(message)) return false;
  return !/(D1_ERROR|SQLITE|sqlite|database|数据库|network|timeout)/i.test(message);
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// ============ SQL 驱动 ============

function d1Driver(db) {
  return {
    async all(table) {
      const result = await db.prepare(`SELECT * FROM ${quoteIdent(table)}`).all();
      return (result && result.results) || [];
    },
    async apply(table, def, upserts, deletes) {
      if (!upserts.length && !deletes.length) return;
      const cols = def.cols.map(quoteIdent).join(', ');
      const placeholders = `(${def.cols.map(() => '?').join(', ')})`;
      const pk = def.pk.map(quoteIdent).join(', ');
      const updates = def.cols
        .filter((col) => !def.pk.includes(col))
        .map((col) => `${quoteIdent(col)} = excluded.${quoteIdent(col)}`)
        .join(', ');
      const conflict = updates ? `ON CONFLICT (${pk}) DO UPDATE SET ${updates}` : `ON CONFLICT (${pk}) DO NOTHING`;
      const stmts = [];
      for (const row of upserts) {
        stmts.push({
          sql: `INSERT INTO ${quoteIdent(table)} (${cols}) VALUES ${placeholders} ${conflict}`,
          params: def.cols.map((col) => dbValue(row[col])),
        });
      }
      for (const row of deletes) {
        stmts.push({
          sql: `DELETE FROM ${quoteIdent(table)} WHERE ${def.pk.map((col) => `${quoteIdent(col)} = ?`).join(' AND ')}`,
          params: def.pk.map((col) => dbValue(row[col])),
        });
      }
      for (let i = 0; i < stmts.length; i += 40) {
        const chunk = stmts.slice(i, i + 40);
        if (typeof db.batch === 'function') {
          await db.batch(chunk.map((stmt) => db.prepare(stmt.sql).bind(...stmt.params)));
        } else {
          for (const stmt of chunk) await db.prepare(stmt.sql).bind(...stmt.params).run();
        }
      }
    },
  };
}

function pgDriver(client) {
  return {
    async all(table) {
      const result = await client.query(`SELECT * FROM ${quoteIdent(table)}`);
      return (result && result.rows) || [];
    },
    async apply(table, def, upserts, deletes) {
      if (!upserts.length && !deletes.length) return;
      const cols = def.cols.map(quoteIdent);
      const pk = def.pk.map(quoteIdent).join(', ');
      const nonPk = def.cols.filter((col) => !def.pk.includes(col));
      const updates = nonPk.map((col) => `${quoteIdent(col)} = EXCLUDED.${quoteIdent(col)}`).join(', ');
      const conflict = updates ? `ON CONFLICT (${pk}) DO UPDATE SET ${updates}` : `ON CONFLICT (${pk}) DO NOTHING`;
      if (upserts.length) {
        const chunkSize = Math.max(1, Math.floor(2000 / def.cols.length));
        for (let i = 0; i < upserts.length; i += chunkSize) {
          const chunk = upserts.slice(i, i + chunkSize);
          const values = [];
          let n = 0;
          const tuples = chunk.map((row) => {
            const tuple = def.cols.map((col) => `$${++n}`).join(', ');
            for (const col of def.cols) values.push(pgValue(row[col]));
            return `(${tuple})`;
          });
          await client.query(
            `INSERT INTO ${quoteIdent(table)} (${cols.join(', ')}) VALUES ${tuples.join(', ')} ${conflict}`,
            values,
          );
        }
      }
      for (const row of deletes) {
        const params = def.pk.map((col) => pgValue(row[col]));
        const where = def.pk.map((col, index) => `${quoteIdent(col)} = $${index + 1}`).join(' AND ');
        await client.query(`DELETE FROM ${quoteIdent(table)} WHERE ${where}`, params);
      }
      if (def.serial) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${quoteIdent(def.serial)}) FROM ${quoteIdent(table)}), 1), EXISTS (SELECT 1 FROM ${quoteIdent(table)}))`,
          [table, def.serial],
        );
      }
    },
  };
}

async function syncTable(src, dst, table, { allowDelete = false } = {}) {
  const def = TABLE_DEFS[table];
  if (!def) return { upserts: 0, deletes: 0 };
  const srcRows = await src.all(table);
  const dstRows = await dst.all(table);
  const keyOf = (row) => def.pk.map((col) => normValue(row[col])).join('\u0001');
  const srcMap = new Map();
  for (const row of srcRows) srcMap.set(keyOf(row), row);
  const dstMap = new Map();
  for (const row of dstRows) dstMap.set(keyOf(row), row);
  const upserts = [];
  for (const [key, row] of srcMap) {
    const old = dstMap.get(key);
    if (!old) { upserts.push(row); continue; }
    if (def.cols.some((col) => normValue(old[col]) !== normValue(row[col]))) upserts.push(row);
  }
  const deletes = [];
  if (allowDelete) {
    for (const [key, row] of dstMap) if (!srcMap.has(key)) deletes.push(row);
  }
  if (upserts.length || deletes.length) await dst.apply(table, def, upserts, deletes);
  return { upserts: upserts.length, deletes: deletes.length };
}

// ============ PostgreSQL 连接 ============

function openPgClient(env) {
  const connectionString = (env.HYPERDRIVE && env.HYPERDRIVE.connectionString)
    || env.DATABASE_URL
    || env.POSTGRES_URL
    || env.POSTGRES_URL_NON_POOLING
    || '';
  if (!connectionString) throw new Error('Cloudflare 未配置 HYPERDRIVE 或 DATABASE_URL');
  const ssl = /sslmode=disable|sslmode=no-verify/i.test(connectionString) ? false : { rejectUnauthorized: false };
  return new pg.Client({ connectionString, ssl, connectionTimeoutMillis: 6000 });
}

async function withPg(env, fn) {
  const client = openPgClient(env);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    try { await client.end(); } catch {}
  }
}

async function ensureSyncState(client) {
  if (syncStateReady) return;
  await client.query("CREATE TABLE IF NOT EXISTS sync_state (key VARCHAR(32) PRIMARY KEY, value TEXT NOT NULL DEFAULT '')");
  syncStateReady = true;
}

async function markPgDirty(client) {
  await ensureSyncState(client);
  await client.query(
    "INSERT INTO sync_state (key, value) VALUES ('pg_dirty', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [new Date().toISOString()],
  );
}

async function readPgDirty(client) {
  const result = await client.query("SELECT value FROM sync_state WHERE key = 'pg_dirty'");
  return (result && result.rows && result.rows[0] && result.rows[0].value) || '';
}

async function clearPgDirty(client) {
  await client.query("DELETE FROM sync_state WHERE key = 'pg_dirty'");
}

// D1 是否还是“刚建好”的空库（没有业务数据）：用于首次接管时把旧 Neon 数据搬回 D1。
async function d1IsPristine(db) {
  for (const table of ['accounts', 'card_keys', 'ads', 'watch_history', 'manual_vods', 'pay_orders']) {
    const row = await db.prepare(`SELECT count(*) AS n FROM ${quoteIdent(table)}`).first();
    if (Number(row && row.n) > 0) return false;
  }
  return true;
}

// 对账核心：正常把 D1 全量推到 PostgreSQL；
// 若备库带 pg_dirty（D1 故障期间由备库代写）或 D1 还是空库（首次接管，旧 Neon 有数据），则反向把 PostgreSQL 回灌 D1。
async function reconcileDual(db, client) {
  const pgSide = pgDriver(client);
  const d1Side = d1Driver(db);
  await ensureSyncState(client);
  const dirty = await readPgDirty(client);
  let direction = 'd1->pg';
  if (dirty) direction = 'pg->d1';
  else if (await d1IsPristine(db)) direction = 'pg->d1:init';
  const pull = direction.startsWith('pg->d1');
  const tables = {};
  let changed = 0;
  for (const table of SYNC_TABLES) {
    const res = pull
      ? await syncTable(pgSide, d1Side, table, { allowDelete: true })
      : await syncTable(d1Side, pgSide, table, { allowDelete: true });
    tables[table] = res;
    changed += res.upserts + res.deletes;
  }
  if (dirty) await clearPgDirty(client);
  return { ok: true, direction, changed, tables };
}

// ============ 定时对账（cron 调用） ============
export async function runDualSync(env, { initialPassword } = {}) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') throw new Error('未配置 D1 绑定 DB');
  const startedAt = Date.now();
  // 确保 D1 侧表已建好（模块级标记，进程内只执行一次）
  await createD1Stores(env, { initialPassword });
  // 确保 PostgreSQL 侧表结构完整（pg-store 内部同样只初始化一次）
  const boot = await createWorkersPostgresStores(env, { initialPassword });
  try { if (boot && boot.close) await boot.close(); } catch {}

  try {
    const result = await withTimeout(withPg(env, async (client) => await reconcileDual(env.DB, client)), MIRROR_TIMEOUT_MS, 'dual sync');
    const summary = { ...result, ms: Date.now() - startedAt };
    lastMirror = { at: Date.now(), ok: true, error: '', direction: summary.direction, changed: summary.changed };
    mirrorDownUntil = 0;
    return summary;
  } catch (error) {
    lastMirror = { at: Date.now(), ok: false, error: String((error && error.message) || error), direction: 'sync' };
    throw error;
  }
}

// ============ 请求级双库门面 ============

export async function createDualStores(env, { initialPassword } = {}) {
  let primary = null;
  let primaryError = '';
  if (Date.now() < d1InitDownUntil) {
    primaryError = lastD1InitError || 'D1 初始化失败冷却中';
  } else {
    try {
      primary = await createD1Stores(env, { initialPassword });
      d1InitDownUntil = 0;
      lastD1InitError = '';
    } catch (error) {
      primaryError = String((error && error.message) || error);
      lastD1InitError = primaryError;
      d1InitDownUntil = Date.now() + D1_INIT_COOLDOWN_MS;
      console.warn('[quying] D1 init failed, falling back to PostgreSQL:', primaryError);
    }
  }
  const db = env.DB;

  // 请求内的备库（D1 初始化失败时直接作为主库；D1 运行时故障需要回退时建立；随请求结束关闭）
  let secondary = null;
  let secondaryTried = false;
  let secondaryError = '';
  const getSecondary = async () => {
    if (secondary) return secondary;
    if (secondaryTried) return null;
    secondaryTried = true;
    try {
      secondary = await withTimeout(
        createWorkersPostgresStores(env, { initialPassword }),
        SECONDARY_TIMEOUT_MS,
        'secondary connect',
      );
      secondaryError = '';
      return secondary;
    } catch (error) {
      secondaryError = String((error && error.message) || error);
      console.warn('[quying] PostgreSQL fallback init failed:', secondaryError);
      return null;
    }
  };

  // D1 初始化失败时必须以 PostgreSQL 可用为前提，避免返回一个空壳 store 让账号接口全 503。
  if (!primary) {
    const sec = await getSecondary();
    if (!sec) throw new Error(`D1 与 PostgreSQL 均不可用：${primaryError || 'D1 初始化失败'}；PG: ${secondaryError || '未知错误'}`);
  }

  // 后台镜像：同一请求内多次写入合并成一批；不阻塞响应，由 waitUntil 延后执行。
  const pendingTables = new Map();
  let mirrorScheduled = false;
  const flushMirror = async () => {
    const entries = [...pendingTables.entries()];
    pendingTables.clear();
    mirrorScheduled = false;
    if (!entries.length) return;
    if (Date.now() < mirrorDownUntil) return;
    try {
      await withTimeout(withPg(env, async (client) => {
        const dst = pgDriver(client);
        const src = d1Driver(db);
        for (const [table, allowDelete] of entries) {
          await syncTable(src, dst, table, { allowDelete: Boolean(allowDelete) });
        }
      }), MIRROR_TIMEOUT_MS, 'mirror');
      lastMirror = { at: Date.now(), ok: true, error: '', direction: 'd1->pg' };
      mirrorDownUntil = 0;
    } catch (error) {
      lastMirror = { at: Date.now(), ok: false, error: String((error && error.message) || error), direction: 'd1->pg' };
      mirrorDownUntil = Date.now() + MIRROR_RETRY_MS;
    }
  };
  const scheduleMirror = (tables, allowDelete) => {
    for (const table of tables) {
      const prev = pendingTables.get(table);
      pendingTables.set(table, Boolean(prev || allowDelete));
    }
    if (mirrorScheduled) return;
    if (Date.now() < mirrorDownUntil) return;
    mirrorScheduled = true;
    const task = Promise.resolve().then(flushMirror).catch(() => {});
    const ctx = globalThis.__CF_CTX__;
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else task.catch(() => {});
  };

  // 备库写入后打 pg_dirty 标记，下一次对账把它回灌到 D1。
  const markSecondaryDirty = async (sec) => {
    try {
      const pool = sec && sec.adminStore && sec.adminStore.pool;
      if (pool && typeof pool.query === 'function') await markPgDirty(pool);
    } catch (error) {
      console.warn('[quying] mark pg_dirty failed:', (error && error.message) || error);
    }
  };

  const runSecondaryAdmin = async (prop, args) => {
    const sec = await getSecondary();
    if (!sec || !sec.adminStore) {
      throw new Error(`PostgreSQL 回退不可用：${secondaryError || primaryError || '未配置'}`);
    }
    const result = await withTimeout(sec.adminStore[prop](...args), SECONDARY_TIMEOUT_MS, `secondary ${prop}`);
    if (Object.prototype.hasOwnProperty.call(WRITE_SCOPE, prop)) await markSecondaryDirty(sec);
    return result;
  };

  const wrapAdmin = (target) => new Proxy(target || {}, {
    get(store, prop, receiver) {
      if (!target) {
        if (typeof prop !== 'string') return undefined;
        return (...args) => runSecondaryAdmin(prop, args);
      }
      const value = Reflect.get(store, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      if (Object.prototype.hasOwnProperty.call(WRITE_SCOPE, prop)) {
        const tables = WRITE_SCOPE[prop];
        const allowDelete = DELETE_METHODS.has(prop);
        return async (...args) => {
          try {
            const result = await value.apply(store, args);
            if (tables.length) scheduleMirror(tables, allowDelete);
            return result;
          } catch (error) {
            if (isBusinessError(error)) throw error;
            const sec = await getSecondary();
            if (!sec) throw error;
            const result = await withTimeout(sec.adminStore[prop](...args), SECONDARY_TIMEOUT_MS, `secondary ${prop}`);
            await markSecondaryDirty(sec);
            return result;
          }
        };
      }
      return async (...args) => {
        try {
          return await value.apply(store, args);
        } catch (error) {
          if (isBusinessError(error)) throw error;
          const sec = await getSecondary();
          if (!sec) throw error;
          return await withTimeout(sec.adminStore[prop](...args), SECONDARY_TIMEOUT_MS, `secondary ${prop}`);
        }
      };
    },
  });

  // 目录/缓存只读回退（不同步，各自回源重建即可）。D1 初始化失败时全部走 PostgreSQL。
  const wrapCatalog = (target) => new Proxy(target || {}, {
    get(store, prop, receiver) {
      if (prop === 'close') return async () => {};
      if (!target) {
        if (typeof prop !== 'string') return undefined;
        return async (...args) => {
          const sec = await getSecondary();
          if (!sec || !sec.catalogStore || typeof sec.catalogStore[prop] !== 'function') {
            throw new Error(`PostgreSQL 目录回退不可用：${secondaryError || primaryError || '未配置'}`);
          }
          return await withTimeout(sec.catalogStore[prop](...args), SECONDARY_TIMEOUT_MS, `secondary catalog.${prop}`);
        };
      }
      const value = Reflect.get(store, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return async (...args) => {
        try {
          return await value.apply(store, args);
        } catch (error) {
          if (isBusinessError(error)) throw error;
          const sec = await getSecondary();
          if (!sec || !sec.catalogStore || typeof sec.catalogStore[prop] !== 'function') throw error;
          return await withTimeout(sec.catalogStore[prop](...args), SECONDARY_TIMEOUT_MS, `secondary catalog.${prop}`);
        }
      };
    },
  });

  return {
    catalogStore: wrapCatalog(primary && primary.catalogStore),
    adminStore: wrapAdmin(primary && primary.adminStore),
    backend: primary ? 'd1+pg' : 'pg-fallback',
    syncStatus: () => ({
      ...lastMirror,
      coolingDown: Date.now() < mirrorDownUntil,
      secondaryError,
      primary: primary ? 'd1' : 'pg-fallback',
      primaryError: primaryError || '',
    }),
    close: async () => {
      try { if (secondary && secondary.close) await secondary.close(); } catch {}
      try { if (primary && primary.close) await primary.close(); } catch {}
    },
  };
}

export const __internals = { TABLE_DEFS, WRITE_SCOPE, SYNC_TABLES, syncTable, d1Driver, pgDriver, reconcileDual, isBusinessError };