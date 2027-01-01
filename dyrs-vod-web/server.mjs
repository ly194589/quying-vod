// 趣影 VOD 聚合服务：主源厂长资源 changzhang.tv（cz-），
// 暴风站（MacCMS JSON）作元数据兜底。输出统一的 TVBox / MacCMS 兼容接口。
// 列表与详情来自上游公开采集接口，播放地址实时解析且不落库；海报按需走同源代理。
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIVE_SOURCES, LIVE_EPG_URL, LIVE_ALL_GROUP_NAMES, LIVE_FEATURE_GROUPS, LiveCollector, applyLiveHealth, buildLiveM3U, buildLiveMiniM3U, liveFeatureCounts, liveGroupCounts, parseM3U, queryLiveChannels, readLocalLiveSources, sortLiveM3UText } from './live.mjs';
import { isWorkers, ENV, httpGetText as runtimeGetText, httpPostJson as runtimePostJson, readAssetText } from './runtime.mjs';

// Workers 打包后 import.meta.url 可能为空，这里给出可用的兜底目录。
const __dirname = path.dirname(fileURLToPath(import.meta.url || 'file:///bundle/server.mjs'));
const PUBLIC_DIR = path.join(__dirname, 'public');

// 存储实例：
// - Node：进程启动时初始化一次，长驻复用连接池；
// - Workers：每个请求建立一条到 Hyperdrive / Neon 的连接，绑定在 AsyncLocalStorage 上，
//   避免 Cloudflare「I/O 对象不能跨请求复用」的限制。
let rootCatalogStore = null;
let rootAdminStore = null;
let storeBackend = 'none';
let storeInitError = '';
const requestStores = new AsyncLocalStorage();

const STORES = {
  get catalogStore() { return requestStores.getStore()?.catalogStore ?? rootCatalogStore; },
  get adminStore() { return requestStores.getStore()?.adminStore ?? rootAdminStore; },
};

async function initNodeStores() {
  try {
    const { initStores } = await import('./db-layer.mjs');
    const stores = await initStores({ initialPassword: ENV.ADMIN_PASSWORD, moduleDir: __dirname, env: ENV });
    rootCatalogStore = stores.catalogStore;
    rootAdminStore = stores.adminStore;
    storeBackend = stores.backend || 'unknown';
    storeInitError = '';
    if (stores.backend === 'postgres') {
      console.log('[quying] using external PostgreSQL for persistence');
    } else {
      console.warn('[quying] using local SQLite (non-persistent across restarts)');
      if (!ENV.ADMIN_PASSWORD) {
        console.warn('[quying] admin 默认密码 admin123，请登录 /admin 后立即修改');
      }
    }
  } catch (error) {
    storeInitError = String((error && error.message) || error);
    console.warn(`[quying] data store disabled: ${storeInitError}`);
  }
}

if (!isWorkers) await initNodeStores();

const PORT = Number(ENV.PORT) || 8000;
const HOST = '0.0.0.0';
// 暴风资源 mirrors are tried in order when a request fails or returns an
// abnormal response. A comma-separated VOD_UPSTREAM_HOST can override them.
const UPSTREAM_HOSTS = (ENV.VOD_UPSTREAM_HOST || 'https://bfzy1.tv,https://bfzy2.tv,https://bfzy3.tv,https://bfzy4.tv,https://bfzy5.tv')
  .split(',')
  .map((host) => host.trim().replace(/\/+$/, ''))
  .filter(Boolean);
// 采集源两个：厂长资源 changzhang.tv（主源，MacCMS JSON，直链 m3u8 可播）与暴风 bfzy1~5
// （元数据兜底：自 2026-11 起 vod_play_url 的 CDN 全站 404，不再提供可播地址）。
const ID_TOKEN = '(?:\\d{1,10}|cz-\\d{1,8})';
const ID_LIST_RE = new RegExp(`^(?:(?:${ID_TOKEN})|manual-[a-z0-9]{4,24})(?:,(?:(?:${ID_TOKEN})|manual-[a-z0-9]{4,24})){0,19}$`);
const PLAY_ID_RE = new RegExp(`^(?:${ID_TOKEN})$`);
// 厂长资源 changzhang.tv：标准 MacCMS JSON 采集站，本服务的主采集源（替代原 4K 站）。
// 直链 m3u8 位于 svip.czzyplay.com，无需播放页解析。
// 逗号分隔 CZ_UPSTREAM_HOST 可覆盖（兼容旧变量 FOURKCZ_UPSTREAM_HOST）；cz- 前缀区分 id 空间。
const CZ_HOSTS = (ENV.CZ_UPSTREAM_HOST || ENV.FOURKCZ_UPSTREAM_HOST || 'https://api.changzhang.tv')
  .split(',')
  .map((host) => host.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const CZ_SITE = (ENV.CZ_SITE_HOST || 'https://changzhang.tv').replace(/\/+$/, '');
const CZ_ID_RE = /^cz-\d{1,8}$/;
function isCzId(id) { return CZ_ID_RE.test(String(id || '')); }
function czRawId(id) { return String(id || '').replace(/^cz-/, ''); }
// 我方一级分类 id → 厂长 MacCMS type_id（两者 1-5 恰好一一对应：电影/连续剧/综艺/动漫/短剧）。
const CZ_HEADLINE_TYPES = { '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '7': 8 };
// 厂长叶子 type_id → 我方一级分类 id，用于无分类筛选的列表行做客户端过滤归一。
const CZ_LEAF_TO_HEADLINE = {
  1: '1', 101: '1', 102: '1', 103: '1', 104: '1', 105: '1', 106: '1', 107: '1', 6: '1', 108: '1', 109: '1',
  2: '2', 201: '2', 202: '2', 203: '2', 204: '2', 205: '2', 206: '2', 207: '2', 208: '2',
  3: '3', 301: '3', 302: '3', 303: '3', 304: '3',
  4: '4', 401: '4', 402: '4', 403: '4', 404: '4', 405: '4',
  5: '5', 501: '5', 502: '5', 503: '5', 504: '5', 505: '5', 506: '5', 507: '5', 508: '5',
  8: '7', 801: '7', 802: '7',
};
const PROVIDER_TYPES = {
  '1': { head: 20, children: [21, 22, 23, 24, 25, 26, 27, 28, 29, 50, 67] },
  '2': { head: 30, children: [31, 32, 33, 34, 35, 36, 37, 38] },
  '3': { head: 45, children: [46, 47, 48, 49] },
  '4': { head: 39, children: [40, 41, 42, 43, 44] },
  '5': { head: 58, children: [59, 60, 61, 62, 63, 64, 65, 66, 68] },
  '6': { head: 52, children: [52] },
  '7': { head: 53, children: [54, 55, 56, 57] },
};
// A head type maps to its headline id for 4K fallback and client display.
const HEAD_TO_HEADLINE = { 20: '1', 30: '2', 45: '3', 39: '4', 58: '5', 52: '6', 53: '7' };
// Child types map back to headline as well.
const CHILD_TO_HEADLINE = {};
for (const [hid, info] of Object.entries(PROVIDER_TYPES)) {
  for (const c of info.children) CHILD_TO_HEADLINE[c] = hid;
}
// MacCMS 原始 type_id → 显示中文名称（前端下拉/子分类展示用）
const TYPE_NAMES = {
  20: '电影片', 21: '动作片', 22: '喜剧片', 23: '恐怖片', 24: '科幻片', 25: '爱情片', 26: '剧情片', 27: '战争片', 28: '纪录片', 29: '理论片', 50: '动画片', 67: '福利',
  30: '连续剧', 31: '国产剧', 32: '欧美剧', 33: '香港剧', 34: '韩国剧', 35: '台湾剧', 36: '日本剧', 37: '海外剧', 38: '泰国剧',
  45: '综艺片', 46: '大陆综艺', 47: '港台综艺', 48: '日韩综艺', 49: '欧美综艺',
  39: '动漫片', 40: '国产动漫', 41: '日韩动漫', 42: '欧美动漫', 43: '港台动漫', 44: '海外动漫',
  58: '短剧大全', 59: '重生民国', 60: '穿越年代', 61: '现代言情', 62: '反转爽文', 63: '女恋总裁', 64: '闪婚离婚', 65: '都市脑洞', 66: '古装仙侠', 68: 'AI漫剧',
  52: '预告片', 53: '体育赛事', 54: '足球', 55: '篮球', 56: '网球', 57: '斯诺克',
};
const PUBLIC_URL = (ENV.PUBLIC_URL || '').replace(/\/+$/, '');
// ---- APP 版本发布信息（/api/app/version）----
// 默认值随发版同步；线上可用 APP_RELEASES 环境变量整段覆盖，免重新构建。
// file 指向 public/downloads 下的安装包，部署后由静态资源直接提供下载。
const APP_RELEASES = (() => {
  const fallback = {
    phone: {
      versionCode: 11803, versionName: '1.19.0', file: 'quyingphone-1.19.0.apk',
      size: 4969168, force: false,
      notes: '· 服务域名切换为 quying.aiclaw007.cn\n· 新增 FFmpeg 音频软解，AC3/DTS 等音频不再无声\n· 直播线路测速自动选线，失效自动换线\n· 点播下集预热，多集连播更顺畅',
    },
    tv: {
      versionCode: 11803, versionName: '1.19.0', file: 'quyingtv-1.19.0.apk',
      size: 4981405, force: false,
      notes: '· 服务域名切换为 quying.aiclaw007.cn\n· 新增 FFmpeg 音频软解，AC3/DTS 等音频不再无声\n· 直播线路测速自动选线，失效自动换线\n· 点播下集预热，多集连播更顺畅',
    },
  };
  const raw = String(ENV.APP_RELEASES || '').trim();
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return {
      phone: { ...fallback.phone, ...(parsed.phone || {}) },
      tv: { ...fallback.tv, ...(parsed.tv || {}) },
    };
  } catch {
    return fallback;
  }
})();
function appRelease(app) {
  return APP_RELEASES[app === 'tv' ? 'tv' : 'phone'];
}
// Cloudflare Turnstile：后台登录人机验证。站点密钥与密钥都配置后才生效，
// 未配置时完全跳过，不影响现有登录流程。
const TURNSTILE_SITE_KEY = String(ENV.TURNSTILE_SITE_KEY || '').trim();
const TURNSTILE_SECRET = String(ENV.TURNSTILE_SECRET || '').trim();
const TURNSTILE_ON = Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET);
const UPSTREAM_TIMEOUT_MS = Number(ENV.UPSTREAM_TIMEOUT_MS) || 5000;
// 海报回源单独放宽：图床冷缓存时首字节常见 3~10 秒，超过默认 5 秒 deadline
// 会把正常海报判成失败，前端只能显示占位图。
const IMAGE_TIMEOUT_MS = Number(ENV.IMAGE_TIMEOUT_MS) || 20000;
const PAGE_SIZE = Math.max(10, Math.min(100, Number(ENV.VOD_PAGE_SIZE) || 40));
// 账号强制授权：默认开启。外部采集/播放调用必须携带有效账号 token（?token= / X-Auth-Token /
// Authorization: Bearer / qy_auth Cookie），否则片库列表/详情/搜索/TVBox 配置/播放解析/直播一律 401。
// 仅本地调试或明确公开运营时设 REQUIRE_CARD=0 关闭。
const REQUIRE_CARD = ENV.REQUIRE_CARD !== '0';
// 迁移兼容：旧 ?code= 卡密仍可临时访问；已被账号认领的卡密失效。存量客户端换完后设 LEGACY_CARD_AUTH=0 关闭。
const LEGACY_CARD_AUTH = ENV.LEGACY_CARD_AUTH !== '0';
const AUTH_COOKIE = 'qy_auth';
// 统一账号 AICLAW ID（sso.aiclaw007.cn）：与 astra / mpay 等 aiclaw007.cn 子站共用父域 Cookie `aiclaw_sso`。
// 配置 SSO_SECRET 后：没带 qy_auth 但带有效统一账号 Cookie 的请求，在 /api/auth/me 自动建号/登录并下发 qy_auth；
// 退出登录时顺手清掉父域 Cookie（等同于全站退出）。
const SSO_SECRET = String(ENV.SSO_SECRET || '').trim();
const SSO_COOKIE = 'aiclaw_sso';
const SSO_COOKIE_DOMAIN = 'aiclaw007.cn';
const SSO_ENABLED = Boolean(SSO_SECRET);
// 注册邮箱验证：默认开启。EMAIL_VERIFY=0 仅用于本地调试/应急，关闭后注册直接激活。
const EMAIL_VERIFY = ENV.EMAIL_VERIFY !== '0';
// Resend 邮件服务：Workers 不能直连 SMTP，走 Resend HTTP API。
const RESEND_API_KEY = String(ENV.RESEND_API_KEY || '').trim();
const RESEND_FROM = String(ENV.RESEND_FROM || '').trim() || '趣影 <no-reply@quying.de5.net>';
// DNSHE 邮箱（mail.v.cd）OpenAPI：免费域名无法在 Resend 验证时的发信通道，优先级高于 Resend。
const DNSHE_TOKEN = String(ENV.DNSHE_TOKEN || '').trim();
const DNSHE_MAILBOX_ID = String(ENV.DNSHE_MAILBOX_ID || '').trim();
// 第三方一键登录（Google / GitHub OAuth）：客户端密钥都配置后才在前端显示入口。
// 回调地址固定为 <站点>/api/auth/oauth/<provider>/callback，需与 OAuth 应用登记的一致；
// OAUTH_BASE_URL 可在反向代理域名与 PUBLIC_URL 不一致时覆盖。
const OAUTH_BASE_URL = String(ENV.OAUTH_BASE_URL || '').replace(/\/+$/, '');
const GOOGLE_CLIENT_ID = String(ENV.GOOGLE_CLIENT_ID || '').trim();
const GOOGLE_CLIENT_SECRET = String(ENV.GOOGLE_CLIENT_SECRET || '').trim();
const GITHUB_CLIENT_ID = String(ENV.GITHUB_CLIENT_ID || '').trim();
const GITHUB_CLIENT_SECRET = String(ENV.GITHUB_CLIENT_SECRET || '').trim();
const OAUTH_STATE_COOKIE = 'qy_oauth';
const EMAIL_VERIFY_TTL_MS = Math.max(5, Number(ENV.EMAIL_VERIFY_TTL_MIN) || 30) * 60000;
// 本地开发无邮件服务时，把验证码/链接回显到响应，便于自测；Workers 永不开。
const EMAIL_DEV_ECHO = !isWorkers && ENV.EMAIL_VERIFY_DEV_ECHO === '1';
// 需要授权才能访问的路径（精确匹配）。公开路径：/api/health、/api/site、/api/ads、
// /api/card/verify、/img、/api/admin/*、/admin 与静态前端。
const AUTH_PROTECTED_PATHS = new Set([
  '/api/vod/tvbox',
  '/api/vod/list', '/api/vod/search', '/api/vod/detail',
  '/api/vod/kan', '/api/vod/channels', '/api/vod/channel',
  '/api.php/provide/vod', '/vod',
  '/play.m3u8', '/watch.m3u8', '/resolve',
  '/api/live/groups', '/api/live/channels', '/live.m3u', '/live-mini.m3u',
  // 网页端直播代理：清单与分片都走本站出口，等同于直播播放入口，必须过账号验证。
  '/live-proxy.m3u8', '/live-seg',
]);
// Upstream providers cap every page at 20 rows regardless of the limit param.
const UPSTREAM_PAGE_SIZE = 20;
// Upstream sites rate-limit aggressive clients. Space requests per host, keep
// cached pages longer, and rest a failing host before touching it again.
const UPSTREAM_MIN_INTERVAL_MS = Math.max(0, Number(ENV.UPSTREAM_MIN_INTERVAL_MS ?? '400') || 0);
const UPSTREAM_COOLDOWN_MS = Math.max(0, Number(ENV.UPSTREAM_COOLDOWN_MS ?? '120000') || 0);
const UPSTREAM_BLOCK_COOLDOWN_MS = Math.max(0, Number(ENV.UPSTREAM_BLOCK_COOLDOWN_MS ?? '900000') || 0);
const IMAGE_PROXY_ENABLED = ENV.DISABLE_IMAGE_PROXY !== '1';
const PIC_KEYS = new Set(['vod_pic', 'vod_pic_slide', 'vod_pic_thumb']);
const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const TTL = {
  // 采集结果落库更久：列表 60 分钟、详情 12 小时。厂长上游的剧集与地址都很稳定，
  // 前端刷新不必每次回源；优先用 UPSTREAM_*_TTL_MS 覆盖。
  list: Math.max(60000, Number(ENV.UPSTREAM_LIST_TTL_MS) || 3600000),
  detail: Math.max(60000, Number(ENV.UPSTREAM_DETAIL_TTL_MS) || 43200000),
  tvbox: 3600000,
};
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
// 上游全挂时对外的统一文案：不把源站内部错误（如 cz:all cz providers unavailable）暴露给用户。
const SOURCE_DOWN_MESSAGE = '片源暂时不可用，请稍后重试';
const LIVE_FETCH_TIMEOUT_MS = Math.max(1000, Number(ENV.LIVE_FETCH_TIMEOUT_MS) || 20000);
// 直播快照缓存 24 小时，并持久化到数据库：冷启动/跨实例直接读库，避免每次全量回源采集。
const LIVE_CACHE_TTL_MS = Math.max(0, Number(ENV.LIVE_CACHE_TTL_MS ?? '86400000') || 0);
// 冷启动保护：进程刚起来、快照还没采完时，首个请求最多同步等待这么久；
// 超时就先回 collecting 占位，把采集留在后台继续，避免整套采集撞上网关 30s 超时变成 504。
const LIVE_COLD_WAIT_MS = Math.max(0, Number(ENV.LIVE_COLD_WAIT_MS ?? '8000') || 0);
// ---- 直播播放缓存（/live-proxy.m3u8 清单 + /live-seg 分片）----
// 直播清单是滑动窗口，浏览器/hls.js 每隔一个 targetduration 就会重新拉取，
// 前端健康探测也会集中打一遍 lines[0]；用 4s 短缓存 + 并发合并削峰，
// 上游超时/失败时回退最近一份成功清单（stale），避免一次抖动直接断流。
const LIVE_PL_CACHE_TTL_MS = Math.max(0, Number(ENV.LIVE_PL_CACHE_TTL_MS ?? '4000') || 0);
const LIVE_PL_STALE_TTL_MS = Math.max(0, Number(ENV.LIVE_PL_STALE_TTL_MS ?? '60000') || 0);
// 直播分片一旦发布就不再变化，切台/重试/重连都会重复请求同一地址：
// 内存缓存 60s（键在 /live-seg 里带签名，天然不会串台），总量与单片设上限防内存膨胀。
const LIVE_SEG_CACHE_TTL_MS = Math.max(0, Number(ENV.LIVE_SEG_CACHE_TTL_MS ?? '60000') || 0);
const LIVE_SEG_CACHE_MAX_ITEM = Math.max(65536, Number(ENV.LIVE_SEG_CACHE_MAX_ITEM ?? '8388608') || 0);
const LIVE_SEG_CACHE_MAX_BYTES = Math.max(LIVE_SEG_CACHE_MAX_ITEM, Number(ENV.LIVE_SEG_CACHE_MAX_BYTES ?? '67108864') || 0);
// url -> { body, expires, staleUntil }（直播清单，按目标地址缓存）
const livePlCache = new Map();
// url -> Promise（清单/分片共用）：同一时间的并发请求合并为一次上游抓取。
const liveMediaInflight = new Map();
// url -> { body, expires }（直播分片，插入序即淘汰序）
const liveSegCache = new Map();
let liveSegCacheBytes = 0;

function liveSegCachePut(key, body, expires, contentType) {
  if (body.length > LIVE_SEG_CACHE_MAX_ITEM) return;
  const old = liveSegCache.get(key);
  if (old) {
    liveSegCacheBytes -= old.body.length;
    liveSegCache.delete(key);
  }
  liveSegCache.set(key, { body, expires, contentType });
  liveSegCacheBytes += body.length;
  // 超总量就按插入序淘汰最旧的（Map 迭代顺序即写入顺序），直到回到上限内。
  while (liveSegCacheBytes > LIVE_SEG_CACHE_MAX_BYTES && liveSegCache.size > 1) {
    const oldest = liveSegCache.keys().next().value;
    liveSegCacheBytes -= liveSegCache.get(oldest).body.length;
    liveSegCache.delete(oldest);
  }
}
// 启动即预热直播快照（仅长驻进程，Vercel 每请求冷启动不适用）。
const LIVE_WARMUP = ENV.LIVE_WARMUP !== '0';
const LIVE_SOURCES = ENV.LIVE_SOURCES
  ? ENV.LIVE_SOURCES.split(',').map((url) => url.trim()).filter(Boolean).map((url, index) => ({ name: `自定义源${index + 1}`, url }))
  : DEFAULT_LIVE_SOURCES;

// Headline categories exposed by this site. The provider only tags leaves, so
// each headline category is the merge of its child type ids.
const CATEGORIES = [
  { id: 'new', name: '最新' },
  { id: 'hot', name: '最热' },
  { id: 'score', name: '高分推荐' },
  { id: '1', name: '电影' },
  { id: '2', name: '电视剧' },
  { id: '3', name: '综艺' },
  { id: '4', name: '动漫' },
  { id: '5', name: '短剧' },
  { id: '6', name: '预告片' },
  { id: '7', name: '体育' },
];
const CATEGORY_BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));
const LEAF_TO_CATEGORY = new Map(Object.entries(CHILD_TO_HEADLINE));
const CLASSES = CATEGORIES.map((c) => ({ type_id: c.id, type_pid: 0, type_name: c.name, children: (PROVIDER_TYPES[c.id]?.children || []).map((tid) => ({ type_id: tid, type_pid: c.id, type_name: TYPE_NAMES[tid] || '' })) }));

// Poster CDN hosts observed on the resource API. Unlisted hosts are left
// untouched so the browser can load them directly.
const IMAGE_HOST_RES = [
  /(^|\.)bfp\d+\.com$/i,
  /(^|\.)sinaimg\.cn$/i,
  /(^|\.)tupian\.click$/i,
  /(^|\.)zbds\.top$/i,
  /(^|\.)gitee\.com$/i,
  /(^|\.)czzyplay\.com$/i,
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  // RFC 9728：401 携带受保护资源元数据地址，便于 agent 发现授权服务器。
  if (status === 401 && res.req && res.req.headers) {
    headers['WWW-Authenticate'] = `Bearer resource_metadata="${publicBase(res.req)}/.well-known/oauth-protected-resource"`;
  }
  // 后台响应不开放跨域，避免把登录态接口暴露给任意页面。
  if (!res.adminScope) {
    headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
  }
  writeBody(res, status, headers, body);
}

// 文本类响应按 Accept-Encoding 开 gzip：app.js 77KB 压到约 18KB，
// 直接降低 traesite 每日 10GiB 出网限额的消耗；二进制（图片/字体/媒体分片）不压。
const COMPRESSIBLE_TYPE_RE = /^text\/|json|javascript|svg\+xml|xml|mpegurl/i;
function writeBody(res, status, headers, body) {
  const req = res.req;
  const type = String(headers['Content-Type'] || '');
  const acceptsGzip = !!req && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const base = { ...headers, Vary: 'Accept-Encoding' };
  // Workers 由 Cloudflare 边缘自动压缩，这里只处理 Node 长驻进程。
  if (!isWorkers && acceptsGzip && COMPRESSIBLE_TYPE_RE.test(type)) {
    const gz = zlib.gzipSync(body, { level: 6 });
    res.writeHead(status, { ...base, 'Content-Encoding': 'gzip', 'Content-Length': gz.length });
    res.end(gz);
    return;
  }
  res.writeHead(status, { ...base, 'Content-Length': body.length });
  res.end(body);
}

// 公共只读响应：交给 Vercel 边缘 CDN 缓存，s-maxage 内不回源，降低冷启动与跨境延迟。
function sendJsonCacheable(res, status, data, { maxAge = 30, sMaxAge = 900, stale = 300 } = {}) {
  // 授权模式下缩短边缘缓存：卡密可能已过期，避免边缘仍命中旧的 200 响应。
  if (REQUIRE_CARD) {
    sMaxAge = Math.min(sMaxAge, 60);
    stale = Math.min(stale, 120);
  }
  const body = Buffer.from(JSON.stringify(data));
  // 同一份内容固定同一枚弱 ETag：电视端重复进入列表/详情可拿到 304，既省流量也省解码。
  const etag = `W/"${body.length.toString(16)}-${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16)}"`;
  const cacheHeaders = {
    ETag: etag,
    'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${stale}`,
    // Vercel 边缘会消费并剥掉 Cache-Control 里的 s-maxage / stale-while-revalidate 再转发，
    // 导致下游 Cloudflare 看不到缓存指令（cf-cache-status 一直是 DYNAMIC）。
    // 用 Cloudflare 专用头让 CF 边缘也缓存，且不影响浏览器与 Vercel 自身缓存。
    'Cloudflare-CDN-Cache-Control': `max-age=${sMaxAge}, stale-while-revalidate=${stale}`,
  };
  const req = res.req;
  const inm = String((req && req.headers && req.headers['if-none-match']) || '');
  if (inm && inm.split(',').some((token) => token.trim() === etag)) {
    res.writeHead(304, { ...cacheHeaders, 'Access-Control-Allow-Origin': '*', Vary: 'Accept-Encoding' });
    res.end();
    return;
  }
  writeBody(res, status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    ...cacheHeaders,
  }, body);
}

// Public base URL for client-facing links. The upstream origin never leaks.
function isPublicHost(host) {
  const name = String(host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!name || !name.includes('.')) return false;
  if (name === 'localhost' || name === '0.0.0.0' || /^127\./.test(name)) return false;
  if (/^10\./.test(name) || /^192\.168\./.test(name) || /^169\.254\./.test(name)) return false;
  const second = /^172\.(\d+)\./.exec(name);
  if (second && Number(second[1]) >= 16 && Number(second[1]) <= 31) return false;
  return true;
}

function originFromBrowserHeaders(req) {
  const raw = String(req.headers.origin || req.headers.referer || '').trim();
  if (!raw) return '';
  try { const u = new URL(raw); return `${u.protocol}//${u.host}`; } catch { return ''; }
}

function publicBase(req) {
  if (PUBLIC_URL) {
    // PUBLIC_URL 若已含协议直接用，否则补 https
    return PUBLIC_URL.startsWith('http') ? PUBLIC_URL : 'https://' + PUBLIC_URL;
  }
  // 对公网域名强制 https（Coze 平台始终走 HTTPS），避免混合内容
  for (const host of requestHosts(req)) {
    if (isPublicHost(host)) return 'https://' + host;
  }
  // 代理把回环/内网地址写进 Host 时，用浏览器带来的 Origin/Referer 还原对外地址；
  // 都拿不到就返回空串，让调用方拼成同源相对路径。
  return originFromBrowserHeaders(req);
}

function imageHostAllowed(hostname) {
  const h = String(hostname || '').toLowerCase();
  return IMAGE_HOST_RES.some((re) => re.test(h));
}

function proxyImage(raw, base, secret) {
  if (!IMAGE_PROXY_ENABLED || !raw || typeof raw !== 'string') return raw;
  let u = raw.trim();
  if (u.startsWith('//')) u = 'https:' + u;
  let parsed;
  try { parsed = new URL(u); } catch { return raw; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return raw;
  if (!imageHostAllowed(parsed.hostname)) return raw;
  // 优先用 AES token 隐藏上游图床地址；secret 缺失时回退旧的 url= 明文格式。
  if (secret && VOD_TOKEN_CIPHER_OK) {
    try { return `${base}/img?t=${imgToken(secret, u)}`; } catch { VOD_TOKEN_CIPHER_OK = false; }
  }
  return `${base}/img?url=${encodeURIComponent(u)}`;
}

// 海报 token：确定性 AES-GCM（IV 由图片地址 HMAC 派生），同一图片永远同一 token，
// 浏览器/CDN 缓存键稳定；结构（iv+密文+tag）与 vodToken 一致，/img 用 vodFromToken 解密。
function imgToken(secret, target) {
  const iv = crypto.createHmac('sha256', vodTokenKey(secret)).update(`img:${target}`).digest().subarray(0, 12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vodTokenKey(secret), iv);
  const enc = Buffer.concat([cipher.update(String(target), 'utf8'), cipher.final()]);
  return b64urlEncode(Buffer.concat([iv, enc, cipher.getAuthTag()]));
}

function mapTypeId(tid) {
  return LEAF_TO_CATEGORY.get(String(tid)) || String(tid);
}

const MEDIA_RE = /\.(m3u8|mp4|m4v|mpd)(?:[?#]|$)/i;

// Keep only playable media groups (direct m3u8/mp4 links from MacCMS vod_play_url).
function playableGroups(playUrl) {
  const groups = [];
  for (const raw of String(playUrl || '').split(/\${3,}/)) {
    const eps = [];
    for (const pair of String(raw).split('#')) {
      const idx = pair.indexOf('$');
      if (idx < 0) continue;
      const mediaUrl = pair.slice(idx + 1).trim();
      if (!mediaUrl || !MEDIA_RE.test(mediaUrl)) continue;
      eps.push({ name: pair.slice(0, idx) || '播放', url: mediaUrl });
    }
    if (eps.length) groups.push(eps);
  }
  return groups;
}

function rewritePlayGroups(groups, base, id) {
  if (!groups || !groups.length) return { from: '', url: '' };
  let seq = 0;
  const urls = groups.map((eps) => eps.map((ep) => {
    const link = `${base}/play.m3u8?id=${encodeURIComponent(String(id || ''))}&p=${seq}`;
    seq += 1;
    return `${ep.name}$${link}`;
  }).join('#'));
  const from = groups.map((_g, i) => `趣影${CN_NUM[i] || (i + 1)}线`).join('$$$');
  return { from, url: urls.join('$$$') };
}

function rewritePlay(vod, base) {
  const groups = playableGroups(vod.vod_play_url);
  return groups.length ? rewritePlayGroups(groups, base, vod.vod_id) : { from: '趣影一线', url: '' };
}

// ---- 双源播放列表：自身源一线 + 跨源对位的同片二线 ----
const PAIR_TTL_MS = 1800000;
const pairCache = new Map();

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

// 片名归一：忽略大小写与空格（含全角空格），两源的同一部片子常差一个空格。
function normalizeTitle(name) {
  return String(name || '').toLowerCase().replace(/[\s\u3000]+/g, '');
}

// 片名全等 + 年份一致才算同一部片子，避免把同名的不同年份/剧集串到一起。
function sameTitleAndYear(target, candidate) {
  const name = normalizeTitle((target && target.vod_name) || '');
  if (!name) return false;
  if (normalizeTitle((candidate && candidate.vod_name) || '') !== name) return false;
  const y1 = (target && target.vod_year) || '';
  const y2 = (candidate && candidate.vod_year) || '';
  return !y1 || !y2 || String(y1) === String(y2);
}

// 暴风条目按「片名全等 + 年份」对位厂长详情（结果缓存 30 分钟），供可播线路与播放解析共用。
async function czCounterpartRow(v) {
  const id = String((v && v.vod_id) || '');
  if (isCzId(id)) return null;
  const name = String((v && v.vod_name) || '').trim();
  const want = normalizeTitle(name);
  if (!want) return null;
  const key = `b:${want}:${(v && v.vod_year) || ''}`;
  const hit = pairCache.get(key);
  // 命中缓存 30 分钟；「没对位到」只缓存 1 分钟，避免上游临时超时把影片锁死半小时。
  if (hit && Date.now() - hit.at < (hit.row ? PAIR_TTL_MS : 60 * 1000)) return hit.row || null;
  if (pairCache.size > 3000) {
    for (const [k, item] of pairCache) if (Date.now() - item.at >= PAIR_TTL_MS) pairCache.delete(k);
  }
  let row = null;
  try {
    // ac=detail 搜索本身已带播放地址，能直接用就不再补一次详情请求（少一次超时机会）
    const res = await withTimeout(fetchCzSearch(name, 1, true), 8000);
    let cand = (res.list || []).find((it) => sameTitleAndYear(v, it));
    if (!cand) {
      // 上游搜索对带空格的片名匹配不到同一部片子（两源常只差一个空格），去掉空格再搜一次。
      const tight = name.replace(/[\s\u3000]+/g, '');
      if (tight && tight !== name) {
        const res2 = await withTimeout(fetchCzSearch(tight, 1, true), 8000);
        cand = (res2.list || []).find((it) => sameTitleAndYear(v, it)) || null;
      }
    }
    if (cand) {
      if (playableGroups(cand.vod_play_url).length) {
        row = cand;
      } else {
        const rows = await withTimeout(fetchCzDetail(String(cand.vod_id)), 8000);
        row = (rows && rows[0]) || null;
      }
    }
  } catch { row = null; }
  pairCache.set(key, { at: Date.now(), row });
  return row;
}

// 厂长条目按「片名全等 + 年份」对位暴风详情（结果缓存 30 分钟）：暴风侧同样有可播直链，
// 对位成功后作为二线补上，只有单线路的片子也能多一条备用线路。
async function bfzyCounterpartRow(v) {
  const id = String((v && v.vod_id) || '');
  if (!isCzId(id)) return null;
  const name = String((v && v.vod_name) || '').trim();
  if (!name) return null;
  const key = `c:${normalizeTitle(name)}:${(v && v.vod_year) || ''}`;
  const hit = pairCache.get(key);
  if (hit && Date.now() - hit.at < (hit.row ? PAIR_TTL_MS : 60 * 1000)) return hit.row || null;
  let row = null;
  try {
    const res = await withTimeout(fetchBfzySearch(name, 1, true), 8000);
    row = (res.list || []).find((it) => sameTitleAndYear(v, it) && playableGroups(it.vod_play_url).length) || null;
  } catch { row = null; }
  pairCache.set(key, { at: Date.now(), row });
  return row;
}

// 一条影片的播放分组：自身源在前，跨源对位的同片在后。
// 详情展示与 /play.m3u8 的序号解析必须用同一份分组，否则 p 序号会错位。
async function playGroupsFor(row) {
  if (!row || typeof row !== 'object') return [];
  const own = playableGroups(row.vod_play_url);
  if (String(row.vod_id || '').startsWith('manual-')) return own;
  const counterpart = isCzId(row.vod_id) ? await bfzyCounterpartRow(row) : await czCounterpartRow(row);
  const other = counterpart ? playableGroups(counterpart.vod_play_url) : [];
  return [...own, ...other];
}

async function withPlaySources(v, base) {
  if (!v || typeof v !== 'object' || String(v.vod_id || '').startsWith('manual-')) return v;
  // 自身源 + 跨源对位各占一条线：详情里能看到两条可播线路，播放时按线路切换。
  const groups = await playGroupsFor(v);
  const play = rewritePlayGroups(groups, base, v.vod_id);
  return play.url ? { ...v, __play: play } : { ...v, __play: { from: '', url: '' } };
}

// Normalise one upstream record into our public shape.
function normalizeItem(v, base, withPlay, secret) {
  if (!v || typeof v !== 'object') return null;
  // Keep the original MacCMS type_id for client-side filtering, but show a
  // human-readable Chinese name (supports both headline ids and raw sub-type ids).
  const rawId = String(v.type_id || '');
  const item = { ...v };
  item.type_id = rawId;
  // 上游自带分类名时优先展示（4K 列表即为站点卡片上的原始标签）。
  item.type_name = v.type_name || categoryName(rawId) || '';
  for (const key of PIC_KEYS) if (typeof item[key] === 'string') item[key] = proxyImage(item[key], base, secret);
  // 手动添加的影片直接使用后台填写的播放地址，不走上游播放页改写。
  const isManual = String(v.vod_id || '').startsWith('manual-');
  const play = withPlay && v.__play
    ? v.__play
    : withPlay && isManual
      ? { from: v.vod_play_from || '手动线路', url: v.vod_play_url || '' }
      : withPlay ? rewritePlay(v, base) : { from: '趣影一线', url: '' };
  delete item.__play;
  item.vod_play_from = play.from;
  item.vod_play_url = play.url;
  return item;
}

// 上游抓取：Node 用 http/https（可指定 TLS 1.2 绕开 4K WAF），
// Workers 用 fetch；两者返回结构一致，便于全站共用。
function httpGetText(target, opts = {}) {
  return runtimeGetText(target, { timeout: UPSTREAM_TIMEOUT_MS, ...opts });
}

// Build an upstream query string. The resource site sits behind a WAF rule
// that rejects literal "wd=", so the search key is sent percent-encoded.
function buildQuery(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    const key = k === 'wd' ? '%77%64' : encodeURIComponent(k);
    parts.push(`${key}=${encodeURIComponent(String(v))}`);
  }
  return parts.join('&');
}

const jsonCache = new Map();
const inflightJson = new Map();
const hostSlots = new Map();
const hostCooldowns = new Map();

// Serialize requests to the same upstream host so a burst never leaves at once.
function hostSlot(key) {
  if (!UPSTREAM_MIN_INTERVAL_MS) return Promise.resolve();
  const now = Date.now();
  const start = Math.max(now, hostSlots.get(key) || 0);
  hostSlots.set(key, start + UPSTREAM_MIN_INTERVAL_MS);
  const wait = start - now;
  if (wait <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

function hostCooling(key) {
  const until = hostCooldowns.get(key) || 0;
  if (!until) return false;
  if (until > Date.now()) return true;
  hostCooldowns.delete(key);
  return false;
}

function coolHost(key, ms) {
  if (ms > 0) hostCooldowns.set(key, Date.now() + ms);
}

// 直播源清单按完整 URL 冷却（与 VOD 的 origin 级冷却分开）：
// 同一主机常挂多个分类清单（iptv-org 8 个分类），一个失败不能连带整族被跳过。
const liveUrlCooldowns = new Map();
function liveUrlCooling(url) {
  const until = liveUrlCooldowns.get(url) || 0;
  if (!until) return false;
  if (until > Date.now()) return true;
  liveUrlCooldowns.delete(url);
  return false;
}

function coolLiveUrl(url, ms) {
  if (ms > 0) liveUrlCooldowns.set(url, Date.now() + ms);
}

function upstreamFailure(message, { blocked = false } = {}) {
  const error = new Error(message);
  error.hostCool = true;
  error.blocked = blocked;
  return error;
}

// ---- Live-stream proxy helpers: serve HTTP live sources under our origin so HTTPS pages can play them ----
function isPrivateHost(hostname) {
  // URL 对 IPv6 字面量的 hostname 会保留方括号，先剥掉再判定。
  const h = String(hostname || '').toLowerCase().trim().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (/^(localhost|0\.0\.0\.0|broadcasthost|ip6-localhost|ip6-loopback|ip6-none|ip6-allnodes|ip6-allrouters)$/.test(h)) return true;
  const ipv4 = h.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (ipv4) {
    const parts = ipv4[1].split('.').map(Number);
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (!h.includes(':')) return false;
  // IPv6：回环/未指定、链路本地 fe80::/10、唯一本地 fc00::/7 一律视为内网。
  if (h === '::' || h === '::1') return true;
  if (/^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
  // IPv4 映射地址经 URL 归一化后形如 ::ffff:7f00:1，按内嵌 IPv4 判定，避免绕过上面的 IPv4 检查。
  const mapped = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return isPrivateHost(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }
  return false;
}

// 清单判定：容忍 BOM/前置注释空行，只要正文含 #EXTM3U 即视为有效（部分源首行前有注释/空行）。
function looksLikeM3u8(body) {
  return String(body || '').replace(/^\uFEFF/, '').includes('#EXTM3U');
}

function liveUrlAllowed(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  // 测试/开发环境允许 localhost 与 127.0.0.1 以便本地联调代理端点
  if (ENV.ALLOW_LOCAL_PROXY === '1') return true;
  if (isPrivateHost(parsed.hostname)) return false;
  return true;
}

// ---- 直播代理防滥用 ----
// 1) /live-proxy.m3u8：只允许“当前快照里真实存在的频道主机”，避免成为任意公网 URL 的中转。
//    快照未就绪时放行（fail-open），否则冷启动会直接打断播放。
let liveHostCacheKey = '';
let liveHostCacheSet = null;
function liveProxyHostSet() {
  const snap = liveCollector.snapshot;
  if (!snap || !Array.isArray(snap.channels)) return null;
  if (liveHostCacheKey === snap.updatedAt && liveHostCacheSet) return liveHostCacheSet;
  const set = new Set();
  for (const channel of snap.channels) {
    for (const line of (channel && channel.lines) || []) {
      try { set.add(new URL(line.url).hostname.toLowerCase()); } catch { /* 非法 URL 忽略 */ }
    }
  }
  liveHostCacheKey = snap.updatedAt;
  liveHostCacheSet = set;
  return set;
}

// 2) /live-seg：分片地址由服务端改写时签名，只认自家签发的链接（多实例共享同一密钥）。
let liveSegSecretCache = { value: '', at: 0 };
async function liveSegSecret() {
  if (ENV.LIVE_PROXY_SECRET) return String(ENV.LIVE_PROXY_SECRET);
  const nowMs = Date.now();
  if (liveSegSecretCache.value && nowMs - liveSegSecretCache.at < 5 * 60 * 1000) return liveSegSecretCache.value;
  let value = '';
  try {
    const settings = STORES.adminStore ? await STORES.adminStore.getSettings() : null;
    value = String((settings && settings.collect_token) || '');
  } catch { /* 读库失败就用固定兜底 */ }
  // 兜底密钥保证各实例一致（否则清单在 A 实例签发、分片请求到 B 实例会 403）
  liveSegSecretCache = { value: value || 'quying-live-proxy', at: nowMs };
  return liveSegSecretCache.value;
}

function liveSegSig(secret, target) {
  return crypto.createHmac('sha256', String(secret)).update(String(target)).digest('hex').slice(0, 32);
}

// ---- 网页点播代理：清单 / 子清单 / 分片 / 密钥 全部改写为本站加密令牌地址，隐藏上游域名 ----
// 用 AES-256-GCM 把目标地址加密成不透明令牌：既不可见上游地址，也无法伪造（GCM 自带认证）。
function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(text) {
  const normalized = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized + '='.repeat((4 - (normalized.length % 4)) % 4), 'base64');
}

function vodTokenKey(secret) {
  return crypto.createHash('sha256').update(`vod-token:${secret}`).digest();
}

function vodToken(secret, target) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vodTokenKey(secret), iv);
  const enc = Buffer.concat([cipher.update(String(target), 'utf8'), cipher.final()]);
  return b64urlEncode(Buffer.concat([iv, enc, cipher.getAuthTag()]));
}

function vodFromToken(secret, token) {
  try {
    const raw = b64urlDecode(token);
    if (raw.length < 12 + 16 + 1) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', vodTokenKey(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8');
    return /^https?:\/\//i.test(plain) ? plain : '';
  } catch { return ''; }
}

// 极端情况下（运行时不支持 AES-GCM 时）退回 HMAC 签名方案，保证播放不断
let VOD_TOKEN_CIPHER_OK = true;
function vodHmacSig(secret, target) {
  return crypto.createHmac('sha256', `vod:${secret}`).update(String(target)).digest('hex').slice(0, 32);
}
function vodLink(secret, base, kind, target) {
  if (VOD_TOKEN_CIPHER_OK) {
    try { return `${base}/${kind}?t=${vodToken(secret, target)}`; } catch { VOD_TOKEN_CIPHER_OK = false; }
  }
  return `${base}/${kind}?u=${encodeURIComponent(target)}&sig=${vodHmacSig(secret, target)}`;
}
function vodTargetFromRequest(secret, url) {
  const fromToken = vodFromToken(secret, url.searchParams.get('t') || '');
  if (fromToken) return fromToken;
  const raw = url.searchParams.get('u') || '';
  const sig = url.searchParams.get('sig') || '';
  if (raw && sig && safeEqual(sig, vodHmacSig(secret, raw))) return raw;
  return '';
}

// 上游请求统一带同源 Referer 与浏览器 UA。
// 不再按域名特配 Referer：ffzy-online 分片的 403 实为单 IP 高频取流限流，
// 换 Referer 无效，真正的兜底是 /vod-seg 遇 403/429 回退 302 让播放器直连。
function vodUpstreamHeaders(target) {
  let referer = '';
  try {
    const u = new URL(target);
    referer = `${u.protocol}//${u.host}/`;
  } catch { /* 非法 URL 忽略 */ }
  return { 'User-Agent': UA, Accept: '*/*', ...(referer ? { Referer: referer } : {}) };
}

function vodUrlAllowed(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (ENV.ALLOW_LOCAL_PROXY === '1') return true;
  return !isPrivateHost(parsed.hostname);
}

// 可直接由浏览器跨域取流的分片 CDN（返回 Access-Control-Allow-Origin: * 且不校验本站 Referer）。
// 这类分片直接写上游地址或 302 直连，省掉 Worker 中转；其余（如 play.dyttzyv.com 校验同域 Referer）继续走本站代理。
function vodSegDirectAllowed(raw) {
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); } catch { return false; }
  return /(^|\.)dibgrt\.com$/.test(host)
    || /(^|\.)zhuihuidian\.icu$/.test(host)
    || host === 'v.fengbao14.com';
}

// 把上游清单改写成「本站签名链接」：
// 主清单里的变体地址 → /vod-pl；媒体清单里的分片 → /vod-seg；
// #EXT-X-KEY / #EXT-X-MAP 的 URI → /vod-key；#EXT-X-MEDIA / I-FRAME 的 URI → /vod-pl。
function rewriteVodPlaylist(text, base, secret, manifestUrl) {
  const isMaster = /#EXT-X-STREAM-INF/i.test(text);
  const absolute = (value) => {
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('//')) { try { return new URL(manifestUrl).protocol + value; } catch { return value; } }
    return absolutePlaylistUri(value, manifestUrl);
  };
  const link = (kind, target) => vodLink(secret, base, kind, target);
  return String(text).split(/\r?\n/).map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return raw;
    if (trimmed.startsWith('#')) {
      return raw.replace(/URI="([^"]*)"/g, (_match, uri) => {
        const target = absolute(uri);
        const kind = /^#EXT-X-(KEY|MAP)/i.test(trimmed) ? 'vod-key' : 'vod-pl';
        return `URI="${link(kind, target)}"`;
      });
    }
    const target = absolute(trimmed);
    // 媒体清单里对跨域友好的 CDN 分片直接写上游直链（浏览器直连，少一次 302 往返）；
    // 需要校验 Referer 的 CDN 继续改写成 /vod-seg 由本站代理补 Referer。
    if (!isMaster && vodSegDirectAllowed(target)) return target;
    return link(isMaster ? 'vod-pl' : 'vod-seg', target);
  }).join('\n');
}

// 改写后的点播清单在 isolate 内短时缓存：同一影片/清晰度的后续播放、刷新与重试直接命中，
// 不再重复等待「实时采集详情 + 回源上游清单」两段串行耗时。令牌为本站加密地址，不含用户凭证。
const VOD_PLAYLIST_CACHE = new Map();
const VOD_PLAYLIST_TTL = 2 * 60 * 1000;
async function fetchVodPlaylistBody(target) {
  const attempt = () => httpGetText(target, {
    headers: { ...vodUpstreamHeaders(target), Accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,*/*', 'Accept-Encoding': 'identity' },
    timeout: UPSTREAM_TIMEOUT_MS,
    deadline: Date.now() + UPSTREAM_TIMEOUT_MS,
    followRedirects: true,
    // 媒体 CDN 会 302 到另一个 CDN 域名（厂长分片 xgplay*.dibgrt.com → *.zhuihuidian.icu），
    // 不跟随就一律 502；但跳转目标仍要过公网校验，避免借重定向打内网。
    redirectAllowed: (next) => vodUrlAllowed(next.toString()),
  });
  let r = await attempt();
  // 上游 CDN 对 Workers/Serverless 共享出口会偶发限流或抖动，退避后重试一次再判失败。
  if (r.error || r.status < 200 || r.status >= 300) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    r = await attempt();
  }
  if (r.error || r.status < 200 || r.status >= 300) {
    const error = new Error('media playlist unavailable');
    error.status = 502;
    throw error;
  }
  let body = (r.body || Buffer.alloc(0)).toString('utf8').replace(/^\uFEFF/, '');
  if (!body.trimStart().startsWith('#EXTM3U')) {
    const error = new Error('not an m3u8');
    error.status = 502;
    throw error;
  }
  const mediaUrl = new URL(target);
  const adRule = m3u8AdRule(mediaUrl);
  if (adRule) body = filterM3u8(body, mediaUrl, adRule);
  return body;
}

function buildVodPlaylist(body, target, base, secret) {
  const cacheKey = `${base}|${target}`;
  const cached = VOD_PLAYLIST_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < VOD_PLAYLIST_TTL) return cached.text;
  const rewritten = rewriteVodPlaylist(body, base, secret, target);
  VOD_PLAYLIST_CACHE.set(cacheKey, { text: rewritten, ts: Date.now() });
  if (VOD_PLAYLIST_CACHE.size > 8) {
    const oldest = VOD_PLAYLIST_CACHE.keys().next().value;
    VOD_PLAYLIST_CACHE.delete(oldest);
  }
  return rewritten;
}

// 清单内的分片主办是否对浏览器直连友好（与 /vod-seg 的判定保持一致）。
function playlistHasDirectSegments(body, target) {
  let base;
  try { base = new URL(target); } catch { return false; }
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    try {
      const seg = new URL(line, base);
      return vodSegDirectAllowed(seg.toString());
    } catch { return false; }
  }
  return false;
}

async function fetchVodPlaylist(target, base, secret) {
  const cacheKey = `${base}|${target}`;
  const cached = VOD_PLAYLIST_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < VOD_PLAYLIST_TTL) return cached.text;
  const body = await fetchVodPlaylistBody(target);
  return buildVodPlaylist(body, target, base, secret);
}

// 依次尝试主线路与同一集的备用线路：优先选分片可直连 CDN 的那条，避免默认线路分片
// 需要上游 Referer（浏览器直连会 403）或中转太慢导致「片源暂时不可用」。
async function fetchVodPlaylistPreferDirect(targets, base, secret, moreTargets) {
  const tried = new Set();
  let fallback = null;
  let lastError = null;
  let attempts = 0;
  const tryTargets = async (list) => {
    for (const raw of list || []) {
      const target = String(raw || '').trim();
      if (!target || tried.has(target) || attempts >= 8) continue;
      tried.add(target);
      attempts += 1;
      let body;
      try {
        body = await fetchVodPlaylistBody(target);
      } catch (error) {
        lastError = error;
        continue;
      }
      if (playlistHasDirectSegments(body, target)) return buildVodPlaylist(body, target, base, secret);
      if (!fallback) fallback = { target, body };
    }
    return null;
  };
  const first = await tryTargets(targets);
  if (first) return first;
  // 主线路没有可直连分片（或全部失败）时，再按需解析跨源备用线；主线路直连成功则完全跳过。
  if (typeof moreTargets === 'function') {
    let extra = [];
    try { extra = await moreTargets(); } catch { extra = []; }
    const second = await tryTargets(extra);
    if (second) return second;
  }
  if (fallback) return buildVodPlaylist(fallback.body, fallback.target, base, secret);
  throw lastError || Object.assign(new Error('media playlist unavailable'), { status: 502 });
}

// 点播清单输出：压缩交给统一的 writeBody（Workers 由 Cloudflare 边缘自动 gzip，Node 本地 gzipSync），
// 避免在 Worker 内再压缩一次造成双重 gzip；Cache-Control 允许浏览器私缓存 2 分钟，
// 配合详情页预取，点击播放时清单可直接命中浏览器缓存。
function sendVodPlaylist(res, req, text) {
  writeBody(res, 200, {
    'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
    'Cache-Control': 'private, max-age=120',
    'Access-Control-Allow-Origin': '*',
  }, Buffer.from(String(text), 'utf8'));
}

// signTarget 可选：提供时给每个分片地址追加 &sig=，/live-seg 侧据此校验。
function rewriteM3u8Segments(text, base, manifestUrl, signTarget) {
  const manifest = new URL(manifestUrl);
  const proxySeg = (target) => {
    const sig = signTarget ? `&sig=${signTarget(target)}` : '';
    return `${base}/live-seg?url=${encodeURIComponent(target)}${sig}`;
  };
  return String(text || '').split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    if (/^https?:\/\//i.test(t)) return proxySeg(t);
    if (t.startsWith('//')) return proxySeg(manifest.protocol + t);
    try { return proxySeg(new URL(t, manifest).toString()); } catch { return line; }
  }).join('\n');
}

async function pipeUpstream(target, res, opts = {}) {
  let parsed;
  try { parsed = new URL(target); } catch { res.writeHead(400); res.end('bad url'); return; }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || isPrivateHost(parsed.hostname)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'forbidden host' }));
    return;
  }
  const headers = opts.headers || { 'User-Agent': UA, Accept: '*/*' };
  // 不跟随重定向：分片源可能 302 到 CDN，交给客户端跟随，避免服务端放大流量。
  const r = await httpGetText(parsed.toString(), { headers, timeout: opts.timeout || 15000 });
  if (r.error) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'upstream error' }));
    return;
  }
  const status = r.status;
  const ctype = String((r.headers && r.headers['content-type']) || '');
  if (status >= 300 && status < 400 && r.headers.location) {
    res.writeHead(302, { Location: r.headers.location, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (status < 200 || status >= 400) {
    res.writeHead(status, { 'Content-Type': ctype || 'text/plain' });
    res.end(r.body);
    return;
  }
  const outHeaders = {};
  if (ctype) outHeaders['Content-Type'] = ctype;
  if (r.body && r.body.length) outHeaders['Content-Length'] = r.body.length;
  outHeaders['Cache-Control'] = 'public, max-age=60';
  outHeaders['Access-Control-Allow-Origin'] = '*';
  res.writeHead(status, outHeaders);
  res.end(r.body);
}

// 本地兜底清单：Node 读 assets/ 目录；Workers 通过 Static Assets 读取构建期清单。
async function loadLocalLiveSources() {
  if (!isWorkers) return readLocalLiveSources();
  const manifestText = await readAssetText('/assets/manifest.json');
  if (!manifestText) return [];
  let names = [];
  try { names = JSON.parse(manifestText); } catch { return []; }
  if (!Array.isArray(names)) return [];
  const sources = [];
  for (const name of names) {
    if (typeof name !== 'string' || !/\.m3u$/i.test(name) || name.includes('/')) continue;
    const text = await readAssetText(`/assets/${encodeURIComponent(name)}`);
    if (!text || !text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) continue;
    sources.push({ name: `本地-${name.replace(/\.m3u$/i, '')}`, text, always: /-live\.m3u$/i.test(name) });
  }
  return sources;
}

// 静态精选清单：assets/mini-live.m3u 由盒子实测生成，优先于动态聚合返回，
// 保证首屏秒开且只包含实测可达的线路；文件缺失时回退到动态 buildLiveMiniM3U。
async function readStaticMiniPlaylist() {
  try {
    if (isWorkers) return await readAssetText('/assets/mini-live.m3u');
    const fs = await import('node:fs');
    return await fs.promises.readFile(path.join(__dirname, 'assets', 'mini-live.m3u'), 'utf8');
  } catch {
    return '';
  }
}

// 直播线路实测健康数据：tools/probe-live-health.mjs 定时探测后写入 assets/live-health.json。
// 只用于排序（正常台在前、异常台在后）与线路优选，不影响可用性；文件缺失则全部按「未知」处理。
const LIVE_HEALTH_TTL_MS = 10 * 60000;
let liveHealthCache = { at: 0, value: null, loading: null };
async function loadLiveHealth() {
  if (liveHealthCache.value && Date.now() - liveHealthCache.at < LIVE_HEALTH_TTL_MS) return liveHealthCache.value;
  if (liveHealthCache.loading) return liveHealthCache.loading;
  liveHealthCache.loading = (async () => {
    try {
      let text = '';
      if (isWorkers) {
        text = await readAssetText('/assets/live-health.json');
      } else {
        const fs = await import('node:fs');
        text = await fs.promises.readFile(path.join(__dirname, 'assets', 'live-health.json'), 'utf8');
      }
      const data = text ? JSON.parse(text) : null;
      liveHealthCache = { at: Date.now(), value: data, loading: null };
      return data;
    } catch {
      liveHealthCache = { at: Date.now(), value: null, loading: null };
      return null;
    }
  })();
  return liveHealthCache.loading;
}

// 直播源清单版本：assets/*.m3u、manifest.json 或合并顺序改动后把它 +1，
// 线上库里的旧快照会被判定过期并立即重采（否则要等 24h TTL 自然过期）。
const LIVE_SNAPSHOT_TAG = ENV.LIVE_SNAPSHOT_TAG || '2';
const liveCollector = new LiveCollector({
  sources: LIVE_SOURCES,
  ttl: LIVE_CACHE_TTL_MS,
  disableLocal: ENV.LIVE_DISABLE_LOCAL === '1',
  loadLocalSources: loadLocalLiveSources,
  // 后台自定义直播源（DB live_custom_sources）：LiveCollector.collect() 会在本地常驻源之后、远端源之前读取它们
  loadCustomSources: async () => {
    const store = STORES.catalogStore;
    if (!store || typeof store.getEnabledCustomLiveSources !== 'function') return [];
    try { return await store.getEnabledCustomLiveSources(); } catch { return []; }
  },
  // 快照落库：冷启动先读库（含过期快照，由 TTL 判断是否需重采），采集成功后写回。
  loadPersisted: async () => {
    if (!STORES.catalogStore || typeof STORES.catalogStore.loadLiveSnapshot !== 'function') return null;
    const snapshot = await STORES.catalogStore.loadLiveSnapshot();
    // 源清单改动后旧快照里的频道/线路已经过时，靠 TTL（24h）等自然过期太慢：
    // 快照带上 tag，tag 不一致直接丢弃，下一轮请求按最新清单重新采集。
    if (snapshot && snapshot.sourcesTag !== LIVE_SNAPSHOT_TAG) return null;
    return snapshot;
  },
  persist: async (snapshot) => {
    if (!STORES.catalogStore || typeof STORES.catalogStore.saveLiveSnapshot !== 'function') return;
    await STORES.catalogStore.saveLiveSnapshot({ ...snapshot, sourcesTag: LIVE_SNAPSHOT_TAG });
  },
  fetchText: async (target) => {
    const origin = new URL(target).origin;
    // 冷却按完整 URL 记：iptv-org 等家族源同主机多个分类清单，
    // 按 origin 冷却会让一个源超时连带整族被跳过（体育/少儿/国际分组直接空）。
    if (liveUrlCooling(target)) throw new Error('直播源冷却中');
    await hostSlot(origin);
    const r = await httpGetText(target, {
      headers: { 'User-Agent': UA, Accept: 'application/x-mpegURL,text/plain,*/*', 'Accept-Encoding': 'identity' },
      timeout: LIVE_FETCH_TIMEOUT_MS,
      deadline: Date.now() + LIVE_FETCH_TIMEOUT_MS,
      followRedirects: true,
    });
    if (r.error || r.status < 200 || r.status >= 300) {
      coolLiveUrl(target, UPSTREAM_COOLDOWN_MS);
      throw new Error(r.error || `HTTP ${r.status}`);
    }
    if (!r.body || r.body.length > 40 * 1024 * 1024) throw new Error('直播清单为空或过大');
    const body = r.body.toString('utf8');
    if (!body.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) throw new Error('直播清单格式无效');
    return body;
  },
});

// 冷启动读快照：已有快照时照常返回（过期则由 LiveCollector 自行刷新）；
// 完全没有快照时，最多等 LIVE_COLD_WAIT_MS，等不到就返回 null，让调用方回 collecting 占位。
async function liveSnapshotOrNull() {
  let snapshot;
  if (liveCollector.snapshot) {
    snapshot = await liveCollector.getSnapshot();
  } else {
    const pending = liveCollector.getSnapshot();
    pending.catch(() => {}); // 超时先行返回时，后台失败不能变成 unhandledRejection
    // 冷启动采集常超过 LIVE_COLD_WAIT_MS：响应先回 collecting 占位，但采集必须继续完成并落库。
    // 挂进 waitUntil，否则源请求结束后 inflight 永不 settle，后续请求全部报跨请求 Promise 错误。
    const cfCtx = globalThis.__CF_CTX__;
    if (cfCtx && typeof cfCtx.waitUntil === 'function') {
      try { cfCtx.waitUntil(pending.catch(() => {})); } catch {}
    }
    if (LIVE_COLD_WAIT_MS <= 0) return null;
    let timer = null;
    try {
      snapshot = await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), LIVE_COLD_WAIT_MS);
          if (timer.unref) timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (!snapshot || !Array.isArray(snapshot.channels)) return snapshot;
  // 套用实测健康数据：异常台/失效线路排到最后，正常台与可播线路优先。
  const health = await loadLiveHealth().catch(() => null);
  const stamp = health ? String(health.generatedAt || health.updatedAt || '') : '';
  if (!health || snapshot.healthStamp === stamp) return snapshot;
  snapshot.channels = applyLiveHealth(snapshot.channels, health);
  snapshot.healthStamp = stamp;
  return snapshot;
}

async function upstreamJson(params, ttl) {
  const qs = buildQuery(params);
  const cacheKey = `bfzy:${qs}`;
  const now = Date.now();
  const hit = jsonCache.get(cacheKey);
  if (hit && hit.expires > now) return hit.value;
  const running = inflightJson.get(cacheKey);
  if (running) return running;

  const task = (async () => {
    let lastError = null;
    for (const baseHost of UPSTREAM_HOSTS) {
      if (hostCooling(baseHost)) continue;
      await hostSlot(baseHost);
      const r = await httpGetText(`${baseHost}/api.php/provide/vod/?${qs}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json,*/*', 'Accept-Encoding': 'identity', Referer: `${baseHost}/` },
        timeout: UPSTREAM_TIMEOUT_MS,
      });
      let data = null;
      if (!r.error && r.status >= 200 && r.status < 300) {
        try { data = JSON.parse(r.body.toString('utf8')); } catch {}
      }
      if (!data || typeof data !== 'object') {
        lastError = upstreamFailure('bfzy provider unavailable');
        coolHost(baseHost, UPSTREAM_COOLDOWN_MS);
        continue;
      }
      if (ttl > 0) {
        jsonCache.set(cacheKey, { expires: Date.now() + ttl, value: data });
        if (jsonCache.size > 400) {
          for (const [k, v] of jsonCache) if (v.expires <= Date.now()) jsonCache.delete(k);
        }
      }
      return data;
    }
    throw lastError || new Error('all upstream providers unavailable');
  })();

  inflightJson.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightJson.delete(cacheKey);
  }
}

// ---- 厂长资源（changzhang.tv）MacCMS JSON 适配 ----
// 与暴风同构，独立缓存与节流；vod_id 加 cz- 前缀避免与其他源 id 冲突。
const czCache = new Map();
const inflightCz = new Map();

function czCacheGet(key) {
  const hit = czCache.get(key);
  return hit && hit.expires > Date.now() ? hit.value : null;
}
function czCacheSet(key, ttl, value) {
  if (ttl <= 0) return;
  czCache.set(key, { expires: Date.now() + ttl, value });
  if (czCache.size > 400) {
    for (const [k, v] of czCache) if (v.expires <= Date.now()) czCache.delete(k);
  }
}

async function czJson(params, ttl) {
  const qs = buildQuery(params);
  const cacheKey = `cz:${qs}`;
  const cached = czCacheGet(cacheKey);
  if (cached) return cached;
  const running = inflightCz.get(cacheKey);
  if (running) return running;
  const task = (async () => {
    let lastError = null;
    for (const baseHost of CZ_HOSTS) {
      if (hostCooling(baseHost)) continue;
      await hostSlot(baseHost);
      const r = await httpGetText(`${baseHost}/api.php/provide/vod/?${qs}`, {
        headers: { 'User-Agent': UA, Accept: 'application/json,*/*', 'Accept-Encoding': 'identity', Referer: `${CZ_SITE}/` },
        timeout: UPSTREAM_TIMEOUT_MS,
      });
      let data = null;
      if (!r.error && r.status >= 200 && r.status < 300) {
        try { data = JSON.parse(r.body.toString('utf8')); } catch {}
      }
      if (!data || typeof data !== 'object' || !Array.isArray(data.list)) {
        lastError = upstreamFailure('cz provider unavailable');
        coolHost(baseHost, UPSTREAM_COOLDOWN_MS);
        continue;
      }
      czCacheSet(cacheKey, ttl, data);
      return data;
    }
    throw lastError || new Error('all cz providers unavailable');
  })();
  inflightCz.set(cacheKey, task);
  try { return await task; } finally { inflightCz.delete(cacheKey); }
}

// 厂长 vod_id 加 cz- 前缀；分类归一到我方一级 id，保持客户端按 headline 过滤可用。
function normalizeCzRow(row, headlineId) {
  if (!row || typeof row !== 'object') return null;
  const out = { ...row };
  out.vod_id = `cz-${row.vod_id}`;
  // ac=list 是精简行（只有名称/分类/备注），而 ac=detail 批量补全单次要 4-16 秒、
  // 体积 460 KB，必然撞上 5 秒上游 deadline。海报路径由 vod_id 直接拼接即可
  // （实测 p1.czzyplay.com/images/<id>/poster 全部 200），省掉整轮补全请求。
  if (!out.vod_pic && /^\d{1,10}$/.test(String(row.vod_id || ''))) {
    out.vod_pic = `https://p1.czzyplay.com/images/${row.vod_id}/poster`;
  }
  const hid = String(headlineId || '')
    || CZ_LEAF_TO_HEADLINE[String(row.type_id_1)]
    || CZ_LEAF_TO_HEADLINE[String(row.type_id)]
    || '';
  if (hid) {
    out.type_id = hid;
    out.type_name = categoryName(hid) || row.type_name || '';
  }
  return out;
}

async function fetchCzList({ pg, t }) {
  const page = parsePage(pg);
  const cid = String(t || '').trim();
  const czType = cid ? CZ_HEADLINE_TYPES[cid] : null; // null = 全部分类
  if (cid && !czType) throw new Error('cz category unsupported');
  const pagesNeeded = Math.max(1, Math.ceil(PAGE_SIZE / UPSTREAM_PAGE_SIZE));
  const upstreamStart = (page - 1) * pagesNeeded + 1;
  const seen = new Set();
  const list = [];
  let upstreamPagecount = 1;
  let total = 0;
  // 每页都要 1.5-2.5 秒，串行两页会把首屏拖到 5 秒以上；并发拉取由 hostSlot
  // 统一排队（间隔 400ms），总耗时接近单页 RTT。按页序汇总，保证结果稳定。
  const pages = await Promise.all(Array.from({ length: pagesNeeded }, (_, i) => {
    const params = { ac: 'list', pg: upstreamStart + i };
    if (czType) params.t = czType;
    return czJson(params, TTL.list).catch(() => null);
  }));
  for (const data of pages) {
    if (!data) continue;
    upstreamPagecount = Math.max(upstreamPagecount, Number(data.pagecount) || 1);
    total += Number(data.total) || 0;
    for (const item of (Array.isArray(data.list) ? data.list : [])) {
      const key = String(item.vod_id || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push(normalizeCzRow(item, cid));
    }
  }
  if (!list.length) throw new Error('cz list empty');
  return {
    page,
    pagecount: Math.max(1, Math.floor(upstreamPagecount / pagesNeeded)),
    total,
    list: list.slice(0, PAGE_SIZE),
  };
}

async function fetchCzDetail(ids) {
  const raw = String(ids).split(',').map((s) => czRawId(s.trim())).filter(Boolean).join(',');
  if (!raw) return [];
  const data = await czJson({ ac: 'detail', ids: raw }, TTL.detail);
  return (Array.isArray(data.list) ? data.list : []).map((r) => normalizeCzRow(r));
}

async function fetchCzSearch(wd, pg, withPlay) {
  const page = parsePage(pg);
  const data = await czJson({ ac: withPlay ? 'detail' : 'list', wd, pg: page }, TTL.list);
  const list = (Array.isArray(data.list) ? data.list : []).map((r) => normalizeCzRow(r));
  return { page, pagecount: Number(data.pagecount) || 1, total: Number(data.total) || 0, list };
}

// 上游每个镜像都有排队间隔，串行叠加会让首屏多等好几秒；这里限定并发跑完一批请求。
async function runLimited(items, limit, worker) {
  if (!items.length) return;
  const size = Math.max(1, Math.min(limit || 1, items.length));
  let cursor = 0;
  const runners = [];
  for (let i = 0; i < size; i += 1) {
    runners.push((async () => {
      while (cursor < items.length) {
        const item = items[cursor];
        cursor += 1;
        await worker(item);
      }
    })());
  }
  await Promise.all(runners);
}

function parsePage(value) {
  const n = parseInt(String(value || '1'), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 99999);
}

function parseYear(value) {
  const s = String(value || '').trim();
  return /^\d{4}$/.test(s) ? s : '';
}

function categoryParam(value) {
  const s = String(value || '').trim();
  // Accept our headline ids ('1'-'5') or raw MacCMS type_id numbers.
  if (CATEGORY_BY_ID.has(s)) return { kind: 'headline', value: s, headline: s };
  if (/^\d{1,3}$/.test(s) && TYPE_NAMES[s]) {
    const n = Number(s);
    const headline = HEAD_TO_HEADLINE[n] || CHILD_TO_HEADLINE[n] || '';
    return { kind: 'raw', value: n, headline };
  }
  return null;
}

function categoryName(cid) {
  const c = CATEGORY_BY_ID.get(String(cid));
  if (c) return c.name;
  const n = Number(cid);
  return TYPE_NAMES[n] || '';
}

// bfzy list. For a headline category, child types are merged by page.
// Also accepts a raw MacCMS type_id number to fetch that specific sub-category.
async function fetchBfzyList({ pg, t, year, withPlay }) {
  const page = parsePage(pg);
  const pagesNeeded = Math.max(1, Math.ceil(PAGE_SIZE / UPSTREAM_PAGE_SIZE));
  const upstreamStart = (page - 1) * pagesNeeded + 1;
  const cat = categoryParam(t);

  // Build the list of MacCMS type_ids to query.
  let macTypes = null; // null = no type filter; array of nums = specific types
  if (cat) {
    if (cat.kind === 'headline') {
      macTypes = PROVIDER_TYPES[cat.value].children;
    } else {
      // raw MacCMS type_id — fetch exactly that sub-category
      macTypes = [cat.value];
    }
  }
  // Fetch from bfzy with the resolved type filter.

  const seen = new Set();
  const merged = [];
  let total = 0;
  let upstreamPagecount = 1;

  // Helper to fetch one upstream page for one type filter and merge in.
  async function mergeOnePage(typeNum, upPage) {
    const params = { ac: withPlay ? 'detail' : 'list', pg: upPage };
    if (typeNum != null) params.t = typeNum;
    if (year) params.year = year;
    const data = await upstreamJson(params, TTL.list).catch(() => null);
    if (!data) return;
    total += Number(data.total) || 0;
    upstreamPagecount = Math.max(upstreamPagecount, Number(data.pagecount) || 1);
    for (const item of (Array.isArray(data.list) ? data.list : [])) {
      const key = String(item.vod_id || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }

  const jobs = [];
  if (macTypes && macTypes.length) {
    for (const typeNum of macTypes) {
      for (let i = 0; i < pagesNeeded; i += 1) jobs.push([typeNum, upstreamStart + i]);
    }
  } else {
    for (let i = 0; i < pagesNeeded; i += 1) jobs.push([null, upstreamStart + i]);
  }
  // 一个分类可能要抓 2 页 × 多个子分类，串行时每页都要等满排队间隔 + 网络往返。
  // 上游按域名排队，这里并发 4 个只是把等待重叠起来，不会突破镜像的节奏。
  await runLimited(jobs, 4, ([typeNum, upPage]) => mergeOnePage(typeNum, upPage));

  merged.sort((a, b) => String(b.vod_time || '').localeCompare(String(a.vod_time || '')));
  const list = merged.slice(0, PAGE_SIZE);
  if (!withPlay) await hydrate(list);
  return {
    page,
    pagecount: Math.max(1, Math.floor(upstreamPagecount / pagesNeeded)),
    total,
    list,
  };
}

// Slim list rows omit year/area on this provider; fill them from one batch
// detail call for the visible page.
async function hydrate(list) {
  // 只有暴风精简列表缺字段需要补抓；厂长/手动条目也不走这里。
  const ids = list.map((v) => String(v.vod_id || '')).filter((id) => /^\d{1,10}$/.test(id)).slice(0, PAGE_SIZE).join(',');
  if (!ids) return;
  const data = await upstreamJson({ ac: 'detail', ids }, TTL.list).catch(() => null);
  if (!data || !Array.isArray(data.list)) return;
  const byId = new Map(data.list.map((v) => [String(v.vod_id), v]));
  for (let i = 0; i < list.length; i += 1) {
    const full = byId.get(String(list[i].vod_id));
    if (full) list[i] = { ...list[i], ...full };
  }
}

async function fetchListLive({ pg, t, year, withPlay }) {
  const cat = categoryParam(t);
  // 原始 MacCMS 子分类（如 21=动作片）与年份筛选走暴风兜底：
  // 厂长虽有子分类，但其 type_id 体系与我方不同，为避免映射歧义保持与原版一致的行为。
  if (cat && cat.kind === 'raw') return fetchBfzyList({ pg, t, year, withPlay });
  const headlineId = cat
    ? (cat.kind === 'headline' ? cat.value : cat.headline)
    : '';
  const canUseCz = !year && (!headlineId || CZ_HEADLINE_TYPES[headlineId]);
  if (canUseCz) {
    try {
      return await fetchCzList({ pg, t: headlineId });
    } catch {}
  }
  return fetchBfzyList({ pg, t, year, withPlay });
}

async function fetchBfzyDetail(ids) {
  const data = await upstreamJson({ ac: 'detail', ids }, TTL.detail);
  return Array.isArray(data.list) ? data.list : [];
}

async function fetchDetailLive(ids) {
  const idList = String(ids).split(',');
  const bfzyIds = [...new Set(idList.filter((id) => /^\d{1,10}$/.test(id)))];
  const czIds = [...new Set(idList.filter((id) => isCzId(id)))];
  if (bfzyIds.length + czIds.length !== idList.length) throw new Error('invalid vod id');
  const byId = new Map();
  const jobs = [];
  if (bfzyIds.length) jobs.push({ name: 'bfzy', run: () => fetchBfzyDetail(bfzyIds.join(',')) });
  if (czIds.length) jobs.push({ name: 'cz', run: () => fetchCzDetail(czIds.join(',')) });
  // 混合 ID 批量取详情时，单个源失败不应拖垮整批：保留成功源的结果，标记 partial。
  const settled = await Promise.allSettled(jobs.map((job) => job.run()));
  const failed = [];
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      for (const row of result.value) byId.set(String(row.vod_id), row);
    } else {
      failed.push(`${jobs[i].name}:${String((result.reason && result.reason.message) || result.reason)}`);
    }
  });
  if (failed.length === settled.length) throw new Error(failed.join('; '));
  if (failed.length) console.warn(`[quying] detail 部分失败 ${failed.join('; ')}`);
  return { list: idList.map((id) => byId.get(id)).filter(Boolean), partial: failed.length > 0 };
}

async function fetchBfzySearch(wd, pg, withPlay) {
  const data = await upstreamJson({ ac: withPlay ? 'detail' : 'list', wd, pg: parsePage(pg) }, TTL.list);
  const list = Array.isArray(data.list) ? data.list : [];
  if (!withPlay) await hydrate(list);
  return {
    page: parsePage(pg),
    pagecount: Number(data.pagecount) || 1,
    total: Number(data.total) || 0,
    list,
  };
}

async function fetchSearchLive(wd, pg, withPlay) {
  try {
    return await fetchCzSearch(wd, pg, withPlay);
  } catch {}
  return fetchBfzySearch(wd, pg, withPlay);
}

let catalogWarningShown = false;
function catalogFailed(error) {
  if (catalogWarningShown) return;
  catalogWarningShown = true;
  console.warn(`[quying] catalog store error: ${String((error && error.message) || error)}`);
}

// 数据库读写超时兜底：Neon 冷启动偶尔要几秒，超时就当未命中，避免拖住前台。
async function readCatalogQuery(key) {
  if (!STORES.catalogStore) return null;
  try {
    return await withTimeout(STORES.catalogStore.getQuery(key), 2000);
  } catch (error) { catalogFailed(error); return null; }
}

async function saveCatalogQuery(key, value, ttl) {
  if (!STORES.catalogStore) return false;
  try {
    await withTimeout(STORES.catalogStore.saveQuery(key, value, ttl), 5000);
    return true;
  } catch (error) { catalogFailed(error); return false; }
}

const catalogRefreshQueue = [];
const catalogRefreshing = new Set();
const catalogRefreshRetryAt = new Map();
let catalogRefreshActive = false;

async function drainCatalogRefresh() {
  while (catalogRefreshQueue.length) {
    const task = catalogRefreshQueue.shift();
    try {
      const value = await task.loader();
      if (value && value.partial) {
        catalogRefreshRetryAt.set(task.key, Date.now() + UPSTREAM_COOLDOWN_MS);
        continue;
      }
      // 后台刷新同样不能用精简行覆盖库里的完整结果，稍后重试。
      if (value && (task.key.startsWith('list:') || task.key.startsWith('search:')) && listIsSlim(value.list)) {
        catalogRefreshRetryAt.set(task.key, Date.now() + UPSTREAM_COOLDOWN_MS);
        continue;
      }
      catalogRefreshRetryAt.delete(task.key);
      if (!(await saveCatalogQuery(task.key, value, task.ttl))) {
        catalogRefreshRetryAt.set(task.key, Date.now() + UPSTREAM_COOLDOWN_MS);
      }
    } catch {
      // Stale rows stay available; avoid refreshing the same failed key per request.
      catalogRefreshRetryAt.set(task.key, Date.now() + UPSTREAM_COOLDOWN_MS);
    } finally {
      catalogRefreshing.delete(task.key);
    }
  }
  catalogRefreshActive = false;
}

function scheduleCatalogRefresh(key, ttl, loader) {
  if (!STORES.catalogStore || catalogRefreshing.has(key)) return;
  if ((catalogRefreshRetryAt.get(key) || 0) > Date.now()) return;
  catalogRefreshing.add(key);
  catalogRefreshQueue.push({ key, ttl, loader });
  if (!catalogRefreshActive) {
    catalogRefreshActive = true;
    setImmediate(drainCatalogRefresh);
  }
}

// 实例级页面缓存：没有配置数据库时也能让热实例直接返回整页，
// 不必每次刷新都回采集源。有效期取 TTL（列表 60 分钟、详情 12 小时）。
const PAGE_MEM = new Map();
const PAGE_MEM_MAX = 6 * 60 * 60 * 1000;
const PAGE_MEM_KEYS_MAX = 400;
// 精简行/部分成功的结果只做短缓存：既避免每个请求都回源，也不会把缺字段的页面钉住 60 分钟。
const PAGE_MEM_SHORT_MS = 120000;

function pageMemGet(key) {
  const entry = PAGE_MEM.get(key);
  if (!entry) return null;
  if (entry.exp <= Date.now()) { PAGE_MEM.delete(key); return null; }
  return entry;
}

function pageMemSet(key, value, ttl, { short = false } = {}) {
  if (!value) return;
  if (PAGE_MEM.size >= PAGE_MEM_KEYS_MAX) PAGE_MEM.clear();
  const life = short ? PAGE_MEM_SHORT_MS : Math.min(Math.max(ttl, 60000), PAGE_MEM_MAX);
  PAGE_MEM.set(key, { value, exp: Date.now() + life, short });
}

// 上游 ac=list 精简行：详情未补全时没有海报。这里只看 vod_pic（页面最直观的缺失信号），
// 且要求抽样行「全部」缺海报才判定整页精简，避免个别影片本身无海报导致反复重拉。
function rowHasPoster(row) {
  return Boolean(row && typeof row === 'object' && row.vod_pic && String(row.vod_pic).trim());
}
function listIsSlim(list) {
  if (!Array.isArray(list) || !list.length) return false;
  return list.slice(0, 5).every((row) => !rowHasPoster(row));
}
function cachedIsSlim(cached) {
  return listIsSlim(cached && cached.value && cached.value.list);
}

async function catalogQuery(key, ttl, loader, localLoader) {
  // 只有片库列表（list:/search）需要「精简行」兜底；频道池/榜单等键不参与，
  // 避免个别本来就没海报的条目导致反复回源。
  const guardSlim = key.startsWith('list:') || key.startsWith('search:');
  const slimOf = (value) => guardSlim && Boolean(value && listIsSlim(value.list));
  const shortLived = (value) => Boolean(value && (value.partial || slimOf(value)));
  // 短缓存（精简行/部分成功）只在 2 分钟内兜底，避免每个请求都回源打爆上游。
  const memo = pageMemGet(key);
  if (memo) return memo.value;
  const cached = await readCatalogQuery(key);
  if (cached) {
    const slimCached = guardSlim && cachedIsSlim(cached);
    if (!slimCached && !cached.stale) return cached.value;
    // Serverless 实例在响应结束后随时会被回收，后台刷新往往来不及落库。
    // 完整但过期的缓存：先返回旧页面，再用 ctx.waitUntil 保证后台刷新一定落库，
    // 避免过期后的首个请求（每 60 分钟一次）同步等待 5-8 秒。
    if (ENV.VERCEL || isWorkers) {
      const ctx = globalThis.__CF_CTX__;
      if (!slimCached && ctx && typeof ctx.waitUntil === 'function' && !catalogRefreshing.has(key)) {
        catalogRefreshing.add(key);
        ctx.waitUntil((async () => {
          try {
            const value = await loader();
            if (value && !shortLived(value)) {
              await saveCatalogQuery(key, value, ttl);
              pageMemSet(key, value, ttl);
            }
          } catch {
            // 后台刷新失败继续沿用旧缓存，下一个过期请求再试。
          } finally {
            catalogRefreshing.delete(key);
          }
        })());
        return cached.value;
      }
      try {
        const value = await loader();
        if (value && shortLived(value)) {
          // 旧缓存完整：不用精简/部分结果覆盖它，继续沿用旧缓存
          if (!slimCached) {
            pageMemSet(key, cached.value, ttl);
            return cached.value;
          }
          // 旧缓存本身也坏：先把这次结果短缓存，避免每个请求都打上游
          pageMemSet(key, value, ttl, { short: true });
          return value;
        }
        if (value) {
          await saveCatalogQuery(key, value, ttl);
          pageMemSet(key, value, ttl);
        }
        return value;
      } catch {
        // loader 也挂了：旧缓存也是精简行 → 返回精简行，否则返回旧缓存
        return slimCached ? null : cached.value;
      }
    }
    scheduleCatalogRefresh(key, ttl, loader);
    return cached.value;
  }
  if (STORES.catalogStore && localLoader) {
    let local = null;
    try { local = await localLoader(); } catch (error) { catalogFailed(error); }
    // 本地库的精简行不能直接返回／落库，继续走实时采集补全
    if (local && Array.isArray(local.list) && local.list.length && !slimOf(local)) {
      if (await saveCatalogQuery(key, local, ttl)) scheduleCatalogRefresh(key, ttl, loader);
      pageMemSet(key, local, ttl);
      return local;
    }
  }
  const value = await loader();
  if (shortLived(value)) {
    // 精简/部分成功：不落库，只做短缓存，下次请求再尝试补全
    pageMemSet(key, value, ttl, { short: true });
    return value;
  }
  await saveCatalogQuery(key, value, ttl);
  pageMemSet(key, value, ttl);
  return value;
}

function listCacheKey({ pg, t, year, withPlay } = {}) {
  // 查询键必须用字符串，否则原始二级分类会全部落到同一个 [object Object] 缓存上。
  const cat = categoryParam(t);
  const catKey = cat ? `${cat.kind}:${cat.value}` : '';
  return `list:v7:${withPlay ? 1 : 0}:${parsePage(pg)}:${PAGE_SIZE}:${catKey}:${parseYear(year)}`;
}

const RANK_KINDS = new Set(['new', 'hot', 'score']);
const RANK_SOURCE_PAGES = 2;

// ---- 豆瓣榜单 ----：最新/最热/高分的候选与排序来自豆瓣，再按片名精确匹配本站可播片源。
// 豆瓣不可用（被墙/风控/结构变化）时自动回退到上游排序。
const DOUBAN_API_BASE = 'https://m.douban.com/rexxar/api/v2/subject_collection';
const DOUBAN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DOUBAN_REFERER = 'https://m.douban.com/movie/';
// 最新 = 豆瓣新片榜；最热 = 实时热门电影 + 热门剧集；高分 = 豆瓣电影 Top250。
const DOUBAN_COLLECTIONS = {
  new: ['movie_latest'],
  hot: ['movie_hot', 'tv_hot'],
  score: ['movie_top250'],
};
const DOUBAN_CANDIDATE_LIMIT = 100; // 每个榜单最多取多少条豆瓣候选
const DOUBAN_RESOLVE_LIMIT = 100;   // 最多为多少条候选做片名匹配
const RANK_POOL_LIMIT = 80;         // 榜单池上限，决定可翻页的总条数
const RANK_SEARCH_CONCURRENCY = 8;  // 片名匹配的并发度（实测 80 条冷查询约 6s 且无失败）
const RANK_BUILD_BUDGET_MS = 30000; // 构池时间预算（Vercel 函数上限 60s，留出落库余量）

// 向厂长镜像按片名搜索；榜单匹配走并发，因此不占用全局 400ms 主机节流。
// 单条失败只当未命中：批量匹配时一次超时不应触发整源冷却，否则整张榜会瞬间变空。
// 暴风播放地址已全站失效，不再参与榜单匹配。
async function searchOnHost(host, wd) {
  const qs = buildQuery({ ac: 'detail', wd, pg: 1 });
  const r = await httpGetText(`${host}/api.php/provide/vod/?${qs}`, {
    headers: { 'User-Agent': UA, Accept: 'application/json,*/*', 'Accept-Encoding': 'identity', Referer: `${CZ_SITE}/` },
    timeout: Math.max(UPSTREAM_TIMEOUT_MS, 8000),
  });
  if (r.error || r.status < 200 || r.status >= 300) return null;
  let data;
  try { data = JSON.parse(r.body.toString('utf8')); } catch { return null; }
  const rows = Array.isArray(data && data.list) ? data.list : [];
  return rows.map((v) => ({ ...v, vod_id: `cz-${v.vod_id}` }));
}

// 把待匹配的豆瓣标题并发分摊到各厂长镜像上搜索；超过时间预算即停止，宁缺毋滥。
async function searchTitlesOnHosts(candidates, out, deadline) {
  const hosts = CZ_HOSTS.filter((h) => !hostCooling(h));
  if (!hosts.length) return;
  let cursor = 0;
  await Promise.all(Array.from({ length: RANK_SEARCH_CONCURRENCY }, async () => {
    while (Date.now() < deadline) {
      const i = cursor;
      cursor += 1;
      if (i >= candidates.length) return;
      const c = candidates[i];
      if (out.has(c.key)) continue;
      const host = hosts[i % hosts.length];
      let list = await searchOnHost(host, c.title).catch(() => null);
      if (!list) list = await searchOnHost(host, c.title).catch(() => null); // 偶发超时重试一次
      if (!list) continue;
      const row = list.find((v) => titleKey(v && v.vod_name) === c.key) || null;
      if (row) out.set(c.key, { row, year: c.year });
    }
  }));
}

async function fetchDoubanCollection(id, count) {
  // 豆瓣接口单次最多返回 50 条，需要翻页才能拿满候选。
  const target = Math.max(1, Number(count) || 1);
  const items = [];
  for (let start = 0; start < target; start += 50) {
    const size = Math.min(50, target - start);
    const url = `${DOUBAN_API_BASE}/${id}/items?start=${start}&count=${size}`;
    const resp = await httpGetText(url, {
      timeout: UPSTREAM_TIMEOUT_MS,
      headers: {
        'User-Agent': DOUBAN_UA,
        Referer: DOUBAN_REFERER,
        Accept: 'application/json, text/plain, */*',
        'Accept-Encoding': 'identity',
      },
    });
    if (resp.status < 200 || resp.status >= 300) throw new Error(`douban collection failed: ${resp.status}`);
    let json;
    try { json = JSON.parse(resp.body.toString('utf8')); } catch { throw new Error('douban invalid json'); }
    const page = Array.isArray(json && json.subject_collection_items) ? json.subject_collection_items : [];
    items.push(...page);
    if (page.length < size) break;
  }
  return items
    .map((it) => ({
      title: normalizedTitle(it && it.title),
      year: doubanItemYear(it),
    }))
    .filter((it) => it.title);
}

// Top250 等集合不返回 year 字段，需要从 card_subtitle 的「1994 / 美国 / …」里补。
function doubanItemYear(item) {
  const direct = String((item && item.year) || '').trim();
  if (/^\d{4}$/.test(direct)) return direct;
  const match = String((item && item.card_subtitle) || '').match(/^(\d{4})\b/);
  return match ? match[1] : '';
}

function rankYearMatches(year, y) {
  if (!y) return true;
  const n = parseInt(String(year || ''), 10);
  if (!Number.isFinite(n)) return false;
  if (y === 'older') return n < 2020;
  return String(n) === String(y);
}

async function fetchDoubanRankPool(kind, y) {
  const deadline = Date.now() + RANK_BUILD_BUDGET_MS;
  const ids = DOUBAN_COLLECTIONS[kind] || [];
  const candidates = [];
  const seen = new Set();
  for (const id of ids) {
    const list = await fetchDoubanCollection(id, DOUBAN_CANDIDATE_LIMIT).catch(() => []);
    for (const item of list) {
      if (!rankYearMatches(item.year, y)) continue;
      const key = titleKey(item.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      candidates.push({ title: item.title, key, year: item.year });
    }
  }
  if (!candidates.length) throw new Error('douban rank unavailable');

  const matched = new Map();

  // 1) 本地库已收录的厂长条目直接复用；暴风行不采用（播放地址全站失效）。
  for (const c of candidates) {
    let row = null;
    try { row = await findLocalExactVod(c.title); } catch {}
    if (row && isCzId(row.vod_id)) matched.set(c.key, { row, year: c.year });
  }

  // 2) 仍未命中的候选并发按片名搜索（厂长 ac=list 的列表页只含近期上传，不能代替全库检索）。
  const pending = candidates.filter((c) => !matched.has(c.key)).slice(0, DOUBAN_RESOLVE_LIMIT);
  if (pending.length && Date.now() < deadline) await searchTitlesOnHosts(pending, matched, deadline);

  const rows = [];
  const rowSeen = new Set();
  for (const c of candidates) {
    const entry = matched.get(c.key);
    if (!entry) continue;
    let row = entry.row;
    // 上游精简列表可能缺年份，用豆瓣年份补齐，保证卡片展示完整。
    if (!row.vod_year && entry.year) row = { ...row, vod_year: entry.year };
    if (!rankYearMatches(row.vod_year, y)) continue;
    const id = String(row.vod_id || '');
    if (!id || rowSeen.has(id)) continue;
    rowSeen.add(id);
    rows.push(row);
    if (rows.length >= RANK_POOL_LIMIT) break;
  }
  if (!rows.length) throw new Error('douban rank no playable match');
  return rows;
}

// 最新/最热/高分推荐：优先使用豆瓣榜单，失败时回退上游排序。
async function fetchRankedList(kind, pg, withPlay, year) {
  const page = parsePage(pg);
  const y = parseYear(year);
  try {
    // 快照必须是 { page, pagecount, total, list } 结构，才能被查询缓存正确存取。
    const cached = await catalogQuery(`rank:douban:v4:${kind}:${y || ''}`, TTL.list, async () => {
      const list = await fetchDoubanRankPool(kind, y);
      return { page: 1, pagecount: 1, total: list.length, list };
    });
    const pool = cached && Array.isArray(cached.list) ? cached.list : [];
    if (!pool.length) throw new Error('douban rank empty');
    const start = (page - 1) * PAGE_SIZE;
    const list = pool.slice(start, start + PAGE_SIZE).map((v) => ({ ...v }));
    if (!withPlay) await hydrate(list);
    return {
      page,
      pagecount: Math.max(1, Math.ceil(pool.length / PAGE_SIZE)),
      total: pool.length,
      list,
    };
  } catch (error) {
    console.error('[rank] douban fallback:', (error && error.message) || error);
    return fetchRankedListUpstream(kind, pg, withPlay, year);
  }
}

// 上游排序回退：上游不支持排序参数，取前几页本地排序后分页。
// 最新 = 上游默认 vod_time 倒序，直接透传分页；
// 最热 = 按 vod_hits 排序（该字段只在 ac=detail 返回）；高分 = 按 vod_score 排序。
async function fetchRankedListUpstream(kind, pg, withPlay, year) {
  const page = parsePage(pg);
  const y = parseYear(year);
  if (kind === 'new' && !y) return fetchCzList({ pg: page, t: '' });
  const all = [];
  const seen = new Set();
  // 榜单回退要扫多页上游，串行等于把每页的排队间隔叠起来；并发着色但保持页序稳定。
  // 走厂长 detail 才有 vod_hits / vod_score，并顺手带上可播地址。
  const pageNos = Array.from({ length: RANK_SOURCE_PAGES }, (_, i) => i + 1);
  // ac=detail 单页耗时长且易撞 5s 截止线，每页失败后重试一次，避免整页榜单因单页抖动而空。
  const fetchPage = async (p) => {
    const params = { ac: 'detail', pg: p };
    if (y) params.year = y;
    let data = await czJson(params, TTL.list).catch(() => null);
    if (!data) data = await czJson(params, TTL.list).catch(() => null);
    return data;
  };
  const pages = await Promise.all(pageNos.map(fetchPage));
  for (const data of pages) {
    if (!data) continue;
    for (const item of (Array.isArray(data.list) ? data.list : [])) {
      const key = String(item.vod_id || '');
      if (!key || seen.has(key)) continue;
      if (y && String(item.vod_year || '') !== y) continue;
      seen.add(key);
      all.push({ ...item, vod_id: `cz-${item.vod_id}` });
    }
  }
  const metric = kind === 'hot'
    ? (v) => Number(v.vod_hits) || 0
    : kind === 'score'
      ? (v) => Number(v.vod_score) || 0
      : (v) => String(v.vod_time || '');
  all.sort((a, b) => {
    const av = metric(a);
    const bv = metric(b);
    return typeof av === 'string' ? String(bv).localeCompare(String(av)) : bv - av;
  });
  const start = (page - 1) * PAGE_SIZE;
  const list = all.slice(start, start + PAGE_SIZE);
  // ac=detail 已是完整行，无需再 hydrate 重复补全。
  return {
    page,
    pagecount: Math.max(1, Math.ceil(all.length / PAGE_SIZE)),
    total: all.length,
    list,
  };
}

async function fetchList({ pg, t, year, withPlay }) {
  const cat = categoryParam(t);
  if (cat && cat.kind === 'headline' && RANK_KINDS.has(cat.value)) {
    const key = `rank:${cat.value}:v4:${withPlay ? 1 : 0}:${parsePage(pg)}:${PAGE_SIZE}:${parseYear(year)}`;
    return catalogQuery(key, TTL.list, () => fetchRankedList(cat.value, pg, withPlay, year));
  }
  return catalogQuery(listCacheKey({ pg, t, year, withPlay }), TTL.list, () => fetchListLive({ pg, t, year, withPlay }));
}

async function fetchDetail(ids) {
  const idList = String(ids).split(',').map((s) => s.trim()).filter(Boolean);
  const manualIds = idList.filter((id) => id.startsWith('manual-'));
  const upstreamIds = idList.filter((id) => !id.startsWith('manual-'));
  const rows = [];
  for (const id of manualIds) {
    const vod = await manualVodById(id);
    if (vod) rows.push(vod);
  }
  if (upstreamIds.length) {
    const key = `detail:${upstreamIds.join(',')}`;
    const data = await catalogQuery(key, TTL.detail, async () => {
      const result = await fetchDetailLive(upstreamIds.join(','));
      return { page: 1, pagecount: 1, total: result.list.length, list: result.list, partial: result.partial };
    });
    rows.push(...data.list);
  }
  return rows;
}

async function fetchSearch(wd, pg, withPlay) {
  const page = parsePage(pg);
  const title = normalizedTitle(wd).toLowerCase();
  const key = `search:v2:${withPlay ? 1 : 0}:${title}:${page}`;
  return catalogQuery(
    key,
    TTL.list,
    () => fetchSearchLive(wd, page, withPlay),
    () => STORES.catalogStore.searchVods(title, page, withPlay),
  );
}

// ---- 首页/栏目推荐：只采集标题，再匹配本站片源；播放仍走现有 4K/暴风源 ----
const KAN_API_BASE = 'https://api.web.360kan.com/v1';
const KAN_SECTIONS = {
  home: { title: '首页推荐', cat: null, rankCat: null, ourType: '' },
  movie: { title: '电影推荐', cat: '1', rankCat: 2, ourType: '1' },
  tv: { title: '电视剧推荐', cat: '2', rankCat: 3, ourType: '2' },
  variety: { title: '综艺推荐', cat: '3', rankCat: 4, ourType: '3' },
  anime: { title: '动漫推荐', cat: '4', rankCat: 5, ourType: '4' },
};
const KAN_CANDIDATE_LIMIT = 30;
const KAN_TITLE_CACHE = new Map();

async function fetchKanJson(url) {
  const resp = await httpGetText(url, {
    timeout: UPSTREAM_TIMEOUT_MS,
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.360kan.com/',
      Accept: 'application/json,text/plain,*/*',
      'Accept-Encoding': 'identity',
    },
  });
  if (resp.status < 200 || resp.status >= 300) throw new Error(`recommend request failed: ${resp.status}`);
  let json;
  try { json = JSON.parse(resp.body.toString('utf8')); } catch { throw new Error('recommend invalid json'); }
  if (json && json.errno !== 0) throw new Error(`recommend error: ${json.msg || 'unknown'}`);
  return json;
}

async function fetchKanBlock(blockid, size) {
  const url = `${KAN_API_BASE}/block?blockid=${encodeURIComponent(blockid)}&size=${Math.max(1, Number(size) || KAN_CANDIDATE_LIMIT)}`;
  const json = await fetchKanJson(url);
  const list = json && json.data && Array.isArray(json.data.lists) ? json.data.lists : [];
  return list.filter((item) => item && item.title);
}

async function fetchKanRank(cat, size) {
  const url = `${KAN_API_BASE}/rank?cat=${encodeURIComponent(cat)}&size=${Math.max(1, Number(size) || KAN_CANDIDATE_LIMIT)}`;
  const json = await fetchKanJson(url);
  const list = Array.isArray(json && json.data) ? json.data : [];
  return list.filter((item) => item && item.title);
}

async function findLocalExactVod(title) {
  if (!STORES.catalogStore) return null;
  try {
    const data = await STORES.catalogStore.searchVods(title, 1, false);
    const list = Array.isArray(data && data.list) ? data.list : [];
    const key = titleKey(title);
    return list.find((v) => titleKey(v.vod_name) === key) || null;
  } catch (error) { catalogFailed(error); return null; }
}

async function resolveKanVod(item) {
  const title = normalizedTitle(item && item.title);
  const key = titleKey(title);
  if (!key) return null;
  if (KAN_TITLE_CACHE.has(key)) return KAN_TITLE_CACHE.get(key) || null;
  let row = await findLocalExactVod(title);
  if (!row) {
    try {
      const data = await fetchCzSearch(title, 1, false);
      const candidates = Array.isArray(data.list) ? data.list : [];
      row = candidates.find((v) => titleKey(v.vod_name) === key) || null;
    } catch {}
  }
  if (!row) {
    try {
      const data = await fetchBfzySearch(title, 1, false);
      const candidates = Array.isArray(data.list) ? data.list : [];
      row = candidates.find((v) => titleKey(v.vod_name) === key) || null;
    } catch {}
  }
  KAN_TITLE_CACHE.set(key, row || null);
  return row;
}

async function collectKanRecommendations(section) {
  const cfg = KAN_SECTIONS[section];
  if (!cfg) throw new Error('unknown kan section');
  const rows = section === 'home'
    ? await fetchKanBlock(522, KAN_CANDIDATE_LIMIT)
    : await fetchKanRank(cfg.rankCat, KAN_CANDIDATE_LIMIT);
  const seeds = rows.filter((item) => !cfg.cat || String(item.cat || '') === cfg.cat);
  const list = [];
  const seen = new Set();
  for (const item of seeds) {
    if (list.length >= 12) break;
    const row = await resolveKanVod(item);
    if (!row) continue;
    const id = String(row.vod_id);
    if (seen.has(id)) continue;
    seen.add(id);
    list.push(row);
  }
  if (!list.length) throw new Error('recommendation unavailable');
  return { page: 1, pagecount: 1, total: list.length, list, source: 'recommend' };
}

async function fetchKanRecommendations(section, limit) {
  const max = Math.max(1, Math.min(30, Number(limit) || 12));
  return catalogQuery(
    `kan:v2:${section}:${max}`,
    TTL.list,
    () => collectKanRecommendations(section).then((data) => ({ ...data, list: data.list.slice(0, max) })),
  );
}

// ---- 创意频道：数据库筛选优先，不足时上游采集并自动入库 ----
// 每个频道是一份「候选池快照」：去重排序后整池 saveQuery（所有候选自动 saveVod 入库），
// 分页只从快照切片，避免逐页回源造成重复/漂移。采集统一走暴风 MacCMS（含演员/评分/热度字段）。
const CHANNEL_POOL_LIMIT = 120;
const CHANNELS = [
  { id: 'guess', group: '为你精选', name: '猜你喜欢', icon: '💡', desc: '越看越懂你：从你最近点开的作品出发，挑出气质相近、值得继续追下去的片单。', kind: 'guess' },
  { id: 'score', group: '为你精选', name: '高分榜', icon: '🏆', desc: '口碑数字先说话：只收录有明确评分的作品，从高到低慢慢品味。', kind: 'score' },
  { id: 'praise', group: '为你精选', name: '口碑榜', icon: '👍', desc: '经得起反复打开的作品：筛掉低分噪音，按热度与认可度呈现口碑之选。', kind: 'praise' },
  { id: 'hot', group: '为你精选', name: '热门精选', icon: '🔥', desc: '按播放热度排序：大家正在反复点开的热门内容，一次看个够。', kind: 'hot' },
  { id: 'latest', group: '为你精选', name: '最近热更', icon: '🕒', desc: '按更新时间排序：追新片、追新剧不用等，新内容第一时间送到眼前。', kind: 'latest' },
  { id: 'classic', group: '为你精选', name: '经典老片', icon: '🕰️', desc: '千禧年前后的口碑佳作，重温那些反复看过的故事。', kind: 'classic', maxYear: 2015 },
  { id: 'marvel', group: '系列宇宙', name: '漫威宇宙', icon: '🦸', desc: '超级英雄集结时刻：钢铁侠、美队、蜘蛛侠……一起重返漫威宇宙的热血与浪漫。', kind: 'series', keywords: ['复仇者联盟', '钢铁侠', '美国队长', '雷神', '蜘蛛侠', '奇异博士', '银河护卫队', '黑豹'] },
  { id: 'harrypotter', group: '系列宇宙', name: '哈利·波特', icon: '⚡', desc: '九又四分之三站台已开启：霍格沃茨、魔法部与神奇动物，陪你重返那个有求必应的世界。', kind: 'series', keywords: ['哈利波特', '哈利·波特', '神奇动物在哪里', '神奇动物：'] },
  { id: 'fastfurious', group: '系列宇宙', name: '速度与激情', icon: '🏎️', desc: '引擎轰鸣，家族不散：从街头飙车到全球冒险，一次补齐肾上腺素名场面。', kind: 'series', keywords: ['速度与激情'] },
  { id: 'detectivechinatown', group: '系列宇宙', name: '唐人街探案', icon: '🕵️', desc: '唐仁与秦风再度合体：搞笑探案、反转谜局，一路笑着追到真相。', kind: 'series', keywords: ['唐人街探案', '唐探'] },
  { id: 'fourclassics', group: '系列宇宙', name: '四大名著', icon: '📜', desc: '西游、水浒、三国、红楼：旧时王谢堂前燕，飞入寻常百姓家。', kind: 'series', keywords: ['西游记', '水浒传', '三国演义', '红楼梦'] },
  { id: 'tomb', group: '系列宇宙', name: '盗墓笔记', icon: '🧭', desc: '倒斗摸金、进入古墓：谜雾、机关与兄弟情，一次连刷整套冒险。', kind: 'series', keywords: ['盗墓', '鬼吹灯', '盗墓笔记'] },
  { id: 'star-cheng-long', group: '明星专场', name: '成龙频道', icon: '🥋', desc: '动作招牌，笑点也硬：成龙式搏命动作与功夫喜剧，一次看个痛快。', kind: 'star', actor: '成龙' },
  { id: 'star-zhou-xing-chi', group: '明星专场', name: '周星驰频道', icon: '😂', desc: '无厘头里藏着温柔：周星驰经典银幕时刻，笑过之后还想再刷。', kind: 'star', actor: '周星驰' },
  { id: 'star-wu-jing', group: '明星专场', name: '吴京频道', icon: '🎖️', desc: '硬汉气质拉满：拳拳到肉的动作场面与家国叙事，热血值直接拉满。', kind: 'star', actor: '吴京' },
  { id: 'star-shen-teng', group: '明星专场', name: '沈腾频道', icon: '🤣', desc: '笑点长在他身上：沈腾式喜感与名场面，适合随时来一集解压。', kind: 'star', actor: '沈腾' },
  { id: 'star-liu-dehua', group: '明星专场', name: '刘德华频道', icon: '🎬', desc: '天王仍在银幕：警匪、动作、喜剧与深情角色，一口气补齐代表作。', kind: 'star', actor: '刘德华' },
  { id: 'star-zhen-zidan', group: '明星专场', name: '甄子丹频道', icon: '🥋', desc: '拳脚与硬桥段：从叶问到现代动作片，招式干净利落。', kind: 'star', actor: '甄子丹' },
  { id: 'star-wang-baoqiang', group: '明星专场', name: '王宝强频道', icon: '🌾', desc: '从傻根到喜剧担当：草根逆袭与生活流笑料，越看越有代入感。', kind: 'star', actor: '王宝强' },
  { id: 'star-liu-yifei', group: '明星专场', name: '刘亦菲频道', icon: '🧚', desc: '古装仙气与都市文艺两头抓：清冷与温柔两种气质都在这里。', kind: 'star', actor: '刘亦菲' },
  { id: 'type-scifi', group: '类型片单', name: '科幻频道', icon: '🛸', desc: '太空、未来与未知想象：硬核设定与浪漫脑洞一次看全。', kind: 'type', typeIds: ['24'] },
  { id: 'type-action', group: '类型片单', name: '动作频道', icon: '💥', desc: '拳脚、枪火与追车：肾上腺素拉满的硬桥段合集。', kind: 'type', typeIds: ['21'] },
  { id: 'type-comedy', group: '类型片单', name: '喜剧频道', icon: '😆', desc: '笑点密集的一整片：解闷、减压、下饭都合适。', kind: 'type', typeIds: ['22'] },
  { id: 'type-romance', group: '类型片单', name: '爱情频道', icon: '💗', desc: '心动瞬间与关系博弈：甜、酸、遗憾都替你备好了。', kind: 'type', typeIds: ['25'] },
  { id: 'type-war', group: '类型片单', name: '战争频道', icon: '🎖️', desc: '硝烟、历史与家国：值得慢下来看的厚重故事。', kind: 'type', typeIds: ['27'] },
  { id: 'type-doc', group: '类型片单', name: '纪录片频道', icon: '🌏', desc: '真实世界的重量与辽阔：山川、人物与历史都被认真讲给你听。', kind: 'type', typeIds: ['28'] },
  { id: 'type-horror', group: '类型片单', name: '恐怖频道', icon: '👻', desc: '深夜慎入：鬼屋、悬疑惊悚与未知恐惧，想吓又想看。', kind: 'type', typeIds: ['23'] },
  { id: 'type-hk-drama', group: '类型片单', name: '港剧频道', icon: '🏙️', desc: '粤语长剧与港式节奏：警匪、职场、家庭各有味道。', kind: 'type', typeIds: ['33'] },
  { id: 'type-kr-drama', group: '类型片单', name: '韩剧频道', icon: '💌', desc: '韩式叙事与心动线：复仇、甜恋与治愈轮番上阵。', kind: 'type', typeIds: ['34'] },
  { id: 'guoman', group: '动漫短剧', name: '国漫频道', icon: '🐉', desc: '国风想象力正在起飞：热血少年、东方神话与手绘美学，一起见证国漫高光。', kind: 'guoman' },
  { id: 'type-jp-anime', group: '动漫短剧', name: '日漫频道', icon: '🌸', desc: '番剧与动画电影：少年成长、热血战斗与细腻日常。', kind: 'type', typeIds: ['41'] },
  { id: 'type-short', group: '动漫短剧', name: '短剧频道', icon: '📱', desc: '一集几分钟，剧情不注水：碎片时间也能追的爽感。', kind: 'type', typeIds: ['58'] },
  { id: 'type-xianxia', group: '动漫短剧', name: '仙侠短剧', icon: '🗡️', desc: '修仙、江湖与逆袭：东方玄幻的爽感一集接一集。', kind: 'type', typeIds: ['66'] },
  { id: 'type-eu-drama', group: '动漫短剧', name: '欧美剧频道', icon: '🎭', desc: '海外精品剧集：悬疑、科幻与犯罪叙事，别错过另一边的精彩。', kind: 'type', typeIds: ['32'] },
  { id: 'type-football', group: '动漫短剧', name: '足球频道', icon: '⚽', desc: '绿茵场上的每一分钟：联赛、杯赛与国家队大战。', kind: 'type', typeIds: ['54'] },
];
const CHANNEL_BY_ID = new Map(CHANNELS.map((c) => [c.id, c]));

function channelRule(ch) {
  if (ch.kind === 'series') return { kind: 'series', keywords: ch.keywords, limit: CHANNEL_POOL_LIMIT };
  if (ch.kind === 'star') return { kind: 'star', actors: [ch.actor], limit: CHANNEL_POOL_LIMIT };
  if (ch.kind === 'type') return { kind: 'type', typeIds: (ch.typeIds || []).map(String), limit: CHANNEL_POOL_LIMIT };
  if (ch.kind === 'classic') return { kind: 'classic', maxYear: ch.maxYear || 2015, limit: CHANNEL_POOL_LIMIT };
  return { kind: ch.kind, limit: CHANNEL_POOL_LIMIT };
}

function channelScore(v) { const n = Number(v && v.vod_score); return Number.isFinite(n) ? n : 0; }
function channelHits(v) { const n = Number(v && v.vod_hits); return Number.isFinite(n) ? n : 0; }
function channelTime(v) { return String((v && v.vod_time) || ''); }

function channelItemMatches(ch, v) {
  if (!v) return false;
  if (ch.kind === 'score') return channelScore(v) > 0;
  if (ch.kind === 'praise') return channelScore(v) >= 6;
  if (ch.kind === 'type') return (ch.typeIds || []).map(String).includes(String(v.type_id || ''));
  if (ch.kind === 'classic') {
    const y = Number(v.vod_year);
    return Number.isFinite(y) && y >= 1900 && y <= (ch.maxYear || 2015) && channelScore(v) > 0;
  }
  if (ch.kind === 'series') {
    const name = normalizedTitle(v.vod_name || '').toLowerCase();
    return (ch.keywords || []).some((k) => {
      const key = normalizedTitle(k).toLowerCase();
      return key && name.includes(key);
    });
  }
  if (ch.kind === 'star') return String(v.vod_actor || '').includes(ch.actor);
  if (ch.kind === 'guoman') {
    const type = String(v.type_id || '');
    const area = String(v.vod_area || '');
    return type === '40' || (['4', '41', '42', '43'].includes(type) && area.includes('大陆'));
  }
  return true;
}

function sortChannelPool(ch, all) {
  // 最终兜底校验：采集和库筛合并后，仍按频道主题规则过滤一次，避免出现随机/无关内容。
  const list = all.filter((v) => channelItemMatches(ch, v));
  const metric = ch.kind === 'praise' || ch.kind === 'hot' ? channelHits : channelScore;
  const sorted = ch.kind === 'latest'
    ? list.sort((a, b) => channelTime(b).localeCompare(channelTime(a)) || metric(b) - metric(a))
    : list.sort((a, b) => metric(b) - metric(a) || String(a.vod_id).localeCompare(String(b.vod_id)));
  return sorted.slice(0, CHANNEL_POOL_LIMIT);
}

async function collectChannelPool(ch) {
  const seen = new Set();
  const all = [];
  const push = (items) => {
    for (const item of items || []) {
      const id = String(item && item.vod_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      all.push(item);
    }
  };
  if (ch.kind === 'score' || ch.kind === 'praise') {
    const ac = ch.kind === 'praise' ? 'detail' : 'list';
    const pages = await Promise.all(Array.from({ length: RANK_SOURCE_PAGES }, (_, i) =>
      upstreamJson({ ac, pg: i + 1 }, TTL.list).catch(() => null)
    ));
    for (const data of pages) push(data?.list);
  } else if (ch.kind === 'guoman') {
    const pages = await Promise.all(Array.from({ length: 3 }, (_, i) =>
      upstreamJson({ ac: 'detail', t: 40, pg: i + 1 }, TTL.list).catch(() => null)
    ));
    for (const data of pages) push(data?.list);
  } else if (ch.kind === 'series') {
    const keys = ch.keywords.slice(0, 8).map((k) => normalizedTitle(k).toLowerCase());
    const results = await Promise.all(ch.keywords.slice(0, 8).map((kw) =>
      fetchBfzySearch(kw, 1, true).catch(() => null)
    ));
    for (const data of results) {
      if (data) push((data.list || []).filter((v) => {
        const name = normalizedTitle(v.vod_name || '').toLowerCase();
        return keys.some((k) => k && name.includes(k));
      }));
    }
  } else if (ch.kind === 'star') {
    const results = await Promise.all([1, 2].map((p) =>
      fetchBfzySearch(ch.actor, p, true).catch(() => null)
    ));
    for (const data of results) {
      if (data) push((data.list || []).filter((v) => String(v.vod_actor || '').includes(ch.actor)));
    }
  } else if (ch.kind === 'type') {
    // 类型片单：按 MacCMS type_id 直接拉分类页，标准 id 与暴风源一致。
    const ids = (ch.typeIds || []).map(String).filter(Boolean).slice(0, 4);
    const results = await Promise.all(ids.flatMap((id) => [1, 2, 3].map((pg) =>
      upstreamJson({ ac: 'detail', t: id, pg }, TTL.list).catch(() => null)
    )));
    for (const data of results) push(data?.list);
  } else if (ch.kind === 'classic') {
    // 经典老片：上游支持 year 参数，按几个代表年份各取一页老片。
    const years = [2010, 2005, 2000];
    const results = await Promise.all(years.map((y) =>
      upstreamJson({ ac: 'detail', year: String(y), pg: 1 }, TTL.list).catch(() => null)
    ));
    for (const data of results) push(data?.list);
  } else if (ch.kind === 'latest' || ch.kind === 'hot') {
    const results = await Promise.all([1, 2, 3].map((pg) =>
      upstreamJson({ ac: 'detail', pg }, TTL.list).catch(() => null)
    ));
    for (const data of results) push(data?.list);
  }
  const list = sortChannelPool(ch, all);
  if (!list.length) throw new Error('频道片源暂不可用');
  return { page: 1, pagecount: 1, total: list.length, list };
}

async function fetchChannelPool(ch) {
  const key = `channel:${ch.id}:v1:${CHANNEL_POOL_LIMIT}`;
  return catalogQuery(
    key,
    TTL.list,
    async () => {
      const fresh = await collectChannelPool(ch);
      // 与库内已有候选合并：上游部分页失败导致采集变少时，快照不会因此缩水。
      if (STORES.catalogStore) {
        try {
          const local = await STORES.catalogStore.channelVods(channelRule(ch));
          const seen = new Set(fresh.list.map((v) => String(v.vod_id)));
          const merged = [...fresh.list];
          for (const v of local.list || []) {
            if (!seen.has(String(v.vod_id))) { seen.add(String(v.vod_id)); merged.push(v); }
          }
          const list = sortChannelPool(ch, merged);
          return { page: 1, pagecount: 1, total: list.length, list };
        } catch (error) { catalogFailed(error); }
      }
      return fresh;
    },
    STORES.catalogStore ? () => STORES.catalogStore.channelVods(channelRule(ch)) : undefined,
  );
}

function sliceChannelPool(pool, pg) {
  const page = parsePage(pg);
  const total = Number(pool.total) || (pool.list || []).length;
  const pagecount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const start = (page - 1) * PAGE_SIZE;
  return { page, pagecount, total, list: (pool.list || []).slice(start, start + PAGE_SIZE) };
}

// 猜你喜欢：种子仅取库内已有详情派生演员/类型，不写共享缓存，无有效种子时回退口碑榜。
async function fetchGuessPool(seeds, exclude) {
  if (!STORES.catalogStore || !seeds.length) return null;
  let info = [];
  try { info = await STORES.catalogStore.seedsInfo(seeds); } catch (error) { catalogFailed(error); return null; }
  if (!info.length) return null;
  const actors = [...new Set(info
    .flatMap((r) => String(r.actor || '').split(/[,，/、]/).map((s) => s.trim()))
    .filter((s) => s && s.length <= 12 && !/^\d+$/.test(s)))].slice(0, 6);
  const typeIds = [...new Set(info.map((r) => String(r.type_id || '')).filter(Boolean))].slice(0, 8);
  if (!actors.length && !typeIds.length) return null;
  const pool = await STORES.catalogStore.channelVods({ kind: 'guess', actors, typeIds, exclude, limit: CHANNEL_POOL_LIMIT });
  return pool.list.length ? pool : null;
}

// Fetch a single detail record for playback resolution without crossing ID schemes.
// 先吃数据库里 12 小时有效的详情（含全集地址），命中就不回采集源。
async function detailForPlay(id) {
  const key = `detail:${id}`;
  // 数据库里的详情存的是对外 /play.m3u8 链接，拿不到真实媒体地址，
  // 播放解析仍回采集源；结果按 PLAY_URL_CACHE_TTL（30 分钟）留在实例内、边缘缓存 1 小时。
  const row = isCzId(id)
    ? (await fetchCzDetail(id))[0] || null
    : (await fetchBfzyDetail(id)).find((item) => String(item.vod_id) === String(id)) || null;
  // 采集到的详情同样回写数据库，供后续 ac=detail 直接命中。
  if (row) await saveCatalogQuery(key, { page: 1, pagecount: 1, total: 1, list: [row] }, TTL.detail);
  return row;
}

function normalizedTitle(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

function titleKey(value) {
  return normalizedTitle(value)
    .toLowerCase()
    .replace(/[\s:：·,，.。!！?？'’"“”()（）\-_/\\|【】\[\]{}]+/g, '');
}

// 播放地址短时内存缓存：同一集 30 分钟内复用已解析结果，避免重复回源采集（不入库，符合短期有效约束）。
// 过期后保留 stale 副本：回源失败时返回 stale，避免播放中断；回源成功则异步刷新。
const PLAY_URL_CACHE = new Map();
const PLAY_URL_CACHE_TTL = 30 * 60 * 1000;
const PLAY_URL_STALE_TTL = 24 * 60 * 60 * 1000; // stale 副本最多保留 24 小时
const PLAY_URL_INFLIGHT = new Map();
const PLAY_URL_REFRESHING = new Set();

async function resolvePlayback(id, seq, refresh = false) {
  const key = `${id}:${seq}`;
  const now = Date.now();
  if (!refresh) {
    const hit = PLAY_URL_CACHE.get(key);
    if (hit) {
      const age = now - hit.ts;
      if (age < PLAY_URL_CACHE_TTL) return hit.value; // 新鲜，直接返回
      if (age < PLAY_URL_STALE_TTL && !PLAY_URL_REFRESHING.has(key)) {
        // 过期但仍在 stale 窗口：先返回旧结果，后台异步刷新，不阻塞播放。
        PLAY_URL_REFRESHING.add(key);
        ;(async () => {
          try { await refreshPlayback(key, id, seq); } catch {} finally { PLAY_URL_REFRESHING.delete(key); }
        })();
        return hit.value;
      }
    }
    const pending = PLAY_URL_INFLIGHT.get(key);
    if (pending) return pending;
  }
  const task = (async () => {
    try {
      return await refreshPlayback(key, id, seq);
    } catch (error) {
      // 回源失败：若有 stale 副本，返回它并标记，让播放继续；否则抛错。
      const stale = PLAY_URL_CACHE.get(key);
      if (stale && now - stale.ts < PLAY_URL_STALE_TTL) return stale.value;
      throw error;
    }
  })();
  PLAY_URL_INFLIGHT.set(key, task);
  try {
    return await task;
  } finally {
    PLAY_URL_INFLIGHT.delete(key);
  }
}

function alternatesFromGroups(groups, seq) {
  if (!Array.isArray(groups) || !groups.length) return [];
  let localIndex = Number(seq) || 0;
  let groupIndex = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (localIndex < groups[i].length) { groupIndex = i; break; }
    localIndex -= groups[i].length;
  }
  if (!groups[groupIndex]) return [];
  return groups
    .filter((_, i) => i !== groupIndex)
    .map((g) => g[Math.min(localIndex, g.length - 1)])
    .filter(Boolean)
    .map((item) => item.url)
    .filter(Boolean);
}

// 跨源备用线路按需解析：厂长自身线路已成功拿到可直连分片时不再等暴风检索（冷启动约 5 秒）；
// 只有主线路失败或分片不可直连时才调用这里补充备用线。
async function deferredAlternateTargets(id, seq) {
  try {
    const row = await detailForPlay(id);
    const groups = await playGroupsFor(row);
    return alternatesFromGroups(groups, Number(seq) || 0);
  } catch {
    return [];
  }
}

async function refreshPlayback(key, id, seq) {
  const row = await detailForPlay(id);
  const own = playableGroups(row && row.vod_play_url);
  // 快路径：厂长条目的自身线路已覆盖该集，先用自身线路起播，不串行等待跨源对位查询；
  // 若后续清单分片不可直连或拉取失败，再按需解析暴风备用线（见 deferredAlternateTargets）。
  if (isCzId(id) && seq < own.flat().length) {
    const ownEpisodes = own.flat();
    const ep = ownEpisodes[seq];
    const value = { media: new URL(ep.url), name: ep.name, alternates: alternatesFromGroups(own, seq), lazyAlternates: true };
    PLAY_URL_CACHE.set(key, { value, ts: Date.now() });
    if (PLAY_URL_CACHE.size > 2000) {
      for (const [k, v] of PLAY_URL_CACHE) {
        if (Date.now() - v.ts >= PLAY_URL_CACHE_TTL) PLAY_URL_CACHE.delete(k);
      }
    }
    return value;
  }
  // 厂长/暴风均为直链媒体（m3u8），无需回放页 HTML 解析。
  // 分组顺序与详情展示一致（自身源在前、跨源对位在后），p 序号才不会错位。
  const groups = await playGroupsFor(row);
  const episodes = groups.flat();
  const ep = episodes[seq];
  if (!ep) {
    const error = new Error(isCzId(id) ? 'episode not found' : '该影片暂无可播线路');
    error.status = 404;
    throw error;
  }
  // 找出该集在其他线路里的对应地址（同一集序），主线路分片不可直连时用于自动回退。
  const alternates = alternatesFromGroups(groups, seq);
  const media = new URL(ep.url);
  const value = { media, name: ep.name, alternates };
  PLAY_URL_CACHE.set(key, { value, ts: Date.now() });
  if (PLAY_URL_CACHE.size > 2000) {
    for (const [k, v] of PLAY_URL_CACHE) {
      if (Date.now() - v.ts >= PLAY_URL_CACHE_TTL) PLAY_URL_CACHE.delete(k);
    }
  }
  return value;
}

// RFC 8288 / RFC 9727：首页 Link 头指向机器可读资源，便于 agent 发现。
const HOME_LINK = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
  '</>; rel="service-doc"',
  '</.well-known/acp.json>; rel="describedby"',
].join(', ');

function serveFile(res, filePath, versioned = false) {
  if (isWorkers) {
    // Workers 下静态文件由 worker.mjs 的 Assets 绑定直接返回，不应走到这里。
    sendJson(res, 404, { ok: false, error: 'not found' });
    return;
  }
  import('node:fs').then(({ default: fs }) => {
    fs.readFile(filePath, (err, data) => {
      if (err) { sendJson(res, 404, { ok: false, error: 'not found' }); return; }
      const ext = path.extname(filePath).toLowerCase();
      let cache;
      if (ext === '.html') cache = 'no-cache'; // 入口 HTML 始终轻量校验，保证新版本即时生效
      else if (versioned) cache = 'public, max-age=31536000, immutable'; // 带 ?v= 的版本化资源由边缘 CDN 长期缓存
      else cache = 'public, max-age=86400';
      writeBody(res, 200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': cache,
        ...(path.basename(filePath) === 'index.html' ? { Link: HOME_LINK } : {}),
      }, data);
    });
  }).catch(() => sendJson(res, 500, { ok: false, error: 'static unavailable' }));
}

async function fetchImage(target) {
  return httpGetText(target, {
    timeout: IMAGE_TIMEOUT_MS,
    headers: { 'User-Agent': UA, Accept: 'image/*,*/*', 'Accept-Encoding': 'identity' },
  });
}

const M3U8_AD_RULES = [
  { hostname: 'v.fengbao14.com', segmentPath: '/video/adjump/' },
];

function m3u8AdRule(url) {
  const hostname = url.hostname.toLowerCase();
  return M3U8_AD_RULES.find((rule) => rule.hostname === hostname) || null;
}

function absolutePlaylistUri(uri, base) {
  try { return new URL(uri, base).toString(); } catch { return uri; }
}

// Remove only provider-tagged ad blocks. Segment URIs must become absolute
// because the filtered playlist is served from our own origin.
function filterM3u8(body, media, rule) {
  const output = [];
  let pending = [];
  let removedAd = false;
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const resolved = new URL(trimmed, media);
      if (resolved.hostname.toLowerCase() === rule.hostname && resolved.pathname.startsWith(rule.segmentPath)) {
        pending = [];
        removedAd = true;
        continue;
      }
      if (removedAd) pending = pending.filter((line) => line.trim() !== '#EXT-X-DISCONTINUITY');
      output.push(...pending, resolved.toString());
      pending = [];
      removedAd = false;
      continue;
    }
    pending.push(raw.replace(/URI="([^"]*)"/g, (_match, uri) => `URI="${absolutePlaylistUri(uri, media)}"`));
  }
  output.push(...pending);
  return output.join('\n');
}

// ---- MacCMS-compatible payloads ----
function listPayload(data, base, withPlay) {
  return {
    code: 1,
    msg: '数据列表',
    page: data.page,
    pagecount: data.pagecount,
    limit: PAGE_SIZE,
    total: data.total,
    list: data.list.map((v) => normalizeItem(v, base, withPlay)).filter(Boolean),
    class: CLASSES,
  };
}

// ---- 屏蔽词与手动影片（进程内缓存 30 秒，后台修改后立即失效） ----
let insightCache = { at: 0, words: [], manual: [] };

function resetInsights() { insightCache = { at: 0, words: [], manual: [] }; }

async function insights() {
  if (!STORES.adminStore) return { words: [], manual: [] };
  if (Date.now() - insightCache.at < 30000) return insightCache;
  try {
    const settings = await STORES.adminStore.getSettings();
    const words = String(settings.blocked_words || '')
      .split(/[\n,，]/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 500);
    const manual = await STORES.adminStore.listManualVods();
    insightCache = { at: Date.now(), words, manual };
  } catch (error) {
    console.warn('[quying] insight load failed:', error.message);
  }
  return insightCache;
}

function blockedName(name, words) {
  if (!words || !words.length) return false;
  const key = normalizedTitle(name).toLowerCase();
  return words.some((w) => key.includes(w));
}

function manualMatchType(vod, t) {
  const cat = categoryParam(t);
  if (!cat) return true;
  const tid = Number(vod.type_id);
  if (cat.kind === 'headline') return (PROVIDER_TYPES[cat.value]?.children || []).includes(tid);
  return tid === Number(cat.value);
}

function manualEpisodes(raw) {
  const lines = String(raw || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.map((line, index) => {
    const cut = line.indexOf('|');
    const name = cut > 0 ? line.slice(0, cut).trim() : `第${index + 1}集`;
    const url = (cut > 0 ? line.slice(cut + 1) : line).trim();
    return `${name}$${url}`;
  }).join('#');
}

async function manualVodById(id) {
  const { manual } = await insights();
  return manual.find((v) => String(v.vod_id) === String(id)) || null;
}

// 列表/搜索统一出口：过滤屏蔽词，并在第一页混入手动影片。
async function publicListPayload(data, base, withPlay, opts = {}) {
  const { words, manual } = await insights();
  const imgSecret = await liveSegSecret();
  const page = Number(data.page) || 1;
  let list = data.list.filter((v) => !blockedName(v.vod_name, words));
  if (page === 1 && manual.length && opts.manual !== false) {
    const wdKey = opts.wd ? normalizedTitle(opts.wd).toLowerCase() : '';
    const extra = manual
      .filter((v) => !blockedName(v.vod_name, words))
      .filter((v) => !wdKey || normalizedTitle(v.vod_name).toLowerCase().includes(wdKey))
      .filter((v) => opts.wd || manualMatchType(v, opts.t))
      .filter((v) => !opts.year || String(v.vod_year || '') === String(opts.year));
    const seen = new Set(list.map((v) => String(v.vod_id)));
    list = [...extra.filter((v) => !seen.has(String(v.vod_id))), ...list];
  }
  return {
    code: 1,
    msg: '数据列表',
    page,
    pagecount: data.pagecount,
    limit: PAGE_SIZE,
    total: Math.max(Number(data.total) || 0, list.length),
    list: list.map((v) => normalizeItem(v, base, withPlay, imgSecret)).filter(Boolean),
    class: CLASSES,
  };
}

async function publicDetailPayload(rows, base, withPlay) {
  const { words } = await insights();
  const imgSecret = await liveSegSecret();
  const enriched = withPlay
    ? await Promise.all(rows.map((row, index) => (index < 3 ? withPlaySources(row, base).catch(() => row) : row)))
    : rows;
  const list = enriched.filter((v) => !blockedName(v.vod_name, words));
  return {
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1,
    limit: PAGE_SIZE,
    total: list.length,
    list: list.map((v) => normalizeItem(v, base, withPlay, imgSecret)).filter(Boolean),
    class: CLASSES,
  };
}

// 授权模式下把账号 token 拼进返回的播放地址：TVBox 等第三方客户端请求绝对播放地址时
// 不会透传 api 的 ?token=，不带 token 会被 401 拦截；非授权模式不拼。
function withAuthOnPlay(payload, token) {
  if (!REQUIRE_CARD || !token || !payload || !Array.isArray(payload.list)) return payload;
  const suffix = `&token=${encodeURIComponent(token)}`;
  for (const item of payload.list) {
    if (!item || typeof item.vod_play_url !== 'string' || !item.vod_play_url.includes('/play.m3u8?')) continue;
    item.vod_play_url = item.vod_play_url.replace(/\/play\.m3u8\?[^#$]+/g, (link) =>
      link.includes('token=') ? link : link + suffix);
  }
  return payload;
}

// ---- 手动影片与采集任务 ----
const COLLECT_CATS = ['', '1', '2', '3', '4', '5', '6', '7'];
const COLLECT_MAX_PAGES = 6;

function manualError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function normalizeManualVod(input = {}) {
  const name = String(input.vod_name || '').trim().slice(0, 120);
  if (!name) throw manualError('影片名称必填');
  const typeId = Number(input.type_id);
  if (!Number.isInteger(typeId) || !TYPE_NAMES[typeId]) throw manualError('分类无效');
  const pic = String(input.vod_pic || '').trim().slice(0, 800);
  if (pic && !/^https?:\/\//i.test(pic)) throw manualError('海报必须是 http/https 地址');
  const playUrl = manualEpisodes(input.vod_play_url);
  if (!playUrl) throw manualError('至少填写一集播放地址');
  const urls = playUrl.split('#').map((ep) => ep.split('$')[1] || '');
  if (urls.some((u) => !/^https?:\/\//i.test(u))) throw manualError('播放地址必须是 http/https 链接');
  const id = /^manual-[a-z0-9]{4,24}$/.test(String(input.vod_id || ''))
    ? String(input.vod_id)
    : `manual-${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
  return {
    vod_id: id,
    vod_name: name,
    type_id: String(typeId),
    type_name: TYPE_NAMES[typeId] || '',
    vod_year: String(input.vod_year || '').trim().slice(0, 10),
    vod_area: String(input.vod_area || '').trim().slice(0, 30),
    vod_remarks: String(input.vod_remarks || '').trim().slice(0, 60),
    vod_actor: String(input.vod_actor || '').trim().slice(0, 200),
    vod_director: String(input.vod_director || '').trim().slice(0, 120),
    vod_content: String(input.vod_content || '').trim().slice(0, 2000),
    vod_pic: pic,
    vod_play_from: '手动线路',
    vod_play_url: playUrl,
    manual: true,
    updated_at: Date.now(),
  };
}

function parseCollectCursor(value) {
  try {
    const parsed = JSON.parse(String(value || ''));
    const ci = Number(parsed.ci);
    const page = Number(parsed.page);
    if (Number.isInteger(ci) && ci >= 0 && ci < COLLECT_CATS.length && Number.isInteger(page) && page >= 1) {
      return { ci, page };
    }
  } catch { /* 使用默认游标 */ }
  return { ci: 0, page: 1 };
}

// 分批采集：每次最多处理若干页，避免撞上 Serverless 执行时长上限。
async function collectBatch({ pages = 3, force = false } = {}) {
  const settings = await STORES.adminStore.getSettings();
  let cursor = parseCollectCursor(settings.collect_cursor);
  const limit = Math.min(Math.max(Number(pages) || 3, 1), COLLECT_MAX_PAGES);
  const started = Date.now();
  let processed = 0;
  let skipped = 0;
  let cycleDone = false;
  for (let i = 0; i < limit; i += 1) {
    if (i > 0 && Date.now() - started > 45000) break;
    const t = COLLECT_CATS[cursor.ci];
    const key = listCacheKey({ pg: cursor.page, t, year: '' });
    const cached = await STORES.catalogStore.getQuery(key);
    let pagecount = cached && cached.value ? Number(cached.value.pagecount) || 1 : 1;
    if (cached && !cached.stale && !force) {
      skipped += 1;
    } else {
      const data = await fetchList({ pg: cursor.page, t, year: '' });
      pagecount = Number(data.pagecount) || 1;
      processed += 1;
    }
    if (cursor.page >= pagecount) {
      cursor = { ci: (cursor.ci + 1) % COLLECT_CATS.length, page: 1 };
      if (cursor.ci === 0) cycleDone = true;
    } else {
      cursor = { ci: cursor.ci, page: cursor.page + 1 };
    }
  }
  const total = (Number(settings.collect_total) || 0) + processed;
  await STORES.adminStore.updateSettings({
    collect_cursor: JSON.stringify(cursor),
    collect_last_run: String(Date.now()),
    collect_total: String(total),
  });
  return { processed, skipped, cursor, cycleDone, total };
}

// 播放器请求头：只下发浏览器 UA。此前附带的 ffzy.tv Referer 是误判遗留
// （分片 403 是单 IP 限流而非防盗链），已移除，不再强制播放器对所有线路带它。
const TVBOX_HEADER = { 'User-Agent': UA };

function tvboxConfig(base, token) {
  // 账号 token 注入 api / live 地址，TVBox 后续 list/detail/play 请求自动透传；
  // 同时写入站点 header，播放等不带 query 的场景也能通过请求头鉴权。
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  const api = `${base}/api.php/provide/vod${query}`;
  return {
    name: '趣影',
    sites: [{
      key: 'quying',
      name: '趣影',
      type: 1,
      api,
      searchable: 1,
      quickSearch: 1,
      filterable: 1,
      header: token ? { ...TVBOX_HEADER, 'X-Auth-Token': token } : TVBOX_HEADER,
    }],
    lives: [{
      name: '趣影直播',
      type: 0,
      url: `${base}/live.m3u${query}`,
      epg: LIVE_EPG_URL,
    }],
    parses: [],
    flags: [],
  };
}

// ---- 后台：公开站点配置、广告与鉴权 ----
async function sitePayload() {
  const settings = STORES.adminStore ? await STORES.adminStore.getSettings() : {};
  return {
    ok: true,
    name: settings.site_name || '趣影',
    subtitle: settings.site_subtitle || '高清影视 · 即搜即看',
    notice: settings.site_notice || '',
    footer: settings.footer_text || '',
    adsEnabled: (settings.ads_enabled == null ? '1' : String(settings.ads_enabled)) !== '0',
    carouselInterval: Math.max(2000, Math.min(15000, Number(settings.carousel_interval) || 5000)),
    requireCard: REQUIRE_CARD,
    accountsEnabled: REQUIRE_CARD,
    turnstileSiteKey: TURNSTILE_ON ? TURNSTILE_SITE_KEY : '',
  };
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    try { out[key] = decodeURIComponent(raw); } catch { out[key] = raw; }
  }
  return out;
}

// 提取账号 token：query ?token= → X-Auth-Token → Authorization: Bearer → qy_auth Cookie。
function extractAuthToken(req, url) {
  const q = url.searchParams.get('token');
  if (q) return q.trim();
  const h = req.headers['x-auth-token'];
  if (h) return String(h).trim();
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const cookie = parseCookies(req)[AUTH_COOKIE];
  return cookie ? cookie.trim() : '';
}

// 迁移兼容：只认 ?code= / X-Auth-Code，用于存量 TVBox 配置。
function extractLegacyCard(req, url) {
  const q = url.searchParams.get('code');
  if (q) return q.trim();
  const h = req.headers['x-auth-code'];
  return h ? String(h).trim() : '';
}

// 账号授权中间件。返回 true 放行，false 表示已写入 401/503 响应，调用方应直接 return。
async function enforceAuth(req, res, p, url) {
  if (!REQUIRE_CARD || !AUTH_PROTECTED_PATHS.has(p)) return true;
  // 后台已登录会话视为最高权限，后台刷新直播等操作不再要求账号
  if (await adminToken(req)) return true;
  if (!STORES.adminStore) {
    sendJson(res, 503, { ok: false, error: '授权未启用：数据库不可用' });
    return false;
  }
  const token = extractAuthToken(req, url);
  let sessionAccount = null;
  try {
    if (token) {
      const account = await STORES.adminStore.accountFromToken(token);
      if (account) {
        req.account = account;
        req.authToken = token;
        return true;
      }
      sessionAccount = await STORES.adminStore.sessionAccountFromToken(token);
    }
    if (LEGACY_CARD_AUTH) {
      const code = extractLegacyCard(req, url);
      if (code && await STORES.adminStore._legacyCardValid(code)) {
        req.legacyCard = code;
        return true;
      }
    }
  } catch (error) {
    console.warn('[quying] enforceAuth failed:', error && error.message);
    sendJson(res, 503, { ok: false, error: '授权服务暂时不可用，请稍后重试' });
    return false;
  }
  // 浏览器新标签页直接打开播放入口时，裸 401 JSON 对用户无意义：
  // 跳回首页，由前端按三态弹授权框（暂未登陆账号 / 账号未授权）。API/播放器仍返回 401 JSON。
  if ((p === '/play.m3u8' || p === '/watch.m3u8') && /text\/html/i.test(String(req.headers.accept || ''))) {
    res.writeHead(302, { Location: '/?error=auth' });
    res.end();
    return false;
  }
  sendJson(res, 401, {
    ok: false,
    error: sessionAccount
      ? '账号未激活或已过期，请先在个人中心填写激活码'
      : token ? '账号已过期或已停用，请重新登录或使用激活码续期' : '需要登录：请先注册或登录账号',
    code: sessionAccount ? 'not_activated' : token ? 'not_authorized' : 'login_required',
    status: 401,
  });
  return false;
}

async function adminToken(req) {
  const token = parseCookies(req).qy_admin;
  return STORES.adminStore && await STORES.adminStore.validateSession(token) ? token : '';
}

function readBodyText(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(chunks.length ? Buffer.concat(chunks).toString('utf8') : '');
    });
    req.on('error', reject);
  });
}

function readJsonBody(req, limit = 64 * 1024) {
  return readBodyText(req, limit).then((text) => {
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new Error('JSON 格式错误'); }
  });
}

function requestHosts(req) {
  return [req.headers['x-forwarded-host'], req.headers.host]
    .flatMap((v) => String(v || '').split(','))
    .map((v) => v.trim())
    .filter(Boolean);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  // 浏览器同源请求（含 fetch 的 PUT/POST）一定带 Origin，缺失即视为不可信
  if (!origin) return false;
  try {
    const originUrl = new URL(origin);
    // 平台/反向代理会把 Host 改写成内网地址，x-forwarded-host 才是对外主机名
    if (requestHosts(req).includes(originUrl.host)) return true;
    // 平台托管域名：预览（*.dev.coze.site）与部署实例（*.coze.site）同为代理改写 Host
    if (/(^|\.)coze\.site$/i.test(originUrl.hostname)) return true;
    return false;
  } catch { return false; }
}

// ---- 轻量防爆破（内存级，单实例有效；多实例各自计数，仍能显著抬高爆破成本）----
const AUTH_THROTTLE = new Map();

function clientIp(req) {
  // CF → Vercel 链路下 x-forwarded-for 首段是 CF 回源 IP（在 104.28.x.x 等池里轮换），
  // 不能当客户端 IP。优先 CF 上报的 cf-connecting-ip，其次 x-real-ip；
  // xff 只在别无选择时取末段兜底，绝不取首段。
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real) return real;
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length) return parts[parts.length - 1];
  return String((req.socket && req.socket.remoteAddress) || 'unknown');
}

// 校验 Turnstile 令牌：未配置密钥时直接放行；配置后令牌缺失或校验失败一律拒绝。
async function verifyTurnstile(req, token) {
  if (!TURNSTILE_ON) return true;
  const answer = String(token || '').trim();
  if (!answer) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('turnstile timeout')), 5000);
  try {
    const form = new URLSearchParams({ secret: TURNSTILE_SECRET, response: answer });
    const ip = clientIp(req);
    if (ip && ip !== 'unknown') form.set('remoteip', ip);
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
    const data = await response.json();
    return Boolean(data && data.success === true);
  } catch (error) {
    console.warn(`[turnstile] verify failed: ${String((error && error.message) || error)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function throttleKey(req, bucket) {
  return `${bucket}:${clientIp(req)}`;
}

// 返回需要等待的秒数；0 表示未超限。
function throttleWait(req, bucket, limit) {
  const rec = AUTH_THROTTLE.get(throttleKey(req, bucket));
  if (!rec || rec.resetAt <= Date.now()) return 0;
  return rec.count >= limit ? Math.max(1, Math.ceil((rec.resetAt - Date.now()) / 1000)) : 0;
}

function throttleHit(req, bucket, windowMs) {
  const key = throttleKey(req, bucket);
  const nowMs = Date.now();
  const rec = AUTH_THROTTLE.get(key);
  if (!rec || rec.resetAt <= nowMs) {
    if (AUTH_THROTTLE.size > 4000) {
      for (const [k, v] of AUTH_THROTTLE) if (v.resetAt <= nowMs) AUTH_THROTTLE.delete(k);
    }
    AUTH_THROTTLE.set(key, { count: 1, resetAt: nowMs + windowMs });
    return;
  }
  rec.count += 1;
}

function throttleReset(req, bucket) {
  AUTH_THROTTLE.delete(throttleKey(req, bucket));
}

function tooManyAttempts(res, seconds) {
  res.setHeader('Retry-After', String(seconds));
  sendJson(res, 429, { ok: false, error: `尝试过于频繁，请 ${seconds} 秒后再试` });
}

function csvCell(value) {
  return `"${String(value == null ? '' : value).replace(/"/g, '""')}"`;
}

// 定长比较：先各自 SHA-256（顺带抹平长度差异）再逐字符异或，避免时序泄露。
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest('hex');
  const hb = crypto.createHash('sha256').update(String(b)).digest('hex');
  let diff = 0;
  for (let i = 0; i < ha.length; i += 1) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

// 仅当请求确实走 HTTPS 时给会话 Cookie 加 Secure；本地 http 调试仍可登录。
function secureCookie(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto) return proto === 'https';
  return Boolean(req.socket && req.socket.encrypted);
}

function adminCookie(req, value, maxAge) {
  return `qy_admin=${value}; Path=/; HttpOnly; SameSite=Lax${secureCookie(req) ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

// 账号会话 Cookie：HttpOnly，网页端无需在 JS 里保存 token。
function authCookie(req, value, maxAge) {
  return `${AUTH_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${secureCookie(req) ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

// ---- 统一账号 AICLAW ID（sso.aiclaw007.cn）----
// Cookie 值：base64url(payload) + "." + base64url(HMAC-SHA256(payload, SSO_SECRET))，payload = { uid, u, iat, exp }。
// 子站本地验签即可识别登录态，不需要回源 SSO。
function ssoClearCookie() {
  return `${SSO_COOKIE}=; Domain=${SSO_COOKIE_DOMAIN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function verifySsoCookie(req) {
  if (!SSO_ENABLED) return null;
  const cookies = parseCookies(req);
  const raw = String(cookies[SSO_COOKIE] || '');
  const idx = raw.lastIndexOf('.');
  if (idx <= 0) return null;
  const payload = raw.slice(0, idx);
  const sig = raw.slice(idx + 1);
  let expected = '';
  try { expected = crypto.createHmac('sha256', SSO_SECRET).update(payload).digest('base64url'); } catch { return null; }
  if (!safeEqual(sig, expected)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || !data.uid || !data.u || !data.exp) return null;
  if (Number(data.exp) * 1000 <= Date.now()) return null;
  return data;
}

// ---- 第三方 OAuth 登录 ----
function oauthProviders() {
  return {
    google: Boolean(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET),
    github: Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET),
  };
}

function oauthBase(req) {
  return OAUTH_BASE_URL || publicBase(req);
}

function oauthRedirectUri(req, provider) {
  return `${oauthBase(req)}/api/auth/oauth/${provider}/callback`;
}

function oauthStateCookie(req, value, maxAge) {
  return `${OAUTH_STATE_COOKIE}=${value}; Path=/api/auth/oauth; HttpOnly; SameSite=Lax${secureCookie(req) ? '; Secure' : ''}; Max-Age=${maxAge}`;
}

function oauthRedirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

async function fetchOAuthJson(target, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target, { ...options, signal: controller.signal });
    const body = await response.text();
    let data = null;
    try { data = JSON.parse(body); } catch { /* 非 JSON 响应 */ }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return data || {};
  } finally {
    clearTimeout(timer);
  }
}

// 走一遍 provider 的授权码换 token 与用户信息接口，返回统一身份。
async function fetchOAuthIdentity(provider, code, redirectUri) {
  if (provider === 'google') {
    const token = await fetchOAuthJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
    });
    if (!token.access_token) throw new Error('google token missing');
    const user = await fetchOAuthJson('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' },
    });
    return {
      subject: String(user.sub || ''),
      email: String(user.email || ''),
      emailVerified: user.email_verified === true,
      name: String(user.name || ''),
    };
  }
  const token = await fetchOAuthJson('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      code,
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      redirect_uri: redirectUri,
    }).toString(),
  });
  if (!token.access_token) throw new Error('github token missing');
  const user = await fetchOAuthJson('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': UA },
  });
  let email = String(user.email || '');
  let emailVerified = false;
  if (!email) {
    const emails = await fetchOAuthJson('https://api.github.com/user/emails', {
      headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': UA },
    });
    const list = Array.isArray(emails) ? emails : [];
    const primary = list.find((item) => item.primary && item.verified) || list.find((item) => item.verified);
    if (primary) { email = String(primary.email || ''); emailVerified = true; }
  } else {
    // /user 的公开邮箱不保证已验证，统一以 emails 接口为准。
    try {
      const emails = await fetchOAuthJson('https://api.github.com/user/emails', {
        headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': UA },
      });
      const list = Array.isArray(emails) ? emails : [];
      const match = list.find((item) => String(item.email || '').toLowerCase() === email.toLowerCase());
      emailVerified = Boolean(match && match.verified);
    } catch { emailVerified = false; }
  }
  return {
    subject: String(user.id || ''),
    email,
    emailVerified,
    name: String(user.name || user.login || ''),
  };
}

// OAuth start / callback。所有失败都 302 回首页并带错误码，前端统一提示。
async function handleOAuthFlow(req, res, url, provider, action) {
  const providers = oauthProviders();
  if (!providers[provider]) {
    oauthRedirect(res, '/?oauth_error=not_configured');
    return;
  }
  if (action === 'start') {
    const state = crypto.randomBytes(24).toString('hex');
    const authorization = provider === 'google'
      ? `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        redirect_uri: oauthRedirectUri(req, provider),
        response_type: 'code',
        scope: 'openid email profile',
        state,
        prompt: 'select_account',
      })}`
      : `https://github.com/login/oauth/authorize?${new URLSearchParams({
        client_id: GITHUB_CLIENT_ID,
        redirect_uri: oauthRedirectUri(req, provider),
        scope: 'read:user user:email',
        state,
      })}`;
    res.writeHead(302, {
      Location: authorization,
      'Set-Cookie': oauthStateCookie(req, `${provider}:${state}`, 600),
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }

  // callback：校验 state，防止登录 CSRF。
  const cookie = parseCookies(req)[OAUTH_STATE_COOKIE] || '';
  const given = String(url.searchParams.get('state') || '');
  const expected = cookie.startsWith(`${provider}:`) ? cookie.slice(provider.length + 1) : '';
  res.setHeader('Set-Cookie', oauthStateCookie(req, '', 0));
  if (!expected || !given || !safeEqual(expected, given)) {
    oauthRedirect(res, '/?oauth_error=state');
    return;
  }
  if (url.searchParams.get('error')) {
    oauthRedirect(res, '/?oauth_error=denied');
    return;
  }
  const code = String(url.searchParams.get('code') || '');
  if (!code) {
    oauthRedirect(res, '/?oauth_error=failed');
    return;
  }
  try {
    const identity = await fetchOAuthIdentity(provider, code, oauthRedirectUri(req, provider));
    if (!identity.subject) throw new Error('missing subject');
    if (!identity.email || !identity.emailVerified) {
      oauthRedirect(res, '/?oauth_error=no_email');
      return;
    }
    const result = await STORES.adminStore.loginOAuthAccount({
      provider,
      subject: identity.subject,
      email: identity.email,
      emailVerified: true,
      name: identity.name,
      ua: String(req.headers['user-agent'] || ''),
      ip: clientIp(req),
    });
    res.writeHead(302, {
      Location: '/?oauth=ok',
      'Set-Cookie': authCookie(req, result.token, AUTH_COOKIE_MAX_AGE),
      'Cache-Control': 'no-store',
    });
    res.end();
  } catch (error) {
    console.warn(`[quying] oauth ${provider} failed: ${error && error.message}`);
    const code = (error && error.code) || '';
    const known = ['OAUTH_NO_ACCOUNT', 'OAUTH_NOT_ACTIVATED', 'OAUTH_DISABLED'].includes(code);
    oauthRedirect(res, `/?oauth_error=${known ? code.slice(6).toLowerCase() : 'failed'}`);
  }
}


// 只回显短的业务校验信息；SQL/驱动细节不外泄到前端。
function adminErrorText(error) {
  const raw = String((error && error.message) || '').trim();
  if (!raw || raw.length > 80) return '';
  if (/(sql|sqlite|postgres|relation|column|constraint|syntax|duplicate key|undefined|econn|etimedout)/i.test(raw)) return '';
  return raw;
}

const AUTH_COOKIE_MAX_AGE = 180 * 24 * 3600;

// 邮箱验证邮件正文：验证码优先展示（QQ 等邮箱会拦截免费域名的外链，
// 验证码不受影响），一键链接作为次选方案。
function verificationEmailHtml(username, code, link) {
  const minutes = Math.max(5, Math.round(EMAIL_VERIFY_TTL_MS / 60000));
  return `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#222;line-height:1.7">
  <p>${username}，你好：</p>
  <p>感谢注册趣影。请在 ${minutes} 分钟内完成邮箱验证。</p>
  <p>请回到注册页面输入验证码：</p>
  <p style="margin:6px 0 18px"><b style="font-size:30px;letter-spacing:8px;color:#ff5c7a">${code}</b></p>
  <p>或者点击下方按钮直接验证：</p>
  <p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#ff5c7a;color:#fff;border-radius:8px;text-decoration:none">一键验证邮箱</a></p>
  <p style="color:#888;font-size:13px">如果按钮无法点击（部分邮箱如 QQ 会拦截外链），请复制以下链接在浏览器中打开：<br><span style="word-break:break-all">${link}</span></p>
  <p>如果不是你本人操作，请忽略此邮件。</p>
  </body></html>`;
}

// 发送验证邮件：优先 DNSHE（mail.v.cd）OpenAPI，其次 Resend；本地无配置时打印到控制台便于自测。
async function sendVerificationEmail({ to, username, code, link }) {
  const subject = '趣影账号邮箱验证';
  const html = verificationEmailHtml(username, code, link);
  if (DNSHE_TOKEN && DNSHE_MAILBOX_ID) {
    const minutes = Math.max(5, Math.round(EMAIL_VERIFY_TTL_MS / 60000));
    const text = `${username}，你好：\n\n请在 ${minutes} 分钟内完成邮箱验证。\n\n验证码：${code}\n\n请回到注册页面输入验证码。也可以打开下面的链接直接验证：\n${link}\n\n如果不是你本人操作，请忽略此邮件。`;
    const response = await fetch('https://mail.v.cd/api/open/v1/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${DNSHE_TOKEN}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ mailboxId: DNSHE_MAILBOX_ID, to: [to], subject, html, text }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      console.warn(`[quying] dnshe mail failed ${response.status}: ${String(detail).slice(0, 200)}`);
      throw new Error(`验证邮件发送失败（${response.status}），请稍后重试`);
    }
    return {};
  }
  if (!RESEND_API_KEY) {
    if (isWorkers) throw new Error('邮件服务未配置，请联系站长');
    console.log(`[quying][email] to=${to} code=${code} link=${link}`);
    return EMAIL_DEV_ECHO ? { devCode: code, devLink: link } : {};
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: RESEND_FROM,
      to: [to],
      subject,
      html,
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    console.warn(`[quying] resend failed ${response.status}: ${String(detail).slice(0, 200)}`);
    throw new Error(`验证邮件发送失败（${response.status}），请稍后重试`);
  }
  return {};
}

// 观看记录：跨端同步（手机 / TV）。GET 列表、POST 上报进度、DELETE 删除单条。
async function handleHistory(req, res, url) {
  if (!STORES.adminStore) {
    sendJson(res, 503, { ok: false, error: '账号服务未启用：数据库不可用' });
    return true;
  }
  const method = req.method;
  // 客户端（App）带自定义头 X-QY-Client 时豁免同源校验：自定义头会触发浏览器预检，跨站无法伪造。
  if (method !== 'GET' && !sameOrigin(req) && !req.headers['x-qy-client']) {
    sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
    return true;
  }
  const token = extractAuthToken(req, url);
  const account = token ? await STORES.adminStore.accountFromToken(token) : null;
  if (!account) {
    sendJson(res, 401, {
      ok: false,
      error: token ? '账号未授权：请重新登录或使用激活码续期' : '暂未登陆账号',
      code: token ? 'not_authorized' : 'login_required',
    });
    return true;
  }
  try {
    if (method === 'GET') {
      const list = await STORES.adminStore.listHistory(account.id, url.searchParams.get('limit'));
      sendJson(res, 200, { ok: true, list });
      return true;
    }
    if (method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      if (!body.vodId) {
        sendJson(res, 400, { ok: false, error: '缺少 vodId' });
        return true;
      }
      await STORES.adminStore.upsertHistory(account.id, {
        vodId: body.vodId,
        name: body.name,
        pic: body.pic,
        position: body.position,
        duration: body.duration,
        episode: body.episode,
        site: body.site,
      });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === 'DELETE') {
      await STORES.adminStore.deleteHistory(account.id, url.searchParams.get('vodId') || '');
      sendJson(res, 200, { ok: true });
      return true;
    }
    sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return true;
  } catch (error) {
    console.warn('[quying] history failed:', error && error.message);
    sendJson(res, 500, { ok: false, error: '观看记录暂不可用，请稍后重试' });
    return true;
  }
}

// 账号接口：注册 / 登录 / 登出 / 当前账号 / 续期。返回 true 表示已处理。
// 账号接口：注册 / 登录 / 登出 / 当前账号 / 续期 / 邮箱验证 / 扫码登录。返回 true 表示已处理。
async function handleAccountAuth(req, res, p, url) {
  if (p === '/api/history' || p.startsWith('/api/history/')) return handleHistory(req, res, url);
  if (p !== '/api/auth' && !p.startsWith('/api/auth/')) return false;
  if (!STORES.adminStore) {
    sendJson(res, 503, { ok: false, error: '账号服务未启用：数据库不可用' });
    return true;
  }
  const method = req.method;
  // 令牌端点供 agent 直接调用，不经过浏览器同源页面，因此豁免 Origin 校验；
  // 扫码登录与观看记录由 App（携带自定义头 X-QY-Client）调用，同理豁免。
  const appEndpoint = /^\/api\/auth\/(qr\/(new|poll|scan|confirm)|login|register|renew|logout|resend-verification)$/.test(p);
  if (method !== 'GET' && !sameOrigin(req) && p !== '/api/auth/token' && !(appEndpoint && req.headers['x-qy-client'])) {
    sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
    return true;
  }
  const meta = { ua: String(req.headers['user-agent'] || ''), ip: clientIp(req) };

  // 第三方一键登录：前端据此决定是否展示 Google / GitHub 入口。
  if (p === '/api/auth/oauth/providers' && method === 'GET') {
    sendJson(res, 200, { ok: true, providers: oauthProviders() });
    return true;
  }
  const oauthMatch = p.match(/^\/api\/auth\/oauth\/(google|github)\/(start|callback)$/);
  if (oauthMatch) {
    await handleOAuthFlow(req, res, url, oauthMatch[1], oauthMatch[2]);
    return true;
  }
  // 已绑定的第三方身份列表（仅本人可见）。
  if (p === '/api/auth/oauth/bindings' && method === 'GET') {
    const token = extractAuthToken(req, url);
    const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
    if (!account) { sendJson(res, 401, { ok: false, error: '未登录' }); return true; }
    const bindings = await STORES.adminStore.listOAuthBindings(account.id);
    sendJson(res, 200, { ok: true, bindings });
    return true;
  }
  // 解绑：只能删掉属于当前账号的绑定记录。
  if (p === '/api/auth/oauth/unbind' && method === 'POST') {
    const token = extractAuthToken(req, url);
    const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
    if (!account) { sendJson(res, 401, { ok: false, error: '未登录' }); return true; }
    const body = (await readJsonBody(req)) || {};
    try {
      await STORES.adminStore.unbindOAuthAccount({
        provider: String(body.provider || ''),
        subject: String(body.subject || ''),
        accountId: account.id,
      });
      sendJson(res, 200, { ok: true });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
    }
    return true;
  }

  // 邮件里的一键验证链接：验证成功后下发会话 Cookie 并跳回首页。
  if (p === '/api/auth/verify-email' && method === 'GET') {
    try {
      const result = await STORES.adminStore.verifyEmailByToken(url.searchParams.get('token') || '', meta);
      res.writeHead(302, {
        Location: '/?verified=1',
        'Set-Cookie': authCookie(req, result.token, AUTH_COOKIE_MAX_AGE),
        'Cache-Control': 'no-store',
      });
      res.end();
    } catch {
      res.writeHead(302, { Location: '/?verify_error=1', 'Cache-Control': 'no-store' });
      res.end();
    }
    return true;
  }

  try {
    if (p === '/api/auth/me' && method === 'GET') {
      const token = extractAuthToken(req, url);
      let account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
      let authToken = token;
      // 统一账号 AICLAW ID 自动登录：本站没登录态但带着有效的父域 aiclaw_sso Cookie 时，
      // 按 SSO uid 找到/创建本站账号并下发 qy_auth，实现「统一账号登录一次，各站自动识别」。
      if (!account && SSO_ENABLED) {
        const sso = verifySsoCookie(req);
        if (sso) {
          try {
            const result = await STORES.adminStore.loginSsoAccount({ subject: String(sso.uid), username: String(sso.u || ''), ...meta });
            account = result.account;
            authToken = result.token;
            res.setHeader('Set-Cookie', authCookie(req, result.token, AUTH_COOKIE_MAX_AGE));
          } catch (error) {
            const code = (error && error.code) || '';
            if (code === 'SSO_DISABLED' || code === 'SSO_NOT_ACTIVATED') {
              sendJson(res, 401, {
                ok: false,
                error: code === 'SSO_DISABLED' ? '账号已停用' : '统一账号对应的本站授权已过期，请使用激活码续期',
                code: 'not_authorized',
                status: 401,
              });
              return true;
            }
            console.warn('[quying] sso login failed:', String((error && error.message) || error));
          }
        }
      }
      if (!account) {
        // 三态：没带 token 或 token 已失效 → 未登录；token 仍在但账号被停用/到期 → 未授权
        const known = token ? await STORES.adminStore.tokenStatus(token) : 'none';
        sendJson(res, 401, {
          ok: false,
          error: known === 'known' ? '账号未授权' : '暂未登陆账号',
          code: known === 'known' ? 'not_authorized' : 'login_required',
          status: 401,
        });
        return true;
      }
      const cards = await STORES.adminStore.accountCards(account.id);
      sendJson(res, 200, { ok: true, account, cards, token: authToken });
      return true;
    }
    // 前台账号中心：修改自己账号下某张授权码的值（越权由 account_id 归属校验拦截）。
    const authCardMatch = p.match(/^\/api\/auth\/cards\/(\d+)$/);
    if (authCardMatch && method === 'PATCH') {
      const token = extractAuthToken(req, url);
      const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
      if (!account) { sendJson(res, 401, { ok: false, error: '未登录' }); return true; }
      const body = (await readJsonBody(req)) || {};
      try {
        const result = await STORES.adminStore.updateAccountCard(account.id, authCardMatch[1], body);
        const cards = await STORES.adminStore.accountCards(account.id);
        sendJson(res, 200, { ok: true, ...result, cards, message: `授权码已更新为 ${result.code}` });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
      return true;
    }
    if (p === '/api/auth/logout' && method === 'POST') {
      await STORES.adminStore.destroyAuthToken(extractAuthToken(req, url));
      // 统一账号开启了 SSO 时，退出即全站退出：同时清掉父域 aiclaw_sso Cookie。
      res.setHeader('Set-Cookie', SSO_ENABLED ? [authCookie(req, '', 0), ssoClearCookie()] : authCookie(req, '', 0));
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (p === '/api/auth/resend-verification' && method === 'POST') {
      const wait = throttleWait(req, 'resendverify', 3);
      if (wait) { tooManyAttempts(res, wait); return true; }
      throttleHit(req, 'resendverify', 10 * 60 * 1000);
      const body = (await readJsonBody(req)) || {};
      const email = String(body.email || '').trim().toLowerCase();
      let mail = {};
      const pending = await STORES.adminStore.findPendingByEmail(email);
      if (pending) {
        const issued = await STORES.adminStore.resendEmailVerification(pending.id, EMAIL_VERIFY_TTL_MS);
        const link = `${publicBase(req)}/api/auth/verify-email?token=${encodeURIComponent(issued.token)}`;
        mail = await sendVerificationEmail({
          to: issued.email,
          username: issued.account.username,
          code: issued.code,
          link,
        });
      }
      sendJson(res, 200, { ok: true, email, devCode: mail.devCode, devLink: mail.devLink });
      return true;
    }
    if (p === '/api/auth/verify-email' && method === 'POST') {
      const wait = throttleWait(req, 'verifycode', 10);
      if (wait) { tooManyAttempts(res, wait); return true; }
      throttleHit(req, 'verifycode', 10 * 60 * 1000);
      const body = (await readJsonBody(req)) || {};
      const result = await STORES.adminStore.verifyEmailByCode(body.email, body.code, meta);
      res.setHeader('Set-Cookie', authCookie(req, result.token, AUTH_COOKIE_MAX_AGE));
      sendJson(res, 200, { ok: true, account: result.account, token: result.token, cards: await STORES.adminStore.accountCards(result.account.id) });
      return true;
    }
    if (p === '/api/auth/token' && method === 'POST') {
      // OAuth 2.0 资源所有者密码凭据授予（RFC 6749 §4.3）：agent 用账号密码换取 Bearer token，
      // 与网页登录共用同一套账号与令牌，不额外签发 JWT。
      const wait = throttleWait(req, 'oauthtoken', 10);
      if (wait) { tooManyAttempts(res, wait); return true; }
      throttleHit(req, 'oauthtoken', 10 * 60 * 1000);
      const contentType = String(req.headers['content-type'] || '');
      let params = {};
      try {
        if (/application\/x-www-form-urlencoded/i.test(contentType)) {
          params = Object.fromEntries(new URLSearchParams(await readBodyText(req)));
        } else {
          params = (await readJsonBody(req)) || {};
        }
      } catch {
        sendJson(res, 400, { error: 'invalid_request', error_description: '请求体格式错误' });
        return true;
      }
      res.setHeader('Cache-Control', 'no-store');
      if (String(params.grant_type || '') !== 'password') {
        sendJson(res, 400, { error: 'unsupported_grant_type', error_description: '仅支持 grant_type=password' });
        return true;
      }
      try {
        const result = await STORES.adminStore.loginAccount(params.username, params.password, meta);
        sendJson(res, 200, {
          access_token: result.token,
          token_type: 'Bearer',
          expires_in: AUTH_COOKIE_MAX_AGE,
          scope: 'catalog live',
        });
      } catch (error) {
        sendJson(res, 400, {
          error: 'invalid_grant',
          error_description: adminErrorText(error) || '用户名或密码错误',
        });
      }
      return true;
    }
    // ---- 扫码登录：TV 端生成二维码会话，手机端（已登录）扫码确认后 TV 端换取 token ----
    if (p === '/api/auth/qr/new' && method === 'POST') {
      const wait = throttleWait(req, 'qrnew', 20);
      if (wait) { tooManyAttempts(res, wait); return true; }
      throttleHit(req, 'qrnew', 10 * 60 * 1000);
      const id = crypto.randomBytes(8).toString('hex');
      const secret = crypto.randomBytes(16).toString('hex');
      const session = await STORES.adminStore.createQrSession({ id, secret, ttlMs: 180000 });
      sendJson(res, 200, { ok: true, id, secret: session.secret, expiresAt: session.expiresAt, ttl: 180000 });
      return true;
    }
    if (p === '/api/auth/qr/poll' && method === 'GET') {
      const id = String(url.searchParams.get('id') || '');
      const secret = String(url.searchParams.get('secret') || '');
      const session = await STORES.adminStore.getQrSession(id);
      if (!session || session.secret !== secret) {
        sendJson(res, 200, { ok: false, status: 'expired', error: '二维码已失效，请刷新' });
        return true;
      }
      if (session.status === 'confirmed') {
        const got = await STORES.adminStore.consumeQrToken(id);
        if (got.token) {
          sendJson(res, 200, {
            ok: true,
            status: 'confirmed',
            token: got.token,
            account: await STORES.adminStore.accountFromToken(got.token),
          });
          return true;
        }
        sendJson(res, 200, { ok: false, status: 'expired', error: '登录信息已领取，请刷新二维码' });
        return true;
      }
      sendJson(res, 200, { ok: true, status: session.status, expiresAt: session.expiresAt });
      return true;
    }
    const qrAct = p.match(/^\/api\/auth\/qr\/(scan|confirm)$/);
    if (qrAct && method === 'POST') {
      const token = extractAuthToken(req, url);
      const account = token ? await STORES.adminStore.accountFromToken(token) : null;
      if (!account) {
        sendJson(res, 401, {
          ok: false,
          error: token ? '账号未授权：请重新登录或使用激活码续期' : '暂未登陆账号',
          code: token ? 'not_authorized' : 'login_required',
        });
        return true;
      }
      const body = (await readJsonBody(req)) || {};
      const id = String(body.id || '');
      const secret = String(body.secret || '');
      const session = await STORES.adminStore.getQrSession(id);
      if (!session || session.secret !== secret || session.status === 'expired') {
        sendJson(res, 404, { ok: false, error: '二维码已失效，请在电视端刷新后重试' });
        return true;
      }
      if (qrAct[1] === 'scan') {
        await STORES.adminStore.markQrScanned(id, account.id);
        sendJson(res, 200, { ok: true, status: 'scanned', account });
        return true;
      }
      const issued = await STORES.adminStore._issueToken(account.id, { ua: 'qy-qr-login', ip: meta.ip });
      const done = await STORES.adminStore.confirmQrSession(id, account.id, issued);
      if (!done) {
        sendJson(res, 409, { ok: false, error: '二维码状态已变化，请刷新后重试' });
        return true;
      }
      sendJson(res, 200, { ok: true, status: 'confirmed', account });
      return true;
    }

    if ((p === '/api/auth/register' || p === '/api/auth/login') && method === 'POST') {
      const bucket = p === '/api/auth/register' ? 'register' : 'accountlogin';
      const wait = throttleWait(req, bucket, p === '/api/auth/register' ? 5 : 10);
      if (wait) { tooManyAttempts(res, wait); return true; }
      throttleHit(req, bucket, 10 * 60 * 1000);
      const body = (await readJsonBody(req)) || {};
      if (p === '/api/auth/register') {
        // 未配置任一邮件服务时提前拦截，避免先核销激活码再发信失败。
        if (EMAIL_VERIFY && !RESEND_API_KEY && !(DNSHE_TOKEN && DNSHE_MAILBOX_ID) && isWorkers) {
          sendJson(res, 503, { ok: false, error: '注册暂不可用：邮件服务未配置，请联系站长' });
          return true;
        }
        const result = await STORES.adminStore.registerAccount({
          username: body.username,
          password: body.password,
          code: body.code,
          email: body.email,
          requireEmail: EMAIL_VERIFY,
          verifyTtlMs: EMAIL_VERIFY_TTL_MS,
          ...meta,
        });
        if (result.verify) {
          const link = `${publicBase(req)}/api/auth/verify-email?token=${encodeURIComponent(result.verify.token)}`;
          let mail = {};
          try {
            mail = await sendVerificationEmail({
              to: result.account.email,
              username: result.account.username,
              code: result.verify.code,
              link,
            });
          } catch (error) {
            console.warn('[quying] verification mail failed:', error && error.message);
            sendJson(res, 502, {
              ok: false,
              error: '账号已创建，但验证邮件发送失败，请稍后点击“重新发送验证邮件”',
              code: 'EMAIL_SEND_FAILED',
              email: result.account.email,
            });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            needsVerification: true,
            email: result.account.email,
            devCode: mail.devCode,
            devLink: mail.devLink,
          });
          return true;
        }
        res.setHeader('Set-Cookie', authCookie(req, result.token, AUTH_COOKIE_MAX_AGE));
        sendJson(res, 200, { ok: true, account: result.account, token: result.token, cards: await STORES.adminStore.accountCards(result.account.id) });
        return true;
      }
      const result = await STORES.adminStore.loginAccount(body.username, body.password, meta);
      res.setHeader('Set-Cookie', authCookie(req, result.token, AUTH_COOKIE_MAX_AGE));
      sendJson(res, 200, { ok: true, account: result.account, token: result.token, cards: await STORES.adminStore.accountCards(result.account.id) });
      return true;
    }
    if (p === '/api/auth/renew' && method === 'POST') {
      const token = extractAuthToken(req, url);
      const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
      if (!account) { sendJson(res, 401, { ok: false, error: '请先登录账号' }); return true; }
      const body = (await readJsonBody(req)) || {};
      const updated = await STORES.adminStore.renewAccount(account.id, body.code);
      sendJson(res, 200, { ok: true, account: updated, cards: await STORES.adminStore.accountCards(account.id) });
      return true;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
    return true;
  } catch (error) {
    const message = String((error && error.message) || error);
    console.warn(`[quying] auth ${p} failed: ${message}`);
    const code = error && error.code;
    sendJson(res, code === 'EMAIL_UNVERIFIED' ? 403 : 400, {
      ok: false,
      error: adminErrorText(error) || '操作失败，请稍后重试',
      code: code || undefined,
      email: (error && error.email) || '',
    });
    return true;
  }
}

async function handleAdmin(req, res, p, url) {
  res.adminScope = true;
  if (!STORES.adminStore) {
    sendJson(res, 503, { ok: false, error: '后台未启用：数据库不可用' });
    return;
  }
  const method = req.method;

  if (p === '/api/admin/login' && method === 'POST') {
    // 防密码爆破：同 IP 10 分钟内最多 8 次失败
    const wait = throttleWait(req, 'login', 8);
    if (wait) { tooManyAttempts(res, wait); return; }
    let body;
    try { body = (await readJsonBody(req)) || {}; } catch (e) { sendJson(res, 400, { ok: false, error: e.message }); return; }
    if (!await verifyTurnstile(req, body.turnstileToken)) {
      throttleHit(req, 'login', 10 * 60 * 1000);
      sendJson(res, 400, { ok: false, error: '人机验证未通过，请刷新后重试' });
      return;
    }
    if (!await STORES.adminStore.verifyPassword(body.password || '')) {
      throttleHit(req, 'login', 10 * 60 * 1000);
      sendJson(res, 401, { ok: false, error: '密码错误' });
      return;
    }
    throttleReset(req, 'login');
    const token = await STORES.adminStore.createSession();
    res.setHeader('Set-Cookie', adminCookie(req, token, 7 * 24 * 3600));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (p === '/api/admin/session' && method === 'GET') {
    sendJson(res, 200, { ok: true, authed: !!(await adminToken(req)) });
    return;
  }

  // 采集接口：允许后台会话，或用采集密钥（供定时任务调用）；只接受 POST，避免密钥进日志/Referer。
  if (p === '/api/admin/collect' && method === 'POST') {
    let body = {};
    try { body = await readJsonBody(req); } catch { body = {}; }
    if (!await adminToken(req)) {
      const settings = await STORES.adminStore.getSettings();
      // 采集密钥：后台生成的（存库）或 Worker secret COLLECT_TOKEN（供 Cron 调用）
      const expectedList = [String(settings.collect_token || ''), String(ENV.COLLECT_TOKEN || '')].filter(Boolean);
      // 只接受请求体或请求头，拒绝 query（会进访问日志 / Referer / 浏览器历史）
      const given = String(body.token || req.headers['x-collect-token'] || '');
      const wait = throttleWait(req, 'collect', 20);
      if (wait) { tooManyAttempts(res, wait); return; }
      if (!expectedList.length || !expectedList.some((expected) => safeEqual(given, expected))) {
        throttleHit(req, 'collect', 10 * 60 * 1000);
        sendJson(res, 401, { ok: false, error: '采集密钥无效' });
        return;
      }
    }
    const result = await collectBatch({
      pages: body.pages || url.searchParams.get('pages'),
      force: body.force === true || url.searchParams.get('force') === '1',
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  // 运维：清空查询快照，强制下次请求重新采集（vods 元数据保留）。
  if (p === '/api/admin/flush-catalog' && method === 'POST') {
    let body = {};
    try { body = await readJsonBody(req); } catch { body = {}; }
    if (!await adminToken(req)) {
      const settings = await STORES.adminStore.getSettings();
      const expected = String(settings.collect_token || '');
      // 只接受请求体或请求头，拒绝 query
      const given = String(body.token || req.headers['x-collect-token'] || '');
      const wait = throttleWait(req, 'collect', 20);
      if (wait) { tooManyAttempts(res, wait); return; }
      if (!expected || !safeEqual(given, expected)) {
        throttleHit(req, 'collect', 10 * 60 * 1000);
        sendJson(res, 401, { ok: false, error: '密钥无效' });
        return;
      }
    }
    const count = STORES.catalogStore && typeof STORES.catalogStore.flushQueries === 'function'
      ? await STORES.catalogStore.flushQueries()
      : 0;
    czCache.clear(); PAGE_MEM.clear();
    sendJson(res, 200, { ok: true, flushed: count });
    return;
  }

  const token = await adminToken(req);
  if (!token) {
    sendJson(res, 401, { ok: false, error: '请先登录' });
    return;
  }
  if (method !== 'GET' && !sameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' });
    return;
  }

  try {
    if (p === '/api/admin/logout' && method === 'POST') {
      await STORES.adminStore.destroySession(token);
      res.setHeader('Set-Cookie', adminCookie(req, '', 0));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (p === '/api/admin/overview' && method === 'GET') {
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.overview() });
      return;
    }

    if (p === '/api/admin/settings' && method === 'GET') {
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.getSettings() });
      return;
    }
    if (p === '/api/admin/categories' && method === 'GET') {
      sendJson(res, 200, { ok: true, list: CLASSES });
      return;
    }
    if (p === '/api/admin/settings' && method === 'PUT') {
      const body = await readJsonBody(req);
      const data = await STORES.adminStore.updateSettings(body);
      resetInsights();
      sendJson(res, 200, { ok: true, data });
      return;
    }

    // ---- 手动影片 ----
    if (p === '/api/admin/videos' && method === 'GET') {
      sendJson(res, 200, { ok: true, list: await STORES.adminStore.listManualVods() });
      return;
    }
    if (p === '/api/admin/videos' && method === 'POST') {
      const body = await readJsonBody(req);
      const vod = normalizeManualVod(body);
      await STORES.adminStore.saveManualVod(vod);
      resetInsights();
      sendJson(res, 200, { ok: true, data: vod });
      return;
    }
    const videoMatch = p.match(/^\/api\/admin\/videos\/(manual-[a-z0-9]{4,24})$/);
    if (videoMatch && method === 'DELETE') {
      await STORES.adminStore.deleteManualVod(videoMatch[1]);
      resetInsights();
      sendJson(res, 200, { ok: true, deleted: true });
      return;
    }

    // ---- 采集状态与密钥 ----
    if (p === '/api/admin/collect/status' && method === 'GET') {
      const settings = await STORES.adminStore.getSettings();
      sendJson(res, 200, {
        ok: true,
        data: {
          cursor: parseCollectCursor(settings.collect_cursor),
          token: String(settings.collect_token || ''),
          total: Number(settings.collect_total) || 0,
          lastRun: Number(settings.collect_last_run) || 0,
          categories: COLLECT_CATS.length,
        },
      });
      return;
    }
    if (p === '/api/admin/collect/token' && method === 'POST') {
      const tokenValue = crypto.randomBytes(16).toString('hex');
      await STORES.adminStore.updateSettings({ collect_token: tokenValue });
      sendJson(res, 200, { ok: true, token: tokenValue });
      return;
    }

    if (p === '/api/admin/password' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!await STORES.adminStore.verifyPassword(body.oldPassword || '')) {
        sendJson(res, 400, { ok: false, error: '原密码错误' });
        return;
      }
      const next = String(body.newPassword || '');
      if (next.length < 6) { sendJson(res, 400, { ok: false, error: '新密码至少 6 位' }); return; }
      await STORES.adminStore.setPassword(next);
      await STORES.adminStore.destroySession(token);
      res.setHeader('Set-Cookie', adminCookie(req, '', 0));
      sendJson(res, 200, { ok: true, relogin: true });
      return;
    }

    if (p === '/api/admin/ads' && method === 'GET') {
      sendJson(res, 200, { ok: true, list: await STORES.adminStore.listAds(url.searchParams.get('slot')) });
      return;
    }
    if (p === '/api/admin/ads' && method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.createAd(body) });
      return;
    }
    const adMatch = p.match(/^\/api\/admin\/ads\/(\d+)$/);
    if (adMatch && method === 'PUT') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.updateAd(adMatch[1], body) });
      return;
    }
    if (adMatch && method === 'DELETE') {
      sendJson(res, 200, { ok: true, deleted: await STORES.adminStore.deleteAd(adMatch[1]) });
      return;
    }

    // ---- 账号管理 ----
    if (p === '/api/admin/accounts' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        data: await STORES.adminStore.listAccounts({
          q: url.searchParams.get('q') || '',
          page: url.searchParams.get('page'),
          pageSize: url.searchParams.get('pageSize'),
        }),
      });
      return;
    }
    if (p === '/api/admin/accounts' && method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.createAccount(body) });
      return;
    }
    if (p === '/api/admin/accounts/export' && method === 'GET') {
      const rows = ['用户名,邮箱,邮箱验证,状态,永久,到期时间,备注,创建时间,最近登录'];
      for (const account of await STORES.adminStore.exportAccounts()) {
        rows.push([
          account.username,
          account.email,
          account.emailVerified ? '已验证' : (account.email ? '未验证' : '未绑定'),
          account.status === 'active' ? '正常' : (account.status === 'pending' ? '待验证' : '停用'),
          account.permanent ? '永久' : '',
          account.expiresAt ? new Date(account.expiresAt).toISOString() : (account.permanent ? '' : '未激活'),
          account.note,
          account.createdAt ? new Date(account.createdAt).toISOString() : '',
          account.lastLoginAt ? new Date(account.lastLoginAt).toISOString() : '',
        ].map(csvCell).join(','));
      }
      const body = Buffer.from('\uFEFF' + rows.join('\r\n'), 'utf8');
      writeBody(res, 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="accounts.csv"',
        'Cache-Control': 'no-store',
      }, body);
      return;
    }
    const accountMatch = p.match(/^\/api\/admin\/accounts\/(\d+)$/);
    if (accountMatch && method === 'PATCH') {
      const patch = await readJsonBody(req);
      sendJson(res, 200, { ok: true, data: await STORES.adminStore.updateAccount(accountMatch[1], patch) });
      return;
    }
    if (accountMatch && method === 'DELETE') {
      sendJson(res, 200, { ok: true, deleted: await STORES.adminStore.deleteAccount(accountMatch[1]) });
      return;
    }
    // 账号内嵌授权码管理：POST /cards 新增（自动生成或指定 code）并续期；
    // PATCH /cards/<id> 修改授权码值。
    const accountCardMatch = p.match(/^\/api\/admin\/accounts\/(\d+)\/cards(?:\/(\d+))?$/);
    if (accountCardMatch && method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const result = await STORES.adminStore.addAccountCard(accountCardMatch[1], body);
        sendJson(res, 200, {
          ok: true,
          ...result,
          message: result.days
            ? `已添加授权码 ${result.code}，账号续期 ${result.days} 天`
            : `已添加授权码 ${result.code}，账号已设为永久`,
        });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }
    if (accountCardMatch && method === 'PATCH') {
      if (!accountCardMatch[2]) { sendJson(res, 400, { ok: false, error: '缺少授权码 id' }); return; }
      const body = await readJsonBody(req);
      try {
        const result = await STORES.adminStore.updateAccountCard(accountCardMatch[1], accountCardMatch[2], body);
        sendJson(res, 200, { ok: true, ...result, message: `授权码已更新为 ${result.code}` });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }

    if (p === '/api/admin/cards' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        data: await STORES.adminStore.listCards({
          status: url.searchParams.get('status') || '',
          q: url.searchParams.get('q') || '',
          page: url.searchParams.get('page'),
          pageSize: url.searchParams.get('pageSize'),
        }),
      });
      return;
    }
    if (p === '/api/admin/cards/lookup' && method === 'GET') {
      sendJson(res, 200, { ok: true, card: await STORES.adminStore.lookupCard(url.searchParams.get('code') || '') });
      return;
    }
    if (p === '/api/admin/cards/generate' && method === 'POST') {
      const body = await readJsonBody(req);
      const codes = await STORES.adminStore.generateCards(body);
      sendJson(res, 200, { ok: true, codes });
      return;
    }
    if (p === '/api/admin/cards/export' && method === 'GET') {
      const rows = ['卡密,天数,状态,备注,创建时间,使用时间'];
      for (const card of await STORES.adminStore.exportCards()) {
        rows.push([
          card.code, Number(card.days) ? card.days : '永久', card.status, card.note,
          card.createdAt ? new Date(card.createdAt).toISOString() : '',
          card.usedAt ? new Date(card.usedAt).toISOString() : '',
        ].map(csvCell).join(','));
      }
      const body = Buffer.from('\uFEFF' + rows.join('\r\n'), 'utf8');
      writeBody(res, 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="card-keys.csv"',
        'Cache-Control': 'no-store',
      }, body);
      return;
    }
    const cardMatch = p.match(/^\/api\/admin\/cards\/(\d+)$/);
    if (cardMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, updated: await STORES.adminStore.setCardStatus(cardMatch[1], body.status) });
      return;
    }
    if (cardMatch && method === 'DELETE') {
      sendJson(res, 200, { ok: true, deleted: await STORES.adminStore.deleteCard(cardMatch[1]) });
      return;
    }

    // ---- 直播源管理 ----
    const store = STORES.catalogStore;
    const dbAvailable = store && typeof store.listCustomLiveSources === 'function';

    // GET /api/admin/live/status — 快照状态 + 后台源列表
    // 注意：这里只读内存/数据库里的现有快照，不触发采集，免得后台页面等整轮抓取（可能 30s+）。
    if (p === '/api/admin/live/status' && method === 'GET') {
      // 只读内存快照：冷实例读库要反序列化上万频道，太慢；后台页容忍「暂无快照」。
      const snapshot = liveCollector.snapshot || null;
      const list = dbAvailable ? (await store.listCustomLiveSources()) : [];
      const out = {
        ok: true,
        snapshot: snapshot
          ? {
            total: (snapshot.channels || []).length,
            updatedAt: snapshot.updatedAt,
            stale: Boolean(snapshot.stale),
            groups: (snapshot.groups || []).map((g) => ({ group: g.name || g.id, count: g.count })),
            sources: (snapshot.sources || []).map((s) => ({ name: s.name, ok: Boolean(s.ok), count: s.count || 0, error: s.error || '' })),
          }
          : null,
        list,
        // B 层选源的两条触发路径各需要不同的运行环境/凭据，前端据此禁用按钮并说明原因，
        // 避免点了才弹出「未配置环境变量」。
        pick: {
          github: Boolean(ENV.GITHUB_TOKEN || ENV.GITHUB_PAT),
          local: !isWorkers && !ENV.VERCEL,
        },
      };
      if (!dbAvailable) out.warning = '后台未启用：数据库不可用（DISABLE_DB=1 或 SQLite/pg 初始化失败）';
      sendJson(res, 200, out);
      return;
    }

    // GET /api/admin/live/sources — 列后台自定义源
    if (p === '/api/admin/live/sources' && method === 'GET') {
      if (!dbAvailable) { sendJson(res, 503, { ok: false, error: '后台未启用：数据库不可用' }); return; }
      sendJson(res, 200, { ok: true, list: await store.listCustomLiveSources() });
      return;
    }

    // POST /api/admin/live/sources — 导入（name+url 或 text），自动探测
    if (p === '/api/admin/live/sources' && method === 'POST') {
      if (!dbAvailable) { sendJson(res, 503, { ok: false, error: '后台未启用：数据库不可用' }); return; }
      // 粘贴整份 M3U 可能超过默认 64KB，这里放宽到 512KB
      let body;
      try { body = await readJsonBody(req, 512 * 1024); } catch (e) { sendJson(res, 413, { ok: false, error: e.message }); return; }
      const name = String(body.name || '').trim().slice(0, 80);
      const url = String(body.url || '').trim().slice(0, 2000);
      const text = String(body.text || '').trim();
      const always = body.always ? 1 : 0;
      if (!name) { sendJson(res, 400, { ok: false, error: '名称必填' }); return; }
      if (!url && !text) { sendJson(res, 400, { ok: false, error: 'URL 或 M3U 文本二选一' }); return; }
      if (url && isPrivateEndpoint(url)) { sendJson(res, 400, { ok: false, error: '不支持内网 / 本机地址' }); return; }

      // 1) 取清单文本：粘贴优先；否则由服务端拉取
      let playlistText = text;
      if (!playlistText) {
        const r = await httpGetText(url, {
          headers: { 'User-Agent': UA, Accept: 'application/x-mpegURL,*/*', 'Accept-Encoding': 'identity' },
          timeout: 8000, deadline: Date.now() + 8000, followRedirects: true,
        });
        if (r.error || r.status < 200 || r.status >= 300 || !r.body) {
          sendJson(res, 502, { ok: false, error: `拉取清单失败：${r.error || `HTTP ${r.status}`}` });
          return;
        }
        playlistText = r.body.toString('utf8');
      }
      if (!/#EXTM3U|#EXTINF/i.test(playlistText)) {
        sendJson(res, 400, { ok: false, error: '内容不是有效的 M3U 清单（缺少 #EXTM3U / #EXTINF）' });
        return;
      }

      // 2) 解析（只保留央视/卫视/地方台等可分类频道）
      const rows = parseM3U(playlistText, name);
      if (!rows.length) {
        sendJson(res, 400, { ok: false, error: '未识别到可分类频道（仅支持央视 / 卫视 / 地方台）' });
        return;
      }
      const totalEntries = rows.length;

      // 3) 探测：最多 40 条、并发 8、总预算 15s；超出预算的标记为「未验证」并保留
      const probeTargets = rows.slice(0, 40);
      const probeDeadline = Date.now() + 15000;
      const verdict = new Map();
      let cursor = 0;
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (cursor < probeTargets.length && Date.now() < probeDeadline) {
          const row = probeTargets[cursor++];
          verdict.set(row.url, await probeLiveUrl(row.url, 3500));
        }
      }));
      const alive = [];
      const dead = [];
      const untested = [];
      for (const row of rows) {
        const v = verdict.get(row.url);
        if (v === true) alive.push(row);
        else if (v === false) dead.push(row);
        else untested.push(row);
      }
      // 死链直接丢弃；未验证的保留（可能只是本轮预算用尽）
      const keep = [...alive, ...untested];
      if (!keep.length) {
        sendJson(res, 422, { ok: false, error: `清单内 ${totalEntries} 条线路全部不可达` });
        return;
      }

      // 4) 入库：url 用于后续实时刷新；payload 作为上游失效时的兜底回放
      const saved = await store.addCustomLiveSource({
        name,
        url,
        always,
        entry_count: alive.length,
        payload: buildLivePayload(keep),
      });
      // 让下一次直播快照重新采集（不在后台接口里同步等整轮采集，避免请求超时）
      liveCollector.invalidate();

      sendJson(res, 200, {
        ok: true, saved, totalEntries,
        aliveCount: alive.length, deadCount: dead.length, untestedCount: untested.length,
        alive: alive.slice(0, 20).map((r) => ({ name: r.name, url: r.url })),
        dead: dead.slice(0, 10).map((r) => ({ name: r.name, url: r.url })),
      });
      return;
    }

    // POST /api/admin/live/sources/:id — 更新/删除
    const liveSrcMatch = p.match(/^\/api\/admin\/live\/sources\/(\d+)$/);
    if (liveSrcMatch && method === 'POST') {
      if (!dbAvailable) { sendJson(res, 503, { ok: false, error: '后台未启用：数据库不可用' }); return; }
      const id = Number(liveSrcMatch[1]);
      const body = await readJsonBody(req);
      if (body.delete) {
        const n = await store.deleteCustomLiveSource(id);
        liveCollector.invalidate();
        sendJson(res, 200, { ok: true, deleted: n });
        return;
      }
      const patch = {};
      if (typeof body.enabled !== 'undefined') patch.enabled = body.enabled ? 1 : 0;
      if (typeof body.always !== 'undefined') patch.always = body.always ? 1 : 0;
      if (body.url) patch.url = String(body.url).trim();
      if (body.name) patch.name = String(body.name).trim();
      const updated = await store.updateCustomLiveSource(id, patch);
      liveCollector.invalidate();
      sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), updated });
      return;
    }

    // POST /api/admin/live/pick — 触发 B 层：GitHub Actions workflow_dispatch 或本地直接跑
    if (p === '/api/admin/live/pick' && method === 'POST') {
      const body = await readJsonBody(req);
      const rawGroup = String(body.group || 'all');
      // 本地脚本约定：GROUPS 为空串 = 全部（'all' 归一化），否则只跑指定分组
      const scriptGroup = ['', 'all', '*'].includes(rawGroup) ? '' : rawGroup;
      // workflow_dispatch 的 choice 输入只接受枚举值，不能传空串
      const actionGroup = ['weishi', 'defang'].includes(rawGroup) ? rawGroup : 'all';
      if (body.run_now) {
        // 本地/自有 Node 进程直接跑；Vercel / Worker 上没有 tools 目录或不允许子进程时给出明确提示
        if (isWorkers || ENV.VERCEL) {
          sendJson(res, 400, { ok: false, error: '当前运行环境不支持本机执行（Worker/Vercel 无子进程），请改用 GitHub Actions 触发' });
          return;
        }
        try {
          const { spawn } = await import('node:child_process');
          const proc = spawn(process.execPath, ['tools/pick-live-sources.mjs'], {
            cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, GROUPS: scriptGroup, CONCURRENCY: '16' },
          });
          const out = [];
          proc.stdout.on('data', (d) => out.push(String(d)));
          proc.stderr.on('data', (d) => out.push(String(d)));
          await new Promise((resolve) => proc.on('close', resolve));
          sendJson(res, 200, { ok: proc.exitCode === 0, exitCode: proc.exitCode, output: out.join('').slice(0, 4000) });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        }
        return;
      }
      // GitHub Actions 路线（owner/repo 需为完整名，如 ly194589/quying-vod）
      // trim 掉首尾空白：控制台粘贴很容易带上换行或空格，GitHub 会当成无效凭据报 401
      const token = String(ENV.GITHUB_TOKEN || ENV.GITHUB_PAT || '').trim();
      const repo = String(ENV.GITHUB_REPO || 'ly194589/quying-vod').replace(/^\/+|\/+$/g, '');
      if (!token) {
        sendJson(res, 400, {
          ok: false,
          error: '服务端未配置 GITHUB_TOKEN，无法手动触发 workflow；B 层探测由仓库内定时任务自动执行（.github/workflows/live-pick.yml）',
        });
        return;
      }
      // GitHub API 强制要求 User-Agent 头，Workers 的 fetch 不会自动补，缺失会被直接 403 拒绝
      const ghHeaders = (extra) => ({
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': UA,
        ...(extra || {}),
      });
      // 把 GitHub 返回的说明带出来，403/401 不再只剩一个状态码
      const ghErrorText = async (resp) => {
        let detail = '';
        try { detail = String((await resp.json())?.message || '').trim(); } catch { detail = ''; }
        if (resp.status === 401) detail = `${detail}（密钥内容与 GitHub 令牌不一致：请在 Cloudflare 重新粘贴一次该令牌，或确认令牌未被撤销/轮换）`;
        return `GitHub API 异常：${resp.status}${detail ? ` ${detail}` : ''}`;
      };
      try {
        const repoResp = await fetch(`https://api.github.com/repos/${repo}`, { headers: ghHeaders() });
        if (!repoResp.ok) throw new Error(await ghErrorText(repoResp));
        const repoJson = await repoResp.json();
        const owner = repoJson.owner?.login || repo.split('/')[0];
        const dispatch = await fetch(`https://api.github.com/repos/${owner}/${repoJson.name}/actions/workflows/live-pick.yml/dispatches`, {
          method: 'POST',
          headers: ghHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ ref: 'main', inputs: { group: actionGroup } }),
        });
        if (!dispatch.ok) {
          sendJson(res, 502, { ok: false, status: dispatch.status, error: await ghErrorText(dispatch) });
          return;
        }
        sendJson(res, 200, { ok: true, status: dispatch.status });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: '后台接口不存在' });
  } catch (error) {
    console.error('[admin]', (error && error.message) || error);
    sendJson(res, 400, { ok: false, error: adminErrorText(error) || '后台操作失败，请稍后重试' });
  }
}

// 后台导入直播源属于「用户可控 URL」，做基础 SSRF 防护：拒绝本机/内网/保留地址。
function isPrivateEndpoint(target) {
  let host = '';
  try { host = new URL(String(target)).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return true; }
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
  return false;
}

// 导入自定义直播源时的单条线路探测：只判断能否拿到 HLS/M3U 响应，返回布尔值。
async function probeLiveUrl(target, timeout = 4000) {
  if (isPrivateEndpoint(target)) return false;
  try {
    const r = await httpGetText(target, {
      headers: { 'User-Agent': UA, Accept: 'application/x-mpegURL,application/vnd.apple.mpegurl,video/*,*/*', 'Accept-Encoding': 'identity' },
      timeout,
      deadline: Date.now() + timeout,
      followRedirects: true,
    });
    if (r.error || r.status < 200 || r.status >= 400 || !r.body) return false;
    const body = r.body.toString('utf8').slice(0, 2048).replace(/^\uFEFF/, '');
    return /#EXTM3U|#EXTINF|#EXT-X-/i.test(body);
  } catch { return false; }
}

// 把已解析的频道行重新序列化为 M3U 文本，供内联/兜底回放。
function buildLivePayload(rows) {
  const attr = (v) => String(v || '').replace(/["\r\n]/g, ' ').trim();
  const lines = ['#EXTM3U'];
  for (const r of rows) {
    lines.push(`#EXTINF:-1 tvg-id="${attr(r.tvgId)}" tvg-logo="${attr(r.logo)}" group-title="${attr(r.group)}",${r.name}`);
    lines.push(r.url);
  }
  return `${lines.join('\n')}\n`;
}

// 请求处理主体：既供 Node http.createServer 使用，也由 requestHandler 在 Workers 中调用。
async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad request' });
    return;
  }
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  const base = publicBase(req);

  // 后台接口：自身处理登录态与请求方法
  if (p === '/api/admin' || p.startsWith('/api/admin/')) {
    await handleAdmin(req, res, p, url);
    return;
  }

  // 账号接口：注册 / 登录 / 登出 / 当前账号 / 续期
  if (await handleAccountAuth(req, res, p, url)) return;

  if (req.method !== 'GET' && !(req.method === 'POST' && (p === '/api/vod/channel' || p === '/api/live/refresh' || p === '/api/pay/create' || p === '/pay/notify'))) {
    sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }

  if (p === '/api/health') {
    // Workers 下 storeBackend 恒为 'none'（那是 Node 进程级状态），这里必须反映
    // 当前请求绑定（requestStores）的真实 store 状态，否则排查时会被假信号误导。
    const scoped = requestStores.getStore();
    const storeLabel = isWorkers
      ? (scoped?.catalogStore || scoped?.adminStore ? 'workers' : 'workers-no-store')
      : storeBackend;
    sendJsonCacheable(res, 200, {
      ok: true,
      ts: Date.now(),
      store: storeLabel,
      backend: isWorkers ? (scoped?.backend || '') : storeBackend,
      mirror: (() => {
        if (!isWorkers || !scoped || typeof scoped.syncStatus !== 'function') return undefined;
        try { return scoped.syncStatus(); } catch { return undefined; }
      })(),
      storeError: storeInitError.slice(0, 300),
      dbProbe: await (async () => {
        if (!STORES.catalogStore) return 'none';
        try {
          const q = await STORES.catalogStore.getQuery(listCacheKey({ pg: 1 }));
          return q ? `rows=${q.value.list.length} stale=${q.stale}` : 'miss';
        } catch (error) { return `err:${String((error && error.message) || error).slice(0, 80)}`; }
      })(),
      hasDbEnv: Boolean(process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING || (process.env.PGHOST && process.env.PGUSER)),
      cacheTtl: { list: TTL.list, detail: TTL.detail, play: PLAY_URL_CACHE_TTL },
    }, { sMaxAge: 10, maxAge: 5 });
    return;
  }

  // APP 版本检测：客户端启动/手动检查时拉取，返回最新安装包与更新说明。
  // 线上可用 APP_RELEASES（JSON）整段覆盖，免改代码重新部署。
  if (p === '/api/app/version') {
    const app = (url.searchParams.get('app') || 'phone').toLowerCase() === 'tv' ? 'tv' : 'phone';
    const latest = appRelease(app);
    const current = Math.max(0, Number(url.searchParams.get('vc') || 0) || 0);
    const dl = latest.file
      ? (latest.file.startsWith('http') ? latest.file : `${base}/downloads/${latest.file}`)
      : '';
    sendJsonCacheable(res, 200, {
      ok: true,
      app,
      latest: {
        versionCode: latest.versionCode,
        versionName: latest.versionName,
        url: dl,
        size: latest.size || 0,
        notes: latest.notes || '',
        force: Boolean(latest.force),
      },
      // 没有可用安装包时不提示升级，避免点了下载 404
      update: Boolean(dl) && latest.versionCode > current,
    }, { sMaxAge: 60, maxAge: 30 });
    return;
  }

  // 前台公开配置与广告位
  if (p === '/api/site') {
    sendJsonCacheable(res, 200, await sitePayload(), { sMaxAge: 300 });
    return;
  }
  if (p === '/api/ads') {
    const slot = url.searchParams.get('slot') === 'nav' ? 'nav' : 'carousel';
    sendJsonCacheable(res, 200, { ok: true, list: STORES.adminStore ? await STORES.adminStore.publicAds(slot) : [] }, { sMaxAge: 300 });
    return;
  }
  if (p === '/api/card/verify') {
    // 防枚举：同 IP 每分钟最多 30 次
    const wait = throttleWait(req, 'cardverify', 30);
    if (wait) { tooManyAttempts(res, wait); return; }
    throttleHit(req, 'cardverify', 60 * 1000);
    const code = (url.searchParams.get('code') || '').trim();
    if (!code) { sendJson(res, 400, { ok: false, error: 'code is required' }); return; }
    sendJsonCacheable(res, 200, { ok: true, ...(STORES.adminStore ? await STORES.adminStore.verifyCard(code) : { valid: false, reason: '后台未启用' }) }, { sMaxAge: 60, maxAge: 10 });
    return;
  }

  // 按价格换算卡密天数。可通过 PAY_PRICE_DAYS 覆盖，如 "10:30,50:180,100:365"。
  // days === 0 表示永久；注意 0 是合法值，不能用真值判断。
  // 价格不在表内时返回 null，由调用方拒绝下单——不能给任意金额兜底 30 天。
  function resolvePayDays(price) {
    const map = { '0.01': 1, '4.9': 30, '9.9': 90, '29': 365, '109': 0 };
    const n = Number(price);
    const key = Number.isFinite(n) && n > 0 ? String(n) : String(price || '').trim();
    if (Object.prototype.hasOwnProperty.call(map, key)) return Number(map[key]);
    for (const item of String(ENV.PAY_PRICE_DAYS || '').split(',')) {
      const [p, d] = String(item).split(':').map((s) => s.trim());
      if (!p) continue;
      if (p === key || (Number.isFinite(n) && Number(p) === n)) return Number(d) || 0;
    }
    return null;
  }

  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function genCardCode() {
    const seg = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
    return `QY-${seg()}-${seg()}-${seg()}`;
  }

  // ---- 支付接口：创建订单、回调通知、查询状态 ----
  // 对接 mpay v1.3.0：商户接口使用 HMAC-SHA256 请求头签名，回调为 POST JSON + HMAC。

  const payBase = String(ENV.PAY_BASE || 'https://mpay.aiclaw007.cn').replace(/\/+$/, '');
  const payMerchantKey = String(ENV.PAY_KEY || '');
  const payMerchantSecret = String(ENV.PAY_SECRET || '');
  const mpayRfc3986 = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const mpayNormalizePath = (pathname) => (pathname === '/' ? '/' : String(pathname).replace(/\/+$/, ''));
  const mpayCanonicalQuery = (params) => Array.from(params.entries())
    .sort((a, b) => (a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] !== b[1] ? (a[1] < b[1] ? -1 : 1) : 0))
    .map(([k, v]) => `${mpayRfc3986(k)}=${mpayRfc3986(v)}`)
    .join('&');
  const mpaySha256Hex = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
  const mpayHmacHex = (secret, message) => crypto.createHmac('sha256', String(secret)).update(String(message)).digest('hex');
  const mpayCanonical = (method, pathname, searchParams, timestamp, nonce, bodyHash) =>
    [String(method).toUpperCase(), mpayNormalizePath(pathname), mpayCanonicalQuery(searchParams), String(timestamp), String(nonce), String(bodyHash)].join('\n');

  // POST /api/pay/create：创建支付订单（需登录）。
  // body: { payId, type, price, param? }
  if (p === '/api/pay/create') {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
    const token = extractAuthToken(req, url);
    // 下单只要求登录会话有效：体验到期/未激活账号也需要能购买套餐后自动续期，
    // 不能再用要求账号可用的 accountFromToken，否则会误报「请先登录」。
    const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
    if (!account) { sendJson(res, 401, { ok: false, error: '请先登录' }); return; }
    const tw = throttleWait(req, 'paycreate', 20);
    if (tw) { tooManyAttempts(res, tw); return; }
    throttleHit(req, 'paycreate', 60 * 1000);
    let body;
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { ok: false, error: 'invalid json' }); return; }
    const payId = String(body.payId || '').trim();
    const type = Number(body.type) || 1;
    const price = String(body.price || '').trim();
    const param = String(body.param || '').trim();
    if (!payId || !price) { sendJson(res, 400, { ok: false, error: 'payId and price are required' }); return; }
    // 先换算天数：未知价格直接拒绝，避免已经向网关建单才发现金额换不到天数。
    const days = resolvePayDays(price);
    if (days === null) { sendJson(res, 400, { ok: false, error: '价格不在套餐列表中' }); return; }
    if (!payMerchantKey || !payMerchantSecret) {
      sendJson(res, 500, { ok: false, error: '支付配置缺失（PAY_KEY / PAY_SECRET）' });
      return;
    }
    const notifyUrl = ENV.PAY_NOTIFY_URL || `${base}/pay/notify`;
    const returnUrl = ENV.PAY_RETURN_URL || `${base}/pay/return`;
    const orderBody = JSON.stringify({ outTradeNo: payId, channel: type, amount: price, attach: param, notifyUrl, returnUrl });
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString('hex');
    const signPath = '/api/merchant/orders';
    const signature = mpayHmacHex(
      payMerchantSecret,
      mpayCanonical('POST', signPath, new URLSearchParams(), ts, nonce, mpaySha256Hex(orderBody)),
    );
    let payUrl = '';
    let orderId = '';
    let qrUrl = '';
    try {
      const resp = await runtimePostJson(`${payBase}${signPath}`, {
        timeout: 10000,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-merchant-key': payMerchantKey,
          'x-mpay-timestamp': ts,
          'x-mpay-nonce': nonce,
          'x-mpay-signature': signature,
        },
        body: orderBody,
      });
      const respText = resp && resp.body ? (Buffer.isBuffer(resp.body) ? resp.body.toString('utf-8') : String(resp.body)) : '';
      let parsed = null;
      try { parsed = JSON.parse(respText); } catch { parsed = null; }
      if (!resp || resp.status < 200 || resp.status >= 300 || !parsed || parsed.ok !== true) {
        const msg = parsed && parsed.error && parsed.error.message
          ? parsed.error.message
          : `支付下单失败（HTTP ${resp ? resp.status : 0}）`;
        sendJson(res, 502, { ok: false, error: msg });
        return;
      }
      orderId = String(parsed.data.orderNo || '');
      payUrl = `${payBase}${String(parsed.data.payPath || (orderId ? `/pay/${orderId}` : ''))}`;
      qrUrl = String(parsed.data.qrUrl || '');
    } catch { sendJson(res, 502, { ok: false, error: '支付下单失败' }); return; }
    if (!payUrl || !orderId) { sendJson(res, 502, { ok: false, error: '支付下单失败' }); return; }
    try {
      await STORES.adminStore.createPayOrder({ payId, orderId, type, price, param, notifyUrl, returnUrl, accountId: account.id, days });
    } catch { sendJson(res, 500, { ok: false, error: '订单入库失败' }); return; }
    sendJson(res, 200, { ok: true, data: { payUrl, orderId, qrUrl } });
    return;
  }

  // POST /pay/notify：mpay v1.3.0 支付异步回调（公开）。
  // 回调为 POST JSON + HMAC-SHA256 签名（x-mpay-* 请求头）；验签通过后按 outTradeNo 幂等发卡。
  if (p === '/pay/notify') {
    if (req.method !== 'POST') { writeBody(res, 405, {}, Buffer.from('fail')); return; }
    if (!payMerchantSecret) { writeBody(res, 500, {}, Buffer.from('fail')); return; }
    let rawBody = '';
    try { rawBody = await readBodyText(req, 64 * 1024); } catch { writeBody(res, 400, {}, Buffer.from('fail')); return; }
    const timestamp = String(req.headers['x-mpay-timestamp'] || '').trim();
    const nonce = String(req.headers['x-mpay-nonce'] || '').trim();
    const signature = String(req.headers['x-mpay-signature'] || '').trim();
    if (!timestamp || !nonce || !signature) { writeBody(res, 400, {}, Buffer.from('fail')); return; }
    const expectSign = mpayHmacHex(
      payMerchantSecret,
      mpayCanonical('POST', url.pathname, url.searchParams, timestamp, nonce, mpaySha256Hex(rawBody)),
    );
    // 常量时间比较，避免按字节逐位泄露签名；timingSafeEqual 要求等长，先限定为 64 位 hex。
    const givenSig = signature.toLowerCase();
    const signatureOk = /^[0-9a-f]{64}$/.test(givenSig)
      && crypto.timingSafeEqual(Buffer.from(expectSign, 'utf8'), Buffer.from(givenSig, 'utf8'));
    if (!signatureOk) { writeBody(res, 401, {}, Buffer.from('fail')); return; }
    let payload = null;
    try { payload = JSON.parse(rawBody); } catch { payload = null; }
    if (!payload) { writeBody(res, 400, {}, Buffer.from('fail')); return; }
    // 非支付成功事件直接应答，避免上游无谓重试。
    if (String(payload.event || '') !== 'order.paid') { writeBody(res, 200, {}, Buffer.from('success')); return; }
    const payId = String(payload.outTradeNo || '').trim();
    const orderId = String(payload.orderNo || '').trim();
    const reallyPrice = String(payload.reallyAmount == null ? (payload.amount == null ? '' : payload.amount) : payload.reallyAmount).trim();
    if (!payId) { writeBody(res, 400, {}, Buffer.from('fail')); return; }
    try {
      const order = await STORES.adminStore.getPayOrderByPayId(payId);
      if (!order) { writeBody(res, 404, {}, Buffer.from('fail')); return; }
      if (order.state === 'paid') { writeBody(res, 200, {}, Buffer.from('success')); return; }
      const days = order.days === null || order.days === undefined ? 30 : Number(order.days);
      const accountId = order.account_id || null;
      let created = false;
      let cardCode = genCardCode();
      for (let i = 0; i < 5 && !created; i += 1) {
        created = await STORES.adminStore.createCard(cardCode, days, accountId, `pay:${payId}`);
        if (!created) cardCode = genCardCode();
      }
      if (!created) { writeBody(res, 500, {}, Buffer.from('fail')); return; }
      // 核销刚生成的卡密并顺延账号到期时间，让会员真正生效；账号停用等异常时
      // 保留卡密（已绑定账号）供后台处理，订单仍记为已支付。
      if (accountId) {
        try { await STORES.adminStore.renewAccount(accountId, cardCode); }
        catch (error) { console.warn(`[quying] pay activate failed for ${payId}: ${String((error && error.message) || error)}`); }
      }
      await STORES.adminStore.markPayOrderPaid(payId, reallyPrice || order.price, orderId || order.order_id || '', cardCode, accountId, days);
    } catch { writeBody(res, 500, {}, Buffer.from('fail')); return; }
    writeBody(res, 200, {}, Buffer.from('success'));
    return;
  }

  // GET /api/pay/status：查询订单状态（需登录）。
  // 支持 orderId / payId 精确查询；两者都缺且 latest=1 时查当前账号最近一笔订单
  // （支付系统回跳时可能不带订单号，返回页用它兜底轮询）。
  if (p === '/api/pay/status') {
    const orderId = String(url.searchParams.get('orderId') || '').trim();
    const payId = String(url.searchParams.get('payId') || '').trim();
    const latest = String(url.searchParams.get('latest') || '') === '1';
    if (!orderId && !payId && !latest) { sendJson(res, 400, { ok: false, error: 'orderId, payId 或 latest=1 需提供其一' }); return; }
    const token = extractAuthToken(req, url);
    // 与下单一致：只校验登录会话，过期账号也能查看自己刚支付订单的状态。
    const account = token ? await STORES.adminStore.sessionAccountFromToken(token) : null;
    if (!account) { sendJson(res, 401, { ok: false, error: '请先登录' }); return; }
    let order = null;
    if (orderId) order = await STORES.adminStore.getPayOrderByOrderId(orderId);
    else if (payId) order = await STORES.adminStore.getPayOrderByPayId(payId);
    else order = await STORES.adminStore.getLatestPayOrder(account.id);
    if (!order) { sendJson(res, 404, { ok: false, error: '订单不存在' }); return; }
    if (order.account_id && Number(order.account_id) !== Number(account.id)) { sendJson(res, 403, { ok: false, error: '无权查看该订单' }); return; }
    sendJson(res, 200, { ok: true, data: { state: order.state, reallyPrice: order.really_price || '', cardCode: order.card_code || '', payId: order.pay_id, days: order.days === null || order.days === undefined ? null : Number(order.days) } });
    return;
  }

  // 支付完成回跳页：支付系统付完后跳转到这里，页面轮询订单状态并发卡结果。
  if (p === '/pay/return' || p === '/pay/return/') {
    serveFile(res, path.join(PUBLIC_DIR, 'pay-return.html'));
    return;
  }

  // ---- 机器可读发现文档：ACP 与服务目录（RFC 9727）----
  if (p === '/.well-known/acp.json') {
    const doc = {
      protocol: {
        name: 'acp',
        version: '2026-12-02',
        supported_versions: ['2026-12-02'],
        documentation_url: `${base}/`,
      },
      api_base_url: `${base}/api`,
      transports: ['rest'],
      capabilities: {
        services: ['catalog'],
      },
    };
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }
  if (p === '/.well-known/mcp/server-card.json') {
    const doc = {
      $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
      name: 'quying-vod',
      version: '1.0.0',
      title: '趣影 VOD',
      description: '影视目录、搜索、详情与直播清单的聚合接口。',
      serverInfo: { name: 'quying-vod', version: '1.0.0' },
      transport: { type: 'streamable-http', endpoint: `${base}/mcp` },
      remotes: [{ type: 'streamable-http', url: `${base}/mcp` }],
      capabilities: { tools: {}, resources: {}, prompts: {} },
    };
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }
  if (p === '/.well-known/agent-skills/index.json') {
    const doc = {
      $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
      skills: [
        {
          name: 'quying-vod-api',
          type: 'skill-md',
          description: '查询趣影影视聚合站的影片目录、搜索、详情与直播清单接口。',
          url: `${base}/skills/quying-vod-api/SKILL.md`,
          digest: 'sha256:5be26da71fb1ffa558d19cc82dc5b8616aacc8e6d15079776d1c6040b82e0e10',
        },
      ],
    };
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }
  if (p === '/.well-known/api-catalog') {
    const doc = {
      linkset: [
        {
          anchor: `${base}/api/vod`,
          'service-desc': [{ href: `${base}/openapi.json`, type: 'application/openapi+json' }],
          'service-doc': [{ href: `${base}/`, type: 'text/html' }],
          status: [{ href: `${base}/api/health`, type: 'application/json' }],
        },
      ],
    };
    writeBody(res, 200, {
      'Content-Type': 'application/linkset+json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }

  // OAuth 2.0 授权服务器元数据（RFC 8414）：描述本站账号密码换取 Bearer token 的端点。
  if (p === '/.well-known/oauth-authorization-server') {
    const doc = {
      issuer: base,
      authorization_endpoint: `${base}/?login=1`,
      token_endpoint: `${base}/api/auth/token`,
      jwks_uri: `${base}/.well-known/jwks.json`,
      grant_types_supported: ['password'],
      response_types_supported: ['token'],
      token_endpoint_auth_methods_supported: ['none'],
      // auth.md 的 agent 注册入口：注册无需激活码，登录后在个人中心填写管理员发放的激活码。
      agent_auth: {
        skill: `${base}/auth.md`,
        register_uri: `${base}/api/auth/register`,
        identity_endpoint: `${base}/api/auth/register`,
        identity_types_supported: ['identity_assertion', 'service_auth'],
        identity_assertion: {
          assertion_types_supported: ['verified_email'],
          credential_types_supported: ['bearer_token'],
          claim_uri: `${base}/api/auth/verify-email`,
        },
        credential_types_supported: ['bearer_token'],
        claim_uri: `${base}/api/auth/verify-email`,
        revocation_uri: `${base}/api/auth/logout`,
      },
    };
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }
  // OAuth 受保护资源元数据（RFC 9728）。
  if (p === '/.well-known/oauth-protected-resource') {
    const doc = {
      resource: base,
      resource_name: '趣影 VOD API',
      authorization_servers: [base],
      scopes_supported: ['catalog', 'live'],
      bearer_methods_supported: ['header'],
      resource_documentation: `${base}/auth.md`,
    };
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify(doc)));
    return;
  }
  // Auth.md：面向 agent 的注册与凭据说明（https://auth-md.com）。
  if (p === '/auth.md') {
    const doc = `# auth.md — 趣影 agent 注册与凭据说明

趣影是影视聚合与直播服务，把公开采集接口适配为 TVBox / MacCMS 兼容的 JSON 片库。受保护接口使用 Bearer token 鉴权。

## 注册方式

本站注册无需激活码：注册并验证邮箱后即可登录，并自动开通 7 天免费体验，可直接访问受保护接口；体验到期后需在个人中心填写管理员发放的激活码续期。

1. 注册账号：\`POST /api/auth/register\`
   \`\`\`json
   {"username":"agent-01","password":"********","email":"agent@example.com"}
   \`\`\`
2. 验证邮箱：邮件会收到 6 位验证码，调用 \`POST /api/auth/verify-email\` 提交 \`{"email":"agent@example.com","code":"123456"}\`，或直接访问邮件中的验证链接。
3. 获取令牌：\`POST /api/auth/token\`，\`Content-Type: application/x-www-form-urlencoded\`，请求体 \`grant_type=password&username=agent-01&password=********\`，响应中的 \`access_token\` 即 Bearer token。
4. 激活/续期：7 天免费体验到期后，登录并调用 \`POST /api/auth/renew\`（携带 Bearer token，请求体 \`{"code":"XXXX-XXXX-XXXX-XXXX"}\`）填写激活码续期；激活码由站点管理员发放。未激活或已过期账号只能访问账号中心的个人信息与续期接口。
5. 调用接口：请求头 \`Authorization: Bearer <access_token>\`，也支持 \`?token=\` 与 \`X-Auth-Token\`。

## 发现文档

- 授权服务器元数据：\`/.well-known/oauth-authorization-server\`
- 受保护资源元数据：\`/.well-known/oauth-protected-resource\`
- 接口目录：\`/.well-known/api-catalog\`

## 凭据生命周期

- 令牌有效期 180 天。
- 注销：\`POST /api/auth/logout\`（携带 Bearer token）。
- 账号续期：\`POST /api/auth/renew\`（需要新的激活码）。

## 速率限制

- 令牌端点：同 IP 每 10 分钟最多 10 次请求。
- 注册：同 IP 每 10 分钟最多 5 次请求。
`;
    writeBody(res, 200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(doc));
    return;
  }
  if (p === '/.well-known/jwks.json') {
    // 本站令牌是数据库中的不透明令牌，不签发 JWT，因此没有可公开的签名公钥。
    writeBody(res, 200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    }, Buffer.from(JSON.stringify({ keys: [] })));
    return;
  }
  if (p === '/.well-known/openid-configuration') {
    // 本站不是 OIDC 提供方（不签发 id_token），返回 JSON 指向 RFC 8414 元数据而不是软 404 HTML。
    writeBody(res, 404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    }, Buffer.from(JSON.stringify({
      error: 'not_found',
      error_description: '未提供 OIDC 发现文档，请使用 RFC 8414 元数据',
      oauth_authorization_server: `${base}/.well-known/oauth-authorization-server`,
    })));
    return;
  }

  // ---- 卡密强制授权：受保护路径（列表/详情/搜索/TVBox/播放）需携带有效卡密 ----
  if (!(await enforceAuth(req, res, p, url))) return;

  // ---- 直播：多源 M3U 采集、同名合并与分页查询，播放地址由客户端直连 ----
  if (p === '/api/live/refresh') {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
    if (!STORES.adminStore) { sendJson(res, 503, { ok: false, error: '后台未启用：数据库不可用' }); return; }
    if (!await adminToken(req)) { sendJson(res, 401, { ok: false, error: '请先登录' }); return; }
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' }); return; }
    try {
      const snapshot = await liveCollector.getSnapshot({ force: true });
      sendJson(res, 200, { ok: true, updatedAt: snapshot.updatedAt, total: snapshot.channels.length, groups: snapshot.groups, sources: snapshot.sources });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
    return;
  }

  // 定时预热：返回极小的结果，避免整份清单序列化；快照过期时才真正重建并落库。
  if (p === '/api/live/warm') {
    try {
      const snapshot = await liveCollector.getSnapshot();
      sendJson(res, 200, { ok: true, total: snapshot.channels.length, updatedAt: snapshot.updatedAt });
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
    }
    return;
  }

  // 精选清单优先走静态文件：不依赖采集快照，冷启动也能秒开。
  if (p === '/live-mini.m3u') {
    const rawMiniText = await readStaticMiniPlaylist();
    // 按实测健康数据重排：央视 → 卫视 → 地方 → 港澳台，正常台在前、异常台在后。
    const miniText = rawMiniText
      ? sortLiveM3UText(rawMiniText, await loadLiveHealth().catch(() => null))
      : '';
    if (miniText && miniText.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
      // 精选清单会随实测刷新，边缘只缓存 1 分钟，避免换源后仍下发旧的错台线路。
      const edgeAge = 60;
      writeBody(res, 200, {
        'Content-Type': 'application/x-mpegURL; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': `public, max-age=60, s-maxage=${edgeAge}, stale-while-revalidate=300`,
        'Cloudflare-CDN-Cache-Control': `max-age=${edgeAge}, stale-while-revalidate=300`,
      }, Buffer.from(miniText));
      return;
    }
  }

  if (p === '/api/live/groups' || p === '/api/live/channels' || p === '/live.m3u' || p === '/live-mini.m3u') {
    let snapshot;
    try {
      snapshot = await liveSnapshotOrNull();
    } catch (error) {
      sendJson(res, 502, { ok: false, error: String((error && error.message) || error) });
      return;
    }    // 冷启动首次采集未完成：立刻回占位（no-store，避免 CDN 缓存空结果），采集在后台继续，客户端稍后重试。
    if (!snapshot) {
      if (p === '/api/live/groups') {
        res.setHeader('Retry-After', '10');
        sendJson(res, 200, { ok: true, collecting: true, total: 0, updatedAt: null, stale: true, groups: [], sources: [] });
        return;
      }
      if (p === '/api/live/channels') {
        const size = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get('size'), 10) || 60));
        res.setHeader('Retry-After', '10');
        sendJson(res, 200, { ok: true, collecting: true, list: [], total: 0, page: 1, pagecount: 1, size, updatedAt: null, stale: true });
        return;
      }
      writeBody(res, 200, {
        'Content-Type': 'application/x-mpegURL; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        'Retry-After': '10',
      }, Buffer.from('#EXTM3U\n'));
      return;
    }
    if (p === '/api/live/groups') {
      // 分组数字按当前快照实时统计：老快照也能立刻套用新的子分类与特色频道口径。
      const counts = liveGroupCounts(snapshot.channels);
      sendJson(res, 200, {
        ok: true,
        total: snapshot.channels.length,
        updatedAt: snapshot.updatedAt,
        stale: snapshot.stale,
        groups: counts.groups,
        subGroups: counts.subGroups,
        features: liveFeatureCounts(snapshot.channels),
        sources: snapshot.sources,
      });
      return;
    }
    if (p === '/api/live/channels') {
      const group = String(url.searchParams.get('group') || '').trim();
      if (group && !LIVE_ALL_GROUP_NAMES.includes(group)) { sendJson(res, 400, { ok: false, error: 'unknown live group' }); return; }
      const feature = String(url.searchParams.get('feature') || '').trim();
      if (feature && !LIVE_FEATURE_GROUPS.some((item) => item.id === feature)) { sendJson(res, 400, { ok: false, error: 'unknown live feature' }); return; }
      const result = queryLiveChannels(snapshot.channels, {
        group,
        feature,
        wd: String(url.searchParams.get('wd') || '').trim().slice(0, 60),
        page: url.searchParams.get('pg'),
        size: url.searchParams.get('size'),
      });
      sendJson(res, 200, { ok: true, ...result, updatedAt: snapshot.updatedAt, stale: snapshot.stale });
      return;
    }
    const body = Buffer.from(p === '/live-mini.m3u' ? buildLiveMiniM3U(snapshot.channels) : buildLiveM3U(snapshot.channels));
    const edgeAge = REQUIRE_CARD ? 60 : 3600;
    writeBody(res, 200, {
      'Content-Type': 'application/x-mpegURL; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': `public, max-age=60, s-maxage=${edgeAge}, stale-while-revalidate=300`,
      'Cloudflare-CDN-Cache-Control': `max-age=${edgeAge}, stale-while-revalidate=300`,
    }, body);
    return;
  }

  // 后台页面
  if (p === '/admin' || p === '/admin/') {
    serveFile(res, path.join(PUBLIC_DIR, 'admin.html'));
    return;
  }

  // Poster proxy: only known poster CDN hosts are fetched server-side.
  if (p === '/img') {
    // ?t= AES token（新格式，隐藏上游图床地址）；?url= 明文（旧格式兼容）
    let raw = url.searchParams.get('url') || '';
    if (!raw) {
      const secret = await liveSegSecret();
      raw = vodFromToken(secret, url.searchParams.get('t') || '');
    }
    if (!raw) { sendJson(res, 400, { ok: false, error: 'bad url' }); return; }
    let parsed;
    try { parsed = new URL(raw); } catch { sendJson(res, 400, { ok: false, error: 'bad url' }); return; }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !imageHostAllowed(parsed.hostname)) {
      sendJson(res, 403, { ok: false, error: 'host not allowed' });
      return;
    }
    // 海报缓存层（Workers）：优先 R2（对象存储，容量/写入额度更宽松），
    // 未绑定 R2 时退回 KV。同一张图 token 稳定 → 缓存键稳定；30 天后自然回源刷新。
    const cfEnv = isWorkers ? (globalThis.__CF_ENV__ || {}) : {};
    const r2 = cfEnv.POSTER_R2 || null;
    const kv = cfEnv.POSTER_CACHE || null;
    const cacheKey = (r2 || kv) ? `p/${crypto.createHash('sha256').update(parsed.toString()).digest('hex')}` : '';
    if (r2) {
      try {
        const obj = await r2.get(cacheKey);
        if (obj) {
          const cached = Buffer.from(await obj.arrayBuffer());
          writeBody(res, 200, {
            'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/jpeg',
            'Cache-Control': 'public, max-age=2592000, immutable',
          }, cached);
          return;
        }
      } catch (error) {
        console.warn('[poster-cache] r2 read failed:', String((error && error.message) || error));
      }
    } else if (kv) {
      try {
        const hit = await kv.getWithMetadata(cacheKey, 'arrayBuffer');
        if (hit && hit.value) {
          const cached = Buffer.from(hit.value);
          writeBody(res, 200, {
            'Content-Type': (hit.metadata && hit.metadata.ct) || 'image/jpeg',
            'Cache-Control': 'public, max-age=2592000, immutable',
          }, cached);
          return;
        }
      } catch (error) {
        console.warn('[poster-cache] read failed:', String((error && error.message) || error));
      }
    }
    const r = await fetchImage(parsed.toString());
    const ct = (r.headers && r.headers['content-type']) || '';
    if (r.error || r.status < 200 || r.status >= 300 || !ct.startsWith('image/')) {
      // 回源超时/网络错误：图床允许跨域且自带 24h 缓存，改让浏览器直接取图床，
      // 浏览器端没有本服务的上游 deadline，能把慢图等出来。
      if (r.error || r.status === 0) {
        res.writeHead(302, { Location: parsed.toString(), 'Cache-Control': 'public, max-age=60' });
        res.end();
        return;
      }
      sendJson(res, 404, { ok: false, error: 'image unavailable' });
      return;
    }
    if ((r2 || kv) && r.body && r.body.length) {
      try {
        const ab = r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength);
        if (r2) {
          await r2.put(cacheKey, ab, {
            httpMetadata: { contentType: ct, cacheControl: 'public, max-age=2592000' },
          });
        } else {
          await kv.put(cacheKey, ab, { expirationTtl: 2592000, metadata: { ct } });
        }
      } catch (error) {
        console.warn('[poster-cache] write failed:', String((error && error.message) || error));
      }
    }
    writeBody(res, 200, {
      'Content-Type': ct,
      'Cache-Control': 'public, max-age=2592000, immutable',
    }, r.body);
    return;
  }

  // Live-stream proxy: serve HTTP live m3u8 under our origin so HTTPS pages can play it.
  if (p === '/live-proxy.m3u8' || p === '/live-seg') {
    if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
    const raw = url.searchParams.get('url') || '';
    if (!liveUrlAllowed(raw)) { sendJson(res, 403, { ok: false, error: 'forbidden host' }); return; }
    if (p === '/live-proxy.m3u8') {
      const target = new URL(raw);
      // 只代理快照里真实存在的频道主机（快照未就绪时放行，避免冷启动打断播放）
      const knownHosts = liveProxyHostSet();
      if (knownHosts && knownHosts.size && !knownHosts.has(target.hostname.toLowerCase())) {
        sendJson(res, 403, { ok: false, error: 'host not in live catalog' });
        return;
      }
      const sendPlaylist = async (text, cacheState) => {
        const sec = await liveSegSecret();
        const body = rewriteM3u8Segments(text, base, target.toString(), (seg) => liveSegSig(sec, seg));
        writeBody(res, 200, {
          'Content-Type': 'application/x-mpegURL; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=30',
          'X-Live-Cache': cacheState,
        }, Buffer.from(body));
      };
      // 直播清单短缓存 + 并发合并：前端健康探测会集中请求同一条线路，
      // 4s 内的重复请求直接命中；上游失败时回退最近一份成功清单（stale），
      // 避免一次抖动就让整条线路显示不可播。缓存的是上游原文，改写（签名）逐次进行，
      // 这样签名密钥轮换不会让缓存里的旧签名失效。
      // Workers 上进程内 Map 按 isolate 隔离，命中率低；额外用 Cloudflare Cache API
      // （colo 级、跨 isolate 共享）存一份原文，TTL 与内存缓存一致。
      const edgeMaxAge = Math.max(1, Math.ceil(LIVE_PL_CACHE_TTL_MS / 1000));
      const edgeCacheKey = (typeof caches !== 'undefined' && caches && caches.default)
        ? new URL(`${p}?url=${encodeURIComponent(raw)}`, base)
        : null;
      const edgeCachePut = async (text) => {
        if (!edgeCacheKey) return;
        try {
          await caches.default.put(edgeCacheKey, new Response(Buffer.from(text), {
            headers: {
              'Content-Type': 'application/x-mpegURL; charset=utf-8',
              'Cache-Control': `public, max-age=${edgeMaxAge}`,
            },
          }));
        } catch { /* 边缘缓存写入失败不影响主流程 */ }
      };
      if (edgeCacheKey) {
        try {
          const edgeHit = await caches.default.match(edgeCacheKey);
          if (edgeHit) {
            await sendPlaylist(await edgeHit.text(), 'edge');
            return;
          }
        } catch { /* 边缘缓存读取失败走内存/上游 */ }
      }
      const entry = livePlCache.get(raw);
      if (entry && entry.expires > Date.now()) {
        await sendPlaylist(entry.text, 'hit');
        return;
      }
      let pending = liveMediaInflight.get(`pl:${raw}`);
      if (!pending) {
        pending = (async () => {
          try {
            const r = await httpGetText(target.toString(), {
              headers: {
                'User-Agent': UA,
                Accept: 'application/x-mpegURL,text/plain,*/*',
                'Accept-Language': 'zh-CN,zh;q=0.9',
                Referer: `${target.origin}/`,
              },
              timeout: LIVE_FETCH_TIMEOUT_MS,
              deadline: Date.now() + LIVE_FETCH_TIMEOUT_MS,
              followRedirects: true,
              // 直播清单经常 302 跳签名 CDN 地址；不跟随的话这类线路一律误判不可播。
              // 但跳转目标同样要过 liveUrlAllowed：否则白名单源 302 到内网地址就能绕过入口校验打内网。
              redirectAllowed: (next) => liveUrlAllowed(next.toString()),
            });
            if (r.error || r.status < 200 || r.status >= 300) return { error: r.error || `HTTP ${r.status}` };
            const text = (r.body || Buffer.alloc(0)).toString('utf8');
            if (!looksLikeM3u8(text)) return { error: 'not an m3u8' };
            return { text };
          } catch (error) {
            return { error: String((error && error.message) || error) };
          }
        })();
        liveMediaInflight.set(`pl:${raw}`, pending);
        const cleanup = () => liveMediaInflight.delete(`pl:${raw}`);
        pending.then(cleanup, cleanup);
      }
      const result = await pending;
      if (!result.error && result.text) {
        const now = Date.now();
        livePlCache.set(raw, { text: result.text, expires: now + LIVE_PL_CACHE_TTL_MS, staleUntil: now + LIVE_PL_CACHE_TTL_MS + LIVE_PL_STALE_TTL_MS });
        await edgeCachePut(result.text);
        await sendPlaylist(result.text, 'miss');
        return;
      }
      if (entry && entry.staleUntil > Date.now()) {
        await sendPlaylist(entry.text, 'stale');
        return;
      }
      livePlCache.delete(raw);
      sendJson(res, 502, { ok: false, error: 'manifest unavailable' });
      return;
    }
    // /live-seg：只接受服务端改写过、带有效签名的分片地址
    const secret = await liveSegSecret();
    const sig = url.searchParams.get('sig') || '';
    if (!sig || !safeEqual(sig, liveSegSig(secret, raw))) {
      sendJson(res, 403, { ok: false, error: 'invalid signature' });
      return;
    }
    // 分片内存缓存：切台再切回、hls.js 重试、多播放器并发都命中；
    // 分片一旦发布就不再变化，60s TTL 足够覆盖重连与切台，总量/单片设上限防内存膨胀。
    const segHit = liveSegCache.get(raw);
    if (segHit) {
      if (segHit.expires > Date.now()) {
        writeBody(res, 200, {
          'Content-Type': segHit.contentType || 'video/mp2t',
          'Cache-Control': 'public, max-age=60',
          'Access-Control-Allow-Origin': '*',
          'X-Live-Cache': 'hit',
        }, segHit.body);
        return;
      }
      liveSegCache.delete(raw);
      liveSegCacheBytes -= segHit.body.length;
    }
    let segPending = liveMediaInflight.get(`seg:${raw}`);
    if (!segPending) {
      segPending = (async () => {
        try {
          const r = await httpGetText(raw, {
            headers: { 'User-Agent': UA, Accept: '*/*', Referer: `${new URL(raw).origin}/` },
            timeout: 15000,
          });
          if (r.error || r.status < 200 || r.status >= 300) return null;
          const body = r.body || Buffer.alloc(0);
          if (!body.length) return null;
          const text = body.toString('utf8');
          // 二级子清单（master 变体）：分片常为相对路径，需按上游清单地址解析后改写为本站签名代理；
          // 否则浏览器会按本站 /live-seg 路径解析相对分片，落到不存在的本站地址而 404。
          if (looksLikeM3u8(text)) {
            const rewritten = rewriteM3u8Segments(text, base, raw, (seg) => liveSegSig(secret, seg));
            return { body: Buffer.from(rewritten, 'utf8'), contentType: 'application/x-mpegURL; charset=utf-8', playlist: true };
          }
          const contentType = String((r.headers && r.headers['content-type']) || 'video/mp2t');
          liveSegCachePut(raw, body, Date.now() + LIVE_SEG_CACHE_TTL_MS, contentType);
          return { body, contentType, playlist: false };
        } catch {
          return null;
        }
      })();
      liveMediaInflight.set(`seg:${raw}`, segPending);
      const cleanupSeg = () => liveMediaInflight.delete(`seg:${raw}`);
      segPending.then(cleanupSeg, cleanupSeg);
    }
    const segResult = await segPending;
    if (segResult && segResult.body && segResult.body.length) {
      writeBody(res, 200, {
        'Content-Type': segResult.contentType || 'video/mp2t',
        'Cache-Control': segResult.playlist ? 'public, max-age=2' : 'public, max-age=60',
        'Access-Control-Allow-Origin': '*',
        'X-Live-Cache': 'miss',
      }, segResult.body);
      return;
    }
    // 缓存与直取都失败时保留原有管道行为（含 302 直连兜底）。
    await pipeUpstream(raw, res, { timeout: 15000 });
    return;
  }

  if (p === '/api/vod/tvbox') {
    // 账号 token 注入配置；带 token 的响应 no-store，避免 CDN 把 A 用户的 token 缓存给 B。
    const token = extractAuthToken(req, url);
    if (token) {
      sendJson(res, 200, tvboxConfig(base, token));
      return;
    }
    sendJsonCacheable(res, 200, tvboxConfig(base, ''), { sMaxAge: 3600, maxAge: 60 });
    return;
  }

  // ---- 网页点播代理：/watch.m3u8 返回本站改写的清单，播放器不再接触上游域名 ----
  if (p === '/watch.m3u8') {
    if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
    const id = String(url.searchParams.get('id') || '').trim();
    const seq = String(url.searchParams.get('p') || '0').trim();
    if (!PLAY_ID_RE.test(id) || !/^\d{1,5}$/.test(seq)) { sendJson(res, 400, { ok: false, error: 'id/p required' }); return; }
    let resolved;
    try {
      resolved = await resolvePlayback(id, Number(seq), url.searchParams.get('r') === '1');
    } catch (error) {
      sendJson(res, error.status || 502, { ok: false, error: String((error && error.message) || error) });
      return;
    }
    const secret = await liveSegSecret();
    try {
      const text = await fetchVodPlaylistPreferDirect(
        [resolved.media.toString(), ...(resolved.alternates || [])],
        base,
        secret,
        resolved.lazyAlternates ? () => deferredAlternateTargets(id, Number(seq)) : undefined,
      );
      await sendVodPlaylist(res, req, text);
    } catch (error) {
      sendJson(res, (error && error.status) || 502, { ok: false, error: String((error && error.message) || error) });
    }
    return;
  }

  // 点播代理的三个落地端点：只认服务端签发过的签名链接（不必再进卡密校验）
  if (p === '/vod-pl' || p === '/vod-seg' || p === '/vod-key') {
    if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return; }
    const secret = await liveSegSecret();
    const target = vodTargetFromRequest(secret, url);
    if (!target || !vodUrlAllowed(target)) { sendJson(res, 403, { ok: false, error: 'forbidden' }); return; }
    if (p === '/vod-pl') {
      try {
        const text = await fetchVodPlaylist(target, base, secret);
        await sendVodPlaylist(res, req, text);
      } catch (error) {
        sendJson(res, (error && error.status) || 502, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }
    // 分片直接 302 到上游媒体 CDN：浏览器/播放器用自己的网络就近下载，
    // 不再经 Worker 中转（中转单分片实测 20–40 秒，超过 hls.js 分片超时导致「片源暂时不可用」）。
    // 广告分片已在清单改写阶段（m3u8AdRule/filterM3u8）过滤掉；分片令牌由本站签发，无法被伪造为任意地址。
    if (p === '/vod-seg' && vodSegDirectAllowed(target)) {
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    const r = await httpGetText(target, {
      headers: vodUpstreamHeaders(target),
      timeout: 45000,
      deadline: Date.now() + 45000,
      followRedirects: true,
      redirectAllowed: (next) => vodUrlAllowed(next.toString()),
    });
    if (r.error || r.status < 200 || r.status >= 300) {
      // 部分媒体 CDN 会对同一出口 IP 的高频取流直接 403/429（如 super.ffzy-online*.com）。
      // 此时回退直连：把客户端 302 到上游分片，让它用自己的网络去取，避免整条线路不可播。
      if (!r.error && (r.status === 403 || r.status === 429)) {
        res.writeHead(302, { Location: target, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end();
        return;
      }
      res.writeHead(r.status >= 400 ? r.status : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'upstream error' }));
      return;
    }
    const headers = {
      'Content-Type': (r.headers && r.headers['content-type']) || (p === '/vod-key' ? 'application/octet-stream' : 'video/mp2t'),
      'Cache-Control': p === '/vod-key' ? 'public, max-age=3600' : 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    };
    if (r.body && r.body.length) headers['Content-Length'] = r.body.length;
    res.writeHead(200, headers);
    res.end(r.body);
    return;
  }

  // ---- Playback: resolve 4K in real time, then fall back to an exact bfzy match ----
  if (p === '/play.m3u8' || p === '/resolve') {
    const id = String(url.searchParams.get('id') || '').trim();
    const seq = String(url.searchParams.get('p') || '0').trim();
    // r=1 表示客户端播放失败后的强制重解析：跳过 5 分钟地址缓存，重新向采集源取一次。
    const refresh = url.searchParams.get('r') === '1';
    if (!PLAY_ID_RE.test(id) || !/^\d{1,5}$/.test(seq)) {
      sendJson(res, 400, { ok: false, error: 'id/p required' });
      return;
    }
    const fail = (status, error) => {
      const browserNavigation = p === '/play.m3u8' && /text\/html/i.test(String(req.headers.accept || ''));
      if (status >= 500 && browserNavigation) {
        res.writeHead(302, { Location: '/?error=playback', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      sendJson(res, status, { ok: false, error: String((error && error.message) || error) });
    };
    let resolved;
    try {
      resolved = await resolvePlayback(id, Number(seq), refresh);
      if (resolved.media.protocol !== 'https:' && resolved.media.protocol !== 'http:') throw new Error('bad media protocol');
    } catch (error) {
      fail(error.status || 502, error);
      return;
    }
    const { media, name } = resolved;
    if (p === '/resolve') {
      // 不再返回上游直链：改给本站代理播放地址（同样可直接播放），卡密/设备标识透传
      const play = new URL(`${base}/play.m3u8`);
      play.searchParams.set('id', id);
      play.searchParams.set('p', seq);
      if (REQUIRE_CARD) {
        const token = extractAuthToken(req, url);
        if (token) play.searchParams.set('token', token);
      }
      sendJsonCacheable(res, 200, { code: 1, msg: 'ok', url: play.toString(), name }, { sMaxAge: 300, maxAge: 30 });
      return;
    }
    // play.m3u8 默认输出本站签名代理清单（与 /watch.m3u8 一致）：播放器只接触本站
    // 域名，不再 302 暴露上游直链。清单内含广告分片过滤；分片代理 /vod-seg 遇
    // 403/429 限流时仍自动 302 直连兜底，可播性优先。
    const secret = await liveSegSecret();
    try {
      const text = await fetchVodPlaylistPreferDirect(
        [media.toString(), ...(resolved.alternates || [])],
        base,
        secret,
        resolved.lazyAlternates ? () => deferredAlternateTargets(id, Number(seq)) : undefined,
      );
      await sendVodPlaylist(res, req, text);
    } catch (error) {
      fail(error.status || 502, error);
    }
    return;
  }

  // ---- Frontend JSON API ----
  if (p === '/api/vod/kan') {
    const section = String(url.searchParams.get('section') || '');
    const cfg = KAN_SECTIONS[section];
    if (!cfg) { sendJson(res, 400, { ok: false, error: 'unknown kan section' }); return; }
    try {
      const limit = Math.max(1, Math.min(30, Number(url.searchParams.get('limit')) || 12));
      const data = await fetchKanRecommendations(section, limit);
      const payload = await publicListPayload(data, publicBase(req), false, { manual: false, t: cfg.ourType || undefined });
      payload.source = 'recommend';
      payload.section = section;
      sendJsonCacheable(res, 200, payload, { sMaxAge: 1800 });
      return;
    } catch {
      try {
        const fallback = await fetchListLive({ pg: 1, t: cfg.ourType || '', year: '', withPlay: false });
        const payload = await publicListPayload(
          { ...fallback, list: (fallback.list || []).slice(0, 12) },
          publicBase(req),
          false,
          { manual: false, t: cfg.ourType || undefined },
        );
        payload.source = 'fallback';
        payload.section = section;
        sendJsonCacheable(res, 200, payload, { sMaxAge: 1800 });
        return;
      } catch (error) {
        sendJson(res, 502, { ok: false, error: (error && error.message) || 'recommendation unavailable' });
        return;
      }
    }
  }

  if (p === '/api/vod/channels') {
    sendJsonCacheable(res, 200, {
      code: 1,
      list: CHANNELS.map(({ id, name, icon, desc, kind, group }) => ({ id, name, icon, desc, kind, group })),
    }, { sMaxAge: 1800 });
    return;
  }

  if (p === '/api/vod/channel') {
    const ch = CHANNEL_BY_ID.get(String(url.searchParams.get('id') || ''));
    if (!ch) { sendJson(res, 400, { ok: false, error: 'unknown channel id' }); return; }
    try {
      if (ch.kind === 'guess') {
        let body = {};
        if (req.method === 'POST') { try { body = await readJsonBody(req); } catch { body = {}; } }
        const idRe = /^(?:\d{1,10}|cz-\d{1,8})$/;
        const seeds = (Array.isArray(body.seeds) ? body.seeds : []).filter((s) => typeof s === 'string' && idRe.test(s)).slice(0, 5);
        const exclude = (Array.isArray(body.exclude) ? body.exclude : []).filter((s) => typeof s === 'string' && idRe.test(s)).slice(0, 20);
        const personalized = seeds.length ? await fetchGuessPool(seeds, exclude) : null;
        const pool = personalized || await fetchChannelPool(CHANNEL_BY_ID.get('praise'));
        const payload = await publicListPayload(sliceChannelPool(pool, url.searchParams.get('pg')), base, false, { manual: false });
        payload.channel = { id: ch.id, name: ch.name, icon: ch.icon, desc: ch.desc, personalized: Boolean(personalized) };
        // 浏览历史属于个人隐私：不写共享缓存，响应禁止缓存。
        res.setHeader('Cache-Control', 'no-store');
        sendJson(res, 200, payload);
        return;
      }
      const pool = await fetchChannelPool(ch);
      const payload = await publicListPayload(sliceChannelPool(pool, url.searchParams.get('pg')), base, false, { manual: false });
      payload.channel = { id: ch.id, name: ch.name, icon: ch.icon, desc: ch.desc };
      sendJsonCacheable(res, 200, payload, { sMaxAge: 120 });
      return;
    } catch (e) {
      sendJson(res, 502, { code: 0, msg: String(e.message || e), list: [] });
      return;
    }
  }

  if (p === '/api/vod/list' || p === '/api/vod/search' || p === '/api/vod/detail') {
    try {
      if (p === '/api/vod/list') {
        const data = await fetchList({
          pg: url.searchParams.get('pg'),
          t: url.searchParams.get('t'),
          year: parseYear(url.searchParams.get('year')),
        });
        sendJsonCacheable(res, 200, await publicListPayload(data, base, false, {
          t: url.searchParams.get('t'),
          year: parseYear(url.searchParams.get('year')),
        }), { sMaxAge: 300 });
        return;
      }
      if (p === '/api/vod/search') {
        const wd = (url.searchParams.get('wd') || '').trim();
        if (!wd) { sendJson(res, 400, { ok: false, error: 'wd is required' }); return; }
        const data = await fetchSearch(wd.slice(0, 60), url.searchParams.get('pg'));
        sendJsonCacheable(res, 200, await publicListPayload(data, base, false, { wd }), { sMaxAge: 300 });
        return;
      }
      const ids = (url.searchParams.get('ids') || '').trim();
      if (!ID_LIST_RE.test(ids)) {
        sendJson(res, 400, { ok: false, error: 'ids is required' });
        return;
      }
      const rows = await fetchDetail(ids);
      sendJson(res, 200, withAuthOnPlay(await publicDetailPayload(rows, base, true), extractAuthToken(req, url)));
      return;
    } catch (e) {
      console.warn(`[quying] detail 502 ids=${(url.searchParams.get('ids') || '').slice(0, 120)}: ${String((e && e.message) || e)}`);
      sendJson(res, 502, { code: 0, msg: SOURCE_DOWN_MESSAGE, list: [] });
      return;
    }
  }

  // ---- TVBox / MacCMS compatible endpoint ----
  if (p === '/api.php/provide/vod' || p === '/vod') {
    const ac = (url.searchParams.get('ac') || 'list').trim();
    const ids = (url.searchParams.get('ids') || '').trim();
    const wd = (url.searchParams.get('wd') || '').trim();
    try {
      if (ac === 'detail' && ID_LIST_RE.test(ids)) {
        const rows = await fetchDetail(ids);
        sendJson(res, 200, withAuthOnPlay(await publicDetailPayload(rows, base, true), extractAuthToken(req, url)));
        return;
      }
      if (ac === 'detail' && wd) {
        const data = await fetchSearch(wd.slice(0, 60), url.searchParams.get('pg'), true);
        sendJson(res, 200, withAuthOnPlay(await publicListPayload(data, base, true, { wd }), extractAuthToken(req, url)));
        return;
      }
      if (ac === 'detail') {
        const data = await fetchList({
          pg: url.searchParams.get('pg'),
          t: url.searchParams.get('t'),
          year: parseYear(url.searchParams.get('year')),
          withPlay: true,
        });
        sendJson(res, 200, withAuthOnPlay(await publicListPayload(data, base, true, {
          t: url.searchParams.get('t'),
          year: parseYear(url.searchParams.get('year')),
        }), extractAuthToken(req, url)));
        return;
      }
      const data = await fetchList({
        pg: url.searchParams.get('pg'),
        t: url.searchParams.get('t'),
        year: parseYear(url.searchParams.get('year')),
      });
      sendJsonCacheable(res, 200, await publicListPayload(data, base, false, {
        t: url.searchParams.get('t'),
        year: parseYear(url.searchParams.get('year')),
      }), { sMaxAge: 300 });
      return;
    } catch (e) {
      sendJson(res, 502, { code: 0, msg: SOURCE_DOWN_MESSAGE, list: [], class: CLASSES });
      return;
    }
  }

  // 未匹配的 API 路径必须返回 JSON 404，不能落到前端页面
  if (p.startsWith('/api')) {
    sendJson(res, 404, { ok: false, error: 'not found' });
    return;
  }

  // Static frontend
  if (isWorkers) {
    // Workers 下静态资源由 worker.mjs 的 Assets 绑定返回，正常不会走到这里。
    sendJson(res, 404, { ok: false, error: 'not found' });
    return;
  }
  let rel = decodeURIComponent(p);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  import('node:fs').then(({ default: fs }) => {
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) {
        if (!path.extname(rel)) {
          serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
          return;
        }
        sendJson(res, 404, { ok: false, error: 'not found' });
        return;
      }
      serveFile(res, filePath, /[?&]v=/.test(req.url || ''));
    });
  }).catch(() => sendJson(res, 404, { ok: false, error: 'not found' }));
}

// 请求入口：
// - Node：长驻进程直接调用，进程内存储已初始化一次；
// - Workers：每个请求建立一次存储连接，并通过 AsyncLocalStorage 做请求隔离。
export async function requestHandler(req, res) {
  if (!isWorkers) return handleRequest(req, res);
  let stores = null;
  // 每个请求新建连接；Neon auto-suspend 冷启动或瞬态网络抖动时首连可能失败，
  // 重试一次可显著降低「后台未启用：数据库不可用」的偶发概率。
  for (let attempt = 0; attempt < 2 && !stores; attempt += 1) {
    try {
      const { initStores } = await import('./db-layer.mjs');
      stores = await initStores({ initialPassword: ENV.ADMIN_PASSWORD, moduleDir: __dirname, env: ENV });
      if (stores) storeInitError = '';
    } catch (error) {
      // Workers 下的失败原因同样写进 storeInitError，/api/health 才能看到真实报错。
      storeInitError = String((error && error.message) || error);
      console.warn(`[quying] data store init attempt ${attempt + 1} failed: ${storeInitError}`);
    }
  }
  try {
    return await requestStores.run(
      { catalogStore: stores?.catalogStore || null, adminStore: stores?.adminStore || null, backend: stores?.backend || '', syncStatus: typeof stores?.syncStatus === 'function' ? stores.syncStatus : null },
      () => handleRequest(req, res),
    );
  } finally {
    if (stores?.close) { try { await stores.close(); } catch {} }
  }
}

// 直播快照预热：Node 启动时调用；Workers 由 worker.mjs 放进 ctx.waitUntil。
export function warmLiveSnapshot() {
  return liveCollector.getSnapshot();
}

// Node 长驻进程入口（Vercel / Workers 由平台调用 requestHandler，不监听端口）。
if (!isWorkers && !ENV.VERCEL) {
  const { default: http } = await import('node:http');
  const server = http.createServer(requestHandler);

  server.on('error', (e) => {
    console.error('[quying] server error:', (e && e.message) || e);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`[quying] listening on http://${HOST}:${PORT}`);
  });
  // 启动即预热直播快照：把十几秒的采集挪到后台，首个用户请求直接命中缓存而不是等采集。
  if (LIVE_WARMUP) {
    warmLiveSnapshot()
      .then((snapshot) => console.log(`[quying] live snapshot warmed: ${snapshot.channels.length} channels`))
      .catch((error) => console.warn('[quying] live warmup failed:', (error && error.message) || error));
  }

  // 平台侧（Node 长驻）定时任务：与 Cloudflare Cron 同节奏——每 10 分钟推进 2 页目录采集、每小时预热直播快照。
  // Workers 由 worker.mjs 的 scheduled 触发，走不到这里，不会重复；SCHEDULED_COLLECT=0 可整体关闭。
  if (String(ENV.SCHEDULED_COLLECT || '1') !== '0') {
    const intervalMs = Math.max(Number(ENV.SCHEDULED_COLLECT_INTERVAL_MS) || 10 * 60 * 1000, 60 * 1000);
    const pages = Math.min(Math.max(Number(ENV.SCHEDULED_COLLECT_PAGES) || 2, 1), COLLECT_MAX_PAGES);
    let collecting = false;
    const collectTick = async () => {
      if (collecting) return;
      collecting = true;
      try {
        const result = await collectBatch({ pages });
        console.log(`[cron] collect +${result.processed} page(s), cursor ${result.cursor.ci}/${result.cursor.page}${result.cycleDone ? ' (cycle done)' : ''}`);
      } catch (error) {
        console.warn('[cron] collect failed:', (error && error.message) || error);
      } finally {
        collecting = false;
      }
    };
    setTimeout(collectTick, 60 * 1000).unref?.();
    setInterval(collectTick, intervalMs).unref?.();
    setInterval(() => {
      warmLiveSnapshot().catch((error) => console.warn('[cron] live warm failed:', (error && error.message) || error));
    }, 60 * 60 * 1000).unref?.();
    console.log(`[cron] scheduled tasks on: collect ${pages} page(s) every ${Math.round(intervalMs / 60000)}min, live snapshot hourly`);
  }
}

export default requestHandler;

if (!isWorkers) {
  process.on('uncaughtException', (e) => {
    console.error('[quying] uncaughtException:', (e && e.message) || e);
  });
  process.on('unhandledRejection', (e) => {
    console.error('[quying] unhandledRejection:', (e && e.message) || e);
  });
}


