// Cloudflare D1 存储实现（Workers 运行时专用）。
// 表结构与业务语义与 admin-store.mjs / catalog-store.mjs 保持一致，
// 区别是 D1 只有异步 API：所有方法返回 Promise；原先的同步事务改为批量（batch）或补偿清理。
import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from './password.mjs';
import { nextExpiry, generateCardCode, normalizeCardCode, isValidCardCode, sanitizeRenewDays } from './card-renew.mjs';

const DAY_MS = 86400000;
const AD_SLOTS = new Set(['carousel', 'nav']);
const CAROUSEL_MAX = 5;
const NAV_MAX = 5;
const CARD_STATUS = new Set(['unused', 'used', 'disabled']);
const ACCOUNT_STATUS = new Set(['active', 'disabled']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const AUTH_TOKEN_TTL_MS = Math.max(1, Number(globalThis.process?.env?.AUTH_TOKEN_TTL_DAYS) || 180) * DAY_MS;
const OAUTH_TRIAL_DAYS = 7;
// 邮箱注册并通过验证后赠送的免费体验时长。
const REGISTER_TRIAL_DAYS = 7;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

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

function now() {
  return Date.now();
}

//  Workers 的 node:crypto 不保证实现 randomInt，这里用 Web Crypto 实现。
function randInt(min, max) {
  const span = Math.max(1, max - min);
  const arr = new Uint32Array(1);
  globalThis.crypto.getRandomValues(arr);
  return min + (arr[0] % span);
}

function str(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function normDays(value, fallback = 30) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function randomCode(prefix = 'QY') {
  const seg = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randInt(0, CODE_ALPHABET.length)]).join('');
  return `${prefix}-${seg()}-${seg()}-${seg()}`;
}

function cardExpiry(row) {
  if (!row || !row.used_at) return null;
  const days = Number(row.days);
  if (!days) return null;
  return row.used_at + days * DAY_MS;
}

function assessCard(row, nowMs) {
  if (!row) return { valid: false, reason: '卡密不存在' };
  if (row.status === 'disabled') return { valid: false, reason: '卡密已停用', expiresAt: cardExpiry(row) };
  const exp = cardExpiry(row);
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

function normalizeEmail(value) {
  return str(value, 120).toLowerCase();
}

function assertEmail(email) {
  if (!EMAIL_RE.test(email)) throw new Error('请输入有效的邮箱地址');
}

function emailCode() {
  return String(randInt(100000, 1000000));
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
  } catch {
    return false;
  }
}

// ============ D1 查询封装 ============

function wrap(d1) {
  return {
    async first(sql, params = []) {
      const row = await d1.prepare(sql).bind(...params).first();
      return row || null;
    },
    async all(sql, params = []) {
      const res = await d1.prepare(sql).bind(...params).all();
      return (res && res.results) || [];
    },
    async run(sql, params = []) {
      const res = await d1.prepare(sql).bind(...params).run();
      const meta = (res && res.meta) || {};
      return { changes: Number(meta.changes) || 0, lastInsertRowid: Number(meta.last_row_id) || 0 };
    },
    async batch(list) {
      const stmts = list.map(({ sql, params = [] }) => d1.prepare(sql).bind(...params));
      const out = await d1.batch(stmts);
      return (out || []).map((res) => {
        const meta = (res && res.meta) || {};
        return {
          results: (res && res.results) || [],
          changes: Number(meta.changes) || 0,
          lastInsertRowid: Number(meta.last_row_id) || 0,
        };
      });
    },
  };
}

// ============ 目录存储（vods / queries / live_snapshots / live_custom_sources） ============

const MEDIA_RE = /\.(m3u8|mp4|m4v|mpd)(?:[?#]|$)/i;
const EPISODE_PAGE_RE = /^\/v_play\/[A-Za-z0-9_=-]+\.html$/;
const URL_FIELDS = /^(?:vod_(?:play|down)_(?:url|from|server|note))$/i;

function text(value) {
  return String(value == null ? '' : value);
}

function nameKey(value) {
  return text(value).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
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

function hasValue(value) {
  return value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
}

function likePattern(value) {
  return `%${nameKey(value).replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

// 建表语句：用一次 batch 提交（D1 里 batch 计一次查询），避免每个请求接近免费版查询上限。
const CATALOG_DDL = [
  `CREATE TABLE IF NOT EXISTS vods (
    vod_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    name_key TEXT NOT NULL DEFAULT '',
    type_id TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    area TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    episodes_json TEXT NOT NULL DEFAULT '[]',
    detail_ready INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_vods_name_key ON vods(name_key)',
  `CREATE TABLE IF NOT EXISTS queries (
    query_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    page INTEGER NOT NULL DEFAULT 1,
    pagecount INTEGER NOT NULL DEFAULT 1,
    total INTEGER NOT NULL DEFAULT 0,
    ids_json TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_snapshots (
    id INTEGER PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_custom_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    always INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    entry_count INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  )`,
];

const VOD_UPSERT_SQL = `INSERT INTO vods (
    vod_id, source, name, name_key, type_id, year, area, payload_json,
    episodes_json, detail_ready, fetched_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(vod_id) DO UPDATE SET
    source = excluded.source, name = excluded.name, name_key = excluded.name_key,
    type_id = excluded.type_id, year = excluded.year, area = excluded.area,
    payload_json = excluded.payload_json, episodes_json = excluded.episodes_json,
    detail_ready = excluded.detail_ready, fetched_at = excluded.fetched_at,
    expires_at = excluded.expires_at`;

const QUERY_UPSERT_SQL = `INSERT INTO queries (query_key, kind, page, pagecount, total, ids_json, fetched_at, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(query_key) DO UPDATE SET
    kind = excluded.kind, page = excluded.page, pagecount = excluded.pagecount,
    total = excluded.total, ids_json = excluded.ids_json,
    fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`;

class D1CatalogStore {
  constructor(db) {
    this.db = db;
  }

  async initSchema() {
    await this.db.batch(CATALOG_DDL.map((sql) => ({ sql })));
    try {
      const cols = (await this.db.all("SELECT name FROM pragma_table_info('live_custom_sources')")).map((c) => c.name);
      if (!cols.includes('payload')) await this.db.run("ALTER TABLE live_custom_sources ADD COLUMN payload TEXT NOT NULL DEFAULT ''");
    } catch { /* 已存在 */ }
  }

  // 根据已有行与本次采集行合并出 upsert 参数（与原 SQLite 实现同语义）。
  _vodUpsert(row, ttl, time, previous) {
    const id = text(row && row.vod_id);
    if (!id) return null;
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
    return {
      sql: VOD_UPSERT_SQL,
      params: [
        id,
        /^(?:cz|4kcz)-/.test(id) ? 'cz' : 'bfzy',
        name,
        nameKey(name),
        text(payload.type_id),
        text(payload.vod_year),
        text(payload.vod_area),
        JSON.stringify(payload),
        JSON.stringify(storedEpisodes),
        detailReady ? 1 : 0,
        time,
        expiresAt,
      ],
    };
  }

  async saveVod(row, ttl, time) {
    const id = text(row && row.vod_id);
    if (!id) return;
    const previous = await this.db.first('SELECT * FROM vods WHERE vod_id = ?', [id]);
    const stmt = this._vodUpsert(row, ttl, time, previous);
    if (stmt) await this.db.run(stmt.sql, stmt.params);
  }

  rowToVod(row) {
    const payload = JSON.parse(row.payload_json);
    const groups = JSON.parse(row.episodes_json);
    const id = encodeURIComponent(row.vod_id);
    payload.vod_id = hasValue(payload.vod_id) ? payload.vod_id : row.vod_id;
    payload.vod_name = row.name;
    payload.type_id = row.type_id;
    payload.vod_year = row.year;
    payload.vod_area = row.area;
    payload.vod_play_from = groups.map((_group, index) => `趣影${index + 1}线`).join('$$$');
    payload.vod_play_url = groups.map((group) => group.map((episode) => (
      `${episode.name}$/play.m3u8?id=${id}&p=${episode.seq}`
    )).join('#')).join('$$$');
    return payload;
  }

  async getQuery(key) {
    const query = await this.db.first('SELECT * FROM queries WHERE query_key = ?', [key]);
    if (!query) return null;
    const ids = JSON.parse(query.ids_json);
    const list = [];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const rows = await this.db.all(`SELECT * FROM vods WHERE vod_id IN (${placeholders})`, ids);
      const byId = new Map(rows.map((row) => [row.vod_id, row]));
      for (const id of ids) {
        const row = byId.get(id);
        if (!row) return null;
        list.push(this.rowToVod(row));
      }
    }
    return {
      stale: query.expires_at <= Date.now(),
      value: {
        page: query.page,
        pagecount: query.pagecount,
        total: query.total,
        list,
      },
    };
  }

  // 列表缓存整体落库：一次 IN 查询取旧行，再一个 batch 写全部影片与查询索引，控制 D1 往返次数。
  async saveQuery(key, value, ttl) {
    const time = Date.now();
    const list = Array.isArray(value && value.list) ? value.list : [];
    const ids = list.map((row) => text(row && row.vod_id)).filter(Boolean);
    const stmts = [];
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const prevRows = await this.db.all(`SELECT * FROM vods WHERE vod_id IN (${placeholders})`, ids);
      const byId = new Map(prevRows.map((row) => [row.vod_id, row]));
      for (const row of list) {
        const stmt = this._vodUpsert(row, ttl, time, byId.get(text(row && row.vod_id)));
        if (stmt) stmts.push(stmt);
      }
    }
    stmts.push({
      sql: QUERY_UPSERT_SQL,
      params: [
        key,
        key.split(':', 1)[0],
        Number(value && value.page) || 1,
        Number(value && value.pagecount) || 1,
        Number(value && value.total) || list.length,
        JSON.stringify(ids),
        time,
        time + ttl,
      ],
    });
    await this.db.batch(stmts);
  }

  async loadLiveSnapshot() {
    const row = await this.db.first('SELECT payload_json FROM live_snapshots WHERE id = 1');
    if (!row) return null;
    try { return JSON.parse(row.payload_json); } catch { return null; }
  }

  async saveLiveSnapshot(snapshot) {
    const updatedAt = Date.parse(snapshot && snapshot.updatedAt) || Date.now();
    await this.db.run(
      `INSERT INTO live_snapshots (id, updated_at, payload_json) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload_json = excluded.payload_json`,
      [updatedAt, JSON.stringify(snapshot)],
    );
  }

  async searchVods(wd, page = 1, withPlay = false) {
    const limit = 20;
    const key = nameKey(wd);
    const where = `name_key LIKE ? ESCAPE '\\'${withPlay ? " AND detail_ready = 1 AND episodes_json != '[]'" : ''}`;
    const params = [likePattern(key)];
    const countRow = await this.db.first(`SELECT count(*) AS n FROM vods WHERE ${where}`, params);
    const total = (countRow && countRow.n) || 0;
    const rows = await this.db.all(`
      SELECT * FROM vods WHERE ${where}
      ORDER BY CASE WHEN name_key = ? THEN 0 ELSE 1 END, fetched_at DESC, vod_id
      LIMIT ? OFFSET ?
    `, [...params, key, limit, (page - 1) * limit]);
    return {
      page,
      pagecount: Math.max(1, Math.ceil(total / limit)),
      total,
      list: rows.map((row) => this.rowToVod(row)),
    };
  }

  async channelVods(rule = {}) {
    const limit = Math.min(Math.max(Number(rule.limit) || 120, 1), 200);
    const score = `CAST(json_extract(payload_json,'$.vod_score') AS REAL)`;
    const hits = `CAST(json_extract(payload_json,'$.vod_hits') AS INTEGER)`;
    const actor = `json_extract(payload_json,'$.vod_actor')`;
    const where = [];
    const params = [];
    let order = `${score} DESC, vod_id ASC`;

    if (rule.kind === 'score') {
      where.push(`${score} > 0`);
    } else if (rule.kind === 'praise') {
      where.push(`${score} >= 6`);
      order = `${hits} DESC, vod_id ASC`;
    } else if (rule.kind === 'hot') {
      where.push('1 = 1');
      order = `${hits} DESC, vod_id ASC`;
    } else if (rule.kind === 'latest') {
      where.push('1 = 1');
      order = `json_extract(payload_json,'$.vod_time') DESC, vod_id ASC`;
    } else if (rule.kind === 'type') {
      const typeIds = (rule.typeIds || []).slice(0, 12).map(text).filter(Boolean);
      if (!typeIds.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`type_id IN (${typeIds.map(() => '?').join(',')})`);
      for (const t of typeIds) params.push(t);
    } else if (rule.kind === 'classic') {
      const maxYear = Number(rule.maxYear) || 2015;
      where.push(`CAST(json_extract(payload_json,'$.vod_year') AS INTEGER) <= ?`);
      params.push(maxYear);
      where.push(`${score} > 0`);
    } else if (rule.kind === 'series') {
      const keywords = (rule.keywords || []).slice(0, 10);
      if (!keywords.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`(${keywords.map(() => `name_key LIKE ? ESCAPE '\\'`).join(' OR ')})`);
      for (const kw of keywords) params.push(likePattern(kw));
    } else if (rule.kind === 'star' || rule.kind === 'guess') {
      const actors = (rule.actors || (rule.actor ? [rule.actor] : [])).slice(0, 6);
      const typeIds = rule.kind === 'guess' ? (rule.typeIds || []).slice(0, 8) : [];
      const or = [];
      for (const _ of actors) or.push(`${actor} LIKE ? ESCAPE '\\'`);
      for (const a of actors) params.push(likePattern(a));
      if (typeIds.length) {
        or.push(`type_id IN (${typeIds.map(() => '?').join(',')})`);
        for (const t of typeIds) params.push(text(t));
      }
      if (!or.length) return { page: 1, pagecount: 1, total: 0, list: [] };
      where.push(`(${or.join(' OR ')})`);
      const exclude = (rule.exclude || []).slice(0, 30);
      if (exclude.length) {
        where.push(`vod_id NOT IN (${exclude.map(() => '?').join(',')})`);
        for (const id of exclude) params.push(text(id));
      }
    } else if (rule.kind === 'guoman') {
      where.push(`(type_id = '40' OR (type_id IN ('4','41','42','43') AND area LIKE '%大陆%'))`);
    } else {
      return { page: 1, pagecount: 1, total: 0, list: [] };
    }

    const rows = await this.db.all(`
      SELECT * FROM vods WHERE ${where.join(' AND ')}
      ORDER BY ${order} LIMIT ${limit}
    `, params);
    return { page: 1, pagecount: 1, total: rows.length, list: rows.map((row) => this.rowToVod(row)) };
  }

  async seedsInfo(ids) {
    const list = (Array.isArray(ids) ? ids : []).slice(0, 5).map(text).filter(Boolean);
    if (!list.length) return [];
    return await this.db.all(`
      SELECT vod_id, type_id, json_extract(payload_json,'$.vod_actor') AS actor
      FROM vods WHERE vod_id IN (${list.map(() => '?').join(',')})
    `, list);
  }

  async flushQueries() {
    const info = await this.db.run('DELETE FROM queries');
    return Number((info && info.changes) || 0);
  }

  async listCustomLiveSources() {
    return await this.db.all(
      'SELECT id, name, url, always, enabled, entry_count, updated_at FROM live_custom_sources ORDER BY id ASC',
    );
  }

  async addCustomLiveSource({ name, url, always = 0, entry_count = 0, payload = '' }) {
    const nowMs = Date.now();
    const cleanName = String(name || '').trim();
    const cleanUrl = String(url || '').trim();
    const cleanPayload = String(payload || '');
    const existing = await this.db.first('SELECT id FROM live_custom_sources WHERE name = ?', [cleanName]);
    if (existing) {
      await this.db.run(
        'UPDATE live_custom_sources SET url=?, always=?, enabled=1, entry_count=?, payload=?, updated_at=? WHERE id=?',
        [cleanUrl, always ? 1 : 0, entry_count, cleanPayload, nowMs, existing.id],
      );
      return await this.db.first('SELECT * FROM live_custom_sources WHERE id = ?', [existing.id]);
    }
    const info = await this.db.run(
      'INSERT INTO live_custom_sources (name, url, always, enabled, entry_count, payload, updated_at) VALUES (?,?,?,1,?,?,?)',
      [cleanName, cleanUrl, always ? 1 : 0, entry_count, cleanPayload, nowMs],
    );
    return await this.db.first('SELECT * FROM live_custom_sources WHERE id = ?', [Number(info.lastInsertRowid)]);
  }

  async updateCustomLiveSource(id, patch) {
    const row = await this.db.first('SELECT * FROM live_custom_sources WHERE id = ?', [Number(id)]);
    if (!row) return null;
    const merged = { ...row, ...patch, id: row.id, updated_at: Date.now() };
    await this.db.run(
      'UPDATE live_custom_sources SET name=?, url=?, always=?, enabled=?, entry_count=?, payload=?, updated_at=? WHERE id=?',
      [merged.name, merged.url, merged.always, merged.enabled, merged.entry_count, merged.payload || '', merged.updated_at, merged.id],
    );
    return await this.db.first('SELECT * FROM live_custom_sources WHERE id = ?', [merged.id]);
  }

  async deleteCustomLiveSource(id) {
    const info = await this.db.run('DELETE FROM live_custom_sources WHERE id = ?', [Number(id)]);
    return Number((info && info.changes) || 0);
  }

  async getEnabledCustomLiveSources() {
    const rows = await this.db.all(
      'SELECT name, url, always, payload FROM live_custom_sources WHERE enabled = 1 ORDER BY id ASC',
    );
    return rows.map((r) => ({ name: r.name, url: r.url, always: Boolean(r.always), payload: r.payload || '' }));
  }

  async close() {}
}

// ============ 管理存储（设置 / 广告 / 卡密 / 账号 / 订单 / 扫码 / 历史） ============

const ADMIN_DDL = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS ads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slot TEXT NOT NULL DEFAULT 'carousel',
    title TEXT NOT NULL DEFAULT '',
    image TEXT NOT NULL DEFAULT '',
    link TEXT NOT NULL DEFAULT '',
    sort INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS card_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    days INTEGER NOT NULL DEFAULT 30,
    status TEXT NOT NULL DEFAULT 'unused',
    note TEXT NOT NULL DEFAULT '',
    used_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_card_status ON card_keys (status, id)',
  `CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    permanent INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_login_at INTEGER,
    email TEXT,
    email_key TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    email_token TEXT,
    email_code TEXT,
    email_expires INTEGER,
    email_attempts INTEGER NOT NULL DEFAULT 0,
    email_sent_at INTEGER
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email_key) WHERE email_key IS NOT NULL',
  `CREATE TABLE IF NOT EXISTS account_tokens (
    token TEXT PRIMARY KEY,
    account_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ua TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT ''
  )`,
  'CREATE INDEX IF NOT EXISTS idx_account_tokens_account ON account_tokens (account_id)',
  `CREATE TABLE IF NOT EXISTS account_oauth (
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, subject)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_account_oauth_account ON account_oauth (account_id)',
  `CREATE TABLE IF NOT EXISTS card_devices (
    code TEXT NOT NULL,
    device_id TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    ua TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (code, device_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_card_devices_seen ON card_devices (code, last_seen)',
  `CREATE TABLE IF NOT EXISTS admin_sessions (
    token TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS manual_vods (
    vod_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    payload TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pay_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pay_id TEXT NOT NULL UNIQUE,
    order_id TEXT,
    type INTEGER NOT NULL DEFAULT 1,
    price TEXT NOT NULL DEFAULT '',
    really_price TEXT NOT NULL DEFAULT '',
    param TEXT NOT NULL DEFAULT '',
    notify_url TEXT NOT NULL DEFAULT '',
    return_url TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'unpaid',
    sign TEXT NOT NULL DEFAULT '',
    card_code TEXT,
    account_id INTEGER,
    days INTEGER NOT NULL DEFAULT 30,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_pay_state ON pay_orders (state, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_pay_account ON pay_orders (account_id)',
  `CREATE TABLE IF NOT EXISTS qr_sessions (
    id TEXT PRIMARY KEY,
    secret TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    account_id INTEGER,
    token TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_qr_expires ON qr_sessions (expires_at)',
  `CREATE TABLE IF NOT EXISTS watch_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    vod_id TEXT NOT NULL,
    vod_name TEXT NOT NULL DEFAULT '',
    pic TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    duration INTEGER NOT NULL DEFAULT 0,
    episode TEXT NOT NULL DEFAULT '',
    site TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    UNIQUE (account_id, vod_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_history_account ON watch_history (account_id, updated_at DESC)',
];

class D1AdminStore {
  constructor(db, { initialPassword } = {}) {
    this.db = db;
    this.initialPassword = initialPassword;
  }

  async init() {
    // 建表 + 补列 + 初始化设置合并为少量 D1 查询，冷启动第一请求也远离免费版单次调用查询上限。
    await this.db.batch(ADMIN_DDL.map((sql) => ({ sql })));
    const [cardInfo, accountInfo] = await this.db.batch([
      { sql: "SELECT name FROM pragma_table_info('card_keys')" },
      { sql: "SELECT name FROM pragma_table_info('accounts')" },
    ]);
    const cardCols = cardInfo.results.map((c) => c.name);
    const accountCols = accountInfo.results.map((c) => c.name);
    const alters = [];
    if (!cardCols.includes('account_id')) alters.push({ sql: 'ALTER TABLE card_keys ADD COLUMN account_id INTEGER' });
    alters.push({ sql: 'CREATE INDEX IF NOT EXISTS idx_card_account ON card_keys (account_id)' });
    const emailColumns = {
      email: 'TEXT',
      email_key: 'TEXT',
      email_verified: 'INTEGER NOT NULL DEFAULT 0',
      email_token: 'TEXT',
      email_code: 'TEXT',
      email_expires: 'INTEGER',
      email_attempts: 'INTEGER NOT NULL DEFAULT 0',
      email_sent_at: 'INTEGER',
    };
    for (const [name, type] of Object.entries(emailColumns)) {
      if (!accountCols.includes(name)) alters.push({ sql: `ALTER TABLE accounts ADD COLUMN ${name} ${type}` });
    }
    alters.push({ sql: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email_key) WHERE email_key IS NOT NULL' });
    try { await this.db.batch(alters); } catch { /* 补列失败不阻塞启动，读路径会给出具体错误 */ }
    // 补发历史注册账号的 7 天免费体验：已激活但从未设置到期时间的邮箱注册账号，按注册时间起算。
    await this.db.run(
      "UPDATE accounts SET expires_at = created_at + ? WHERE status='active' AND permanent=0 AND expires_at IS NULL AND email_verified=1",
      [REGISTER_TRIAL_DAYS * DAY_MS],
    );

    const settings = await this.db.all('SELECT key, value FROM settings');
    const existingKeys = new Set(settings.map((row) => row.key));
    const stmts = [];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      if (!existingKeys.has(key)) stmts.push({ sql: 'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', params: [key, value] });
    }
    if (!existingKeys.has('admin_password_hash')) {
      stmts.push({ sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', params: ['admin_password_hash', hashPassword(this.initialPassword || 'admin123')] });
    }
    if (stmts.length) await this.db.batch(stmts);
  }

  // ---- 设置 ----
  async getSettings() {
    const rows = await this.db.all('SELECT key, value FROM settings');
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
    if (entries.length) {
      await this.db.batch(entries.map(([key, value]) => ({
        sql: 'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)',
        params: [key, str(value, 8000)],
      })));
    }
    return await this.getSettings();
  }

  async verifyPassword(password) {
    const row = await this.db.first("SELECT value FROM settings WHERE key = 'admin_password_hash'");
    return !!(row && verifyPassword(password, row.value));
  }

  async setPassword(password) {
    await this.db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_password_hash', ?)", [hashPassword(password)]);
  }

  // ---- 手动影片 ----
  async listManualVods() {
    const rows = await this.db.all('SELECT payload FROM manual_vods ORDER BY updated_at DESC');
    return rows
      .map((row) => { try { return JSON.parse(row.payload); } catch { return null; } })
      .filter(Boolean);
  }

  async saveManualVod(vod = {}) {
    const id = str(vod.vod_id, 64);
    if (!id) throw new Error('缺少影片 ID');
    await this.db.run('INSERT OR REPLACE INTO manual_vods (vod_id, updated_at, payload) VALUES (?, ?, ?)', [id, now(), JSON.stringify(vod)]);
    return vod;
  }

  async deleteManualVod(id) {
    await this.db.run('DELETE FROM manual_vods WHERE vod_id = ?', [String(id || '')]);
    return true;
  }

  // ---- 会话 ----
  async createSession(ttlMs = 7 * 24 * 3600 * 1000) {
    const token = crypto.randomBytes(24).toString('hex');
    const created = now();
    await this.db.run('INSERT INTO admin_sessions (token, created_at, expires_at) VALUES (?, ?, ?)', [tokenHash(token), created, created + ttlMs]);
    await this.db.run('DELETE FROM admin_sessions WHERE expires_at < ?', [created]);
    return token;
  }

  async validateSession(token) {
    if (!token) return false;
    const row = await this.db.first('SELECT expires_at FROM admin_sessions WHERE token = ?', [tokenHash(token)]);
    return !!(row && row.expires_at > now());
  }

  async destroySession(token) {
    if (!token) return;
    await this.db.run('DELETE FROM admin_sessions WHERE token = ?', [tokenHash(token)]);
  }

  // ---- 广告 ----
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
    const where = slot && AD_SLOTS.has(slot) ? 'WHERE slot = ?' : '';
    const rows = await this.db.all(`SELECT * FROM ads ${where} ORDER BY sort ASC, id ASC`, where ? [slot] : []);
    return rows.map((row) => ({
      id: row.id,
      slot: row.slot,
      title: row.title,
      image: row.image,
      link: row.link,
      sort: row.sort,
      enabled: !!row.enabled,
      createdAt: row.created_at,
    }));
  }

  async publicAds(slot) {
    const settings = await this.getSettings();
    if (!settings.ads_enabled || settings.ads_enabled === '0') return [];
    const enabled = await this.db.all('SELECT * FROM ads WHERE slot = ? AND enabled = 1 ORDER BY sort ASC, id ASC', [slot]);
    const list = enabled.map((row) => ({ id: row.id, title: row.title, image: row.image, link: row.link }));
    return slot === 'carousel' ? list.slice(0, CAROUSEL_MAX) : list;
  }

  async createAd(input) {
    const ad = this.normalizeAd(input);
    if (ad.slot === 'carousel') {
      const row = await this.db.first("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1");
      if (((row && row.n) || 0) >= CAROUSEL_MAX) throw new Error(`轮播广告最多 ${CAROUSEL_MAX} 条，请先停用或删除旧广告`);
    }
    if (ad.slot === 'nav') {
      const row = await this.db.first("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1");
      if (((row && row.n) || 0) >= NAV_MAX) throw new Error(`导航广告最多 ${NAV_MAX} 条，请先停用或删除旧广告`);
    }
    const info = await this.db.run(
      'INSERT INTO ads (slot, title, image, link, sort, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, now()],
    );
    return { id: info.lastInsertRowid, ...ad, enabled: !!ad.enabled };
  }

  async updateAd(id, input) {
    const current = await this.db.first('SELECT * FROM ads WHERE id = ?', [Number(id)]);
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
    await this.db.run(
      'UPDATE ads SET slot = ?, title = ?, image = ?, link = ?, sort = ?, enabled = ? WHERE id = ?',
      [ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, Number(id)],
    );
    return { id: Number(id), ...ad, enabled: !!ad.enabled };
  }

  async deleteAd(id) {
    const info = await this.db.run('DELETE FROM ads WHERE id = ?', [Number(id)]);
    return info.changes > 0;
  }

  // ---- 卡密 ----
  async generateCards({ count, days, prefix, note } = {}) {
    const total = Math.max(1, Math.min(500, Math.trunc(Number(count) || 1)));
    const rawDays = Math.trunc(Number(days));
    const validDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(3650, rawDays)) : 30;
    const safePrefix = str(prefix, 8).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'QY';
    const codes = [];
    let guard = 0;
    while (codes.length < total && guard < total * 20) {
      const want = Math.min(total - codes.length, 20);
      const batchCodes = [];
      while (batchCodes.length < want) batchCodes.push(randomCode(safePrefix));
      const res = await this.db.batch(batchCodes.map((code) => ({
        sql: 'INSERT OR IGNORE INTO card_keys (code, days, status, note, created_at) VALUES (?, ?, ?, ?, ?)',
        params: [code, validDays, 'unused', str(note, 120), now()],
      })));
      res.forEach((r, i) => { if (r.changes) codes.push(batchCodes[i]); });
      guard += want;
    }
    return codes;
  }

  async listCards({ status, q, page = 1, pageSize = 20 } = {}) {
    const where = [];
    const params = [];
    if (CARD_STATUS.has(status)) { where.push('status = ?'); params.push(status); }
    const keyword = str(q, 40);
    if (keyword) { where.push('code LIKE ?'); params.push(`%${keyword.toUpperCase()}%`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || 20)));
    const current = Math.max(1, Math.trunc(Number(page) || 1));
    const countRow = await this.db.first(`SELECT count(*) AS n FROM card_keys ${clause}`, params);
    const total = (countRow && countRow.n) || 0;
    const rows = await this.db.all(
      `SELECT * FROM card_keys ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, size, (current - 1) * size],
    );
    return {
      total,
      page: current,
      pagecount: Math.max(1, Math.ceil(total / size)),
      list: rows.map((row) => {
        const exp = cardExpiry(row);
        return {
          id: row.id,
          code: row.code,
          days: row.days,
          status: row.status,
          note: row.note,
          usedAt: row.used_at,
          createdAt: row.created_at,
          expiresAt: exp,
          expired: row.status === 'used' && exp != null && exp <= now(),
        };
      }),
    };
  }

  async exportCards() {
    const rows = await this.db.all('SELECT * FROM card_keys ORDER BY id DESC');
    return rows.map((row) => {
      const exp = cardExpiry(row);
      return {
        code: row.code,
        days: row.days,
        status: row.status,
        note: row.note,
        usedAt: row.used_at,
        createdAt: row.created_at,
        expiresAt: exp,
        expired: row.status === 'used' && exp != null && exp <= now(),
      };
    });
  }

  async setCardStatus(id, status) {
    if (!CARD_STATUS.has(status)) throw new Error('非法状态');
    const info = await this.db.run('UPDATE card_keys SET status = ? WHERE id = ?', [status, Number(id)]);
    return info.changes > 0;
  }

  async deleteCard(id) {
    const row = await this.db.first('SELECT code FROM card_keys WHERE id = ?', [Number(id)]);
    const stmts = [];
    if (row) stmts.push({ sql: 'DELETE FROM card_devices WHERE code = ?', params: [row.code] });
    stmts.push({ sql: 'DELETE FROM card_keys WHERE id = ?', params: [Number(id)] });
    const res = await this.db.batch(stmts);
    return res[res.length - 1].changes > 0;
  }

  async createCard(code, days, accountId, note) {
    const nowMs = now();
    try {
      await this.db.run(
        'INSERT INTO card_keys (code, days, status, note, account_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [str(code, 40).toUpperCase(), normDays(days), 'unused', str(note, 200), accountId ? Number(accountId) : null, nowMs],
      );
      return true;
    } catch {
      return false;
    }
  }

  // ---------------- Pay orders ----------------
  async createPayOrder({ payId, orderId, type, price, param, notifyUrl, returnUrl, accountId, days }) {
    const nowMs = now();
    const info = await this.db.run(
      `INSERT INTO pay_orders (pay_id, order_id, type, price, really_price, param, notify_url, return_url, state, sign, card_code, account_id, days, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, 'unpaid', '', NULL, ?, ?, ?, ?)`,
      [
        str(payId, 64), orderId ? str(orderId, 64) : null, Number(type) || 1, str(price, 32), str(param, 2000),
        str(notifyUrl, 500), str(returnUrl, 500),
        accountId ? Number(accountId) : null, normDays(days), nowMs, nowMs,
      ],
    );
    return { id: info.lastInsertRowid };
  }

  async getPayOrderByPayId(payId) {
    return await this.db.first('SELECT * FROM pay_orders WHERE pay_id = ?', [str(payId, 64)]);
  }

  async getPayOrderByOrderId(orderId) {
    return await this.db.first('SELECT * FROM pay_orders WHERE order_id = ?', [str(orderId, 64)]);
  }

  async getLatestPayOrder(accountId) {
    if (!accountId) return null;
    return await this.db.first(
      'SELECT * FROM pay_orders WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 1',
      [Number(accountId)],
    );
  }

  async markPayOrderPaid(payId, reallyPrice, orderId, cardCode, accountId, days) {
    const nowMs = now();
    const row = await this.db.first('SELECT * FROM pay_orders WHERE pay_id = ?', [str(payId, 64)]);
    if (!row) throw new Error('支付订单不存在');
    if (row.state === 'paid') return row; // 幂等
    await this.db.run(
      `UPDATE pay_orders SET state='paid', really_price=?, order_id=COALESCE(?, order_id), card_code=?, account_id=COALESCE(?, account_id), days=?, updated_at=? WHERE pay_id=?`,
      [
        str(reallyPrice, 32), str(orderId, 64), str(cardCode, 64),
        accountId ? Number(accountId) : null, normDays(days), nowMs, str(payId, 64),
      ],
    );
    return row;
  }

  async verifyCard(code) {
    const row = await this.db.first('SELECT * FROM card_keys WHERE code = ?', [str(code, 40).toUpperCase()]);
    return assessCard(row, now());
  }

  async _legacyCardValid(code) {
    const key = str(code, 64).toUpperCase();
    if (!key) return false;
    const row = await this.db.first('SELECT * FROM card_keys WHERE code = ?', [key]);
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
    if (await this.db.first('SELECT 1 AS x FROM accounts WHERE username_key = ?', [key])) {
      throw new Error('用户名已存在');
    }
    if (requireEmail) {
      const exists = await this.db.first('SELECT status FROM accounts WHERE email_key = ?', [emailValue]);
      if (exists) throw new Error(exists.status === 'pending' ? '该邮箱已注册，请查收验证邮件或重新发送' : '该邮箱已被使用');
    }
    const keyCode = str(code, 64).toUpperCase();
    const card = keyCode ? await this._cardForActivation(keyCode) : null;
    const nowMs = now();
    const secrets = requireEmail ? verificationSecrets() : null;
    const status = requireEmail ? 'pending' : 'active';
    let accountId = 0;
    try {
      const info = await this.db.run(
        `INSERT INTO accounts
        (username, username_key, password_hash, status, permanent, expires_at, note, created_at,
         email, email_key, email_verified, email_token, email_code, email_expires, email_attempts, email_sent_at)
        VALUES (?, ?, ?, ?, 0, ?, '', ?, ?, ?, ?, ?, NULL, ?, 0, ?)`,
        [
          name, key, hashPassword(password), status, nowMs + REGISTER_TRIAL_DAYS * DAY_MS, nowMs,
          emailValue || null, emailValue || null, requireEmail ? 0 : 1,
          secrets ? secrets.tokenHash : null,
          secrets ? nowMs + verifyTtlMs : null,
          requireEmail ? nowMs : null,
        ],
      );
      accountId = Number(info.lastInsertRowid);
      if (secrets) {
        await this.db.run('UPDATE accounts SET email_code=? WHERE id=?', [codeHash(accountId, secrets.code), accountId]);
      }
      if (card) {
        const consumed = await this.db.run(
          `UPDATE card_keys SET status='used', used_at=?, account_id=?
           WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`,
          [nowMs, accountId, card.code],
        );
        if (!consumed.changes) throw new Error('激活码已被使用');
        const term = cardTerm(card.days, nowMs);
        await this.db.run('UPDATE accounts SET permanent=?, expires_at=? WHERE id=?', [term.permanent, term.expiresAt, accountId]);
      }
    } catch (error) {
      // D1 不支持交互式事务：建号后续步骤失败时回滚已插入的账号行。
      if (accountId) { try { await this.db.run('DELETE FROM accounts WHERE id=?', [accountId]); } catch {} }
      const message = String((error && error.message) || '');
      if (/email_key/i.test(message)) throw new Error('该邮箱已被使用');
      if (/UNIQUE|constraint/i.test(message)) throw new Error('用户名已存在');
      throw error;
    }
    return {
      account: await this.getAccount(accountId),
      token: requireEmail ? null : await this._issueToken(accountId, { ua, ip }),
      verify: secrets ? { token: secrets.token, code: secrets.code, expiresAt: nowMs + verifyTtlMs } : null,
    };
  }

  async loginAccount(username, password, { ua, ip } = {}) {
    const key = str(username, 64).toLowerCase();
    if (!key) throw new Error('请输入用户名');
    const row = await this.db.first('SELECT * FROM accounts WHERE username_key = ?', [key]);
    if (!row || !verifyPassword(password, row.password_hash)) throw new Error('用户名或密码错误');
    if (row.status === 'disabled') throw new Error('账号已停用');
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      const error = new Error('邮箱未验证，请查收验证邮件或重新发送');
      error.code = 'EMAIL_UNVERIFIED';
      error.email = row.email || '';
      throw error;
    }
    // 未激活或已过期也允许登录：登录后仅能进入个人中心填写激活码，片库等授权接口仍由 accountFromToken 拦截。
    await this.db.run('UPDATE accounts SET last_login_at=? WHERE id=?', [now(), row.id]);
    return { account: await this.getAccount(row.id), token: await this._issueToken(row.id, { ua, ip }) };
  }

  async _provisionOAuthAccount({ provider, subject, email }) {
    const emailValue = email || '';
    const channel = provider;
    const uidPart = String(subject).replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 8);
    const rawBase = emailValue ? emailValue.split('@')[0] : `${channel}_${uidPart}`;
    let base = rawBase.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    if (base.length < 3) base = `${channel}_user`.slice(0, 16);
    let username = base;
    let suffix = 0;
    while (await this.db.first('SELECT 1 AS x FROM accounts WHERE username_key = ?', [username.toLowerCase()])) {
      username = `${base}${suffix += 1}`;
    }
    const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
    const info = await this.db.run(
      `INSERT INTO accounts
      (username, username_key, password_hash, status, permanent, expires_at, note, created_at, email, email_key, email_verified)
      VALUES (?, ?, ?, 'active', 0, ?, '', ?, ?, ?, ?)`,
      [
        username, username.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, now(),
        emailValue || null, emailValue || null, emailValue ? 1 : 0,
      ],
    );
    return await this.db.first('SELECT * FROM accounts WHERE id = ?', [Number(info.lastInsertRowid)]);
  }

  async loginOAuthAccount({ provider, subject, email, emailVerified = false, ua, ip, autoProvision = false } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    const emailValue = emailVerified ? normalizeEmail(email) : '';
    let row = await this.db.first(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = ? AND o.subject = ?`,
      [prov, sub],
    );
    if (!row) {
      if (!emailValue && !autoProvision) {
        const error = new Error('第三方账号未提供已验证邮箱');
        error.code = 'OAUTH_NO_EMAIL';
        throw error;
      }
      if (emailValue) row = await this.db.first('SELECT * FROM accounts WHERE email_key = ?', [emailValue]);
      if (!row) row = await this._provisionOAuthAccount({ provider: prov, subject: sub, email: emailValue });
      await this.db.run(
        `INSERT OR IGNORE INTO account_oauth (provider, subject, account_id, email, created_at) VALUES (?, ?, ?, ?, ?)`,
        [prov, sub, Number(row.id), emailValue, now()],
      );
    }
    if (row.status === 'disabled') {
      const error = new Error('账号已停用');
      error.code = 'OAUTH_DISABLED';
      throw error;
    }
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      await this.db.run(
        `UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
         email_code=NULL, email_expires=NULL, email_attempts=0 WHERE id=?`,
        [Number(row.id)],
      );
      row = await this.db.first('SELECT * FROM accounts WHERE id = ?', [Number(row.id)]);
    }
    if (!accountUsable(row)) {
      const error = new Error('账号未激活或已过期，请使用激活码续期');
      error.code = 'OAUTH_NOT_ACTIVATED';
      throw error;
    }
    await this.db.run('UPDATE accounts SET last_login_at=? WHERE id=?', [now(), row.id]);
    return { account: await this.getAccount(row.id), token: await this._issueToken(row.id, { ua, ip }) };
  }

  // 统一账号 AICLAW ID（sso.aiclaw007.cn）登录：按 SSO uid 绑定本站账号，首次登录自动建号。
  // 用户名优先用统一账号用户名（重名加 _sso 后缀），试用期与第三方登录一致；老的本站同名账号不会被接管。
  async loginSsoAccount({ subject, username, ua, ip } = {}) {
    const sub = str(subject, 128);
    if (!sub) throw new Error('统一账号信息不完整');
    let row = await this.db.first(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = 'sso' AND o.subject = ?`,
      [sub],
    );
    if (!row) {
      const cleaned = str(username, 32).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 14);
      const seed = cleaned.length >= 3 ? cleaned : 'sso_user';
      let candidate = seed;
      let suffix = 0;
      while (await this.db.first('SELECT 1 AS x FROM accounts WHERE username_key = ?', [candidate.toLowerCase()])) {
        suffix += 1;
        candidate = `${seed.slice(0, 12)}_sso${suffix}`;
      }
      const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
      const info = await this.db.run(
        `INSERT INTO accounts
        (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
        VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`,
        [candidate, candidate.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, 'sso', now()],
      );
      const accountId = Number(info.lastInsertRowid);
      await this.db.run(
        `INSERT OR IGNORE INTO account_oauth (provider, subject, account_id, email, created_at) VALUES ('sso', ?, ?, '', ?)`,
        [sub, accountId, now()],
      );
      row = await this.db.first('SELECT * FROM accounts WHERE id = ?', [accountId]);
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
    await this.db.run('UPDATE accounts SET last_login_at=? WHERE id=?', [now(), row.id]);
    return { account: await this.getAccount(row.id), token: await this._issueToken(row.id, { ua, ip }) };
  }

  async findOAuthAccount(provider, subject) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) return null;
    return await this.db.first(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = ? AND o.subject = ?`,
      [prov, sub],
    );
  }

  async bindOAuthAccount({ provider, subject, email = '', accountId } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    const account = Number(accountId);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    if (!Number.isFinite(account) || account <= 0) throw new Error('请先登录本站账号');
    const owner = await this.db.first('SELECT * FROM accounts WHERE id = ?', [account]);
    if (!owner) throw new Error('账号不存在');
    const existing = await this.db.first('SELECT * FROM account_oauth WHERE provider = ? AND subject = ?', [prov, sub]);
    if (existing) {
      if (Number(existing.account_id) === account) return { provider: prov, subject: sub, accountId: account };
      const error = new Error('该第三方账号已绑定到其他本站账号');
      error.code = 'OAUTH_ALREADY_BOUND';
      throw error;
    }
    await this.db.run(
      'INSERT INTO account_oauth (provider, subject, account_id, email, created_at) VALUES (?, ?, ?, ?, ?)',
      [prov, sub, account, str(email, 120), now()],
    );
    return { provider: prov, subject: sub, accountId: account };
  }

  async listOAuthBindings(accountId) {
    const id = Number(accountId);
    if (!Number.isFinite(id) || id <= 0) return [];
    const rows = await this.db.all(
      `SELECT provider, subject, email, created_at FROM account_oauth
       WHERE account_id = ? ORDER BY created_at DESC`,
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
    const info = await this.db.run(
      'DELETE FROM account_oauth WHERE provider = ? AND subject = ? AND account_id = ?',
      [prov, sub, account],
    );
    if (!info || !info.changes) throw new Error('未找到该绑定记录');
    return { provider: prov, subject: sub };
  }

  async resendEmailVerification(accountId, verifyTtlMs = 30 * 60000) {
    const id = Number(accountId);
    const row = await this.db.first('SELECT * FROM accounts WHERE id = ?', [id]);
    if (!row) throw new Error('账号不存在');
    if (row.status !== 'pending') throw new Error('账号已激活，无需验证');
    const secrets = verificationSecrets();
    const nowMs = now();
    await this.db.run(
      `UPDATE accounts SET email_token=?, email_code=?, email_expires=?, email_attempts=0, email_sent_at=? WHERE id=?`,
      [secrets.tokenHash, codeHash(id, secrets.code), nowMs + verifyTtlMs, nowMs, id],
    );
    return { account: await this.getAccount(id), token: secrets.token, code: secrets.code, email: row.email || '' };
  }

  async findPendingByEmail(email) {
    const key = normalizeEmail(email);
    if (!key) return null;
    return await this.db.first("SELECT * FROM accounts WHERE email_key = ? AND status = 'pending'", [key]);
  }

  async _activateEmail(row) {
    // 邮箱验证通过即赠送 7 天免费体验；若注册时已用激活码/卡密开通，则保留原到期时间。
    await this.db.run(
      `UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
       email_code=NULL, email_expires=NULL, email_attempts=0,
       expires_at = CASE WHEN permanent=0 AND expires_at IS NULL THEN ? ELSE expires_at END
       WHERE id=?`,
      [now() + REGISTER_TRIAL_DAYS * DAY_MS, Number(row.id)],
    );
    return await this.getAccount(row.id);
  }

  async verifyEmailByToken(token, { ua, ip } = {}) {
    if (!token) throw new Error('验证链接无效或已过期');
    const row = await this.db.first(
      "SELECT * FROM accounts WHERE email_token = ? AND status = 'pending'",
      [tokenHash(String(token))],
    );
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
    const row = await this.db.first("SELECT * FROM accounts WHERE email_key = ? AND status = 'pending'", [key]);
    if (!row) throw new Error('验证码无效或账号已激活');
    if (Number(row.email_attempts) >= 8) throw new Error('尝试次数过多，请重新发送验证邮件');
    if (!row.email_expires || Number(row.email_expires) <= now()) throw new Error('验证码已过期，请重新发送验证邮件');
    if (codeHash(Number(row.id), value) !== row.email_code) {
      await this.db.run('UPDATE accounts SET email_attempts = email_attempts + 1 WHERE id=?', [Number(row.id)]);
      throw new Error('验证码不正确');
    }
    const account = await this._activateEmail(row);
    return { account, token: await this._issueToken(row.id, { ua, ip }) };
  }

  async renewAccount(accountId, code) {
    const id = Number(accountId);
    const account = await this.db.first('SELECT * FROM accounts WHERE id = ?', [id]);
    if (!account) throw new Error('账号不存在');
    if (account.status !== 'active') throw new Error('账号已停用');
    const card = await this._cardForActivation(code);
    const nowMs = now();
    const consumed = await this.db.run(
      `UPDATE card_keys SET status='used', used_at=?, account_id=?
       WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`,
      [nowMs, id, card.code],
    );
    if (!consumed.changes) throw new Error('激活码已被使用');
    if (!Number(card.days)) {
      await this.db.run('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?', [id]);
    } else if (Number(account.permanent) !== 1) {
      const base = Math.max(nowMs, Number(account.expires_at) || 0);
      await this.db.run('UPDATE accounts SET expires_at=? WHERE id=?', [base + Number(card.days) * DAY_MS, id]);
    }
    return await this.getAccount(id);
  }

  async _cardForActivation(code) {
    const key = str(code, 64).toUpperCase();
    if (!key) throw new Error('请输入激活码');
    const row = await this.db.first('SELECT * FROM card_keys WHERE code = ?', [key]);
    if (!row) throw new Error('激活码不存在');
    if (row.status === 'disabled') throw new Error('激活码已停用');
    if (row.status === 'used' && row.account_id != null) throw new Error('激活码已被使用');
    return row;
  }

  async _issueToken(accountId, { ua, ip } = {}) {
    const token = crypto.randomBytes(32).toString('hex');
    const created = now();
    await this.db.run(
      'INSERT INTO account_tokens (token, account_id, created_at, expires_at, ua, ip) VALUES (?, ?, ?, ?, ?, ?)',
      [tokenHash(token), Number(accountId), created, created + AUTH_TOKEN_TTL_MS, str(ua, 200), str(ip, 64)],
    );
    await this.db.run('DELETE FROM account_tokens WHERE expires_at < ?', [created]);
    return token;
  }

  // ---------------- 扫码登录会话 ----------------
  async createQrSession({ id, secret, ttlMs } = {}) {
    const created = now();
    const expiresAt = created + Math.min(600000, Math.max(60000, Number(ttlMs) || 180000));
    await this.db.run(
      `INSERT INTO qr_sessions (id, secret, status, account_id, token, created_at, expires_at)
       VALUES (?, ?, 'waiting', NULL, NULL, ?, ?)`,
      [str(id, 32), str(secret, 64), created, expiresAt],
    );
    await this.db.run('DELETE FROM qr_sessions WHERE expires_at < ?', [created]);
    return { id, secret, status: 'waiting', expiresAt };
  }

  async getQrSession(id) {
    const row = await this.db.first(
      `SELECT id, secret, status, account_id, token, created_at, expires_at
       FROM qr_sessions WHERE id = ?`,
      [str(id, 32)],
    );
    if (!row) return null;
    const view = {
      id: row.id,
      secret: row.secret,
      status: row.status,
      accountId: row.account_id == null ? null : Number(row.account_id),
      token: row.token || null,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
    };
    if (view.expiresAt < now()) view.status = 'expired';
    return view;
  }

  async markQrScanned(id, accountId) {
    const result = await this.db.run(
      `UPDATE qr_sessions SET status = 'scanned', account_id = ?
       WHERE id = ? AND status = 'waiting' AND expires_at > ?`,
      [Number(accountId), str(id, 32), now()],
    );
    return result.changes > 0;
  }

  async confirmQrSession(id, accountId, token) {
    const result = await this.db.run(
      `UPDATE qr_sessions SET status = 'confirmed', account_id = ?, token = ?
       WHERE id = ? AND account_id = ? AND status IN ('waiting', 'scanned') AND expires_at > ?`,
      [Number(accountId), str(token, 64), str(id, 32), Number(accountId), now()],
    );
    return result.changes > 0;
  }

  async consumeQrToken(id) {
    const row = await this.db.first('SELECT token, status, expires_at FROM qr_sessions WHERE id = ?', [str(id, 32)]);
    if (!row) return { status: 'expired', token: null };
    if (Number(row.expires_at) < now()) {
      await this.db.run('DELETE FROM qr_sessions WHERE id = ?', [str(id, 32)]);
      return { status: 'expired', token: null };
    }
    if (row.status !== 'confirmed' || !row.token) return { status: row.status, token: null };
    await this.db.run('DELETE FROM qr_sessions WHERE id = ?', [str(id, 32)]);
    return { status: 'confirmed', token: row.token };
  }

  // ---------------- 观看记录 ----------------
  async upsertHistory(accountId, item = {}) {
    const id = Number(accountId);
    const updated = now();
    await this.db.run(
      `INSERT INTO watch_history (account_id, vod_id, vod_name, pic, position, duration, episode, site, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, vod_id) DO UPDATE SET
         vod_name = excluded.vod_name, pic = excluded.pic, position = excluded.position,
         duration = excluded.duration, episode = excluded.episode, site = excluded.site,
         updated_at = excluded.updated_at`,
      [
        id,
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
    await this.db.run(
      `DELETE FROM watch_history WHERE account_id = ? AND id NOT IN (
        SELECT id FROM watch_history WHERE account_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100)`,
      [id, id],
    );
    return true;
  }

  async listHistory(accountId, limit = 60) {
    const size = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 60)));
    const rows = await this.db.all(
      `SELECT vod_id, vod_name, pic, position, duration, episode, site, updated_at
       FROM watch_history WHERE account_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?`,
      [Number(accountId), size],
    );
    return rows.map((row) => ({
      vodId: row.vod_id,
      name: row.vod_name,
      pic: row.pic,
      position: Number(row.position),
      duration: Number(row.duration),
      episode: row.episode,
      site: row.site,
      updatedAt: Number(row.updated_at),
    }));
  }

  async deleteHistory(accountId, vodId) {
    const info = await this.db.run(
      'DELETE FROM watch_history WHERE account_id = ? AND vod_id = ?',
      [Number(accountId), str(vodId, 64)],
    );
    return info.changes > 0;
  }

  async accountFromToken(token) {
    if (!token) return null;
    const row = await this.db.first(
      `SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
       WHERE t.token = ? AND t.expires_at > ?`,
      [tokenHash(token), now()],
    );
    return accountUsable(row) ? accountView(row) : null;
  }

  // 个人中心会话：只要求 token 有效且账号为 active，未激活/已过期账号也可读取自身信息与填写激活码。
  async sessionAccountFromToken(token) {
    if (!token) return null;
    const row = await this.db.first(
      `SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
       WHERE t.token = ? AND t.expires_at > ?`,
      [tokenHash(token), now()],
    );
    return row && row.status === 'active' ? accountView(row) : null;
  }

  async tokenStatus(token) {
    if (!token) return 'none';
    const row = await this.db.first('SELECT 1 AS x FROM account_tokens WHERE token = ? AND expires_at > ?', [tokenHash(token), now()]);
    return row ? 'known' : 'none';
  }

  async destroyAuthToken(token) {
    if (!token) return false;
    const info = await this.db.run('DELETE FROM account_tokens WHERE token = ?', [tokenHash(token)]);
    return info.changes > 0;
  }

  async getAccount(id) {
    return accountView(await this.db.first('SELECT * FROM accounts WHERE id = ?', [Number(id)]));
  }

  async listAccounts({ q, page = 1, pageSize = 20 } = {}) {
    const where = [];
    const params = [];
    const keyword = str(q, 40);
    if (keyword) {
      where.push('(username_key LIKE ? OR note LIKE ? OR email_key LIKE ?)');
      params.push(`%${keyword.toLowerCase()}%`, `%${keyword}%`, `%${keyword.toLowerCase()}%`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || 20)));
    const current = Math.max(1, Math.trunc(Number(page) || 1));
    const countRow = await this.db.first(`SELECT count(*) AS n FROM accounts ${clause}`, params);
    const total = (countRow && countRow.n) || 0;
    const rows = await this.db.all(
      `SELECT * FROM accounts ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, size, (current - 1) * size],
    );
    const accountIds = rows.map((row) => row.id);
    const cardsByAccount = new Map();
    if (accountIds.length) {
      const placeholders = accountIds.map(() => '?').join(',');
      const cardRows = await this.db.all(
        `SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id IN (${placeholders}) ORDER BY id DESC`,
        accountIds,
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

  async accountCards(accountId) {
    const rows = await this.db.all(
      'SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id = ? ORDER BY id DESC',
      [Math.trunc(Number(accountId))],
    );
    return rows.map(cardView);
  }

  async lookupCard(code) {
    const key = normalizeCardCode(code);
    if (!isValidCardCode(key)) return null;
    const row = await this.db.first('SELECT code, days, status, account_id FROM card_keys WHERE code = ?', [key]);
    if (!row) return null;
    return { code: row.code, days: Number(row.days), status: row.status, accountId: row.account_id == null ? null : Number(row.account_id) };
  }

  async addAccountCard(accountId, { code, days } = {}) {
    const id = Math.trunc(Number(accountId));
    const account = await this.db.first('SELECT id, permanent, expires_at AS expiresAt FROM accounts WHERE id = ?', [id]);
    if (!account) throw new Error('账号不存在');
    const inputCode = code ? normalizeCardCode(code) : '';
    if (inputCode && !isValidCardCode(inputCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const existing = inputCode ? await this.db.first('SELECT * FROM card_keys WHERE code = ?', [inputCode]) : null;
    if (existing) {
      if (existing.status === 'disabled') throw new Error('授权码已停用');
      if (existing.status === 'used' && existing.account_id != null) throw new Error('授权码已被使用');
      const cardDays = Number(existing.days) || 0;
      const nowMs = now();
      const consumed = await this.db.run(
        `UPDATE card_keys SET status='used', used_at=?, account_id=?
         WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`,
        [nowMs, id, existing.code],
      );
      if (!consumed.changes) throw new Error('授权码已被使用');
      if (!cardDays) {
        await this.db.run('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?', [id]);
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(nowMs, Number(account.expiresAt) || 0);
        await this.db.run('UPDATE accounts SET expires_at=? WHERE id=?', [base + cardDays * DAY_MS, id]);
      }
      const row = await this.db.first('SELECT expires_at AS expiresAt FROM accounts WHERE id = ?', [id]);
      return { code: existing.code, days: cardDays, expiresAt: row ? row.expiresAt : null, bound: true };
    }
    const renewDays = sanitizeRenewDays(days);
    const cardCode = inputCode || generateCardCode();
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    if (await this.db.first('SELECT 1 AS x FROM card_keys WHERE code = ?', [cardCode])) throw new Error('授权码已存在');
    const expiresAt = nextExpiry(account, renewDays, now());
    const nowMs = now();
    await this.db.batch([
      {
        sql: `INSERT INTO card_keys (code, days, status, note, used_at, account_id, created_at)
              VALUES (?, ?, 'used', '后台添加', ?, ?, ?)`,
        params: [cardCode, renewDays, nowMs, id, nowMs],
      },
      { sql: 'UPDATE accounts SET expires_at = ? WHERE id = ?', params: [expiresAt, id] },
    ]);
    return { code: cardCode, days: renewDays, expiresAt };
  }

  async updateAccountCard(accountId, cardId, { code } = {}) {
    const id = Math.trunc(Number(accountId));
    const cid = Math.trunc(Number(cardId));
    const cardCode = normalizeCardCode(code);
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const card = await this.db.first('SELECT id FROM card_keys WHERE id = ? AND account_id = ?', [cid, id]);
    if (!card) throw new Error('授权码不存在');
    const dup = await this.db.first('SELECT 1 AS x FROM card_keys WHERE code = ? AND id <> ?', [cardCode, cid]);
    if (dup) throw new Error('授权码已存在');
    await this.db.run('UPDATE card_keys SET code = ? WHERE id = ?', [cardCode, cid]);
    return { code: cardCode };
  }

  async createAccount({ username, password, days, note } = {}) {
    const name = str(username, 64);
    assertCredentials(name, password);
    const key = name.toLowerCase();
    if (await this.db.first('SELECT 1 AS x FROM accounts WHERE username_key = ?', [key])) throw new Error('用户名已存在');
    const hasDays = days !== undefined && days !== null && days !== '';
    const n = hasDays ? Math.max(0, Math.min(3650, Math.trunc(Number(days)))) : null;
    const permanent = n === 0 ? 1 : 0;
    const expiresAt = n == null || n === 0 ? null : now() + n * DAY_MS;
    const info = await this.db.run(
      `INSERT INTO accounts
       (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`,
      [name, key, hashPassword(password), permanent, expiresAt, str(note, 120), now()],
    );
    return await this.getAccount(info.lastInsertRowid);
  }

  async updateAccount(id, patch = {}) {
    const account = await this.db.first('SELECT * FROM accounts WHERE id = ?', [Number(id)]);
    if (!account) throw new Error('账号不存在');
    if (patch.status !== undefined) {
      if (!ACCOUNT_STATUS.has(patch.status)) throw new Error('非法状态');
      await this.db.run('UPDATE accounts SET status=? WHERE id=?', [patch.status, Number(id)]);
    }
    if (patch.note !== undefined) {
      await this.db.run('UPDATE accounts SET note=? WHERE id=?', [str(patch.note, 120), Number(id)]);
    }
    if (patch.password !== undefined && String(patch.password) !== '') {
      assertCredentials(account.username, patch.password);
      await this.db.run('UPDATE accounts SET password_hash=? WHERE id=?', [hashPassword(patch.password), Number(id)]);
      await this.db.run('DELETE FROM account_tokens WHERE account_id=?', [Number(id)]);
    }
    if (patch.days !== undefined && patch.days !== null && patch.days !== '') {
      const n = Math.max(0, Math.min(3650, Math.trunc(Number(patch.days))));
      if (!n) {
        await this.db.run('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?', [Number(id)]);
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(now(), Number(account.expires_at) || 0);
        await this.db.run('UPDATE accounts SET permanent=0, expires_at=? WHERE id=?', [base + n * DAY_MS, Number(id)]);
      }
    }
    return await this.getAccount(id);
  }

  async deleteAccount(id) {
    const accountId = Number(id);
    const res = await this.db.batch([
      { sql: 'DELETE FROM account_tokens WHERE account_id=?', params: [accountId] },
      { sql: 'DELETE FROM account_oauth WHERE account_id=?', params: [accountId] },
      { sql: 'UPDATE card_keys SET account_id=NULL WHERE account_id=?', params: [accountId] },
      { sql: 'DELETE FROM accounts WHERE id=?', params: [accountId] },
    ]);
    return res[res.length - 1].changes > 0;
  }

  async exportAccounts() {
    const rows = await this.db.all('SELECT * FROM accounts ORDER BY id DESC');
    return rows.map(accountView);
  }

  // ---- 概览 ----
  async overview() {
    const count = async (sql) => {
      try {
        const row = await this.db.first(sql);
        return Number((row && row.n) || 0);
      } catch { return 0; }
    };
    const cardStats = await this.db.all('SELECT status, count(*) AS n FROM card_keys GROUP BY status');
    const cards = { unused: 0, used: 0, disabled: 0 };
    for (const row of cardStats) if (row.status in cards) cards[row.status] = row.n;
    const accountsTotal = await count('SELECT count(*) AS n FROM accounts');
    const accountsDisabled = await count("SELECT count(*) AS n FROM accounts WHERE status = 'disabled'");
    const accountsActive = await count(`SELECT count(*) AS n FROM accounts
      WHERE status = 'active' AND (permanent = 1 OR (expires_at IS NOT NULL AND expires_at > ${now()}))`);
    const accountsPending = await count("SELECT count(*) AS n FROM accounts WHERE status = 'pending'");
    return {
      vods: await count('SELECT count(*) AS n FROM vods'),
      queries: await count('SELECT count(*) AS n FROM queries'),
      ads: await count('SELECT count(*) AS n FROM ads'),
      carousel: await count("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1"),
      navAds: await count("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1"),
      cards,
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

let d1SchemaReady = false;

// Workers 入口：每个请求都会调用 initStores，这里复用模块级标记避免重复建表。
export async function createD1Stores(env, { initialPassword } = {}) {
  const d1 = env && env.DB;
  if (!d1 || typeof d1.prepare !== 'function') throw new Error('Cloudflare 未配置 D1 绑定 DB');
  const db = wrap(d1);
  const catalogStore = new D1CatalogStore(db);
  const adminStore = new D1AdminStore(db, { initialPassword });
  if (!d1SchemaReady) {
    await catalogStore.initSchema();
    await adminStore.init();
    d1SchemaReady = true;
  }
  return { catalogStore, adminStore, backend: 'd1', close: async () => {} };
}

export { D1CatalogStore, D1AdminStore };