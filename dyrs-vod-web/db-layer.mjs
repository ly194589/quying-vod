// 数据层工厂：统一对外暴露异步接口。
// - 配置 DATABASE_URL / POSTGRES_URL / POSTGRES_URL_NON_POOLING（或 PG* 变量）时使用外部 PostgreSQL；
// - Cloudflare Workers 只支持 PostgreSQL（Hyperdrive 或 Neon 直连串），不做 SQLite 降级；
// - 本地 Node 未配置数据库时回退到 node:sqlite（单进程、重启即丢失）；
// - 设置 DISABLE_DB=1 可完全禁用数据库，所有请求实时回源，后台功能不可用。
const ADMIN_METHODS = [
  'getSettings', 'updateSettings', 'verifyPassword', 'setPassword',
  'createSession', 'validateSession', 'destroySession',
  'listAds', 'publicAds', 'createAd', 'updateAd', 'deleteAd',
  'generateCards', 'listCards', 'exportCards', 'setCardStatus', 'deleteCard',
  'verifyCard', 'overview',
  'registerAccount', 'loginAccount', 'loginOAuthAccount', 'loginSsoAccount', 'renewAccount', 'accountFromToken', 'sessionAccountFromToken', 'tokenStatus', 'destroyAuthToken',
  'findOAuthAccount', 'bindOAuthAccount', 'listOAuthBindings', 'unbindOAuthAccount',
  'getAccount', 'listAccounts', 'createAccount', 'updateAccount', 'deleteAccount', 'exportAccounts',
  'addAccountCard', 'updateAccountCard', 'accountCards',
  'resendEmailVerification', 'findPendingByEmail', 'verifyEmailByToken', 'verifyEmailByCode',
  '_legacyCardValid',
  'createCard', 'createPayOrder', 'getPayOrderByPayId', 'getPayOrderByOrderId',
  'getLatestPayOrder', 'markPayOrderPaid',
  'listManualVods', 'saveManualVod', 'deleteManualVod',
  // 扫码登录与观看记录（SQLite 降级实现同样是白名单内的同步方法）
  'createQrSession', 'getQrSession', 'markQrScanned', 'confirmQrSession', 'consumeQrToken', '_issueToken',
  'upsertHistory', 'listHistory', 'deleteHistory',
];

function wrapCatalogSync(sqlite) {
  return {
    getQuery: (key) => sqlite.getQuery(key),
    saveQuery: (key, value, ttl) => sqlite.saveQuery(key, value, ttl),
    searchVods: (wd, page, withPlay) => sqlite.searchVods(wd, page, withPlay),
    channelVods: (rule) => sqlite.channelVods(rule),
    seedsInfo: (ids) => sqlite.seedsInfo(ids),
    // 直播快照读写也要暴露：漏掉会让 persist 闭包静默跳过落库。
    loadLiveSnapshot: () => sqlite.loadLiveSnapshot(),
    saveLiveSnapshot: (snapshot) => sqlite.saveLiveSnapshot(snapshot),
    close: () => { try { sqlite.close(); } catch {} },
  };
}

function wrapAdminSync(sqlite) {
  const out = {};
  for (const method of ADMIN_METHODS) {
    out[method] = (...args) => sqlite[method](...args);
  }
  return out;
}

export async function initStores({ initialPassword, moduleDir, env = process.env } = {}) {
  // 完全禁用数据库模式：不持久化、不缓存、后台不可用
  if (String(env.DISABLE_DB) === '1') {
    throw new Error('Database disabled via DISABLE_DB=1');
  }

  const workers = typeof globalThis.__CF_ENV__ !== 'undefined';

  // PostgreSQL 优先；Workers 下这是唯一可用的后端。
  let pgAvailable = false;
  let createWorkersPostgresStores = null;
  let PgCatalogStore = null;
  let PgAdminStore = null;
  let postgresConfigured = () => false;
  let createPostgresPool = null;
  // 两种运行环境都要尝试加载 pg-store：Workers 下它是唯一后端（必须成功），
  // Node 下 import 失败才允许降级到 SQLite。此前把这段 import 限定在 !workers，
  // 导致 Workers 永远 pgAvailable=false 而抛错，线上账号/片库/直播全部 503。
  try {
    const pgMod = await import('./pg-store.mjs');
    postgresConfigured = pgMod.postgresConfigured;
    createPostgresPool = pgMod.createPostgresPool;
    createWorkersPostgresStores = pgMod.createWorkersPostgresStores;
    PgCatalogStore = pgMod.PgCatalogStore;
    PgAdminStore = pgMod.PgAdminStore;
    pgAvailable = true;
  } catch (e) {
    if (workers) throw new Error(`Workers 环境需要 pg-store：${(e && e.message) || e}`);
    console.warn('[quying] pg-store unavailable, falling back to SQLite:', e && e.message);
  }

  if (workers) {
    // Cloudflare D1 优先（免费、免绑卡）：配置了 DB 绑定时走 D1 异步实现；
    // 同时配置了 PostgreSQL（Hyperdrive/DATABASE_URL）时走双库高可用层：
    // D1 主库 + PostgreSQL 备库，写操作镜像同步、D1 故障自动切换、cron 定时对账。
    if (env && env.DB && typeof env.DB.prepare === 'function') {
      const pgConfigured = Boolean(
        (env.HYPERDRIVE && env.HYPERDRIVE.connectionString)
        || env.DATABASE_URL
        || env.POSTGRES_URL
        || env.POSTGRES_URL_NON_POOLING
        || (env.PGHOST && env.PGUSER),
      );
      if (pgConfigured) {
        const { createDualStores } = await import('./dual-store.mjs');
        return createDualStores(env, { initialPassword });
      }
      const { createD1Stores } = await import('./d1-store.mjs');
      return createD1Stores(env, { initialPassword });
    }
    return createWorkersPostgresStores(env, { initialPassword });
  }

  if (pgAvailable && postgresConfigured(env)) {
    const pool = createPostgresPool(env);
    const catalogStore = new PgCatalogStore(pool);
    await catalogStore.initSchema();
    const adminStore = new PgAdminStore(pool, { initialPassword });
    await adminStore.init();
    return {
      catalogStore,
      adminStore,
      backend: 'postgres',
      close: async () => { try { await pool.end(); } catch {} },
    };
  }

  // ---- SQLite 降级（仅 Node）----
  const [{ default: fs }, { default: os }, { default: path }] = await Promise.all([
    import('node:fs'),
    import('node:os'),
    import('node:path'),
  ]);
  // Node 22+ 才有 node:sqlite；低版本运行时给出可操作的错误，而不是裸的模块缺失
  let CatalogStore;
  let defaultDatabasePath;
  let AdminStore;
  try {
    // 用变量形式做动态 import：Cloudflare 打包时不会把 node:sqlite 依赖带进 Workers 产物。
    const catalogModule = './catalog-store.mjs';
    const adminModule = './admin-store.mjs';
    ({ CatalogStore, defaultDatabasePath } = await import(catalogModule));
    ({ AdminStore } = await import(adminModule));
  } catch (error) {
    if (String(error?.code || error?.message || '').includes('node:sqlite')) {
      throw new Error('当前 Node 运行时不支持 node:sqlite：请配置 DATABASE_URL 使用 PostgreSQL，或设置 DISABLE_DB=1');
    }
    throw error;
  }
  const preferred = env.VOD_DB_PATH
    ? path.resolve(env.VOD_DB_PATH)
    : defaultDatabasePath(moduleDir);
  let databasePath = preferred;
  try {
    fs.mkdirSync(path.dirname(preferred), { recursive: true });
    fs.accessSync(path.dirname(preferred), fs.constants.W_OK);
    databasePath = preferred;
  } catch {
    databasePath = path.join(os.tmpdir(), 'quying', 'catalog.db');
  }
  const sqliteCatalog = new CatalogStore(databasePath);
  const adminStore = new AdminStore(databasePath, { initialPassword });
  return {
    catalogStore: wrapCatalogSync(sqliteCatalog),
    adminStore: wrapAdminSync(adminStore),
    backend: 'sqlite',
    databasePath,
    close: () => { try { sqliteCatalog.close(); } catch {} },
  };
}
