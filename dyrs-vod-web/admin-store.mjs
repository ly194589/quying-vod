// 趣影后台数据层：站点设置、广告位、卡密与管理员会话。
// 与目录库共用同一个 SQLite 文件，但独立建表，互不影响。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from './sqlite-compat.mjs';
import { hashPassword, verifyPassword } from './password.mjs';
import { nextExpiry, generateCardCode, normalizeCardCode, isValidCardCode, sanitizeRenewDays } from './card-renew.mjs';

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
const ACCOUNT_STATUS = new Set(['active', 'disabled']);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const AUTH_TOKEN_TTL_MS = Math.max(1, Number(process.env.AUTH_TOKEN_TTL_DAYS) || 180) * 86400000;

function now() {
  return Date.now();
}

function str(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// days === 0 表示永久，必须保留 0；仅缺省/非法值回落到 30 天。
function normDays(value, fallback = 30) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function randomCode(prefix = 'QY') {
  const seg = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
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

// 账号视图：不返回 password_hash；daysLeft 为 null 表示永久。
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

// 卡密天数换算账号有效期：0 天 = 永久。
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

export class AdminStore {
  constructor(filename, { initialPassword } = {}) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 2000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS ads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slot TEXT NOT NULL DEFAULT 'carousel',
        title TEXT NOT NULL DEFAULT '',
        image TEXT NOT NULL DEFAULT '',
        link TEXT NOT NULL DEFAULT '',
        sort INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS card_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        days INTEGER NOT NULL DEFAULT 30,
        status TEXT NOT NULL DEFAULT 'unused',
        note TEXT NOT NULL DEFAULT '',
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_card_status ON card_keys (status, id);
      CREATE TABLE IF NOT EXISTS accounts (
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
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email_key) WHERE email_key IS NOT NULL;
      CREATE TABLE IF NOT EXISTS account_tokens (
        token TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ua TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_account_tokens_account ON account_tokens (account_id);
      CREATE TABLE IF NOT EXISTS account_oauth (
        provider TEXT NOT NULL,
        subject TEXT NOT NULL,
        account_id INTEGER NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        PRIMARY KEY (provider, subject)
      );
      CREATE INDEX IF NOT EXISTS idx_account_oauth_account ON account_oauth (account_id);
      CREATE TABLE IF NOT EXISTS card_devices (
        code TEXT NOT NULL,
        device_id TEXT NOT NULL,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        ua TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (code, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_card_devices_seen ON card_devices (code, last_seen);
      CREATE TABLE IF NOT EXISTS admin_sessions (
        token TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manual_vods (
        vod_id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pay_orders (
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
      );
      CREATE INDEX IF NOT EXISTS idx_pay_state ON pay_orders (state, created_at);
      CREATE INDEX IF NOT EXISTS idx_pay_account ON pay_orders (account_id);
      CREATE TABLE IF NOT EXISTS qr_sessions (
        id TEXT PRIMARY KEY,
        secret TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'waiting',
        account_id INTEGER,
        token TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_qr_expires ON qr_sessions (expires_at);
      CREATE TABLE IF NOT EXISTS watch_history (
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
      );
      CREATE INDEX IF NOT EXISTS idx_history_account ON watch_history (account_id, updated_at DESC);
    `);

    // 旧库补列：card_keys.account_id 记录该激活码绑定的账号。
    const cardColumns = this.db.prepare('PRAGMA table_info(card_keys)').all().map((col) => col.name);
    if (!cardColumns.includes('account_id')) {
      this.db.exec('ALTER TABLE card_keys ADD COLUMN account_id INTEGER');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_card_account ON card_keys (account_id)');
    // 旧账号库补邮箱验证列（新增列默认未验证；老账号维持原状态）。
    const accountColumns = this.db.prepare('PRAGMA table_info(accounts)').all().map((col) => col.name);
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
      if (!accountColumns.includes(name)) this.db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${type}`);
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_email ON accounts (email_key) WHERE email_key IS NOT NULL');
    // 补发历史注册账号的 7 天免费体验：已激活但从未设置到期时间的邮箱注册账号，按注册时间起算。
    this.db.exec(`UPDATE accounts SET expires_at = created_at + ${REGISTER_TRIAL_DAYS * DAY_MS}
      WHERE status='active' AND permanent=0 AND expires_at IS NULL AND email_verified=1`);

    const insertSetting = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) insertSetting.run(key, value);

    const password = this.db.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get();
    if (!password || !password.value) {
      this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_password_hash', ?)")
        .run(hashPassword(initialPassword || 'admin123'));
    }
  }

  // ---- 设置 ----
  getSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const result = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      if (row.key === 'admin_password_hash') continue;
      result[row.key] = row.value;
    }
    return result;
  }

  updateSettings(patch = {}) {
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
    const stmt = this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    const tx = this.db.transaction((entries) => {
      for (const [key, value] of entries) stmt.run(key, str(value, 8000));
    });
    tx(Object.entries(patch).filter(([key]) => allowed.has(key)));
    return this.getSettings();
  }

  verifyPassword(password) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'admin_password_hash'").get();
    return !!(row && verifyPassword(password, row.value));
  }

  setPassword(password) {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('admin_password_hash', ?)")
      .run(hashPassword(password));
  }

  // ---- 手动影片 ----
  listManualVods() {
    const rows = this.db.prepare('SELECT payload FROM manual_vods ORDER BY updated_at DESC').all();
    return rows
      .map((row) => { try { return JSON.parse(row.payload); } catch { return null; } })
      .filter(Boolean);
  }

  saveManualVod(vod = {}) {
    const id = str(vod.vod_id, 64);
    if (!id) throw new Error('缺少影片 ID');
    this.db.prepare('INSERT OR REPLACE INTO manual_vods (vod_id, updated_at, payload) VALUES (?, ?, ?)')
      .run(id, now(), JSON.stringify(vod));
    return vod;
  }

  deleteManualVod(id) {
    this.db.prepare('DELETE FROM manual_vods WHERE vod_id = ?').run(String(id || ''));
    return true;
  }

  // ---- 会话 ----
  createSession(ttlMs = 7 * 24 * 3600 * 1000) {
    const token = crypto.randomBytes(24).toString('hex');
    const created = now();
    this.db.prepare('INSERT INTO admin_sessions (token, created_at, expires_at) VALUES (?, ?, ?)')
      .run(tokenHash(token), created, created + ttlMs);
    this.db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(created);
    return token;
  }

  validateSession(token) {
    if (!token) return false;
    const row = this.db.prepare('SELECT expires_at FROM admin_sessions WHERE token = ?').get(tokenHash(token));
    return !!(row && row.expires_at > now());
  }

  destroySession(token) {
    if (!token) return;
    this.db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(tokenHash(token));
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

  listAds(slot) {
    const where = slot && AD_SLOTS.has(slot) ? 'WHERE slot = ?' : '';
    const rows = this.db.prepare(`SELECT * FROM ads ${where} ORDER BY sort ASC, id ASC`).all(...(where ? [slot] : []));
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

  publicAds(slot) {
    if (!this.getSettings().ads_enabled || this.getSettings().ads_enabled === '0') return [];
    const enabled = this.db.prepare('SELECT * FROM ads WHERE slot = ? AND enabled = 1 ORDER BY sort ASC, id ASC')
      .all(slot);
    const list = enabled.map((row) => ({ id: row.id, title: row.title, image: row.image, link: row.link }));
    return slot === 'carousel' ? list.slice(0, CAROUSEL_MAX) : list;
  }

  createAd(input) {
    const ad = this.normalizeAd(input);
    if (ad.slot === 'carousel') {
      const count = this.db.prepare("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1").get().n;
      if (count >= CAROUSEL_MAX) throw new Error(`轮播广告最多 ${CAROUSEL_MAX} 条，请先停用或删除旧广告`);
    }
    if (ad.slot === 'nav') {
      const count = this.db.prepare("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1").get().n;
      if (count >= NAV_MAX) throw new Error(`导航广告最多 ${NAV_MAX} 条，请先停用或删除旧广告`);
    }
    const info = this.db.prepare('INSERT INTO ads (slot, title, image, link, sort, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, now());
    return { id: info.lastInsertRowid, ...ad, enabled: !!ad.enabled };
  }

  updateAd(id, input) {
    const current = this.db.prepare('SELECT * FROM ads WHERE id = ?').get(Number(id));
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
    this.db.prepare('UPDATE ads SET slot = ?, title = ?, image = ?, link = ?, sort = ?, enabled = ? WHERE id = ?')
      .run(ad.slot, ad.title, ad.image, ad.link, ad.sort, ad.enabled, Number(id));
    return { id: Number(id), ...ad, enabled: !!ad.enabled };
  }

  deleteAd(id) {
    return this.db.prepare('DELETE FROM ads WHERE id = ?').run(Number(id)).changes > 0;
  }

  // ---- 卡密 ----
  generateCards({ count, days, prefix, note } = {}) {
    const total = Math.max(1, Math.min(500, Math.trunc(Number(count) || 1)));
    const rawDays = Math.trunc(Number(days));
    const validDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(3650, rawDays)) : 30;
    const safePrefix = str(prefix, 8).replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'QY';
    const insert = this.db.prepare('INSERT INTO card_keys (code, days, status, note, created_at) VALUES (?, ?, ?, ?, ?)');
    const codes = [];
    const tx = this.db.transaction(() => {
      let guard = 0;
      while (codes.length < total && guard < total * 20) {
        guard += 1;
        const code = randomCode(safePrefix);
        try {
          insert.run(code, validDays, 'unused', str(note, 120), now());
          codes.push(code);
        } catch {
          // 极小概率重复，重新生成
        }
      }
    });
    tx();
    return codes;
  }

  listCards({ status, q, page = 1, pageSize = 20 } = {}) {
    const where = [];
    const params = [];
    if (CARD_STATUS.has(status)) { where.push('status = ?'); params.push(status); }
    const keyword = str(q, 40);
    if (keyword) { where.push('code LIKE ?'); params.push(`%${keyword.toUpperCase()}%`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const size = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || 20)));
    const current = Math.max(1, Math.trunc(Number(page) || 1));
    const total = this.db.prepare(`SELECT count(*) AS n FROM card_keys ${clause}`).get(...params).n;
    const rows = this.db.prepare(`SELECT * FROM card_keys ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, (current - 1) * size);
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

  exportCards() {
    return this.db.prepare('SELECT * FROM card_keys ORDER BY id DESC').all().map((row) => {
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

  setCardStatus(id, status) {
    if (!CARD_STATUS.has(status)) throw new Error('非法状态');
    return this.db.prepare('UPDATE card_keys SET status = ? WHERE id = ?').run(status, Number(id)).changes > 0;
  }

  deleteCard(id) {
    const row = this.db.prepare('SELECT code FROM card_keys WHERE id = ?').get(Number(id));
    const tx = this.db.transaction(() => {
      if (row) this.db.prepare('DELETE FROM card_devices WHERE code = ?').run(row.code);
      return this.db.prepare('DELETE FROM card_keys WHERE id = ?').run(Number(id)).changes > 0;
    });
    return tx();
  }

  // 为支付订单生成单张卡密并绑定账号。code 若重复则忽略。
  createCard(code, days, accountId, note) {
    const nowMs = now();
    const insert = this.db.prepare('INSERT INTO card_keys (code, days, status, note, account_id, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    try {
      insert.run(str(code, 40).toUpperCase(), normDays(days), 'unused', str(note, 200), accountId ? Number(accountId) : null, nowMs);
      return true;
    } catch {
      return false;
    }
  }

  // ---------------- Pay orders ----------------

  createPayOrder({ payId, orderId, type, price, param, notifyUrl, returnUrl, accountId, days }) {
    const nowMs = now();
    const stmt = this.db.prepare(
      `INSERT INTO pay_orders (pay_id, order_id, type, price, really_price, param, notify_url, return_url, state, sign, card_code, account_id, days, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, 'unpaid', '', NULL, ?, ?, ?, ?)`,
    );
    const info = stmt.run(
      str(payId, 64), orderId ? str(orderId, 64) : null, Number(type) || 1, str(price, 32), str(param, 2000),
      str(notifyUrl, 500), str(returnUrl, 500),
      accountId ? Number(accountId) : null, normDays(days), nowMs, nowMs,
    );
    return { id: info.lastInsertRowid };
  }

  getPayOrderByPayId(payId) {
    return this.db.prepare('SELECT * FROM pay_orders WHERE pay_id = ?').get(str(payId, 64)) || null;
  }

  getPayOrderByOrderId(orderId) {
    return this.db.prepare('SELECT * FROM pay_orders WHERE order_id = ?').get(str(orderId, 64)) || null;
  }

  // 查账号最近一笔订单：支付系统回跳时可能不携带订单号，用它兜底定位。
  getLatestPayOrder(accountId) {
    if (!accountId) return null;
    return this.db.prepare('SELECT * FROM pay_orders WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
      .get(Number(accountId)) || null;
  }

  markPayOrderPaid(payId, reallyPrice, orderId, cardCode, accountId, days) {
    const nowMs = now();
    const tx = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM pay_orders WHERE pay_id = ?').get(str(payId, 64));
      if (!row) throw new Error('支付订单不存在');
      if (row.state === 'paid') return row; // 幂等
      this.db.prepare(
        `UPDATE pay_orders SET state='paid', really_price=?, order_id=COALESCE(?, order_id), card_code=?, account_id=COALESCE(?, account_id), days=?, updated_at=? WHERE pay_id=?`,
      ).run(
        str(reallyPrice, 32), str(orderId, 64), str(cardCode, 64),
        accountId ? Number(accountId) : null, normDays(days), nowMs, str(payId, 64),
      );
      return row;
    });
    return tx();
  }

  // 查询卡密当前是否有效（不核销）。授权语义：未核销或已核销且在有效期内均有效。
  verifyCard(code) {
    const row = this.db.prepare('SELECT * FROM card_keys WHERE code = ?').get(str(code, 40).toUpperCase());
    return assessCard(row, now());
  }

  // 旧版 ?code= 过渡鉴权：卡密存在、未停用、且（未核销或未绑定账号）视为有效。
  // 已被账号认领的卡密不再能直接当登录凭证，强制迁移到 token。
  _legacyCardValid(code) {
    const key = str(code, 64).toUpperCase();
    if (!key) return false;
    const row = this.db.prepare('SELECT * FROM card_keys WHERE code = ?').get(key);
    if (!row || row.status === 'disabled') return false;
    if (row.status === 'used' && row.account_id != null) return false;
    const exp = cardExpiry(row);
    return exp == null || exp > now();
  }

  // ---- 账号 ----
  // 注册：校验用户名与邮箱，事务内建号；激活码可选（不填则先建未激活账号，登录后在个人中心填写激活码）。
  // 注册时若携带激活码，仍在事务内核销；需要邮箱验证时账号先置为 pending，验证后即可登录个人中心。
  registerAccount({ username, password, code, email, requireEmail = false, verifyTtlMs = 30 * 60000, ua, ip } = {}) {
    const name = str(username, 64);
    assertCredentials(name, password);
    const key = name.toLowerCase();
    const emailValue = normalizeEmail(email);
    if (requireEmail) assertEmail(emailValue);
    if (this.db.prepare('SELECT 1 AS x FROM accounts WHERE username_key = ?').get(key)) {
      throw new Error('用户名已存在');
    }
    if (requireEmail) {
      const exists = this.db.prepare('SELECT status FROM accounts WHERE email_key = ?').get(emailValue);
      if (exists) throw new Error(exists.status === 'pending' ? '该邮箱已注册，请查收验证邮件或重新发送' : '该邮箱已被使用');
    }
    const keyCode = str(code, 64).toUpperCase();
    const card = keyCode ? this._cardForActivation(keyCode) : null;
    const nowMs = now();
    const secrets = requireEmail ? verificationSecrets() : null;
    const status = requireEmail ? 'pending' : 'active';
    let accountId = 0;
    const tx = this.db.transaction(() => {
      const info = this.db.prepare(`INSERT INTO accounts
        (username, username_key, password_hash, status, permanent, expires_at, note, created_at,
         email, email_key, email_verified, email_token, email_code, email_expires, email_attempts, email_sent_at)
        VALUES (?, ?, ?, ?, 0, ?, '', ?, ?, ?, ?, ?, NULL, ?, 0, ?)`)
        .run(name, key, hashPassword(password), status, nowMs + REGISTER_TRIAL_DAYS * DAY_MS, nowMs,
          emailValue || null, emailValue || null, requireEmail ? 0 : 1,
          secrets ? secrets.tokenHash : null,
          secrets ? nowMs + verifyTtlMs : null,
          requireEmail ? nowMs : null);
      accountId = Number(info.lastInsertRowid);
      if (secrets) {
        this.db.prepare('UPDATE accounts SET email_code=? WHERE id=?').run(codeHash(accountId, secrets.code), accountId);
      }
      if (card) {
        const consumed = this.db.prepare(`UPDATE card_keys SET status='used', used_at=?, account_id=?
          WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`)
          .run(nowMs, accountId, card.code);
        if (!consumed.changes) throw new Error('激活码已被使用');
        const term = cardTerm(card.days, nowMs);
        this.db.prepare('UPDATE accounts SET permanent=?, expires_at=? WHERE id=?')
          .run(term.permanent, term.expiresAt, accountId);
      }
    });
    try {
      tx();
    } catch (error) {
      const message = String((error && error.message) || '');
      if (/email_key/i.test(message)) throw new Error('该邮箱已被使用');
      if (/UNIQUE|constraint/i.test(message)) throw new Error('用户名已存在');
      throw error;
    }
    return {
      account: this.getAccount(accountId),
      token: requireEmail ? null : this._issueToken(accountId, { ua, ip }),
      verify: secrets ? { token: secrets.token, code: secrets.code, expiresAt: nowMs + verifyTtlMs } : null,
    };
  }

  loginAccount(username, password, { ua, ip } = {}) {
    const key = str(username, 64).toLowerCase();
    if (!key) throw new Error('请输入用户名');
    const row = this.db.prepare('SELECT * FROM accounts WHERE username_key = ?').get(key);
    if (!row || !verifyPassword(password, row.password_hash)) throw new Error('用户名或密码错误');
    if (row.status === 'disabled') throw new Error('账号已停用');
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      const error = new Error('邮箱未验证，请查收验证邮件或重新发送');
      error.code = 'EMAIL_UNVERIFIED';
      error.email = row.email || '';
      throw error;
    }
    // 未激活或已过期也允许登录：登录后仅能进入个人中心填写激活码，片库等授权接口仍由 accountFromToken 拦截。
    this.db.prepare('UPDATE accounts SET last_login_at=? WHERE id=?').run(now(), row.id);
    return { account: this.getAccount(row.id), token: this._issueToken(row.id, { ua, ip }) };
  }

  // 第三方身份首次登录且未绑定账号时自动建号。
  // 有邮箱用邮箱前缀做用户名；没有邮箱时用「provider_uid 片段」。
  // 无邮箱时 email/email_key 必须为 NULL，否则多个空串会撞唯一索引。
  _provisionOAuthAccount({ provider, subject, email }) {
    const emailValue = email || '';
    const channel = provider;
    const uidPart = String(subject).replace(/[^A-Za-z0-9]/g, '').toLowerCase().slice(0, 8);
    const rawBase = emailValue ? emailValue.split('@')[0] : `${channel}_${uidPart}`;
    let base = rawBase.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    if (base.length < 3) base = `${channel}_user`.slice(0, 16);
    let username = base;
    let suffix = 0;
    while (this.db.prepare('SELECT 1 AS x FROM accounts WHERE username_key = ?').get(username.toLowerCase())) {
      username = `${base}${suffix += 1}`;
    }
    const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
    const info = this.db.prepare(`INSERT INTO accounts
      (username, username_key, password_hash, status, permanent, expires_at, note, created_at, email, email_key, email_verified)
      VALUES (?, ?, ?, 'active', 0, ?, '', ?, ?, ?, ?)`)
      .run(username, username.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, now(),
        emailValue || null, emailValue || null, emailValue ? 1 : 0);
    return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  // 第三方登录：已绑定身份直接登录；未绑定时按邮箱匹配已有账号，autoProvision 允许自动建号。
  loginOAuthAccount({ provider, subject, email, emailVerified = false, ua, ip, autoProvision = false } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    const emailValue = emailVerified ? normalizeEmail(email) : '';
    let row = this.db.prepare(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = ? AND o.subject = ?`,
    ).get(prov, sub);
    if (!row) {
      if (!emailValue && !autoProvision) {
        const error = new Error('第三方账号未提供已验证邮箱');
        error.code = 'OAUTH_NO_EMAIL';
        throw error;
      }
      if (emailValue) row = this.db.prepare('SELECT * FROM accounts WHERE email_key = ?').get(emailValue);
      if (!row) row = this._provisionOAuthAccount({ provider: prov, subject: sub, email: emailValue });
      this.db.prepare(`INSERT OR IGNORE INTO account_oauth
        (provider, subject, account_id, email, created_at) VALUES (?, ?, ?, ?, ?)`)
        .run(prov, sub, Number(row.id), emailValue, now());
    }
    if (row.status === 'disabled') {
      const error = new Error('账号已停用');
      error.code = 'OAUTH_DISABLED';
      throw error;
    }
    // 第三方已证明邮箱归属：同邮箱的 pending 账号直接完成邮箱验证。
    if (row.status === 'pending' || (row.email && Number(row.email_verified) !== 1)) {
      this.db.prepare(`UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
        email_code=NULL, email_expires=NULL, email_attempts=0 WHERE id=?`).run(Number(row.id));
      row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(row.id));
    }
    if (!accountUsable(row)) {
      const error = new Error('账号未激活或已过期，请使用激活码续期');
      error.code = 'OAUTH_NOT_ACTIVATED';
      throw error;
    }
    this.db.prepare('UPDATE accounts SET last_login_at=? WHERE id=?').run(now(), row.id);
    return { account: this.getAccount(row.id), token: this._issueToken(row.id, { ua, ip }) };
  }

  // 统一账号 AICLAW ID（sso.aiclaw007.cn）登录：按 SSO uid 绑定本站账号，首次登录自动建号。
  // 建号规则：用户名优先用统一账号用户名，重名则追加 _sso 后缀；试用期与第三方登录一致（OAUTH_TRIAL_DAYS 天）。
  // 老的本站账号不会被同名统一账号接管，必须走各自的绑定关系（account_oauth.provider = 'sso'）。
  loginSsoAccount({ subject, username, ua, ip } = {}) {
    const sub = str(subject, 128);
    if (!sub) throw new Error('统一账号信息不完整');
    let row = this.db.prepare(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = 'sso' AND o.subject = ?`,
    ).get(sub);
    if (!row) {
      const base = str(username, 32).toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 14) || 'sso_user';
      const seed = base.length >= 3 ? base : 'sso_user';
      let candidate = seed;
      let suffix = 0;
      while (this.db.prepare('SELECT 1 AS x FROM accounts WHERE username_key = ?').get(candidate.toLowerCase())) {
        suffix += 1;
        candidate = `${seed.slice(0, 12)}_sso${suffix}`;
      }
      const passwordHash = hashPassword(crypto.randomBytes(32).toString('hex'));
      const info = this.db.prepare(`INSERT INTO accounts
        (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
        VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`)
        .run(candidate, candidate.toLowerCase(), passwordHash, now() + OAUTH_TRIAL_DAYS * DAY_MS, 'sso', now());
      const accountId = Number(info.lastInsertRowid);
      this.db.prepare(`INSERT OR IGNORE INTO account_oauth (provider, subject, account_id, email, created_at)
        VALUES ('sso', ?, ?, '', ?)`).run(sub, accountId, now());
      row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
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
    this.db.prepare('UPDATE accounts SET last_login_at=? WHERE id=?').run(now(), row.id);
    return { account: this.getAccount(row.id), token: this._issueToken(row.id, { ua, ip }) };
  }

  // 第三方身份绑定：记录第三方身份与本站账号的对应关系，登录时按绑定直接登录，账号面板可解绑。
  findOAuthAccount(provider, subject) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    if (!prov || !sub) return null;
    return this.db.prepare(
      `SELECT a.* FROM account_oauth o JOIN accounts a ON a.id = o.account_id
       WHERE o.provider = ? AND o.subject = ?`,
    ).get(prov, sub) || null;
  }

  bindOAuthAccount({ provider, subject, email = '', accountId } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    const account = Number(accountId);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    if (!Number.isFinite(account) || account <= 0) throw new Error('请先登录本站账号');
    const owner = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(account);
    if (!owner) throw new Error('账号不存在');
    const existing = this.db.prepare('SELECT * FROM account_oauth WHERE provider = ? AND subject = ?').get(prov, sub);
    if (existing) {
      if (Number(existing.account_id) === account) return { provider: prov, subject: sub, accountId: account };
      const error = new Error('该第三方账号已绑定到其他本站账号');
      error.code = 'OAUTH_ALREADY_BOUND';
      throw error;
    }
    this.db.prepare(`INSERT INTO account_oauth (provider, subject, account_id, email, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(prov, sub, account, str(email, 120), now());
    return { provider: prov, subject: sub, accountId: account };
  }

  listOAuthBindings(accountId) {
    const id = Number(accountId);
    if (!Number.isFinite(id) || id <= 0) return [];
    return this.db.prepare(
      `SELECT provider, subject, email, created_at FROM account_oauth
       WHERE account_id = ? ORDER BY created_at DESC`,
    ).all(id).map((row) => ({
      provider: String(row.provider || ''),
      subject: String(row.subject || ''),
      email: String(row.email || ''),
      createdAt: Number(row.created_at) || 0,
    }));
  }

  unbindOAuthAccount({ provider, subject, accountId } = {}) {
    const prov = oauthProviderKey(provider);
    const sub = str(subject, 128);
    const account = Number(accountId);
    if (!prov || !sub) throw new Error('第三方账号信息不完整');
    const info = this.db.prepare(
      'DELETE FROM account_oauth WHERE provider = ? AND subject = ? AND account_id = ?',
    ).run(prov, sub, account);
    if (!info || !info.changes) throw new Error('未找到该绑定记录');
    return { provider: prov, subject: sub };
  }

  resendEmailVerification(accountId, verifyTtlMs = 30 * 60000) {
    const id = Number(accountId);
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!row) throw new Error('账号不存在');
    if (row.status !== 'pending') throw new Error('账号已激活，无需验证');
    const secrets = verificationSecrets();
    const nowMs = now();
    this.db.prepare(`UPDATE accounts SET email_token=?, email_code=?, email_expires=?,
      email_attempts=0, email_sent_at=? WHERE id=?`)
      .run(secrets.tokenHash, codeHash(id, secrets.code), nowMs + verifyTtlMs, nowMs, id);
    return { account: this.getAccount(id), token: secrets.token, code: secrets.code, email: row.email || '' };
  }

  findPendingByEmail(email) {
    const key = normalizeEmail(email);
    if (!key) return null;
    return this.db.prepare("SELECT * FROM accounts WHERE email_key = ? AND status = 'pending'").get(key) || null;
  }

  _activateEmail(row) {
    // 邮箱验证通过即赠送 7 天免费体验；若注册时已用激活码/卡密开通，则保留原到期时间。
    this.db.prepare(`UPDATE accounts SET status='active', email_verified=1, email_token=NULL,
      email_code=NULL, email_expires=NULL, email_attempts=0,
      expires_at = CASE WHEN permanent=0 AND expires_at IS NULL THEN ? ELSE expires_at END
      WHERE id=?`).run(now() + REGISTER_TRIAL_DAYS * DAY_MS, Number(row.id));
    return this.getAccount(row.id);
  }

  verifyEmailByToken(token, { ua, ip } = {}) {
    if (!token) throw new Error('验证链接无效或已过期');
    const row = this.db.prepare("SELECT * FROM accounts WHERE email_token = ? AND status = 'pending'")
      .get(tokenHash(String(token)));
    if (!row || !row.email_expires || Number(row.email_expires) <= now()) {
      throw new Error('验证链接无效或已过期，请重新发送验证邮件');
    }
    const account = this._activateEmail(row);
    return { account, token: this._issueToken(row.id, { ua, ip }) };
  }

  verifyEmailByCode(email, code, { ua, ip } = {}) {
    const key = normalizeEmail(email);
    const value = str(code, 12).replace(/\s+/g, '');
    if (!key || !/^\d{6}$/.test(value)) throw new Error('请输入 6 位邮箱验证码');
    const row = this.db.prepare("SELECT * FROM accounts WHERE email_key = ? AND status = 'pending'").get(key);
    if (!row) throw new Error('验证码无效或账号已激活');
    if (Number(row.email_attempts) >= 8) throw new Error('尝试次数过多，请重新发送验证邮件');
    if (!row.email_expires || Number(row.email_expires) <= now()) throw new Error('验证码已过期，请重新发送验证邮件');
    if (codeHash(Number(row.id), value) !== row.email_code) {
      this.db.prepare('UPDATE accounts SET email_attempts = email_attempts + 1 WHERE id=?').run(Number(row.id));
      throw new Error('验证码不正确');
    }
    const account = this._activateEmail(row);
    return { account, token: this._issueToken(row.id, { ua, ip }) };
  }

  // 续期：核销一张新卡密，在「当前到期时间与现在」的较晚者上顺延。
  renewAccount(accountId, code) {
    const id = Number(accountId);
    const account = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!account) throw new Error('账号不存在');
    if (account.status !== 'active') throw new Error('账号已停用');
    const card = this._cardForActivation(code);
    const nowMs = now();
    const tx = this.db.transaction(() => {
      const consumed = this.db.prepare(`UPDATE card_keys SET status='used', used_at=?, account_id=?
        WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`)
        .run(nowMs, id, card.code);
      if (!consumed.changes) throw new Error('激活码已被使用');
      if (!Number(card.days)) {
        this.db.prepare('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?').run(id);
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(nowMs, Number(account.expires_at) || 0);
        this.db.prepare('UPDATE accounts SET expires_at=? WHERE id=?').run(base + Number(card.days) * DAY_MS, id);
      }
    });
    tx();
    return this.getAccount(id);
  }

  _cardForActivation(code) {
    const key = str(code, 64).toUpperCase();
    if (!key) throw new Error('请输入激活码');
    const row = this.db.prepare('SELECT * FROM card_keys WHERE code = ?').get(key);
    if (!row) throw new Error('激活码不存在');
    if (row.status === 'disabled') throw new Error('激活码已停用');
    if (row.status === 'used' && row.account_id != null) throw new Error('激活码已被使用');
    return row;
  }

  _issueToken(accountId, { ua, ip } = {}) {
    const token = crypto.randomBytes(32).toString('hex');
    const created = now();
    this.db.prepare('INSERT INTO account_tokens (token, account_id, created_at, expires_at, ua, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(tokenHash(token), Number(accountId), created, created + AUTH_TOKEN_TTL_MS, str(ua, 200), str(ip, 64));
    this.db.prepare('DELETE FROM account_tokens WHERE expires_at < ?').run(created);
    return token;
  }

  // ---------------- 扫码登录会话 ----------------

  createQrSession({ id, secret, ttlMs } = {}) {
    const created = now();
    const expiresAt = created + Math.min(600000, Math.max(60000, Number(ttlMs) || 180000));
    this.db.prepare(`INSERT INTO qr_sessions (id, secret, status, account_id, token, created_at, expires_at)
      VALUES (?, ?, 'waiting', NULL, NULL, ?, ?)`).run(str(id, 32), str(secret, 64), created, expiresAt);
    this.db.prepare('DELETE FROM qr_sessions WHERE expires_at < ?').run(created);
    return { id, secret, status: 'waiting', expiresAt };
  }

  getQrSession(id) {
    const row = this.db.prepare(`SELECT id, secret, status, account_id, token, created_at, expires_at
      FROM qr_sessions WHERE id = ?`).get(str(id, 32));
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

  markQrScanned(id, accountId) {
    const result = this.db.prepare(`UPDATE qr_sessions SET status = 'scanned', account_id = ?
      WHERE id = ? AND status = 'waiting' AND expires_at > ?`).run(Number(accountId), str(id, 32), now());
    return result.changes > 0;
  }

  confirmQrSession(id, accountId, token) {
    const result = this.db.prepare(`UPDATE qr_sessions SET status = 'confirmed', account_id = ?, token = ?
      WHERE id = ? AND account_id = ? AND status IN ('waiting', 'scanned') AND expires_at > ?`)
      .run(Number(accountId), str(token, 64), str(id, 32), Number(accountId), now());
    return result.changes > 0;
  }

  consumeQrToken(id) {
    const row = this.db.prepare('SELECT token, status, expires_at FROM qr_sessions WHERE id = ?').get(str(id, 32));
    if (!row) return { status: 'expired', token: null };
    if (Number(row.expires_at) < now()) {
      this.db.prepare('DELETE FROM qr_sessions WHERE id = ?').run(str(id, 32));
      return { status: 'expired', token: null };
    }
    if (row.status !== 'confirmed' || !row.token) return { status: row.status, token: null };
    this.db.prepare('DELETE FROM qr_sessions WHERE id = ?').run(str(id, 32));
    return { status: 'confirmed', token: row.token };
  }

  // ---------------- 观看记录 ----------------

  upsertHistory(accountId, item = {}) {
    const id = Number(accountId);
    const updated = now();
    this.db.prepare(`INSERT INTO watch_history (account_id, vod_id, vod_name, pic, position, duration, episode, site, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account_id, vod_id) DO UPDATE SET
        vod_name = excluded.vod_name, pic = excluded.pic, position = excluded.position,
        duration = excluded.duration, episode = excluded.episode, site = excluded.site,
        updated_at = excluded.updated_at`).run(
      id,
      str(item.vodId, 64),
      str(item.name, 200),
      str(item.pic, 500),
      Math.max(0, Math.trunc(Number(item.position) || 0)),
      Math.max(0, Math.trunc(Number(item.duration) || 0)),
      str(item.episode, 32),
      str(item.site, 16),
      updated,
    );
    this.db.prepare(`DELETE FROM watch_history WHERE account_id = ? AND id NOT IN (
      SELECT id FROM watch_history WHERE account_id = ? ORDER BY updated_at DESC, id DESC LIMIT 100)`).run(id, id);
    return true;
  }

  listHistory(accountId, limit = 60) {
    const size = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 60)));
    return this.db.prepare(`SELECT vod_id, vod_name, pic, position, duration, episode, site, updated_at
      FROM watch_history WHERE account_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?`)
      .all(Number(accountId), size)
      .map((row) => ({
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

  deleteHistory(accountId, vodId) {
    return this.db.prepare('DELETE FROM watch_history WHERE account_id = ? AND vod_id = ?')
      .run(Number(accountId), str(vodId, 64)).changes > 0;
  }

  accountFromToken(token) {
    if (!token) return null;
    const row = this.db.prepare(`SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
      WHERE t.token = ? AND t.expires_at > ?`).get(tokenHash(token), now());
    return accountUsable(row) ? accountView(row) : null;
  }

  // 个人中心会话：只要求 token 有效且账号为 active，未激活/已过期账号也可读取自身信息与填写激活码。
  sessionAccountFromToken(token) {
    if (!token) return null;
    const row = this.db.prepare(`SELECT a.* FROM account_tokens t JOIN accounts a ON a.id = t.account_id
      WHERE t.token = ? AND t.expires_at > ?`).get(tokenHash(token), now());
    return row && row.status === 'active' ? accountView(row) : null;
  }

  // token 是否仍然存在（有效期内）：用于区分「未登录」与「账号未授权」。
  tokenStatus(token) {
    if (!token) return 'none';
    const row = this.db.prepare('SELECT 1 AS x FROM account_tokens WHERE token = ? AND expires_at > ?')
      .get(tokenHash(token), now());
    return row ? 'known' : 'none';
  }

  destroyAuthToken(token) {
    if (!token) return false;
    return this.db.prepare('DELETE FROM account_tokens WHERE token = ?').run(tokenHash(token)).changes > 0;
  }

  getAccount(id) {
    return accountView(this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(id)));
  }

  listAccounts({ q, page = 1, pageSize = 20 } = {}) {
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
    const total = this.db.prepare(`SELECT count(*) AS n FROM accounts ${clause}`).get(...params).n;
    const rows = this.db.prepare(`SELECT * FROM accounts ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, size, (current - 1) * size);
    // 批量带出每个账号绑定的授权码（后台账号页内嵌管理用）
    const accountIds = rows.map((row) => row.id);
    const cardsByAccount = new Map();
    if (accountIds.length) {
      const placeholders = accountIds.map(() => '?').join(',');
      const cardRows = this.db.prepare(
        `SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id IN (${placeholders}) ORDER BY id DESC`,
      ).all(...accountIds);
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

  // 前台账号中心用：列出某账号绑定的授权码。
  accountCards(accountId) {
    return this.db.prepare(
      'SELECT id, code, days, status, note, created_at, account_id FROM card_keys WHERE account_id = ? ORDER BY id DESC',
    ).all(Math.trunc(Number(accountId))).map(cardView);
  }

  // 后台添加授权码前查询：按归一化 code 精确查卡密（不核销）。
  lookupCard(code) {
    const key = normalizeCardCode(code);
    if (!isValidCardCode(key)) return null;
    const row = this.db.prepare('SELECT code, days, status, account_id FROM card_keys WHERE code = ?').get(key);
    if (!row) return null;
    return { code: row.code, days: Number(row.days), status: row.status, accountId: row.account_id == null ? null : Number(row.account_id) };
  }

  // 给账号添加授权码：code 已存在时直接绑定，并按该卡密自身天数续期；
  // 留空或新 code 时新建卡密，按 days 续期。
  addAccountCard(accountId, { code, days } = {}) {
    const id = Math.trunc(Number(accountId));
    const account = this.db.prepare('SELECT id, permanent, expires_at AS expiresAt FROM accounts WHERE id = ?').get(id);
    if (!account) throw new Error('账号不存在');
    const inputCode = code ? normalizeCardCode(code) : '';
    if (inputCode && !isValidCardCode(inputCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const existing = inputCode ? this.db.prepare('SELECT * FROM card_keys WHERE code = ?').get(inputCode) : null;
    if (existing) {
      if (existing.status === 'disabled') throw new Error('授权码已停用');
      if (existing.status === 'used' && existing.account_id != null) throw new Error('授权码已被使用');
      // 按卡密自身天数续期：0 = 永久
      const cardDays = Number(existing.days) || 0;
      const nowMs = now();
      this.db.transaction(() => {
        const consumed = this.db.prepare(
          `UPDATE card_keys SET status='used', used_at=?, account_id=?
           WHERE code=? AND (status='unused' OR (status='used' AND account_id IS NULL))`,
        ).run(nowMs, id, existing.code);
        if (!consumed.changes) throw new Error('授权码已被使用');
        if (!cardDays) {
          this.db.prepare('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?').run(id);
        } else if (Number(account.permanent) !== 1) {
          const base = Math.max(nowMs, Number(account.expiresAt) || 0);
          this.db.prepare('UPDATE accounts SET expires_at=? WHERE id=?').run(base + cardDays * DAY_MS, id);
        }
      })();
      const expiresAt = this.db.prepare('SELECT expires_at AS expiresAt FROM accounts WHERE id = ?').get(id).expiresAt;
      return { code: existing.code, days: cardDays, expiresAt, bound: true };
    }
    const renewDays = sanitizeRenewDays(days);
    const cardCode = inputCode || generateCardCode();
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    if (this.db.prepare('SELECT 1 AS x FROM card_keys WHERE code = ?').get(cardCode)) throw new Error('授权码已存在');
    const expiresAt = nextExpiry(account, renewDays, now());
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO card_keys (code, days, status, note, used_at, account_id, created_at)
         VALUES (?, ?, 'used', '后台添加', ?, ?, ?)`,
      ).run(cardCode, renewDays, now(), id, now());
      this.db.prepare('UPDATE accounts SET expires_at = ? WHERE id = ?').run(expiresAt, id);
    })();
    return { code: cardCode, days: renewDays, expiresAt };
  }

  // 修改账号下某张授权码的值（唯一性校验，天数不变）。
  updateAccountCard(accountId, cardId, { code } = {}) {
    const id = Math.trunc(Number(accountId));
    const cid = Math.trunc(Number(cardId));
    const cardCode = normalizeCardCode(code);
    if (!isValidCardCode(cardCode)) throw new Error('授权码格式不正确（4-64 位字母数字）');
    const card = this.db.prepare('SELECT id FROM card_keys WHERE id = ? AND account_id = ?').get(cid, id);
    if (!card) throw new Error('授权码不存在');
    const dup = this.db.prepare('SELECT 1 AS x FROM card_keys WHERE code = ? AND id <> ?').get(cardCode, cid);
    if (dup) throw new Error('授权码已存在');
    this.db.prepare('UPDATE card_keys SET code = ? WHERE id = ?').run(cardCode, cid);
    return { code: cardCode };
  }

  createAccount({ username, password, days, note } = {}) {
    const name = str(username, 64);
    assertCredentials(name, password);
    const key = name.toLowerCase();
    if (this.db.prepare('SELECT 1 AS x FROM accounts WHERE username_key = ?').get(key)) throw new Error('用户名已存在');
    const hasDays = days !== undefined && days !== null && days !== '';
    const n = hasDays ? Math.max(0, Math.min(3650, Math.trunc(Number(days)))) : null;
    const permanent = n === 0 ? 1 : 0;
    const expiresAt = n == null || n === 0 ? null : now() + n * DAY_MS;
    const info = this.db.prepare(`INSERT INTO accounts
      (username, username_key, password_hash, status, permanent, expires_at, note, created_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`)
      .run(name, key, hashPassword(password), permanent, expiresAt, str(note, 120), now());
    return this.getAccount(info.lastInsertRowid);
  }

  updateAccount(id, patch = {}) {
    const account = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(Number(id));
    if (!account) throw new Error('账号不存在');
    if (patch.status !== undefined) {
      if (!ACCOUNT_STATUS.has(patch.status)) throw new Error('非法状态');
      this.db.prepare('UPDATE accounts SET status=? WHERE id=?').run(patch.status, Number(id));
    }
    if (patch.note !== undefined) {
      this.db.prepare('UPDATE accounts SET note=? WHERE id=?').run(str(patch.note, 120), Number(id));
    }
    if (patch.password !== undefined && String(patch.password) !== '') {
      assertCredentials(account.username, patch.password);
      this.db.prepare('UPDATE accounts SET password_hash=? WHERE id=?').run(hashPassword(patch.password), Number(id));
      this.db.prepare('DELETE FROM account_tokens WHERE account_id=?').run(Number(id));
    }
    if (patch.days !== undefined && patch.days !== null && patch.days !== '') {
      const n = Math.max(0, Math.min(3650, Math.trunc(Number(patch.days))));
      if (!n) {
        this.db.prepare('UPDATE accounts SET permanent=1, expires_at=NULL WHERE id=?').run(Number(id));
      } else if (Number(account.permanent) !== 1) {
        const base = Math.max(now(), Number(account.expires_at) || 0);
        this.db.prepare('UPDATE accounts SET permanent=0, expires_at=? WHERE id=?').run(base + n * DAY_MS, Number(id));
      }
    }
    return this.getAccount(id);
  }

  deleteAccount(id) {
    const accountId = Number(id);
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM account_tokens WHERE account_id=?').run(accountId);
      this.db.prepare('DELETE FROM account_oauth WHERE account_id=?').run(accountId);
      this.db.prepare('UPDATE card_keys SET account_id=NULL WHERE account_id=?').run(accountId);
      return this.db.prepare('DELETE FROM accounts WHERE id=?').run(accountId).changes > 0;
    });
    return tx();
  }

  exportAccounts() {
    return this.db.prepare('SELECT * FROM accounts ORDER BY id DESC').all().map(accountView);
  }

  // ---- 概览 ----
  overview() {
    const count = (sql) => {
      try { return this.db.prepare(sql).get().n; } catch { return 0; }
    };
    const cardStats = this.db.prepare("SELECT status, count(*) AS n FROM card_keys GROUP BY status").all();
    const cards = { unused: 0, used: 0, disabled: 0 };
    for (const row of cardStats) if (row.status in cards) cards[row.status] = row.n;
    const accountsTotal = count('SELECT count(*) AS n FROM accounts');
    const accountsDisabled = count("SELECT count(*) AS n FROM accounts WHERE status = 'disabled'");
    const accountsActive = count(`SELECT count(*) AS n FROM accounts
      WHERE status = 'active' AND (permanent = 1 OR (expires_at IS NOT NULL AND expires_at > ${now()}))`);
    const accountsPending = count("SELECT count(*) AS n FROM accounts WHERE status = 'pending'");
    return {
      vods: count('SELECT count(*) AS n FROM vods'),
      queries: count('SELECT count(*) AS n FROM queries'),
      ads: count('SELECT count(*) AS n FROM ads'),
      carousel: count("SELECT count(*) AS n FROM ads WHERE slot = 'carousel' AND enabled = 1"),
      navAds: count("SELECT count(*) AS n FROM ads WHERE slot = 'nav' AND enabled = 1"),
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

export { AD_SLOTS, CAROUSEL_MAX, DEFAULT_SETTINGS };
