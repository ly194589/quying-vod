// Cloudflare Workers 入口：把 fetch Request 适配成 Node 风格的 req/res，
// 复用 server.mjs 的全部路由；静态文件交给 Static Assets 绑定。
import { Buffer } from 'node:buffer';

// 由 server.mjs 动态处理的路径（其余视为静态资源）。
// 注意：这里必须与 server.mjs 的路由保持一致，漏掉任意一条都会被 Static Assets
// 当成静态文件处理（表现为 307 跳转或 index.html），播放链路会直接断。
const DYNAMIC_EXACT = new Set([
  '/play.m3u8', '/watch.m3u8', '/resolve', '/img',
  '/live.m3u', '/live-mini.m3u', '/live-proxy.m3u8', '/live-seg',
  '/vod', '/vod-pl', '/vod-seg', '/vod-key',
  '/api.php/provide/vod',
  '/pay/notify',
  '/.well-known/acp.json', '/.well-known/api-catalog',
  '/.well-known/mcp/server-card.json', '/.well-known/agent-skills/index.json',
  '/.well-known/oauth-authorization-server', '/.well-known/jwks.json',
  '/.well-known/openid-configuration', '/.well-known/oauth-protected-resource',
  '/auth.md',
]);

// 面向 AI agent 的 Markdown 版本：Accept: text/markdown 时返回纯文本，
// 普通浏览器请求不带该头，继续走静态 HTML。
const HOME_MARKDOWN = `# 趣影

趣影是影视聚合与直播服务，把公开采集接口适配为 TVBox / MacCMS 兼容的 JSON 片库与 M3U 直播清单。本站不存储影片文件，播放时返回上游直链。

## 主要入口
- 首页：https://quying.aiclaw007.cn/
- 健康检查：https://quying.aiclaw007.cn/api/health
- 影片列表：https://quying.aiclaw007.cn/api/vod/list?pg=1
- 搜索：https://quying.aiclaw007.cn/api/vod/search?wd=关键词
- 影片详情：https://quying.aiclaw007.cn/api/vod/detail?ids=cz-123
- 直播清单：https://quying.aiclaw007.cn/live.m3u

## 说明
- 片库、详情与播放解析需要账号令牌（?token=、X-Auth-Token 或 Authorization: Bearer）。
- 站点地图：https://quying.aiclaw007.cn/sitemap.xml
- 接口目录：https://quying.aiclaw007.cn/.well-known/api-catalog
`;


function isDynamic(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/') || DYNAMIC_EXACT.has(pathname);
}

// RFC 8288 / RFC 9727：首页 Link 头指向机器可读资源，便于 agent 发现。
const HOME_LINK = [
  '</.well-known/api-catalog>; rel="api-catalog"',
  '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
  '</>; rel="service-doc"',
  '</.well-known/acp.json>; rel="describedby"',
].join(', ');

let appPromise = null;
function getApp() {
  if (!appPromise) appPromise = import('./server.mjs');
  return appPromise;
}

// 请求体一次性读完；readJsonBody 依赖 data/end 事件。
// 注意：必须等监听器真正注册后再派发事件。之前用 queueMicrotask 统一派发，
// 会在 await getApp() 让出控制权时先于 requestHandler 注册监听器执行，事件丢失导致 POST 永久挂起。
function makeRequest(request, url, body) {
  const listeners = { data: [], end: [], error: [] };
  const headers = {};
  request.headers.forEach((value, key) => { headers[key] = value; });
  if (!headers.host) headers.host = url.host;
  if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = url.protocol.replace(':', '');
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers,
    on(event, handler) {
      (listeners[event] || (listeners[event] = [])).push(handler);
      // 针对每个监听器单独派发，保证顺序 data → end。
      if (event === 'data' && body && body.length) queueMicrotask(() => handler(body));
      if (event === 'end') queueMicrotask(() => handler());
      return req;
    },
    destroy() {},
  };
  return req;
}

// 响应先全部缓存在内存，最后转换成标准 Response（体积远小于 Workers 128MB 限制）。
function makeResponse(req) {
  const state = { status: 200, headers: new Headers(), chunks: [] };
  const res = {
    req,
    statusCode: 200,
    setHeader(name, value) {
      // Set-Cookie 可能一次下发多条（如退出登录同时清本站与父域 Cookie），必须 append 而不是覆盖。
      if (String(name).toLowerCase() === 'set-cookie') {
        state.headers.delete('Set-Cookie');
        for (const item of Array.isArray(value) ? value : [value]) state.headers.append('Set-Cookie', String(item));
        return;
      }
      state.headers.set(name, String(value));
    },
    getHeader(name) { return state.headers.get(name); },
    writeHead(status, headers) {
      state.status = status;
      res.statusCode = status;
      for (const [key, value] of Object.entries(headers || {})) {
        if (String(key).toLowerCase() === 'set-cookie') {
          state.headers.delete('Set-Cookie');
          for (const item of Array.isArray(value) ? value : [value]) state.headers.append('Set-Cookie', String(item));
          continue;
        }
        for (const item of Array.isArray(value) ? value : [value]) state.headers.set(key, String(item));
      }
    },
    write(chunk) {
      if (chunk != null && chunk !== '') state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk != null && chunk !== '') state.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
    toResponse() {
      const body = state.status === 204 || state.status === 304 ? null : Buffer.concat(state.chunks);
      return new Response(body, { status: state.status, headers: state.headers });
    },
  };
  return res;
}

async function serveStatic(request, env, url) {
  // /admin 由 Assets 的 html_handling 自动映射到 admin.html，这里不重写路径，
  // 否则 /admin.html → /admin 的 307 会与 worker 形成循环重定向。
  const response = await env.ASSETS.fetch(new Request(url.toString(), request));
  // 无扩展名的前端路由回落到 index.html（与 Node 版行为一致）。
  if (response.status === 404 && !/\.[a-z0-9]+$/i.test(url.pathname)) {
    return env.ASSETS.fetch(new Request(new URL('/index.html', url).toString(), request));
  }
  return response;
}

let warmed = false;

// 内部请求：直接走 requestHandler，不经过网络，供定时任务复用同一套路由。
async function internalGet(env, path) {
  globalThis.__CF_ENV__ = env;
  const app = await getApp();
  const url = new URL(`https://internal${path}`);
  const request = new Request(url.toString(), { method: 'GET' });
  const req = makeRequest(request, url, null);
  const res = makeResponse(req);
  await app.requestHandler(req, res);
  return res.toResponse();
}

// 内部 POST：采集接口只接受 POST，token 放 JSON 体里，避免出现在 URL/日志。
async function internalPost(env, path, payload) {
  globalThis.__CF_ENV__ = env;
  const app = await getApp();
  const url = new URL(`https://internal${path}`);
  const body = Buffer.from(JSON.stringify(payload || {}));
  const request = new Request(url.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  const req = makeRequest(request, url, body);
  const res = makeResponse(req);
  await app.requestHandler(req, res);
  return res.toResponse();
}

export default {
  async fetch(request, env, ctx) {
    // runtime.mjs 在模块加载时读取该全局变量判断运行环境。
    globalThis.__CF_ENV__ = env;
    // 供 server.mjs 在过期缓存时用 waitUntil 后台刷新（保证实例回收前落库）。
    globalThis.__CF_CTX__ = ctx;
    const url = new URL(request.url);

    // Markdown 内容协商：仅对首页生效，HTML 仍是浏览器默认。
    const accept = request.headers.get('accept') || '';
    if ((request.method === 'GET' || request.method === 'HEAD')
      && /text\/markdown/i.test(accept)
      && (url.pathname === '/' || url.pathname === '/index.html')) {
      return new Response(request.method === 'HEAD' ? null : HOME_MARKDOWN, {
        status: 200,
        headers: {
          'Content-Type': 'text/markdown; charset=utf-8',
          'x-markdown-tokens': String(Math.ceil(HOME_MARKDOWN.length / 4)),
          'Vary': 'Accept',
          'Cache-Control': 'public, max-age=300',
          'Link': HOME_LINK,
        },
      });
    }

    if (!isDynamic(url.pathname)) {
      const response = await serveStatic(request, env, url);
      if (response.ok && (url.pathname === '/' || url.pathname === '/index.html')) {
        const headers = new Headers(response.headers);
        headers.set('Link', HOME_LINK);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }
      return response;
    }

    try {
      const app = await getApp();
      if (!warmed && String(env.LIVE_WARMUP ?? '1') !== '0') {
        warmed = true;
        // 直播清单采集耗时较长，放到响应之后进行，避免首个请求 30s 超时。
        ctx.waitUntil(app.warmLiveSnapshot().catch(() => {}));
      }
      // 海报：先查边缘 Cache API，命中直接返回，连 KV 读取都省掉。
      // /img?t= 的 token 对同一张图稳定，缓存键天然稳定。
      if (url.pathname === '/img' && request.method === 'GET') {
        const cacheKey = new Request(url.toString(), { method: 'GET' });
        const cached = await caches.default.match(cacheKey);
        if (cached) return cached;
        const req = makeRequest(request, url, null);
        const res = makeResponse(req);
        await app.requestHandler(req, res);
        const response = res.toResponse();
        if (response.status === 200) ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
        return response;
      }
      const body = request.method === 'GET' || request.method === 'HEAD'
        ? null
        : Buffer.from(await request.arrayBuffer());
      const req = makeRequest(request, url, body);
      const res = makeResponse(req);
      await app.requestHandler(req, res);
      return res.toResponse();
    } catch (error) {
      return new Response(JSON.stringify({ ok: false, error: String((error && error.message) || error) }), {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
  },

  // Cloudflare Cron 分发：
  //   */10 * * * * → 推进一轮目录采集 + D1/PostgreSQL 双库对账
  //   0 * * * *    → 预热直播快照（独立 cron，避免依赖分钟数判断）
  async scheduled(event, env, ctx) {
    const cron = String(event.cron || '');
    if (cron === '0 * * * *') {
      ctx.waitUntil((async () => {
        try {
          // 走内部路由而不是直接调用：需要 requestStores 上下文，快照才会写回数据库。
          const res = await internalGet(env, '/api/live/warm');
          const body = await res.json().catch(() => ({}));
          if (!res.ok) console.warn(`[cron] live warm HTTP ${res.status}`);
          else console.log(`[cron] live snapshot ready: ${body.total || 0} channels`);
        } catch (error) {
          console.warn('[cron] live warm failed:', (error && error.message) || error);
        }
      })());
      return;
    }
    // 双库对账：D1 → PostgreSQL 全量补齐；若备库带 pg_dirty 标记（D1 曾故障回退）则反向回灌 D1。
    // 只在同时绑定 D1 与 PostgreSQL 时执行；Neon 暂停期间失败只记录日志，不影响线上请求。
    if (env.DB && (env.HYPERDRIVE || env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_URL_NON_POOLING)) {
      ctx.waitUntil((async () => {
        try {
          const { runDualSync } = await import('./dual-store.mjs');
          const summary = await runDualSync(env, { initialPassword: env.ADMIN_PASSWORD });
          console.log(`[cron] db sync ${summary.direction} changed=${summary.changed} (${summary.ms}ms)`);
        } catch (error) {
          console.warn('[cron] db sync skipped:', (error && error.message) || error);
        }
      })());
    }
    const token = String(env.COLLECT_TOKEN || '').trim();
    ctx.waitUntil((async () => {
      if (!token) {
        console.warn('[cron] COLLECT_TOKEN 未配置，跳过目录采集');
        return;
      }
      try {
        const res = await internalPost(env, '/api/admin/collect', { token, pages: 2 });
        if (!res.ok) console.warn(`[cron] collect HTTP ${res.status}`);
      } catch (error) {
        console.warn('[cron] collect failed:', (error && error.message) || error);
      }
    })());
  },
};
