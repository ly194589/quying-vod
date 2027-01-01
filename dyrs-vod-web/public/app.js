// 趣影 Web 前端 — 纯原生 JS，零依赖
(() => {
  'use strict';

  const app = document.getElementById('app');
  const statusPill = document.getElementById('statusPill');
  const modal = document.getElementById('modal');
  const modalCard = document.getElementById('modalCard');

  const CATEGORIES = [
    { group: '分类', items: [
      { t: '', name: '全部', color: 'var(--accent)' },
      { t: '1', name: '电影', color: '#4a9eff', subs: [
        { t: 21, name: '动作' }, { t: 22, name: '喜剧' }, { t: 23, name: '恐怖' },
        { t: 24, name: '科幻' }, { t: 25, name: '爱情' }, { t: 26, name: '剧情' },
        { t: 27, name: '战争' }, { t: 28, name: '纪录' }, { t: 50, name: '动画' },
      ]},
      { t: '2', name: '电视剧', color: '#a78bfa', subs: [
        { t: 31, name: '国产剧' }, { t: 32, name: '欧美剧' }, { t: 33, name: '港剧' },
        { t: 34, name: '韩剧' }, { t: 35, name: '台剧' }, { t: 36, name: '日剧' },
        { t: 37, name: '海外剧' }, { t: 38, name: '泰剧' },
      ]},
      { t: '3', name: '综艺', color: '#f59e0b', subs: [
        { t: 46, name: '大陆综艺' }, { t: 47, name: '港台综艺' },
        { t: 48, name: '日韩综艺' }, { t: 49, name: '欧美综艺' },
      ]},
      { t: '4', name: '动漫', color: '#10b981', subs: [
        { t: 40, name: '国产动漫' }, { t: 41, name: '日韩动漫' },
        { t: 42, name: '欧美动漫' }, { t: 43, name: '港台动漫' },
      ]},
      { t: '5', name: '短剧', color: '#ec4899', subs: [
        { t: 59, name: '重生民国' }, { t: 60, name: '穿越年代' },
        { t: 61, name: '现代言情' }, { t: 62, name: '反转爽文' },
        { t: 63, name: '女恋总裁' }, { t: 66, name: '古装仙侠' },
      ]},
      { t: '6', name: '预告片', color: '#38bdf8' },
      { t: '7', name: '体育', color: '#84cc16', subs: [
        { t: 54, name: '足球' }, { t: 55, name: '篮球' },
        { t: 56, name: '网球' }, { t: 57, name: '斯诺克' },
      ]},
    ]},
  ];

  // 榜单（排序）不是一级分类，单独展示在年份筛选下面。
  const RANKS = [
    { t: 'new', name: '最新' },
    { t: 'hot', name: '最热' },
    { t: 'score', name: '高分推荐' },
  ];


  const YEARS = [
    { y: '', name: '全部' },
    { y: '2026', name: '2026' },
    { y: '2025', name: '2025' },
    { y: '2024', name: '2024' },
    { y: '2023', name: '2023' },
    { y: '2022', name: '2022' },
    { y: '2021', name: '2021' },
    { y: '2020', name: '2020' },
    { y: 'older', name: '更早' },
  ];

  // APK 上传后填入公网下载地址，对应卡片会自动开放下载。
  const APP_DOWNLOADS = {
    android: '/downloads/quyingphone-1.19.0.apk',
    tv: '/downloads/quyingtv-1.19.0.apk',
  };

  // 可通过 ?view= 直达并在刷新后恢复的页面；搜索页是临时视图，不写入地址栏。
  const ROUTE_VIEWS = ['channels', 'live', 'tvbox', 'download', 'pay', 'docs'];

  const state = { view: 'home', t: '', year: '', pg: 1, pagesize: 40, q: '', total: 0, pageCount: 1, list: [], loading: false, searching: false, error: '' };
  const bootParams = new URLSearchParams(location.search);
  const playbackFailed = bootParams.get('error') === 'playback';
  const authFailed = bootParams.get('error') === 'auth';
  let authBootPrompted = false;
  if (playbackFailed || authFailed) {
    bootParams.delete('error');
    const query = bootParams.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }

  // ---- helpers ----
  function el(tag, attrs = {}, children = []) {
    const e = document.createElement(tag);
    for (const k in attrs) {
      if (k === 'class') e.className = attrs[k];
      else if (k.startsWith('on') && typeof attrs[k] === 'function') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] != null && attrs[k] !== false) e.setAttribute(k, attrs[k]);
    }
    (Array.isArray(children) ? children : [children]).forEach((c) => {
      if (c == null || c === false || c === true) return;
      // 非节点值一律转文本节点：直接 appendChild(数字) 会抛 TypeError，整块渲染中断。
      e.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    });
    return e;
  }
  const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };

  // 背景图 URL 可能来自上游采集接口或后台配置（不可信），拼进 style 前必须做字符白名单：
  // CSS 的 url() 即使包在引号里也会解析 \" 转义，闭合后照样能注入额外声明覆盖页面。
  // 改用无引号形式并把危险字符百分号编码，token 只能终止在真正的 ) 之前，注入内容退化为路径文本。
  function cssUrl(url) {
    const s = String(url || '').trim().replace(
      /[^A-Za-z0-9\-._~:/?#\[\]@!$&*+,;=%]/g,
      (m) => '%' + m.charCodeAt(0).toString(16).toUpperCase(),
    );
    return `url(${s})`;
  }

  // ---- 账号：HttpOnly Cookie 会话 + 登录/注册弹窗 ----
  let auth = null;
  // 统一账号 AICLAW ID 登录入口：登录成功后 SSO 在父域 aiclaw007.cn 种下 aiclaw_sso Cookie 并跳回本站，
  // 本站 /api/auth/me 会自动识别并下发 qy_auth，无需在弹窗里再输一次密码。
  const SSO_LOGIN_URL = 'https://sso.aiclaw007.cn/?redirect=' + encodeURIComponent(location.origin + '/');
  // 账号是否已激活且未过期：未激活/已过期账号可登录进入个人中心填写激活码，但不能访问片库与播放。
  function isActivated(account = auth) {
    if (!account) return false;
    if (typeof account.activated === 'boolean') return account.activated;
    return Boolean(account.permanent || (account.expiresAt && Number(account.expiresAt) > Date.now()));
  }
  // 第三方登录入口开关：由服务端 /api/auth/oauth/providers 决定，未配置时隐藏按钮。
  let oauthConfig = { google: false, github: false };

  async function refreshOAuthProviders() {
    try {
      const res = await fetch('/api/auth/oauth/providers', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.ok && data.providers) {
        oauthConfig = {
          google: Boolean(data.providers.google),
          github: Boolean(data.providers.github),
        };
      }
    } catch { /* 忽略：未配置或离线时只保留账号密码登录 */ }
  }

  const OAUTH_ERRORS = {
    not_configured: '该登录方式尚未配置',
    state: '授权状态已过期，请重新发起登录',
    denied: '你取消了授权',
    no_email: '第三方账号未提供已验证邮箱',
    no_account: '第三方账号注册失败，请稍后重试',
    not_activated: '账号未激活或已过期，请使用激活码续期',
    disabled: '账号已停用',
    not_bound: '该第三方账号绑定失败，请稍后重试',
    already_bound: '该第三方账号已绑定到其他本站账号',
    login_required: '请先登录本站账号再操作',
    failed: '第三方登录失败，请稍后重试',
  };

  // 展示时把 token 替换为「授权令牌」，复制/请求仍使用真实值。
  function authPlaceholderText(text) {
    if (!auth || !auth.token) return String(text);
    return String(text).split(encodeURIComponent(auth.token)).join('授权令牌').split(auth.token).join('授权令牌');
  }

  function authLink(path) {
    if (!auth || !auth.token || !/^\//.test(path)) return path;
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}token=${encodeURIComponent(auth.token)}`;
  }

  async function refreshAuth() {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) { auth = null; return null; }
      const data = await res.json();
      auth = data && data.ok && data.account ? { ...data.account, cards: data.cards || [], token: data.token } : null;
      return auth;
    } catch {
      auth = null;
      return null;
    }
  }

  function updateAuthButton() {
    const btn = document.getElementById('authBtn');
    if (!btn) return;
    btn.textContent = auth ? auth.username : '登录';
    btn.classList.toggle('authed', Boolean(auth));
  }

  // 同一时刻的相同 GET 请求合并为一次，首页轮播与主列表共用同一份数据，避免重复回源。
  const apiInflight = new Map();
  async function api(path, opts = {}) {
    const method = opts.method || 'GET';
    const canShare = method === 'GET' && !opts.body;
    const key = canShare ? `${path}|${opts.timeout || ''}|${opts.retry ?? ''}` : '';
    if (key && apiInflight.has(key)) return apiInflight.get(key);
    const task = requestApi(path, opts, method);
    if (key) {
      apiInflight.set(key, task);
      task.then(() => apiInflight.delete(key), () => apiInflight.delete(key));
    }
    return task;
  }

  async function requestApi(path, opts, method) {
    // GET 请求遇到网络层失败（如 Failed to fetch）自动重试一次，抵御瞬时断连/代理抖动。
    const attempts = opts.retry ?? (method === 'GET' ? 2 : 1);
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeout || 30000);
      try {
        const res = await fetch(path, {
          method,
          credentials: 'same-origin',
          headers: { Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
          body: opts.body ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* non-json */ }
        if (res.status === 401) {
          // 已登录但账号未激活/已过期：保留会话，提示去个人中心填写激活码，不要清掉登录态。
          if (data && data.code === 'not_activated' && auth) {
            const error = new Error(data.error || '账号未激活或已过期，请先在个人中心填写激活码');
            error.code = 'not_activated';
            throw error;
          }
          // 授权三态：未登录=暂未登陆账号；已登录但 token 失效/账号到期停用=账号未授权；
          // 授权有效的账号不会走到这里。wasAuthed 必须在清 auth 之前取。
          const wasAuthed = Boolean(auth);
          auth = null;
          updateAuthButton();
          openAuthModal('login', wasAuthed ? '账号未授权' : '暂未登陆账号');
          throw new Error(wasAuthed ? '账号未授权：账号已过期或未开通授权，请重新登录或续期' : '暂未登陆账号：请先登录授权账号');
        }
        // 上游抖动时 502/503 常见，GET 再给一次机会（详情/列表都受益）。
        if (res.status >= 500 && attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 600));
          continue;
        }
        if (!res.ok || (data && data.ok === false)) {
          const msg = (data && data.error) || (data && data.msg) || `HTTP ${res.status}`;
          const error = new Error(msg);
          if (data && data.code) error.code = data.code;
          if (data && data.email) error.email = data.email;
          throw error;
        }
        return data;
      } catch (e) {
        if (e.name === 'AbortError') throw new Error('请求超时，上游响应过慢，请稍后重试');
        if (e instanceof TypeError && attempt < attempts) {
          lastError = e;
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        if (e instanceof TypeError) throw new Error('网络连接失败，请检查网络后重试');
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('网络连接失败，请稍后重试');
  }

  function spinner(text = '加载中…') { return el('div', { class: 'loading' }, [el('div', { class: 'spinner' }), el('div', { style: 'margin-top:12px' }, text)]); }

  function banner(type, msg) { return el('div', { class: `banner ${type}` }, msg); }
  // 顶部浮层提示：用于邮箱验证成功/失败等一次性反馈。
  function flash(msg, type = 'ok') {
    const node = banner(type, msg);
    node.classList.add('flash-banner');
    document.body.appendChild(node);
    setTimeout(() => node.remove(), 4500);
  }

  // ---- health ----
  async function refreshHealth() {
    try {
      const h = await api('/api/health');
      statusPill.textContent = '接口正常';
      statusPill.className = 'status-pill ok';
      return true;
    } catch {
      statusPill.textContent = '上游接口不可达';
      statusPill.className = 'status-pill bad';
      return false;
    }
  }

  // ---- grid ----
  // ---- 海报占位兜底 ----
  // 上游无 vod_pic（暴风精简行补全失败、手动影片未填）、图床 404、同源代理失败时，
  // 统一降级为本地生成的 SVG 占位图：按分类着色 + 片名首字做主视觉，
  // 比灰块「暂无海报」体面，且完全不依赖外网资源。
  const POSTER_FALLBACK_COLOR = '#c9a35c'; // --accent 的实色值，SVG data URI 里不能用 CSS 变量
  function categoryColor(item) {
    // 从分类树推导：一级分类直接命中，二级子分类（含暴风 MacCMS type_id）归并到一级取色。
    const raw = String((item && item.type_id) || '');
    const hit = CATEGORIES[0].items.find((c) => c.t === raw)
      || CATEGORIES[0].items.find((c) => (c.subs || []).some((s) => String(s.t) === raw));
    const color = hit && hit.color;
    if (!color || color.startsWith('var(')) return POSTER_FALLBACK_COLOR;
    return color;
  }
  function xmlEscape(text) {
    // 实体用拼接构造：直接写字面量实体可能在编辑链路里被转成原字符，导致 SVG 非法。
    const XML_ENT = { '&': '&' + 'amp;', '<': '&' + 'lt;', '>': '&' + 'gt;', '"': '&' + 'quot;', "'": '&' + 'apos;' };
    return String(text).replace(/[&<>"']/g, (ch) => XML_ENT[ch] || ch);
  }
  function placeholderPoster(item) {
    const name = String((item && item.vod_name) || '').trim() || '未命名';
    const initial = Array.from(name)[0] || '趣';
    const color = categoryColor(item);
    const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='300' height='450'>`
      + `<rect width='100%' height='100%' fill='#17141b'/>`
      + `<rect x='0' y='0' width='100%' height='100%' fill='${color}' opacity='0.12'/>`
      + `<text x='50%' y='42%' text-anchor='middle' dominant-baseline='middle' font-size='130' font-family='sans-serif' fill='${color}'>${xmlEscape(initial)}</text>`
      + `<text x='50%' y='88%' text-anchor='middle' font-size='22' font-family='sans-serif' fill='#a79a87'>暂无海报</text>`
      + `</svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }

  // ---- 海报懒加载 ----
  // 网格一屏就是 40+ 张卡，旧实现每张卡建好立即 new Image() 发请求，首屏带宽被海报挤爆
  // （列表接口、首屏图、播放器预热全被拖慢）。这里离视口 300px 内才真正发请求，首屏前
  // 8 张高优先级、其余低优先级；不支持 IntersectionObserver 时退回原生 loading="lazy"。
  const posterLazy = ('IntersectionObserver' in window)
    ? new IntersectionObserver((entries, obs) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          obs.unobserve(en.target);
          const img = en.target;
          const src = img.dataset.src;
          if (src) { delete img.dataset.src; img.src = src; }
          // 「加载较慢」提示从真正发起请求这一刻开始算，避免离屏卡片被误标。
          const poster = img.closest('.poster');
          if (poster) setTimeout(() => { if (poster.classList.contains('loading')) poster.classList.add('slow'); }, 6000);
        }
      }, { rootMargin: '300px 0px' })
    : null;

  function card(item, index = 0) {
    const pic = item.vod_pic || '';
    let hoverPrefetch = 0;
    const cardEl = el('button', {
      class: 'card',
      type: 'button',
      'aria-label': `查看 ${item.vod_name || '影片'} 详情`,
      onclick: () => openDetail(item.vod_id),
      onmouseenter: () => { hoverPrefetch = setTimeout(() => { prefetchDetail(item.vod_id); prefetchPlayback(item.vod_id); }, 260); },
      onmouseleave: () => clearTimeout(hoverPrefetch),
    });
    const poster = el('div', { class: 'poster loading' });
    if (pic) {
      let fellBack = false;
      const img = el('img', {
        class: 'poster-img',
        alt: item.vod_name || '',
        loading: 'lazy',
        decoding: 'async',
        fetchpriority: index < 8 ? 'high' : 'low',
        onload: () => { poster.classList.remove('loading'); img.classList.add('ready'); },
        onerror: () => {
          // 图床 404 / 代理失败：降级为本地 SVG 占位，同一张卡只降级一次防重入。
          if (fellBack) return;
          fellBack = true;
          poster.classList.remove('loading', 'slow');
          img.src = placeholderPoster(item);
          img.classList.add('ready');
        },
      });
      if (posterLazy) {
        img.dataset.src = pic;
        posterLazy.observe(img);
      } else {
        img.src = pic;
        // 海报长时间未返回时也要有可见反馈，避免出现空白卡片。
        setTimeout(() => { if (poster.classList.contains('loading')) poster.classList.add('slow'); }, 6000);
      }
      poster.appendChild(img);
    } else {
      // 上游行本来就没有海报地址：直接上本地占位图，仍保留 badge/标题层级。
      poster.classList.remove('loading');
      poster.appendChild(el('img', { class: 'poster-img ready', src: placeholderPoster(item), alt: item.vod_name || '' }));
    }
    if (item.vod_remarks) poster.appendChild(el('span', { class: 'badge' }, String(item.vod_remarks)));
    const meta = el('div', { class: 'meta' }, [
      el('p', { class: 'title', title: item.vod_name || '' }, item.vod_name || '未命名'),
      el('div', { class: 'sub' }, [
        item.type_name ? el('span', {}, item.type_name) : null,
        item.vod_year ? el('span', {}, item.vod_year) : null,
        item.vod_area ? el('span', {}, item.vod_area) : null,
      ].filter(Boolean)),
    ]);
    cardEl.appendChild(poster);
    cardEl.appendChild(meta);
    return cardEl;
  }

  function yearMatches(item) {
    if (!state.year) return true;
    const y = parseInt(item.vod_year, 10);
    if (!y) return false;
    if (state.year === 'older') return y < 2020;
    return String(y) === state.year;
  }

  function renderGrid() {
    const grid = el('div', { class: 'grid' });
    if (!state.list.length) {
      return el('div', { class: 'empty' }, '暂无数据');
    }
    const items = state.list.filter(yearMatches);
    if (!items.length) {
      return el('div', { class: 'empty' }, '当前页没有符合条件的影片，可翻页或切换筛选条件');
    }
    items.forEach((it, i) => grid.appendChild(card(it, i)));
    return grid;
  }

  function renderPager() {
    if (state.pageCount <= 1) return null;
    const prev = state.pg > 1
      ? el('button', { class: 'btn ghost', disabled: state.loading, onclick: () => changePage(state.pg - 1) }, '上一页')
      : null;
    const next = state.pg < state.pageCount
      ? el('button', { class: 'btn ghost', disabled: state.loading, onclick: () => changePage(state.pg + 1) }, '下一页')
      : null;
    return el('div', { class: 'pager' }, [
      prev,
      el('span', { class: 'page-info' }, `${state.pg} / ${state.pageCount}`),
      next,
    ].filter(Boolean));
  }

  // ---- 站点配置 / 分类导航 ----
  const PRIMARY = CATEGORIES[0].items;
  let site = {
    name: '趣影', subtitle: '高清影视 · 即搜即看', notice: '', footer: '',
    adsEnabled: true, carouselInterval: 5000, requireCard: false,
  };

  function primaryOf(t) {
    const s = String(t || '');
    if (!s) return '';
    if (PRIMARY.some((c) => String(c.t) === s)) return s;
    if (!/^\d{1,3}$/.test(s)) return '';
    for (const c of PRIMARY) {
      if (c.subs && c.subs.some((x) => x.t === Number(s))) return c.t;
    }
    return '';
  }

  // 一级分类 + 二级分类（电影→动作/喜剧/科幻…），切换后始终保留分类条。
  function categoryNav() {
    const active = primaryOf(state.t);
    const wrap = el('div', { class: 'cat-nav' });
    const tabs = el('div', { class: 'cat-tabs' });
    PRIMARY.forEach((c) => {
      const isActive = String(state.t) === String(c.t) || (active === c.t && c.t !== '');
      tabs.appendChild(el('button', {
        class: 'cat-tab' + (isActive ? ' active' : ''),
        style: c.color ? `--cat-color:${c.color}` : '',
        onclick: () => selectCategory(String(c.t)),
      }, c.name));
    });
    wrap.appendChild(tabs);
    const def = PRIMARY.find((c) => c.t === active);
    if (def && def.subs && def.subs.length) {
      const subs = el('div', { class: 'sub-tabs', style: `--cat-color:${def.color}` });
      subs.appendChild(el('button', {
        class: 'sub-tab' + (String(state.t) === String(def.t) ? ' active' : ''),
        onclick: () => selectCategory(String(def.t)),
      }, '全部'));
      def.subs.forEach((s) => {
        subs.appendChild(el('button', {
          class: 'sub-tab' + (Number(state.t) === s.t ? ' active' : ''),
          onclick: () => selectCategory(String(s.t)),
        }, s.name));
      });
      wrap.appendChild(subs);
    }
    return wrap;
  }

  function selectCategory(t) {
    state.t = t;
    state.pg = 1;
    state.year = '';
    const host = document.getElementById('catNavHost');
    if (host) {
      clear(host);
      host.appendChild(categoryNav());
      host.appendChild(yearPills());
      host.appendChild(rankPills());
    }
    const hint = document.getElementById('filterHint');
    if (hint) hint.textContent = filterSummary();
    loadList();
  }

  function categoryLabel(t) {
    const s = String(t || '');
    if (!s) return '全部';
    const rank = RANKS.find((r) => r.t === s);
    if (rank) return rank.name;
    const top = PRIMARY.find((c) => String(c.t) === s);
    if (top) return top.name;
    for (const c of PRIMARY) {
      const sub = c.subs && c.subs.find((x) => x.t === Number(s));
      if (sub) return `${c.name} · ${sub.name}`;
    }
    return '全部';
  }

  function filterSummary() {
    const parts = [];
    if (state.t) parts.push(categoryLabel(state.t));
    if (state.year) parts.push(YEARS.find((c) => c.y === state.year)?.name || state.year);
    return parts.length ? parts.join(' · ') : '热门推荐';
  }

  // ---- 首页轮播 ----
  function renderCarousel(host, items) {
    clear(host);
    if (!items.length) { host.classList.add('hidden'); return; }
    host.classList.remove('hidden');
    const wrap = el('section', { class: 'carousel', 'aria-roledescription': 'carousel', 'aria-label': '首页推荐轮播' });
    const slides = [];
    const dots = el('div', { class: 'carousel-dots' });
    const counter = el('span', { class: 'carousel-count', 'aria-hidden': 'true' });
    let current = 0;
    let timer = null;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    function show(i) {
      current = (i + items.length) % items.length;
      slides.forEach((s, idx) => {
        const active = idx === current;
        s.classList.toggle('active', active);
        s.setAttribute('aria-hidden', active ? 'false' : 'true');
        s.setAttribute('tabindex', active ? '0' : '-1');
      });
      [...dots.children].forEach((d, idx) => {
        d.classList.toggle('active', idx === current);
        d.setAttribute('aria-current', idx === current ? 'true' : 'false');
      });
      counter.textContent = `${String(current + 1).padStart(2, '0')} — ${String(items.length).padStart(2, '0')}`;
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } }
    function start() {
      if (items.length < 2 || reduceMotion.matches || document.hidden) return;
      stop();
      timer = setInterval(() => show(current + 1), Math.max(2000, Number(site.carouselInterval) || 5000));
    }

    items.forEach((item, i) => {
      const slide = el('div', {
        class: 'carousel-slide' + (i === 0 ? ' active' : ''),
        role: 'button',
        tabindex: i === 0 ? '0' : '-1',
        'aria-hidden': i === 0 ? 'false' : 'true',
        'aria-label': item.title ? `查看 ${item.title}` : '推荐内容',
      });
      if (item.image) slide.style.backgroundImage = cssUrl(item.image);
      slide.appendChild(el('div', { class: 'carousel-shade' }));
      slide.appendChild(el('div', { class: 'carousel-body' }, [
        el('span', { class: 'carousel-tag' }, item.tag || '精选推荐'),
        el('h3', {}, item.title || ''),
        item.desc ? el('p', {}, item.desc) : null,
        (item.link || item.vodId) ? el('span', { class: 'carousel-more' }, item.link ? '查看详情 →' : '立即观看 →') : null,
      ].filter(Boolean)));
      const activate = () => {
        if (item.vodId) openDetail(item.vodId);
        else if (item.link) {
          if (item.link.startsWith('/')) location.href = item.link;
          else window.open(item.link, '_blank', 'noopener');
        }
      };
      slide.addEventListener('click', activate);
      slide.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        activate();
      });
      slides.push(slide);
      wrap.appendChild(slide);
      dots.appendChild(el('button', {
        class: 'carousel-dot' + (i === 0 ? ' active' : ''),
        'aria-label': `第 ${i + 1} 张`,
        'aria-current': i === 0 ? 'true' : 'false',
        onclick: (e) => { e.stopPropagation(); show(i); start(); },
      }));
    });

    wrap.appendChild(el('button', { class: 'carousel-arrow prev', 'aria-label': '上一张', onclick: (e) => { e.stopPropagation(); show(current - 1); start(); } }, '‹'));
    wrap.appendChild(el('button', { class: 'carousel-arrow next', 'aria-label': '下一张', onclick: (e) => { e.stopPropagation(); show(current + 1); start(); } }, '›'));
    dots.addEventListener('click', (e) => e.stopPropagation());
    wrap.appendChild(counter);
    wrap.appendChild(dots);
    wrap.addEventListener('mouseenter', stop);
    wrap.addEventListener('mouseleave', start);
    wrap.addEventListener('focusin', stop);
    wrap.addEventListener('focusout', (e) => { if (!wrap.contains(e.relatedTarget)) start(); });
    host.appendChild(wrap);
    show(0);
    start();
  }

  async function loadHero(host) {
    let items = [];
    if (site.adsEnabled) {
      try {
        const data = await api('/api/ads?slot=carousel');
        items = (data.list || []).slice(0, 5).map((ad) => ({
          title: ad.title, image: ad.image, link: ad.link, tag: '推广',
        }));
      } catch { /* 忽略广告失败 */ }
    }
    if (!items.length) {
      try {
        const data = await api('/api/vod/list?pg=1');
        items = (data.list || []).slice(0, 5).map((v) => ({
          title: v.vod_name,
          desc: [v.type_name, v.vod_year, v.vod_area].filter(Boolean).join(' · '),
          image: v.vod_pic,
          vodId: v.vod_id,
          tag: '热播推荐',
        }));
      } catch { /* 忽略 */ }
    }
    if (!host.isConnected) return;
    renderCarousel(host, items);
  }

  // ---- 顶部导航广告（最多 5 条文字链接） ----
  async function loadNavAd() {
    const bar = document.getElementById('navAdBar');
    if (!bar || !site.adsEnabled) return;
    try {
      const data = await api('/api/ads?slot=nav');
      const items = (data.list || []).slice(0, 5);
      if (!items.length) return;
      bar.classList.remove('hidden');
      clear(bar);
      items.forEach((ad) => {
        const href = ad.link || '';
        bar.appendChild(el('a', {
          class: 'nav-ad',
          href: href || '#',
          target: /^https?:\/\//i.test(href) ? '_blank' : '_self',
          rel: 'noopener',
          title: ad.title || '推广',
          onclick: (e) => { if (!href) e.preventDefault(); },
        }, ad.title || '推广'));
      });
    } catch { /* 忽略 */ }
  }

  function yearPills() {
    const row = el('div', { class: 'pills year-pills' });
    YEARS.forEach((c) => {
      row.appendChild(el('button', {
        class: 'pill' + (state.year === c.y ? ' active' : ''),
        'data-year': c.y,
        onclick: () => setYear(c.y),
      }, c.name));
    });
    return el('div', { class: 'year-row' }, [row]);
  }

  // 榜单行：位于年份筛选下方，不是一级分类；再点一次可取消榜单回到全部。
  function rankPills() {
    const row = el('div', { class: 'pills rank-pills' });
    RANKS.forEach((r) => {
      row.appendChild(el('button', {
        class: 'pill' + (state.t === r.t ? ' active' : ''),
        'data-rank': r.t,
        onclick: () => selectCategory(state.t === r.t ? '' : r.t),
      }, r.name));
    });
    return el('div', { class: 'year-row rank-row' }, [row]);
  }

  function setYear(y) {
    state.year = y;
    state.pg = 1;
    document.querySelectorAll('.pill[data-year]').forEach((b) => b.classList.toggle('active', b.dataset.year === y));
    const hint = document.getElementById('filterHint');
    if (hint) hint.textContent = filterSummary();
    const wrap = document.getElementById('listWrap');
    if (wrap) loadListInto(wrap);
  }

  function portalSection(title, desc, more) {
    const head = el('div', { class: 'section-title portal-title' }, [
      el('h3', {}, title),
      desc ? el('span', { class: 'hint' }, desc) : null,
      more ? el('button', { class: 'portal-more', onclick: more.onclick }, more.text) : null,
    ].filter(Boolean));
    const grid = el('div', { class: 'portal-grid' });
    const wrap = el('section', { class: 'portal-section' }, [head, grid]);
    return { wrap, grid };
  }

  async function loadPortalSection(title, desc, params, more) {
    const host = document.getElementById('portalHost');
    if (!host) return;
    const { wrap, grid } = portalSection(title, desc, more);
    host.appendChild(wrap);
    try {
      const path = params && params.section
        ? `/api/vod/kan?section=${encodeURIComponent(params.section)}&limit=${encodeURIComponent(params.limit || 12)}`
        : params && params.channel
          ? `/api/vod/channel?id=${encodeURIComponent(params.channel)}&pg=1`
          : `/api/vod/list?${new URLSearchParams({ pg: '1', ...params }).toString()}`;
      const data = await api(path);
      const list = (Array.isArray(data.list) ? data.list : []).slice(0, 12);
      if (!list.length) { wrap.remove(); return; }
      clear(grid);
      list.forEach((it, i) => grid.appendChild(card(it, i)));
    } catch {
      wrap.remove();
    }
  }

  async function loadChannelPreview() {
    const host = document.getElementById('portalHost');
    if (!host) return;
    const wrap = el('section', { class: 'portal-section channel-preview' });
    host.appendChild(wrap);
    try {
      const data = await api('/api/vod/channels');
      const list = (Array.isArray(data.list) ? data.list : []).slice(0, 8);
      if (!list.length) { wrap.remove(); return; }
      clear(wrap);
      wrap.appendChild(el('div', { class: 'section-title portal-title' }, [
        el('h3', {}, '创意专题'),
        el('span', { class: 'hint' }, '按主题整理好的片单空间'),
        el('button', { class: 'portal-more', onclick: () => setView('channels') }, '全部频道'),
      ]));
      const grid = el('div', { class: 'portal-grid channel-preview-grid' });
      list.forEach((c) => grid.appendChild(channelCardEl(c, true)));
      wrap.appendChild(grid);
    } catch {
      wrap.remove();
    }
  }

  function renderHome() {
    clear(app);
    if (playbackFailed) app.appendChild(banner('err', '所有播放源暂不可用，已返回首页。'));
    // 播放入口未授权被跳回首页：按三态弹授权框（未登录 / 账号未授权）。
    if (authFailed && !authBootPrompted) {
      authBootPrompted = true;
      refreshAuth().then((account) => {
        updateAuthButton();
        if (account && !isActivated(account)) openAccountModal();
        else openAuthModal('login', account ? '账号未授权' : '暂未登陆账号');
      });
    }
    if (site.notice) app.appendChild(banner('warn', site.notice));

    const heroHost = el('div', { id: 'heroCarousel', class: 'hero-carousel' });
    app.appendChild(heroHost);
    loadHero(heroHost);

    app.appendChild(el('div', { class: 'search-strip' }, [
      el('div', { class: 'search-box' }, [
        el('input', { type: 'text', placeholder: '搜索影片名称，回车搜索…', id: 'heroSearch', 'aria-label': '搜索影片名称', onkeydown: (e) => { if (e.key === 'Enter') { state.q = e.target.value.trim(); setView('search'); } } }),
        el('button', { class: 'btn', onclick: () => { state.q = document.getElementById('heroSearch').value.trim(); setView('search'); } }, '搜索'),
      ]),
    ]));

    app.appendChild(el('div', { class: 'cat-panel' }, [
      el('div', { class: 'cat-panel-head' }, [
        el('span', { class: 'cat-panel-title' }, '全部片库'),
        el('span', { class: 'filter-hint', id: 'filterHint' }, filterSummary()),
      ]),
      el('div', { id: 'catNavHost' }, [categoryNav(), yearPills(), rankPills()]),
    ]));

    const listWrap = el('div', { id: 'listWrap' });
    app.appendChild(listWrap);
    app.appendChild(el('div', { id: 'pagerHost' }));

    const portalHost = el('div', { id: 'portalHost' });
    app.appendChild(portalHost);

    // 首屏优先加载主列表；推荐栏目与频道预览按顺序补上，避免和主列表争抢上游采集队列。
    (async () => {
      await loadListInto(listWrap);
      const sections = [
        ['首页推荐', '同步更新的首页推荐片单', { section: 'home', limit: 12 }],
        ['电视剧推荐', '热门电视剧推荐', { section: 'tv', limit: 12 }],
        ['电影推荐', '热门电影推荐', { section: 'movie', limit: 12 }],
        ['综艺推荐', '热门综艺推荐', { section: 'variety', limit: 12 }],
        ['动漫推荐', '热门动漫推荐', { section: 'anime', limit: 12 }],
        ['高分佳作', '只收录有明确评分的佳作', { channel: 'score' }],
        ['科幻冒险', '太空、未来与未知想象', { channel: 'type-scifi' }],
        ['经典老片', '千禧年前后的口碑旧时光', { channel: 'classic' }],
        ['最近热更', '按更新时间排序的新片新剧', { channel: 'latest' }],
        ['短剧速看', '碎片时间也能追的短剧', { channel: 'type-short' }],
      ];
      for (const [title, desc, params] of sections) {
        await loadPortalSection(title, desc, params);
      }
      await loadChannelPreview();
      idleWarm(() => warmPosters());
    })();
  }

  // ---- 后台缓存预热 ----
  // 列表接口 60min、海报 30 天 immutable（R2/KV → CF edge → 浏览器三层缓存）。
  // 空闲时把「下一页列表」和「视口下方两屏海报」提前拉一遍：翻页与滚动全部命中缓存、
  // 零等待；Workers 侧 R2/KV 海报缓存也被捂热——第一个用户加载过，后续用户都走缓存。
  const idleWarm = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
  const listPrefetch = new Map(); // 列表 URL → 预取到的 JSON（翻页命中直接用）
  const listPrefetchBusy = new Set();

  function homeListUrl(pg) {
    const yearParam = /^\d{4}$/.test(state.year) ? `&year=${state.year}` : '';
    return `/api/vod/list?pg=${pg}${state.t ? '&t=' + encodeURIComponent(state.t) : ''}${yearParam}`;
  }

  function prefetchNextList() {
    if (state.view !== 'home' || state.pg >= state.pageCount) return;
    const url = homeListUrl(state.pg + 1);
    if (listPrefetch.has(url) || listPrefetchBusy.has(url)) return;
    listPrefetchBusy.add(url);
    api(url)
      .then((data) => {
        listPrefetch.set(url, data);
        while (listPrefetch.size > 3) listPrefetch.delete(listPrefetch.keys().next().value);
      })
      .catch(() => { /* 预热失败静默：正常加载路径会重试 */ })
      .finally(() => listPrefetchBusy.delete(url));
  }

  // 把视口下方两屏的海报提前拉起（懒加载之外的兜底）：填满浏览器/边缘缓存，
  // 用户滚到时已是命中状态。只在空闲时跑，不与首屏资源争抢。
  function warmPosters(limit = 24) {
    const imgs = Array.from(document.querySelectorAll('.poster-img')).filter((img) => img.dataset.src);
    for (let i = 0; i < imgs.length && i < limit; i += 1) {
      imgs[i].src = imgs[i].dataset.src;
      delete imgs[i].dataset.src;
    }
  }

  async function loadListInto(wrap) {
    if (state.loading) return;
    state.loading = true;
    clear(wrap);
    wrap.appendChild(spinner('加载中…（上游较慢时约 5–10 秒）'));
    try {
      const url = homeListUrl(state.pg);
      // 后台预热命中：翻页时数据已在内存，直接渲染，不再等接口。
      const data = listPrefetch.get(url) || await api(url);
      state.list = Array.isArray(data.list) ? data.list : [];
      state.total = Number(data.total) || 0;
      state.pageCount = Number(data.pagecount) || 1;
      state.error = '';
      if (!state.list.length) {
        clear(wrap);
        wrap.appendChild(el('div', { class: 'empty' }, '该分类暂无内容，换个分类或年份试试'));
      } else {
        clear(wrap);
        wrap.appendChild(renderGrid());
      }
    } catch (e) {
      state.list = [];
      state.error = e.message;
      clear(wrap);
      const box = el('div', {}, [banner('warn', `列表加载失败：${e.message}`)]);
      box.appendChild(el('div', { class: 'empty' }, [
        el('button', { class: 'btn', onclick: () => loadList() }, '重试'),
      ]));
      wrap.appendChild(box);
    } finally {
      state.loading = false;
      const pagerHost = document.getElementById('pagerHost');
      if (pagerHost) {
        clear(pagerHost);
        const pager = state.list.length ? renderPager() : null;
        if (pager) pagerHost.appendChild(pager);
      }
      // 后台缓存预热：翻页数据与下方两屏海报趁空闲提前拉，翻页/滚动零等待。
      idleWarm(() => { warmPosters(); prefetchNextList(); });
    }
  }

  function loadList() {
    const wrap = document.getElementById('listWrap');
    if (wrap) loadListInto(wrap);
    else renderHome();
  }

  function changePage(p) {
    if (state.loading || p < 1 || p > state.pageCount) return;
    state.pg = p;
    loadList();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderSearch() {
    clear(app);
    app.appendChild(el('section', { class: 'hero' }, [
      el('h2', {}, '搜索'),
      el('div', { class: 'search-box' }, [
        el('input', { type: 'text', id: 'searchInput', placeholder: '输入影片关键词…', value: state.q, 'aria-label': '输入影片关键词', onkeydown: (e) => { if (e.key === 'Enter') doSearch(); } }),
        el('button', { class: 'btn', onclick: doSearch }, '搜索'),
      ]),
    ]));
    const wrap = el('div', { id: 'searchWrap' });
    app.appendChild(wrap);
    if (state.q) doSearchInto(wrap);
    else wrap.appendChild(el('div', { class: 'empty' }, '输入关键词后回车或点击搜索'));
  }

  function doSearch() {
    state.q = document.getElementById('searchInput').value.trim();
    const wrap = document.getElementById('searchWrap');
    if (!wrap) return;
    if (!state.q) { clear(wrap); wrap.appendChild(el('div', { class: 'empty' }, '请输入关键词')); return; }
    doSearchInto(wrap);
  }

  async function doSearchInto(wrap) {
    if (state.searching) return;
    state.searching = true;
    clear(wrap);
    wrap.appendChild(spinner('搜索中…（上游较慢时约 5–10 秒）'));
    try {
      const data = await api(`/api/vod/search?wd=${encodeURIComponent(state.q)}`);
      const list = Array.isArray(data.list) ? data.list : [];
      clear(wrap);
      if (!list.length) { wrap.appendChild(el('div', { class: 'empty' }, `未找到与「${state.q}」相关的结果`)); return; }
      wrap.appendChild(el('div', { class: 'section-title' }, [el('h3', {}, `搜索结果（${list.length}）`)]));
      const grid = el('div', { class: 'grid' });
      list.forEach((it, i) => grid.appendChild(card(it, i)));
      wrap.appendChild(grid);
    } catch (e) {
      clear(wrap);
      const box = el('div', {}, [banner('warn', `搜索失败：${e.message}`)]);
      box.appendChild(el('div', { class: 'empty' }, [
        el('button', { class: 'btn', onclick: () => doSearch() }, '重试'),
      ]));
      wrap.appendChild(box);
    } finally {
      state.searching = false;
    }
  }

  // ---- 浏览历史（仅浏览器本地，供「猜你喜欢」使用） ----
  const HISTORY_KEY = 'qy_history';
  function historyIds(limit = 20) {
    try {
      const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(list) ? list.slice(0, limit) : [];
    } catch { return []; }
  }
  function rememberHistory(id) {
    const key = String(id || '');
    if (!/^(?:\d{1,10}|4kcz-\d{1,8})$/.test(key)) return;
    try {
      const list = historyIds(20).filter((x) => x !== key);
      list.unshift(key);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 20)));
    } catch { /* 隐私模式下写入失败可忽略 */ }
  }

  // ---- 创意频道 ----
  function channelCardEl(c, mini) {
    return el('button', {
      class: 'channel-card' + (mini ? ' channel-mini' : ''),
      type: 'button',
      onclick: () => openChannel(c),
    }, [
      el('div', { class: 'channel-icon' }, c.icon || '🎬'),
      el('div', { class: 'channel-name' }, c.name),
      el('div', { class: 'channel-desc' }, c.desc || ''),
      el('div', { class: 'channel-more' }, mini ? '进入专题 →' : '进入频道 →'),
    ]);
  }

  function renderChannels() {
    clear(app);
    app.appendChild(el('section', { class: 'hero' }, [
      el('h2', {}, '创意频道'),
      el('p', {}, '把好片整理成一个个可逛的主题空间：榜单、系列、演员与国漫，按规则精挑细选，点开就有方向。'),
    ]));
    const wrap = el('div', { id: 'channelWrap' });
    app.appendChild(wrap);
    wrap.appendChild(spinner());
    api('/api/vod/channels').then((data) => {
      clear(wrap);
      const list = Array.isArray(data.list) ? data.list : [];
      if (!list.length) {
        wrap.appendChild(el('div', { class: 'empty' }, '暂无频道，稍后再来看看'));
        return;
      }
      // 按栏目分组展示：为你精选 / 系列宇宙 / 明星专场 / 类型片单 / 动漫短剧。
      const groups = new Map();
      for (const c of list) {
        const key = c.group || '特色频道';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
      }
      for (const [name, items] of groups) {
        wrap.appendChild(el('div', { class: 'channel-group-title' }, [
          el('h3', {}, name),
          el('span', { class: 'hint' }, `${items.length} 个频道`),
        ]));
        const grid = el('div', { class: 'channel-grid' });
        items.forEach((c) => grid.appendChild(channelCardEl(c, false)));
        wrap.appendChild(grid);
      }
    }).catch((e) => {
      clear(wrap);
      wrap.appendChild(banner('warn', `频道加载失败：${e.message}`));
    });
  }

  function openChannel(c, pg = 1) {
    clear(app);
    const hint = el('span', { class: 'filter-hint' });
    app.appendChild(el('div', { class: 'channel-detail-head' }, [
      el('button', { class: 'btn ghost', onclick: renderChannels }, '← 全部频道'),
      el('div', { class: 'channel-detail-title' }, [
        el('span', { class: 'channel-icon' }, c.icon || '🎬'),
        el('div', {}, [
          el('h2', {}, c.name),
          el('p', {}, c.desc || ''),
          hint,
        ]),
      ]),
    ]));
    const wrap = el('div', {});
    app.appendChild(wrap);
    loadChannelInto(c, pg, wrap, hint);
  }

  async function loadChannelInto(c, pg, wrap, hint) {
    clear(wrap);
    wrap.appendChild(spinner('频道片源加载中…（首次采集约 10–20 秒）'));
    try {
      const isGuess = c.id === 'guess';
      const opts = isGuess
        ? { method: 'POST', body: { seeds: historyIds(5), exclude: historyIds(20) } }
        : {};
      const data = await api(`/api/vod/channel?id=${encodeURIComponent(c.id)}&pg=${pg}`, opts);
      const list = Array.isArray(data.list) ? data.list : [];
      if (hint && isGuess) {
        hint.textContent = data.channel && data.channel.personalized
          ? '已根据你的浏览记录个性化推荐'
          : '暂无浏览记录，先为你推荐口碑榜；点开几部影片后再来看看';
      }
      clear(wrap);
      if (!list.length) {
        wrap.appendChild(el('div', { class: 'empty' }, '该频道暂无片源，稍后再来看看'));
        return;
      }
      const grid = el('div', { class: 'grid' });
      list.forEach((it, i) => grid.appendChild(card(it, i)));
      wrap.appendChild(grid);
      const page = Number(data.page) || 1;
      const pageCount = Number(data.pagecount) || 1;
      if (pageCount > 1) {
        wrap.appendChild(el('div', { class: 'pager' }, [
          page > 1 ? el('button', { class: 'btn ghost', onclick: () => openChannel(c, page - 1) }, '上一页') : null,
          el('span', { class: 'page-info' }, `${page} / ${pageCount}`),
          page < pageCount ? el('button', { class: 'btn ghost', onclick: () => openChannel(c, page + 1) }, '下一页') : null,
        ].filter(Boolean)));
      }
    } catch (e) {
      clear(wrap);
      wrap.appendChild(banner('warn', `频道加载失败：${e.message}`));
      wrap.appendChild(el('div', { class: 'empty' }, [
        el('button', { class: 'btn', onclick: () => openChannel(c, pg) }, '重试'),
      ]));
    }
  }

  // ---- detail modal ----
  function parsePlaySources(detail) {
    const from = String(detail.vod_play_from || '');
    const url = String(detail.vod_play_url || '');
    const sources = from.split(/\${3,}/).map((s) => s.trim()).filter(Boolean);
    const urls = url.split(/\${3,}/);
    return sources.map((name, i) => {
      const eps = (urls[i] || '').split('#').map((pair) => {
        const idx = pair.indexOf('$');
        if (idx < 0) return { name: pair || '播放', url: '' };
        return { name: pair.slice(0, idx) || '播放', url: pair.slice(idx + 1) };
      }).filter((ep) => ep.url);
      return { name: name || `趣影${['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'][i] || (i + 1)}线`, episodes: eps };
    }).filter((s) => s.episodes.length);
  }

  // 上游源站内部错误（如 cz:all cz providers unavailable）不该原样展示给用户。
  function friendlyDetailError(e) {
    const raw = String((e && e.message) || e || '');
    if (/unavailable|providers|cz:|\b5\d\d\b|timeout/i.test(raw) || !raw) return '片源暂时不可用，请稍后重试';
    return raw;
  }

  // 详情预取：桌面端悬停卡片时提前拉详情，命中后端的详情/对位缓存，点击即可秒开弹窗。
  const detailPrefetchSeen = new Map();
  function prefetchDetail(vodId) {
    const id = String(vodId || '').trim();
    if (!id || !auth) return;
    const now = Date.now();
    if (now - (detailPrefetchSeen.get(id) || 0) < 120000) return;
    detailPrefetchSeen.set(id, now);
    if (detailPrefetchSeen.size > 120) {
      for (const [k, t] of detailPrefetchSeen) if (now - t > 120000) detailPrefetchSeen.delete(k);
    }
    fetch(`/api/vod/detail?ids=${encodeURIComponent(id)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => {});
  }

  // 首集播放清单预取：卡片悬停（桌面端）或打开详情时立即在后台拉 /watch.m3u8，
  // 与详情请求并行，不再等详情返回后才开始解析；同一影片 2 分钟内只预取一次。
  const playbackPrefetchSeen = new Map();
  function prefetchPlayback(vodId) {
    const id = String(vodId || '').trim();
    if (!id || !auth || !auth.token) return Promise.resolve('');
    const now = Date.now();
    const hit = playbackPrefetchSeen.get(id);
    if (hit && now - hit.at < 120000) return hit.task;
    if (playbackPrefetchSeen.size > 120) {
      for (const [k, item] of playbackPrefetchSeen) if (now - item.at > 120000) playbackPrefetchSeen.delete(k);
    }
    const watchPath = `/watch.m3u8?id=${encodeURIComponent(id)}&p=0`;
    const task = fetch(authLink(watchPath), { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : ''))
      .catch(() => '');
    playbackPrefetchSeen.set(id, { at: now, task });
    return task;
  }

  // 桌面端首片分片预取：打开详情后，等首集清单到手再后台预取第一段分片（常见约 1MB，
  // 用浏览器 HTTP 缓存存住，点击播放后 HLS 可直接命中缓存）。只在桌面端、非省流量模式、
  // 非 2G 网络下启用，且每个页面会话最多 3 次，避免移动端额外消耗流量。
  const segmentPrefetchSeen = new Map();
  let segmentPrefetchCount = 0;
  const SEGMENT_PREFETCH_MAX = 3;
  function canPrefetchFirstSegment() {
    try {
      const conn = typeof navigator !== 'undefined' ? navigator.connection : null;
      if (conn && (conn.saveData || /(^|-)2g$/i.test(String(conn.effectiveType || '')))) return false;
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
      return true;
    } catch { return false; }
  }
  async function prefetchFirstSegment(vodId) {
    const id = String(vodId || '').trim();
    if (!id || !auth || !auth.token || !canPrefetchFirstSegment()) return;
    if (segmentPrefetchCount >= SEGMENT_PREFETCH_MAX) return;
    const now = Date.now();
    if (now - (segmentPrefetchSeen.get(id) || 0) < 120000) return;
    segmentPrefetchSeen.set(id, now);
    if (segmentPrefetchSeen.size > 120) {
      for (const [k, t] of segmentPrefetchSeen) if (now - t > 120000) segmentPrefetchSeen.delete(k);
    }
    const text = await prefetchPlayback(id);
    if (!text || !String(text).trimStart().startsWith('#EXTM3U')) return;
    const line = String(text).split(/\r?\n/).find((l) => { const t = l.trim(); return t && !t.startsWith('#'); });
    if (!line) return;
    let segUrl = '';
    try {
      const watchPath = `/watch.m3u8?id=${encodeURIComponent(id)}&p=0`;
      const parsed = new URL(line.trim(), new URL(authLink(watchPath), location.href));
      // 只预取跨源 CDN 直链分片；本站 /vod-seg 代理分片不预取，避免重复占用 Worker 回源。
      if (parsed.origin === location.origin) return;
      segUrl = parsed.toString();
    } catch { return; }
    segmentPrefetchCount += 1;
    fetch(segUrl, { credentials: 'omit' })
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .catch(() => {});
  }

  async function openDetail(vodId) {
    modal.classList.remove('hidden');
    clear(modalCard);
    modalCard.appendChild(spinner());
    // 与详情请求并行预取首集清单：详情返回即可播放，移动端点击也能省掉串行等待。
    prefetchPlayback(vodId);
    // 桌面端在详情打开后继续预取首段分片（内部会等清单到手并做端侧/流量限制）。
    prefetchFirstSegment(vodId);
    try {
      const data = await api(`/api/vod/detail?ids=${encodeURIComponent(vodId)}`);
      const d = (Array.isArray(data.list) && data.list[0]) || data;
      renderModal(d);
      rememberHistory(vodId);
    } catch (e) {
      clear(modalCard);
      modalCard.appendChild(el('div', { style: 'padding:40px' }, [
        banner('err', `详情加载失败：${friendlyDetailError(e)}`),
        el('div', { style: 'margin-top:16px; text-align:center' }, [
          el('button', { class: 'btn', onclick: () => openDetail(vodId) }, '重试'),
        ]),
      ]));
    }
  }

  function renderModal(d) {
    clear(modalCard);
    const close = el('button', { class: 'modal-close', onclick: closeModal, 'aria-label': '关闭' }, '×');
    const head = el('div', { class: 'detail-head' });
    const poster = el('div', { class: 'detail-poster' });
    poster.style.backgroundImage = cssUrl(d.vod_pic || placeholderPoster(d));
    const info = el('div', { class: 'detail-info' }, [
      el('h2', {}, d.vod_name || '未命名'),
      el('div', { class: 'detail-meta' }, [
        d.type_name ? el('span', {}, `类型：${d.type_name}`) : null,
        d.vod_year ? el('span', {}, String(d.vod_year)) : null,
        d.vod_area ? el('span', {}, `地区：${d.vod_area}`) : null,
        d.vod_remarks ? el('span', {}, `备注：${d.vod_remarks}`) : null,
      ].filter(Boolean)),
      el('div', { class: 'detail-desc' }, d.vod_content ? d.vod_content.replace(/<[^>]+>/g, '') : '暂无简介'),
    ]);
    head.appendChild(poster);
    head.appendChild(info);
    modalCard.appendChild(close);
    modalCard.appendChild(head);

    const sources = parsePlaySources(d);
    const playWrap = el('div', { class: 'play-sources' });
    if (!sources.length) {
      playWrap.appendChild(banner('warn', '暂无可解析的播放源'));
    } else {
      playWrap.appendChild(el('h4', {}, '播放源'));
      sources.forEach((s, si) => {
        const grp = el('div', { class: 'source-group' }, [el('div', { class: 'src-name' }, s.name)]);
        const eps = el('div', { class: 'episodes' });
        s.episodes.forEach((ep, ei) => {
          // 网页播放走 /watch.m3u8（服务端改写清单+分片签名），播放器只接触本站域名；
          // TVBox / 客户端仍使用 detail 里的 /play.m3u8 直链。
          const rawUrl = String(ep.url || '');
          // 只放行 http/https 与同源相对路径：javascript:、data: 会被浏览器当脚本执行。
          if (!/^(https?:)?\//i.test(rawUrl)) return;
          eps.appendChild(el('button', { class: 'ep', type: 'button', title: rawUrl, onclick: () => {
            // 点播与直播同一套授权：未登录先弹授权；已登录授权有效直接在站内播放器播放。
            if (!auth) { openAuthModal('login', '暂未登陆账号'); return; }
            openVodPlayer(d, si, ei);
          } }, ep.name));
        });
        grp.appendChild(eps);
        playWrap.appendChild(grp);
      });
    }
    modalCard.appendChild(playWrap);

    // 详情渲染完成后补一次预取：覆盖从播放器返回详情等没有走 openDetail 的场景（同片 2 分钟内已去重）。
    prefetchPlayback(d && d.vod_id);
  }

  // ---- 网页点播播放器 ----
  // 站内播放：清单与分片都走本站 /watch.m3u8 代理，浏览器不接触上游域名。
  let vodPlayer = null;

  function destroyVodPlayer() {
    if (!vodPlayer) return;
    const { hls, video } = vodPlayer;
    vodPlayer = null;
    try { if (hls) hls.destroy(); } catch { /* 忽略 */ }
    try { if (video) { video.pause(); video.removeAttribute('src'); video.load(); } } catch { /* 忽略 */ }
  }

  function vodWatchUrl(rawUrl) {
    const url = String(rawUrl || '');
    if (!url) return '';
    if (url.startsWith('/play.m3u8')) return url.replace('/play.m3u8', '/watch.m3u8');
    // 详情里可能给的是带域名的绝对地址（PUBLIC_URL）：只保留路径与查询，
    // 改走本站 /watch.m3u8 代理，避免 302 暴露上游域名与混合内容拦截。
    try {
      const parsed = new URL(url, location.origin);
      if (/\/play\.m3u8$/.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/play\.m3u8$/, '/watch.m3u8');
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch { /* 非标准地址原样返回 */ }
    return url;
  }

  async function openVodPlayer(detail, sourceIndex, episodeIndex) {
    const sources = parsePlaySources(detail);
    if (!sources.length) { flash('暂无可解析的播放源', 'warn'); return; }
    const si = Math.min(Math.max(Number(sourceIndex) || 0, 0), sources.length - 1);
    const source = sources[si];
    const ei = Math.min(Math.max(Number(episodeIndex) || 0, 0), source.episodes.length - 1);
    const episode = source.episodes[ei];
    const watchUrl = vodWatchUrl(episode.url);
    if (!/^(https?:)?\//i.test(watchUrl)) { flash('该播放源地址无效', 'warn'); return; }

    destroyVodPlayer();
    modal.classList.remove('hidden');
    clear(modalCard);

    const player = el('div', { class: 'vod-player' });
    const status = el('p', { class: 'vod-player-status', role: 'status' }, '正在加载片源…');
    const video = el('video', { class: 'vod-player-video', controls: true, playsinline: true, autoplay: true, preload: 'auto' });
    const stage = el('div', { class: 'vod-player-stage' }, [video, status]);
    const title = el('h3', { class: 'vod-player-title' }, `${detail.vod_name || '未命名'} · ${episode.name}`);
    const head = el('div', { class: 'vod-player-head' }, [
      el('button', { class: 'btn ghost small', type: 'button', onclick: () => { destroyVodPlayer(); renderModal(detail); } }, '← 返回详情'),
      title,
      el('button', { class: 'modal-close vod-player-close', type: 'button', 'aria-label': '关闭播放器', onclick: closeModal }, '×'),
    ]);

    const sourceTabs = el('div', { class: 'vod-source-tabs', role: 'tablist' });
    const episodeWrap = el('div', { class: 'vod-episode-list' });
    const body = el('div', { class: 'vod-player-body' });

    player.appendChild(head);
    player.appendChild(stage);
    player.appendChild(body);
    modalCard.appendChild(player);

    function renderEpisodes(activeSource, activeEpisode) {
      clear(sourceTabs);
      clear(episodeWrap);
      if (sources.length > 1) {
        sources.forEach((s, i) => {
          sourceTabs.appendChild(el('button', {
            class: 'vod-source-tab' + (i === activeSource ? ' active' : ''),
            type: 'button',
            role: 'tab',
            'aria-selected': i === activeSource ? 'true' : 'false',
            onclick: () => switchTo(i, 0),
          }, s.name));
        });
      }
      const list = sources[activeSource].episodes;
      list.forEach((ep, i) => {
        episodeWrap.appendChild(el('button', {
          class: 'vod-episode' + (i === activeEpisode ? ' active' : ''),
          type: 'button',
          'aria-current': i === activeEpisode ? 'true' : 'false',
          onclick: () => switchTo(activeSource, i),
        }, ep.name));
      });
    }

    async function switchTo(nextSource, nextEpisode) {
      const s = sources[nextSource];
      if (!s || !s.episodes[nextEpisode]) return;
      const url = vodWatchUrl(s.episodes[nextEpisode].url);
      if (!/^(https?:)?\//i.test(url)) { flash('该播放源地址无效', 'warn'); return; }
      title.textContent = `${detail.vod_name || '未命名'} · ${s.episodes[nextEpisode].name}`;
      renderEpisodes(nextSource, nextEpisode);
      status.textContent = '正在加载片源…';
      await loadSource(url);
    }

    async function loadSource(url) {
      destroyVodPlayer();
      vodPlayer = { hls: null, video, token: Date.now() };
      const token = vodPlayer.token;
      try {
        // 优先用 hls.js（MSE）：部分 Chromium/Edge 的 canPlayType('application/vnd.apple.mpegurl')
        // 会返回 "maybe"，但实际 <video src=m3u8> 并不能播，会报 MEDIA_ERR_SRC_NOT_SUPPORTED。
        // 只有 hls.js 确实不支持（如 iOS Safari）时才退回浏览器原生 HLS。
        const Hls = await ensureHls();
        if (!vodPlayer || vodPlayer.token !== token) return;
        if (!Hls.isSupported()) {
          if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = url;
            video.addEventListener('loadedmetadata', () => {
              if (!vodPlayer || vodPlayer.token !== token) return;
              status.textContent = '';
              video.play().catch(() => { status.textContent = '点击画面开始播放'; });
            }, { once: true });
            video.addEventListener('error', () => {
              if (!vodPlayer || vodPlayer.token !== token) return;
              status.textContent = '片源暂时不可用，请稍后重试';
            }, { once: true });
            return;
          }
          status.textContent = '当前浏览器不支持 HLS 播放';
          return;
        }
        const hls = new window.Hls({
          manifestLoadingTimeOut: 45000,
          levelLoadingTimeOut: 20000,
          fragLoadingTimeOut: 60000,
          manifestLoadingMaxRetry: 4,
          levelLoadingMaxRetry: 3,
          fragLoadingMaxRetry: 4,
          maxBufferLength: 60,
        });
        vodPlayer.hls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!vodPlayer || vodPlayer.token !== token) return;
          status.textContent = '';
          video.play().catch(() => { status.textContent = '点击画面开始播放'; });
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          if (!data || !data.fatal || !vodPlayer || vodPlayer.token !== token) return;
          // 本站代理返回 401 = 会话过期/未授权：交回三态授权提示，不空转重试。
          if (data.response && data.response.code === 401) {
            destroyVodPlayer();
            const wasAuthed = Boolean(auth);
            auth = null;
            updateAuthButton();
            flash(wasAuthed ? '账号未授权，请重新登录或续期' : '暂未登陆账号，请登录后观看', 'warn');
            openAuthModal('login', wasAuthed ? '账号未授权' : '暂未登陆账号');
            return;
          }
          status.textContent = '片源暂时不可用，请稍后重试';
        });
        hls.loadSource(url);
        hls.attachMedia(video);
      } catch (e) {
        if (!vodPlayer || vodPlayer.token !== token) return;
        status.textContent = friendlyDetailError(e);
      }
    }

    body.appendChild(sourceTabs);
    body.appendChild(el('p', { class: 'vod-player-hint' }, '选集'));
    body.appendChild(episodeWrap);
    renderEpisodes(si, ei);
    await loadSource(watchUrl);
  }

  function closeModal() {
    destroyVodPlayer();
    modal.classList.add('hidden');
  }

  // ---- 登录 / 注册 / 账号面板 ----
  function authField(label, input) {
    return el('label', { class: 'auth-field' }, [el('span', {}, label), input]);
  }

  function openAuthModal(mode = 'login', notice = '') {
    modal.classList.remove('hidden');
    let tab = mode === 'register' ? 'register' : 'login';
    const err = el('p', { class: 'auth-error' });
    if (notice) err.textContent = notice;

    const build = () => {
      clear(modalCard);
      const tabs = el('div', { class: 'auth-tabs' }, [
        el('button', { type: 'button', class: `auth-tab${tab === 'login' ? ' active' : ''}`, onclick: () => { tab = 'login'; build(); } }, '登录'),
        el('button', { type: 'button', class: `auth-tab${tab === 'register' ? ' active' : ''}`, onclick: () => { tab = 'register'; build(); } }, '注册'),
      ]);
      const username = el('input', { autocomplete: 'username', placeholder: '3-20 位字母、数字或下划线', maxlength: '20' });
      const password = el('input', {
        type: 'password',
        autocomplete: tab === 'login' ? 'current-password' : 'new-password',
        placeholder: '至少 6 位',
        maxlength: '72',
      });
      const children = [
        el('div', { class: 'auth-brand' }, [
          el('span', { class: 'auth-logo' }, [el('img', { src: '/logo.png', alt: '' })]),
          el('div', { class: 'auth-brand-text' }, [
            el('h3', { class: 'auth-title' }, '需要授权，未授权不可用'),
            el('p', { class: 'auth-sub' }, tab === 'login' ? '请登录授权账号，解锁完整片库与直播' : '注册并验证邮箱，即享 7 天免费体验；续期激活码在个人中心填写'),
          ]),
        ]),
        tabs,
        el('a', { class: 'sso-btn', href: SSO_LOGIN_URL }, [
          el('span', { class: 'sso-mark' }, 'ID'),
          el('span', {}, '使用 AICLAW ID 统一账号登录'),
        ]),
        el('div', { class: 'auth-divider' }, '或使用本站账号'),
        authField('用户名', username),
        authField('密码', password),
      ];
      let confirm = null;
      let email = null;
      let emailCode = null;
      let sendBtn = null;
      let codeHint = null;
      let cooldownTimer = null;
      let pendingEmail = '';
      const startCooldown = (seconds = 60) => {
        if (!sendBtn) return;
        clearInterval(cooldownTimer);
        let left = seconds;
        sendBtn.disabled = true;
        sendBtn.textContent = `${left}s`;
        cooldownTimer = setInterval(() => {
          left -= 1;
          if (left <= 0) {
            clearInterval(cooldownTimer);
            cooldownTimer = null;
            sendBtn.disabled = false;
            sendBtn.textContent = '重新发送';
          } else {
            sendBtn.textContent = `${left}s`;
          }
        }, 1000);
      };
      if (tab === 'register') {
        confirm = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再次输入密码', maxlength: '72' });
        email = el('input', { type: 'email', autocomplete: 'email', placeholder: '用于接收验证邮件', maxlength: '120' });
        emailCode = el('input', { placeholder: '6 位邮箱验证码', maxlength: '6', inputmode: 'numeric', autocomplete: 'one-time-code' });
        sendBtn = el('button', { class: 'btn small ghost', type: 'button' }, '获取验证码');
        codeHint = el('p', { class: 'auth-hint' }, '请先填写邮箱并获取 6 位验证码，验证完成后自动开通 7 天免费体验；续期激活码在个人中心填写。');
        children.push(
          authField('确认密码', confirm),
          authField('邮箱', email),
          authField('邮箱验证码', el('div', { class: 'auth-code-row' }, [emailCode, sendBtn])),
          codeHint,
        );
      }
      const submit = el('button', { class: 'btn auth-submit', type: 'submit' }, tab === 'login' ? '登录' : '注册并发送验证码');
      children.push(submit, err);
      if (oauthConfig.google || oauthConfig.github) {
        children.push(el('div', { class: 'auth-divider' }, '或使用第三方账号'));
        const row = el('div', { class: 'oauth-row' });
        if (oauthConfig.google) {
          row.appendChild(el('a', { class: 'oauth-btn', href: '/api/auth/oauth/google/start' }, [
            el('span', { class: 'oauth-mark google' }, 'G'), 'Google',
          ]));
        }
        if (oauthConfig.github) {
          row.appendChild(el('a', { class: 'oauth-btn', href: '/api/auth/oauth/github/start' }, [
            el('span', { class: 'oauth-mark github' }, 'GH'), 'GitHub',
          ]));
        }
        children.push(row);
      }
      const finishLogin = (data, successMessage = '') => {
        auth = { ...data.account, cards: data.cards || [], token: data.token };
        updateAuthButton();
        if (!isActivated(auth)) {
          flash(successMessage ? '邮箱验证成功，请在个人中心填写激活码激活账号' : '账号未激活或已过期，请在个人中心填写激活码');
          openAccountModal();
          return;
        }
        closeModal();
        if (successMessage) flash(successMessage);
        if (state.view === 'tvbox') renderTvbox();
        else if (state.view === 'home') renderHome();
      };
      const sendCode = async () => {
        err.textContent = '';
        if (!pendingEmail) {
          if (!username.value.trim()) throw new Error('请输入用户名');
          if (!password.value) throw new Error('请输入密码');
          if (password.value !== confirm.value) throw new Error('两次输入的密码不一致');
          if (!email.value.trim()) throw new Error('请输入邮箱');
          const data = await api('/api/auth/register', {
            method: 'POST',
            body: { username: username.value.trim(), password: password.value, email: email.value.trim() },
          });
          if (!data.needsVerification) {
            clearInterval(cooldownTimer);
            finishLogin(data);
            return;
          }
          pendingEmail = data.email || email.value.trim();
          [username, password, confirm, email].forEach((input) => { input.disabled = true; });
          submit.textContent = '验证邮箱并完成注册';
          codeHint.textContent = `验证码已发送至 ${pendingEmail}，30 分钟内有效；请输入 6 位验证码完成注册，也可直接点击邮件里的一键验证链接。`;
          if (data.devCode) {
            emailCode.value = data.devCode;
            codeHint.textContent += `（开发模式验证码：${data.devCode}）`;
          }
          startCooldown(60);
          emailCode.focus();
          return;
        }
        const data = await api('/api/auth/resend-verification', { method: 'POST', body: { email: pendingEmail } });
        if (data.devCode) {
          emailCode.value = data.devCode;
          codeHint.textContent = `验证邮件已重新发送（开发模式验证码：${data.devCode}）。`;
        } else {
          codeHint.textContent = `验证邮件已重新发送至 ${pendingEmail}，请查收（也请检查垃圾邮件箱）。`;
        }
        startCooldown(60);
      };
      if (tab === 'register') {
        sendBtn.addEventListener('click', async () => {
          if (sendBtn.disabled) return;
          err.textContent = '';
          const previous = sendBtn.textContent;
          sendBtn.disabled = true;
          try {
            await sendCode();
          } catch (error) {
            err.textContent = error.message;
            if (error.code === 'EMAIL_SEND_FAILED' && error.email && !pendingEmail) {
              pendingEmail = error.email;
              [username, password, confirm, email].forEach((input) => { input.disabled = true; });
              submit.textContent = '验证邮箱并完成注册';
              codeHint.textContent = `账号已创建，但验证邮件发送失败；请点击「获取验证码」重新发送至 ${pendingEmail}。`;
              sendBtn.disabled = false;
              sendBtn.textContent = '重新发送';
            } else if (!cooldownTimer) {
              sendBtn.disabled = false;
              sendBtn.textContent = previous;
            }
          }
        });
      }
      const form = el('form', { class: 'auth-form' }, children);
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        err.textContent = '';
        submit.disabled = true;
        try {
          let data;
          if (tab === 'register') {
            if (!pendingEmail) {
              await sendCode();
              return;
            }
            const codeValue = emailCode.value.trim();
            if (!/^\d{6}$/.test(codeValue)) throw new Error('请输入 6 位邮箱验证码');
            data = await api('/api/auth/verify-email', { method: 'POST', body: { email: pendingEmail, code: codeValue } });
            clearInterval(cooldownTimer);
            finishLogin(data, '邮箱验证成功，已开通 7 天免费体验');
            return;
          } else {
            data = await api('/api/auth/login', {
              method: 'POST',
              body: { username: username.value.trim(), password: password.value },
            });
          }
          finishLogin(data);
        } catch (error) {
          if (error.code === 'EMAIL_UNVERIFIED') {
            openVerifyModal(error.email || (email && email.value.trim()) || '');
            return;
          }
          err.textContent = error.message;
        } finally {
          submit.disabled = false;
        }
      });
      modalCard.appendChild(el('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭', onclick: closeModal }, '×'));
      modalCard.appendChild(form);
      setTimeout(() => username.focus(), 30);
    };
    build();
  }

  // 账号中心「我的授权码」：默认只读置灰，点「修改」变为可编辑（保存/取消后回到置灰）。
function accountCenterCards() {
    const wrap = el('div', {});
    const cards = auth.cards || [];
    if (!cards.length) {
      // 空状态用醒目卡片呈现，避免深色底上一行灰字看起来像空白
      wrap.appendChild(el('div', { class: 'acct-empty' }, [
        el('p', { class: 'acct-empty-title' }, '未开通 · 暂无授权码'),
        el('p', { class: 'acct-empty-desc' }, '购买或支付成功后系统会自动发放并绑定授权码；手动输入授权码续期后也会显示在这里。'),
      ]));
    }
    for (const card of cards) {
      const readView = (value) => el('div', { class: 'card-item' }, [
        el('span', { class: 'code readonly', title: '只读展示，点「修改」后可编辑' }, value),
        el('button', {
          class: 'btn small ghost',
          type: 'button',
          onclick: () => {
            readOnly.replaceWith(editView);
            input.focus();
            input.select();
          },
        }, '修改'),
      ]);
      const input = el('input', { class: 'card-input', value: card.code, maxlength: '64' });
      const editView = el('div', { class: 'card-item editing' }, [
        input,
        el('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            const value = input.value.trim();
            if (!value) { return; }
            try {
              const result = await api(`/api/auth/cards/${card.id}`, { method: 'PATCH', body: { code: value } });
              if (Array.isArray(result.cards)) auth.cards = result.cards;
              editView.replaceWith(readView(result.code));
            } catch { /* 保存失败保持编辑态，用户可重试 */ }
          },
        }, '保存'),
        el('button', { class: 'btn small ghost', type: 'button', onclick: () => editView.replaceWith(readOnly) }, '取消'),
      ]);
      const readOnly = readView(card.code);
      wrap.appendChild(readOnly);
    }
    return wrap;
  }

  async function openAccountModal() {
    if (!auth) { openAuthModal('login'); return; }
    modal.classList.remove('hidden');
    clear(modalCard);
    // 打开面板时拉一次最新数据，保证授权码与到期时间是最新的
    try {
      // 直连 fetch 绕开 api() 的同 URL 去重：支付成功后刷新可能有并发的旧 Promise，
      // 命中去重会把刚续期后的卡密覆盖回旧数据。
      const res = await fetch('/api/auth/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const me = await res.json();
      auth = { ...me.account, cards: me.cards || [], token: auth.token || me.token };
    } catch (error) { flash(error.message || '账号信息加载失败，显示的是缓存数据', 'warn'); }
    const activated = isActivated(auth);
    const expired = auth.status === 'active' && !auth.permanent && Boolean(auth.expiresAt) && Number(auth.daysLeft) <= 0;
    const statusText = auth.status !== 'active' ? '已停用' : activated ? '正常' : expired ? '已过期' : '未激活';
    const cards = auth.cards || [];
    const planBadge = auth.permanent
      ? { text: '永久会员', cls: 'gold' }
      : expired
        ? { text: '已过期', cls: 'hot' }
        : auth.expiresAt
          ? (auth.daysLeft <= 3 ? { text: '即将到期', cls: 'hot' } : { text: '有效会员', cls: 'teal' })
          : { text: '未开通', cls: 'muted' };
    const leftDaysText = auth.permanent ? '永久' : auth.expiresAt ? `${auth.daysLeft} 天` : '—';
    const expiryText = auth.permanent
      ? '永久有效'
      : auth.expiresAt
        ? `到期时间：${new Date(auth.expiresAt).toLocaleString()}（剩 ${auth.daysLeft} 天）`
        : '未激活（填写激活码后立即激活）';
    const expiryValueCls = auth.permanent ? 'permanent' : (auth.expiresAt && auth.daysLeft <= 3 ? 'warn' : '');
    const subText = [
      auth.id ? `ID ${auth.id}` : '',
      auth.createdAt ? `加入于 ${new Date(auth.createdAt).toLocaleDateString()}` : '',
    ].filter(Boolean).join(' · ');
    // 已激活的会员不再展示授权码明文，减少卡密泄露面。
    const renew = el('input', { placeholder: activated ? '输入新授权码/激活码，保存后自动续期' : '输入激活码，激活后即可使用片库与直播', maxlength: '64' });
    const err = el('p', { class: 'auth-error' });
    // 续期 / 激活：未激活或已过期账号置顶展示激活入口，激活后放在底部用于续期
    const renewBlock = el('div', { class: 'acct-block' }, [
      el('h4', { class: 'acct-block-title' }, activated ? '输入授权码续期' : '填写激活码激活账号'),
      activated ? null : el('p', { class: 'auth-hint' }, '账号尚未激活或已过期：输入站长提供的激活码，保存后立即开通授权。'),
      el('div', { class: 'acct-renew-row' }, [
        renew,
        el('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            err.textContent = '';
            try {
              const data = await api('/api/auth/renew', { method: 'POST', body: { code: renew.value.trim() } });
              auth = { ...data.account, cards: data.cards || [], token: auth.token };
              renew.value = '';
              flash(activated ? '续期成功' : '激活成功，已开通授权');
              openAccountModal();
              if (state.view === 'tvbox') renderTvbox();
              else if (state.view === 'home') renderHome();
            } catch (error) {
              err.textContent = error.message;
            }
          },
        }, activated ? '保存并续期' : '激活账号'),
      ]),
      err,
    ]);
    modalCard.appendChild(el('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭', onclick: closeModal }, '×'));
    modalCard.appendChild(el('div', { class: 'acct-view' }, [
      // 头部：渐变头像 + 账号名 + 徽章 + 账号元信息
      el('div', { class: 'acct-head' }, [
        el('div', { class: 'acct-avatar' }, (auth.username || '趣').slice(0, 1)),
        el('div', { class: 'acct-id' }, [
          el('h3', { class: 'acct-name' }, auth.username || '未命名账号'),
          subText ? el('p', { class: 'acct-sub' }, subText) : null,
          el('div', { class: 'acct-tags' }, [
            el('span', { class: `acct-badge ${activated ? 'teal' : 'muted'}` }, statusText),
            el('span', { class: `acct-badge ${planBadge.cls}` }, planBadge.text),
          ]),
        ]),
      ]),
      // 数据三宫格：会员状态 / 剩余时长 / 授权码数量
      el('div', { class: 'acct-stats' }, [
        el('div', { class: 'acct-stat' }, [
          el('span', { class: 'acct-stat-label' }, '会员状态'),
          el('strong', { class: `acct-stat-value ${activated ? 'teal' : 'muted'}` }, statusText),
        ]),
        el('div', { class: 'acct-stat' }, [
          el('span', { class: 'acct-stat-label' }, '剩余时长'),
          el('strong', { class: `acct-stat-value ${expiryValueCls}` }, leftDaysText),
        ]),
        el('div', { class: 'acct-stat' }, [
          el('span', { class: 'acct-stat-label' }, '授权码'),
          el('strong', { class: 'acct-stat-value' }, `${cards.length} 个`),
        ]),
      ]),
      // 会员有效期横幅
      el('div', { class: 'acct-status' }, [
        el('span', { class: 'acct-status-label' }, '会员有效期'),
        el('span', { class: `acct-status-value ${expiryValueCls}` }, expiryText),
      ]),
      // 未激活/已过期：激活入口置顶
      activated ? null : renewBlock,
      // 我的授权码（只读置灰，点「修改」可编辑）；已激活后隐藏，仅保留续期入口
      activated ? null : el('div', { class: 'acct-block' }, [
        el('h4', { class: 'acct-block-title' }, '我的授权码'),
        accountCenterCards(),
      ]),
      // 已激活账号的续期入口
      activated ? renewBlock : null,
      el('div', { class: 'acct-foot' }, [
        el('button', {
          class: 'btn small ghost',
          type: 'button',
          onclick: async () => {
            try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* 忽略 */ }
            auth = null;
            updateAuthButton();
            closeModal();
            if (state.view === 'tvbox') renderTvbox();
            if (state.view === 'home') renderHome();
          },
        }, '退出登录'),
      ]),
    ]));
  }
  // 邮箱验证：输入邮件里的 6 位验证码，或点击邮件链接完成验证。
  function openVerifyModal(email, devCode = '') {
    modal.classList.remove('hidden');
    clear(modalCard);
    const target = email || '';
    const code = el('input', { placeholder: '6 位验证码', maxlength: '6', inputmode: 'numeric', autocomplete: 'one-time-code' });
    if (devCode) code.value = devCode;
    const err = el('p', { class: 'auth-error' });
    const hint = el('p', { class: 'auth-hint' },
      `验证邮件已发送至 ${target || '你的邮箱'}，30 分钟内有效；也可直接点击邮件里的一键验证链接。`);
    if (devCode) hint.textContent += `（开发模式验证码：${devCode}）`;
    const submit = el('button', { class: 'btn auth-submit', type: 'submit' }, '验证并登录');
    const resend = el('button', { class: 'btn small ghost', type: 'button' }, '重新发送验证邮件');
    const form = el('form', { class: 'auth-form' }, [
      el('h3', { class: 'auth-title' }, '验证邮箱'),
      authField('邮箱', el('code', { class: 'auth-token' }, target || '未提供邮箱')),
      authField('验证码', code),
      hint,
      submit,
      resend,
      err,
    ]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      err.textContent = '';
      submit.disabled = true;
      try {
        const data = await api('/api/auth/verify-email', { method: 'POST', body: { email: target, code: code.value.trim() } });
        auth = { ...data.account, cards: data.cards || [], token: data.token };
        updateAuthButton();
        if (!isActivated(auth)) {
          flash('邮箱验证成功，请在个人中心填写激活码激活账号');
          openAccountModal();
          return;
        }
        closeModal();
        flash('邮箱验证成功，已登录');
        if (state.view === 'tvbox') renderTvbox();
        else if (state.view === 'home') renderHome();
      } catch (error) {
        err.textContent = error.message;
      } finally {
        submit.disabled = false;
      }
    });
    resend.addEventListener('click', async () => {
      err.textContent = '';
      resend.disabled = true;
      try {
        const data = await api('/api/auth/resend-verification', { method: 'POST', body: { email: target } });
        if (data.devCode) {
          code.value = data.devCode;
          hint.textContent = `验证邮件已重新发送（开发模式验证码：${data.devCode}）。`;
        } else {
          hint.textContent = '验证邮件已重新发送，请查收（也请检查垃圾邮件箱）。';
        }
      } catch (error) {
        err.textContent = error.message;
      } finally {
        resend.disabled = false;
      }
    });
    modalCard.appendChild(el('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭', onclick: closeModal }, '×'));
    modalCard.appendChild(form);
    setTimeout(() => code.focus(), 30);
  }

  modal.addEventListener('click', (e) => { if (e.target.dataset.close !== undefined) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // ---- 电视直播：多源频道、HLS 播放与线路自动切换 ----
  const liveState = {
    group: '', feature: '', wd: '', pg: 1, size: 60, pagecount: 1, total: 0, totalAll: 0,
    groups: [], subGroups: [], features: [], channels: [], current: null, lineIndex: 0,
    hls: null, retryTimer: null, watchdog: null, videoCheck: null, stallTimer: null, hlsRetry: 0, failNoted: false, token: 0, request: 0, lineOrder: [],
    health: new Map(), // channel.id → 首线路是否可用（会话内缓存，避免翻页重复探测）
    probeResults: {}, // lineIndex → 线路探测三态：'alive' / 'dead' / 'unknown'；供选线、切线与线路面板标注使用
    probeStart: 0, // 本轮线路探测开始时间：超过 12 秒没结果就不再显示「检测中」
    probeStrikes: {}, // lineIndex → 连续 unknown 次数：达到上限转「检测失败」，停止自动复探并提供手动重试
    probeTimer: null,
    reprobeTimer: null, // 待确认线路后台周期复探定时器；切频道/停止播放即清除
    autoSwitchTried: new Set(), // 自动换台已试过的频道 id：一轮试完再从头循环
    directResults: {}, // lineIndex → 浏览器能否直连上游（探通 CORS 且线路可用）
  };
  // 已出画的线路原地恢复的最大连续次数：推不动超过这个次数才换线。
  const LIVE_RECOVER_MAX = 3;
  // 冷启动占位：服务端首次采集还没完成时会回 collecting，前端自动轮询，直到拿到真实数据。
  let liveWarmTimer = null;
  let liveWarmTries = 0;
  let hlsLoader = null;

  function liveStatus(text) {
    const node = document.getElementById('liveStatus');
    if (node) node.textContent = text;
  }

  // 直播探活/播放走 fetch 与 hls.js，不经过 api()，401 不会自动弹登录框：
  // 会话过期后所有探测都 401，线路只会一直「待确认」且没有任何授权提示。
  // 统一在这里清掉过期会话并弹授权框；每轮播放只弹一次，避免重复重建表单。
  let liveAuthPrompted = false;
  function noteLiveUnauthorized() {
    if (noteLiveNotActivated()) return;
    const wasAuthed = Boolean(auth);
    auth = null;
    updateAuthButton();
    if (liveAuthPrompted) return;
    liveAuthPrompted = true;
    liveStatus(wasAuthed ? '账号未授权：请重新登录或续期后再观看直播' : '暂未登陆账号：直播需要授权，未授权不可用');
    openAuthModal('login', wasAuthed ? '账号未授权' : '暂未登陆账号');
  }
  function noteLiveNotActivated() {
    if (!(auth && auth.status === 'active' && !isActivated(auth))) return false;
    liveStatus('账号未激活或已过期：请在个人中心填写激活码后再观看直播');
    if (modal.classList.contains('hidden')) openAccountModal();
    return true;
  }

  function stopLivePlayback() {
    liveState.token += 1;
    clearTimeout(liveState.retryTimer);
    clearTimeout(liveState.watchdog);
    clearTimeout(liveState.videoCheck);
    clearTimeout(liveState.stallTimer);
    liveState.videoCheck = null;
    liveState.stallTimer = null;
    liveState.hlsRetry = 0;
    clearTimeout(liveState.probeTimer);
    liveState.probeTimer = null;
    clearTimeout(liveState.reprobeTimer);
    liveState.reprobeTimer = null;
    liveState.retryTimer = null;
    liveState.watchdog = null;
    if (liveState.hls) {
      try { liveState.hls.destroy(); } catch {}
      liveState.hls = null;
    }
    const video = document.getElementById('liveVideo');
    if (video) {
      video.onerror = null;
      video.onplaying = null;
      video.onloadedmetadata = null;
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
  }

  // hls.js 自托管在同源 /hls.min.js：jsdelivr 在国内访问慢且不稳定，首播现拉经常几秒到失败；
  // 同源还省一次 DNS+TLS，失败时才回退 CDN。
  const HLS_LOCAL_SRC = '/hls.min.js';
  const HLS_CDN_SRC = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.20/dist/hls.min.js';

  function loadScriptSrc(src, timeout) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => { script.remove(); reject(new Error('播放器组件加载超时')); }, timeout);
      script.onload = () => { clearTimeout(timer); window.Hls ? resolve(window.Hls) : reject(new Error('播放器组件不可用')); };
      script.onerror = () => { clearTimeout(timer); script.remove(); reject(new Error('播放器组件加载失败')); };
      script.src = src;
      document.head.appendChild(script);
    });
  }

  function ensureHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoader) return hlsLoader;
    hlsLoader = loadScriptSrc(HLS_LOCAL_SRC, 10000)
      .catch(() => loadScriptSrc(HLS_CDN_SRC, 15000));
    return hlsLoader;
  }

  // 判断浏览器能否解码某个视频编码。IPTV 里常见 H.265/10bit H.264，浏览器只解出音轨时
  // 表现为「有声音没画面」并卡在加载框，所以播放前先按 CODECS 预检。
  function videoCodecSupported(codec) {
    if (!codec || !window.MediaSource || typeof window.MediaSource.isTypeSupported !== 'function') return true;
    try { return window.MediaSource.isTypeSupported(`video/mp4;codecs="${codec}"`); } catch { return true; }
  }

  function levelVideoCodec(level) {
    const attrs = (level && level.attrs) || {};
    const declared = String(attrs.CODECS || '').split(',').map((c) => c.trim())
      .find((c) => /^(avc|hvc|hev|vp0?8|vp0?9|av01|mp4v)/i.test(c));
    return String((level && level.videoCodec) || declared || '').toLowerCase();
  }

  function updateLiveActive() {
    document.querySelectorAll('.live-channel').forEach((node) => {
      node.classList.toggle('active', Boolean(liveState.current) && node.dataset.id === liveState.current.id);
    });
    document.querySelectorAll('.live-line').forEach((node) => {
      node.classList.toggle('active', Number(node.dataset.line) === liveState.lineIndex);
    });
  }

  function failLiveLine(channel, index, token, message) {
    if (token !== liveState.token || liveState.retryTimer) return;
    clearTimeout(liveState.watchdog);
    if (!liveState.failNoted) {
      liveState.failNoted = true;
      const failed = channel.lines[index];
      noteLiveHealth(failed && failed.url, false);
    }
    // 失败回写区分原因：编码/音频轨等确定性不可播才标「失效」；
    // 超时、断连、慢源等网络抖动不覆盖探活结论，降为「待确认」，避免把慢活线误判死。
    const fatalCodec = /编码|音频轨|H\.265|只有声音|不支持/.test(message || '');
    if (fatalCodec) liveState.probeResults[index] = 'dead';
    else if (liveState.probeResults[index] !== 'alive') liveState.probeResults[index] = 'unknown';
    applyLineHealthMarks();
    // 优先切到后台探测已验证可用的线路；其次切还没被判死的线路；全部判死则换台。
    const alive = liveState.probeResults || {};
    const order = liveState.lineOrder && liveState.lineOrder.length ? liveState.lineOrder : channel.lines.map((_, i) => i);
    const pos = order.indexOf(index);
    let next = -1;
    for (let k = pos + 1; k < order.length; k += 1) {
      if (alive[order[k]] === 'alive') { next = order[k]; break; }
    }
    if (next < 0) {
      for (let k = pos + 1; k < order.length; k += 1) {
        if (alive[order[k]] !== 'dead') { next = order[k]; break; }
      }
    }
    if (next >= 0 && next < channel.lines.length) {
      liveStatus(`${message}，即将切换线路 ${next + 1}…`);
      liveState.retryTimer = setTimeout(() => {
        liveState.retryTimer = null;
        // 切线要作废旧线路的在途回调，并重开复探（stopLivePlayback 会清掉复探定时器）。
        stopLivePlayback();
        loadLiveLine(channel, next);
        scheduleReprobe(channel, liveState.token);
      }, 800);
    } else {
      // 本频道线路全部用尽：自动切到列表里的下一个频道并循环，直到找到能播的节目。
      switchToNextLiveChannel(channel, message, token);
    }
  }

  // 全线路不可用时自动换台：从当前频道往后找下一个没试过的频道；整轮试完就清空记录重新循环。
  // 用户手动选台会清空 autoSwitchTried，因此手动操作始终优先，不会被自动换台覆盖。
  function switchToNextLiveChannel(channel, message, token) {
    // 会话已过期：自动换台只会每个台都 401 并反复重建登录表单，直接停下等重新登录。
    if (!auth) { if (!liveAuthPrompted) liveStatus('暂未登陆账号或账号未授权：请先登录账号'); return; }
    const list = liveState.channels || [];
    if (!list.length) {
      liveStatus(`${channel.name} 全部线路暂不可用（${message}）。`);
      return;
    }
    const idx = list.findIndex((item) => item.id === channel.id);
    let next = null;
    for (let k = 1; k <= list.length; k += 1) {
      const cand = list[((idx >= 0 ? idx : -1) + k) % list.length];
      if (cand && !liveState.autoSwitchTried.has(cand.id)) { next = cand; break; }
    }
    if (!next) {
      // 一轮频道全部试过：清空记录再来一轮，保证始终能找到可播节目。
      liveState.autoSwitchTried = new Set();
      next = list[((idx >= 0 ? idx : -1) + 1) % list.length];
    }
    if (!next) return;
    liveState.autoSwitchTried.add(channel.id);
    liveState.autoSwitchTried.add(next.id);
    liveStatus(`${channel.name} 全部线路不可用（${message}），自动切换到 ${next.name}…`);
    liveState.retryTimer = setTimeout(() => {
      liveState.retryTimer = null;
      if (token !== liveState.token) return; // 用户已手动切台或关闭播放
      selectLiveChannel(next, { auto: true });
    }, 1200);
  }

  // HTTPS 页面上把 HTTP 直播清单包一层同源代理，避免浏览器混合内容拦截。
  function liveProxy(origUrl) {
    if (!origUrl) return '';
    // m3u8 清单走代理改写分片 URL；非 m3u8 直连
    if (/\.m3u8(?:[?#]|$)/i.test(origUrl)) return `/live-proxy.m3u8?url=${encodeURIComponent(origUrl)}`;
    return origUrl;
  }

  // 「有声音没画面」兜底：清单没写 CODECS 时预检无从判断，播放 8 秒后仍拿不到视频尺寸
  // （但数据已能正常播放）就判定视频轨不可解码，自动切下一条线路。
  function watchLiveFrames(video, channel, index, token) {
    clearTimeout(liveState.videoCheck);
    liveState.videoCheck = setTimeout(() => {
      if (token !== liveState.token || liveState.lineIndex !== index) return;
      if (video.videoWidth > 0 || video.readyState < 2) return;
      failLiveLine(channel, index, token, '只有声音没有画面（视频编码可能不被支持）');
    }, 8000);
  }

  async function loadLiveLine(channel, index) {
    if (!channel || !channel.lines[index]) return;
    // 播放代次由调用方自增：这里再自增会让 startLivePlayback 刚捕获的 token 当场过期，
    // 首播后的剩余线路探测与后台复探都会被判成"已失效"而永不生效。
    const token = liveState.token;
    liveState.current = channel;
    liveState.lineIndex = index;
    liveState.hlsRetry = 0;
    liveState.failNoted = false;
    updateLiveActive();
    const line = channel.lines[index];
    const video = document.getElementById('liveVideo');
    if (!video) return;
    let hasPlayed = false; // 本条线路是否已经真正出画（起播阶段与播放中要区别对待）
    let recoverTries = 0; // 已出画后原地恢复的连续失败次数
    // 已出画的线路遇到抖动只做原地恢复：跳到直播边缘 + startLoad，3 秒后看进度是否推进；
    // 推进即继续播这条线，连续 LIVE_RECOVER_MAX 次推不动才换线，避免正常缓冲被误判成线路故障。
    const recoverLiveLine = (reason) => {
      if (token !== liveState.token || liveState.retryTimer) return;
      if (!hasPlayed || recoverTries >= LIVE_RECOVER_MAX) {
        failLiveLine(channel, index, token, reason);
        return;
      }
      recoverTries += 1;
      clearTimeout(liveState.watchdog);
      clearTimeout(liveState.stallTimer);
      const before = video.currentTime || 0;
      try {
        const seekable = video.seekable;
        if (seekable && seekable.length) video.currentTime = Math.max(seekable.end(seekable.length - 1), 0);
      } catch { /* Safari 在极端情况下会抛 InvalidStateError，忽略 */ }
      try { if (liveState.hls) liveState.hls.startLoad(); } catch { /* 已销毁时忽略 */ }
      liveStatus(`线路 ${index + 1} 短暂波动，正在原地恢复…（第 ${recoverTries}/${LIVE_RECOVER_MAX} 次）`);
      setTimeout(() => {
        if (token !== liveState.token || liveState.lineIndex !== index) return;
        const advanced = video.currentTime > before + 0.05 || video.readyState >= 3;
        if (!advanced) { recoverLiveLine(reason); return; }
        recoverTries = 0;
        liveStatus(`已恢复 · 线路 ${index + 1}`);
        armLiveStall();
      }, 3000);
    };
    const empty = document.getElementById('livePlayerEmpty');
    if (empty) empty.classList.add('hidden');
    const secure = location.protocol === 'https:';
    // 直连优先：探通过的 HTTPS 线路直接让浏览器拉上游清单——不占本站带宽、少一跳更快更稳。
    // 探不通（源站无 CORS / 防盗链 / 证书问题）就用同源代理。
    // HTTP 线路在 HTTPS 页面会被混合内容强制拦截，只能走代理。
    const canDirect = secure && liveState.directResults[index] === true;
    let viaProxy = !canDirect;
    const sourceUrl = () => (viaProxy ? liveProxy(line.url) : line.url);
    liveStatus(`正在连接线路 ${index + 1} · ${line.source || '直播源'}${viaProxy && secure ? '（本站代理）' : ''}…`);
    liveState.watchdog = setTimeout(() => failLiveLine(channel, index, token, '连接超时'), 20000);
    video.onplaying = () => {
      if (token !== liveState.token) return;
      hasPlayed = true;
      liveState.hlsRetry = 0;
      recoverTries = 0;
      clearTimeout(liveState.watchdog);
      clearTimeout(liveState.stallTimer);
      noteLiveHealth(line.url, true);
      liveState.probeResults[index] = 'alive';
      applyLineHealthMarks();
      liveStatus(`正在播放 · 线路 ${index + 1} · ${line.source || '直播源'}${video.muted ? '（默认静音，可手动取消）' : ''}`);
      watchLiveFrames(video, channel, index, token);
    };
    video.onloadedmetadata = () => {
      if (token !== liveState.token) return;
      clearTimeout(liveState.watchdog);
    };
    video.onerror = () => {
      // 直连被浏览器/源站拒绝时，改走本站代理再试一次；只回退一次，避免来回打转。
      if (!hasPlayed && retryViaProxy('直连被源站拒绝')) return;
      // 已经出过画的线路先原地恢复，起播阶段才直接换线。
      if (hasPlayed) { recoverLiveLine('播放中断'); return; }
      failLiveLine(channel, index, token, '播放失败');
    };

    // 卡顿自愈：直播流抖动时先跳到直播边缘并重新拉流，10 秒仍无进展才换线路，
    // 避免一有网络波动就整条线路重连（hls.js 官方推荐的 recover 思路）。
    const armLiveStall = () => {
      if (token !== liveState.token) return;
      clearTimeout(liveState.stallTimer);
      liveState.stallTimer = setTimeout(() => {
        if (token !== liveState.token || liveState.lineIndex !== index) return;
        if (video.paused || video.ended || video.readyState >= 3) return;
        try {
          const seekable = video.seekable;
          if (seekable && seekable.length) video.currentTime = Math.max(seekable.end(seekable.length - 1), 0);
        } catch { /* Safari 在极端情况下会抛 InvalidStateError，忽略 */ }
        try { if (liveState.hls) liveState.hls.startLoad(); } catch { /* 已销毁时忽略 */ }
        liveStatus(`线路 ${index + 1} 画面卡顿，正在恢复到直播最新位置…`);
        clearTimeout(liveState.stallTimer);
        liveState.stallTimer = setTimeout(() => {
          if (token !== liveState.token || liveState.lineIndex !== index) return;
          if (video.paused || video.readyState >= 2) return;
          // 慢源回直播边缘后重新拉分片经常超过 10 秒，这里不再直接换线，改为原地恢复。
          recoverLiveLine('画面长时间卡住');
        }, 10000);
      }, 10000);
    };
    video.onwaiting = armLiveStall;
    video.onstalled = armLiveStall;

    // 直连失败回落同源代理：源站无 CORS / 防盗链 / 证书问题时改走本站代理再试一次。
    // 只回退一次，避免直连与代理之间来回打转。
    function retryViaProxy(reason) {
      if (viaProxy || !canDirect) return false;
      viaProxy = true;
      liveState.hlsRetry = 0;
      clearTimeout(liveState.watchdog);
      liveState.watchdog = setTimeout(() => failLiveLine(channel, index, token, '连接超时'), 20000);
      liveStatus(`${reason}，改用本站代理重连线路 ${index + 1}…`);
      try { if (liveState.hls) { liveState.hls.destroy(); liveState.hls = null; } } catch { /* 已销毁时忽略 */ }
      startSource();
      return true;
    }

    function startSource() {
      const native = video.canPlayType('application/vnd.apple.mpegurl');
      if (native) {
        video.src = sourceUrl();
        // 播不起来时 onerror 已有更准确的提示，这里不要覆盖它。
        video.play().catch(() => {
          if (video.error) return;
          liveStatus('线路已加载，点击播放器开始播放');
        });
        return;
      }
      startHls();
    }

    async function startHls() {
      try {
        const Hls = await ensureHls();
        if (token !== liveState.token) return;
        if (!Hls.isSupported()) {
          failLiveLine(channel, index, token, '当前浏览器不支持 HLS');
          return;
        }
        const hls = new window.Hls({
          // 参考 hls.js 官方配置建议：直播延迟以 3 个目标时长为准，最多容忍 10 个；
          // 关掉低延迟模式（IPTV 不做 LL-HLS），缓冲上限控制内存，按播放器尺寸选档省带宽。
          lowLatencyMode: false,
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 10,
          maxBufferLength: 20,
          backBufferLength: 30,
          capLevelToPlayerSize: true,
          manifestLoadingTimeOut: 12000,
          levelLoadingTimeOut: 12000,
          fragLoadingTimeOut: 15000,
          manifestLoadingMaxRetry: 2,
          levelLoadingMaxRetry: 4,
          fragLoadingMaxRetry: 6,
        });
        liveState.hls = hls;
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (token !== liveState.token || liveState.hls !== hls) return;
          // 按清单里的 CODECS 预检：解不了的视频编码（典型是 H.265）只会出声音，不会出画面。
          // 整条线路都不支持就切下一条；混合编码则锁定到可解码的档位，避免 ABR 切过去又没画面。
          const levels = Array.isArray(hls.levels) ? hls.levels : [];
          const visual = levels
            .map((level, levelIndex) => ({ level, levelIndex }))
            .filter(({ level }) => levelVideoCodec(level) || (level.attrs && level.attrs.RESOLUTION));
          if (levels.length && !visual.length) {
            failLiveLine(channel, index, token, '该线路只有音频轨');
            return;
          }
          const playable = visual.filter(({ level }) => videoCodecSupported(levelVideoCodec(level)));
          if (visual.length && !playable.length) {
            const codec = levelVideoCodec(visual[0].level);
            failLiveLine(channel, index, token, /^(hvc|hev)/.test(codec) ? 'H.265 编码，当前浏览器不支持' : '视频编码当前浏览器不支持');
            return;
          }
          if (playable.length < visual.length) {
            hls.currentLevel = playable[0].levelIndex;
            liveStatus(`已避开当前设备无法解码的编码，播放线路 ${index + 1}`);
          }
          video.play().catch(() => {
            if (video.error) return;
            liveStatus('线路已加载，点击播放器开始播放');
          });
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          if (!data || !data.fatal || token !== liveState.token || liveState.hls !== hls) return;
          // 本站代理返回 401 = 会话过期：弹授权框并停止播放，不再逐线重试/换台空转。
          if (data.response && data.response.code === 401) {
            stopLivePlayback();
            noteLiveUnauthorized();
            return;
          }
          // 直连阶段被拒（跨域无 CORS / 源站拒绝）：改走本站代理再试一次。
          if (!hasPlayed && retryViaProxy('直连被源站拒绝')) return;
          // 已出画的线路：网络重连额度 4 次、解码恢复额度 3 次；
          // 额度用完后不直接换线，先走原地恢复（跳直播边缘 + startLoad），推不动才切下一条。
          const networkError = data.type === Hls.ErrorTypes.NETWORK_ERROR;
          const mediaError = data.type === Hls.ErrorTypes.MEDIA_ERROR;
          const playedBudget = networkError ? 4 : mediaError ? 3 : 0;
          if (hasPlayed && playedBudget && liveState.hlsRetry < playedBudget) {
            liveState.hlsRetry += 1;
            liveStatus(networkError
              ? `线路 ${index + 1} 网络波动，正在原地重连（第 ${liveState.hlsRetry} 次）…`
              : `线路 ${index + 1} 解码波动，正在原地恢复（第 ${liveState.hlsRetry} 次）…`);
            if (networkError) hls.startLoad();
            else hls.recoverMediaError();
            return;
          }
          if (hasPlayed) {
            recoverLiveLine(data.details === 'bufferAppendError' ? '该线路画面编码不受支持' : '直播流连接中断');
            return;
          }
          // 起播阶段（还没出过画）：网络/媒体各 2 次重连机会，仍失败才换线。
          if (networkError && liveState.hlsRetry < 2) {
            liveState.hlsRetry += 1;
            liveStatus(`线路 ${index + 1} 网络抖动，正在重连（第 ${liveState.hlsRetry} 次）…`);
            hls.startLoad();
            return;
          }
          if (mediaError && liveState.hlsRetry < 2) {
            liveState.hlsRetry += 1;
            liveStatus(`线路 ${index + 1} 解码异常，正在恢复…`);
            hls.recoverMediaError();
            return;
          }
          failLiveLine(channel, index, token, data.details === 'bufferAppendError' ? '该线路画面编码不受支持' : '直播流连接失败');
        });
        hls.loadSource(sourceUrl());
        hls.attachMedia(video);
      } catch (error) {
        failLiveLine(channel, index, token, error.message || '播放器初始化失败');
      }
    }

    startSource();
  }

  // 在 HTTPS 页面上优先选 HTTPS 线路，避免浏览器混合内容拦截触发第一次播放失败；
  // HTTP 页面则按清单顺序直接走第一条，减少无意义的切换等待。
  function preferredLiveLine(channel) {
    const lines = channel.lines || [];
    if (location.protocol !== 'https:') return 0;
    const firstHttps = lines.findIndex((line) => /^https:/i.test(line.url));
    return firstHttps >= 0 ? firstHttps : 0;
  }

  // ---- 线路健康分 ----
  // 参考播放器「源站健康度」思路：成功 +1，失败 -2，10 分钟内失败过再扣 3 分。
  // 结果存 localStorage（按设备生效，不写服务端，播放地址仍然不入库）；排序时健康线路优先，
  // 避免每次都先撞已知坏线路，把重试机会留给可能可用的备选。
  const LIVE_HEALTH_KEY = 'qy-live-health';
  function readLiveHealth() {
    try { return JSON.parse(localStorage.getItem(LIVE_HEALTH_KEY) || '{}') || {}; } catch { return {}; }
  }
  function noteLiveHealth(url, ok) {
    if (!url) return;
    const table = readLiveHealth();
    const row = table[url] || { s: 0, f: 0, t: 0 };
    if (ok) { row.s = Math.min((row.s || 0) + 1, 20); row.f = Math.max((row.f || 0) - 1, 0); }
    else { row.f = Math.min((row.f || 0) + 1, 20); row.t = Date.now(); }
    table[url] = row;
    const urls = Object.keys(table);
    if (urls.length > 400) {
      urls.sort((a, b) => (table[a].t || 0) - (table[b].t || 0))
        .slice(0, urls.length - 400)
        .forEach((old) => { delete table[old]; });
    }
    try { localStorage.setItem(LIVE_HEALTH_KEY, JSON.stringify(table)); } catch { /* 隐私模式配额不足时忽略 */ }
  }
  function liveLineScore(url) {
    const row = readLiveHealth()[url];
    if (!row) return 0;
    let score = (row.s || 0) - (row.f || 0) * 2;
    if (row.f > 0 && Date.now() - (row.t || 0) < 10 * 60 * 1000) score -= 3;
    return score;
  }
  // 网页走 Workers 代理回源：裸 IPv4（国内运营商/海外 IP）经台北出口大多不通，
  // 域名 CDN 线路可达率更高。同分时域名线路优先首播；裸 IP 仍保留在候选里供切线，不删除。
  function lineWebTier(url) {
    try { return /^\d{1,3}(\.\d{1,3}){3}$/.test(new URL(url).hostname) ? 0 : 1; } catch { return 0; }
  }

  // 播放前探活：经同源代理拉清单头部，确认返回 #EXTM3U 才算可用。
  // 代理端点 http/https 上游都支持，顺带规避 CORS 与 HTTPS 混合内容拦截。
  // 三态：'alive' 清单可用；'dead' 上游明确拒绝或返回非 m3u8；'unknown' 代理层不可达
  // （5xx/408/429/超时/断连）——出口网络问题不能据此判线路已死，列表也不打失效标。
  async function probeLiveUrl(url, timeout = 6500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`/live-proxy.m3u8?url=${encodeURIComponent(url)}`, { signal: controller.signal, cache: 'no-store' });
      if (!res.ok) {
        // 401 是本站未授权（会话过期/未登录）：弹授权提示，不是线路故障。
        if (res.status === 401) noteLiveUnauthorized();
        // 5xx/408/429 多为代理或源站临时不可达；401 是本站未授权（未登录），不是线路故障。
        const transient = res.status >= 500 || res.status === 408 || res.status === 429 || res.status === 401;
        return transient ? 'unknown' : 'dead';
      }
      const head = (await res.text()).slice(0, 128).replace(/^\uFEFF/, '').trimStart();
      return head.startsWith('#EXTM3U') ? 'alive' : 'dead';
    } catch {
      return 'unknown'; // 超时 / 断连
    } finally {
      clearTimeout(timer);
    }
  }

  // 浏览器直连能力探测：只有源站带 CORS 头，浏览器才能直接拉清单与分片。
  // 探测通过就直连上游——不占本站带宽、少一跳更快更稳；不通过仍走同源代理。
  // 只在 HTTPS 页面探测 HTTPS 线路：HTTP 线路会被混合内容策略直接拦掉。
  async function probeDirectUrl(url, timeout = 5000) {
    if (location.protocol !== 'https:' || !/^https:/i.test(String(url || ''))) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, { mode: 'cors', signal: controller.signal, cache: 'no-store' });
      if (!res.ok) return false;
      const head = (await res.text()).slice(0, 64).replace(/^\uFEFF/, '').trimStart();
      return head.startsWith('#EXTM3U');
    } catch {
      return false; // 源站无 CORS 头 / 证书或网络问题
    } finally {
      clearTimeout(timer);
    }
  }

  // 待确认（unknown）线路后台周期复探：首轮探活常因出口超时 / 5xx 暂时不可达，
  // 每隔一段时间重探一次——探到可用转「可用」、明确失败转「失效」，仍不可达保持待确认；
  // 连续 LIVE_MAX_UNKNOWN 次不可达后转「检测失败」并停止自动复探，由用户手动重试，
  // 避免线路永远挂在「待确认」没有结论。检测失败 ≠ 线路已死，不扣分、不打失效标。
  // 切频道或停止播放时由 stopLivePlayback 清除定时器。
  const LIVE_REPROBE_MS = 25000;
  const LIVE_MAX_UNKNOWN = 3;

  async function reprobeUnknown(channel, token) {
    const lines = (channel && channel.lines) || [];
    const todo = lines.map((_, i) => i).filter((i) => liveState.probeResults[i] === 'unknown'
      && (liveState.probeStrikes[i] || 0) < LIVE_MAX_UNKNOWN);
    if (!todo.length) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < todo.length) {
        if (token !== liveState.token) return;
        const i = todo[cursor];
        cursor += 1;
        const st = await probeLiveUrl(lines[i].url, 6500).catch(() => 'unknown');
        if (token !== liveState.token) return;
        // 期间已被首播补齐 / 失败回写 / 切线改掉结论的，不覆盖
        if (liveState.probeResults[i] !== 'unknown') continue;
        liveState.probeResults[i] = st;
        liveState.probeStrikes[i] = st === 'unknown' ? (liveState.probeStrikes[i] || 0) + 1 : 0;
        if (st === 'alive') noteLiveHealth(lines[i].url, true);
        else if (st === 'dead') noteLiveHealth(lines[i].url, false);
        applyLineHealthMarks();
      }
    };
    await Promise.all([worker(), worker()]).catch(() => {});
  }

  // 「检测失败」线路的手动重试：清零连续失败计数并立即单线重探，
  // 结果仍不可达则重新计次，由后台周期复探接管，到上限再次转为检测失败。
  async function retryLiveProbe(i) {
    const channel = liveState.current;
    if (!channel || !channel.lines || !channel.lines[i]) return;
    const token = liveState.token;
    liveState.probeStrikes[i] = 0;
    delete liveState.probeResults[i];
    liveState.probeStart = Date.now();
    applyLineHealthMarks();
    const st = await probeLiveUrl(channel.lines[i].url, 6500).catch(() => 'unknown');
    if (token !== liveState.token || liveState.current !== channel) return;
    liveState.probeResults[i] = st;
    liveState.probeStrikes[i] = st === 'unknown' ? 1 : 0;
    if (st === 'alive') noteLiveHealth(channel.lines[i].url, true);
    else if (st === 'dead') noteLiveHealth(channel.lines[i].url, false);
    applyLineHealthMarks();
  }

  function scheduleReprobe(channel, token) {
    clearTimeout(liveState.reprobeTimer);
    liveState.reprobeTimer = setTimeout(async () => {
      if (token !== liveState.token) return;
      await reprobeUnknown(channel, token);
      if (token === liveState.token) scheduleReprobe(channel, token);
    }, LIVE_REPROBE_MS);
  }

  async function startLivePlayback(channel) {
    if (!channel) return;
    // 直播需登录：未登录直接拦在播放器外，避免探测一圈才发现拿不到清单。
    if (!auth) {
      liveStatus('暂未登陆账号：直播需要授权，未授权不可用');
      openAuthModal('login', '暂未登陆账号');
      return;
    }
    liveAuthPrompted = false; // 新一轮播放允许一次 401 授权提示
    stopLivePlayback();
    const token = liveState.token;
    const lines = channel.lines || [];
    if (!lines.length) {
      // 频道没有线路配置：直接提示，不进播放器空转
      const empty = document.getElementById('livePlayerEmpty');
      if (empty) empty.classList.remove('hidden');
      liveState.lineIndex = -1;
      updateLiveActive();
      liveStatus('该频道暂无可用线路。');
      return;
    }
    // 候选排序与后台探测一致：历史健康分优先；同分域名 CDN 线路优先于裸 IPv4；再回退首选位。
    // 频道线路本身服务端已截断到最多 5 条，全部纳入候选并全部探完。
    const start = preferredLiveLine(channel);
    const order = lines
      .map((_, i) => i)
      .sort((a, b) => (liveLineScore(lines[b].url) - liveLineScore(lines[a].url))
        || (lineWebTier(lines[b].url) - lineWebTier(lines[a].url))
        || (a === start ? -1 : b === start ? 1 : a - b));
    liveState.probeResults = {};
    liveState.probeStrikes = {};
    liveState.lineOrder = order;
    liveState.probeStart = Date.now();
    // 立刻把线路标回「检测中」：新频道的结论还没出来时不能挂着上一个频道的标签。
    applyLineHealthMarks();
    clearTimeout(liveState.probeTimer);
    // 12 秒后还没探出结果的线路从「检测中」降级为「待确认」，避免一直转圈。
    liveState.probeTimer = setTimeout(() => {
      if (token === liveState.token) applyLineHealthMarks();
    }, 12000);
    // 起播前把候选线路全部探完再选线：并发探测（上限 6 路，避免打满出口），最长等 6.5s。
    // 不做乐观起播——先播再发现线路是死的，用户只会看到黑屏和连续切线。
    // 直连能力探测与健康探测并行：探通 CORS 的 HTTPS 线路直接连上游，其余走同源代理。
    liveStatus('正在检测线路状态…');
    const settled = [];
    const directResults = {};
    const directPromises = order.map((i) => probeDirectUrl(lines[i].url, 5000).then((ok) => {
      directResults[i] = ok;
    }));
    let cursor = 0;
    const worker = async () => {
      while (cursor < order.length) {
        const i = order[cursor];
        cursor += 1;
        const st = await probeLiveUrl(lines[i].url, 6500).catch(() => 'unknown');
        settled.push({ i, st });
      }
    };
    await Promise.all([
      Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]),
      Promise.all(directPromises),
    ]);
    if (token !== liveState.token) return;
    // 探测期间发现会话过期（401 已弹授权框）：不再起播/换线，等重新登录。
    if (!auth) { if (!liveAuthPrompted) liveStatus('暂未登陆账号或账号未授权：请先登录账号'); return; }
    liveState.directResults = directResults;
    settled.forEach(({ i, st }) => {
      liveState.probeResults[i] = st;
      if (st === 'alive') noteLiveHealth(lines[i].url, true);
      else if (st === 'dead') noteLiveHealth(lines[i].url, false);
      if (st === 'unknown') liveState.probeStrikes[i] = 1;
      // unknown：出口抖动，不写健康分，避免一次探不到就把活线扣分沉底
    });
    applyLineHealthMarks();
    const aliveIdx = order.find((i) => liveState.probeResults[i] === 'alive');
    const unknownIdx = order.find((i) => liveState.probeResults[i] === 'unknown');
    if (aliveIdx < 0) {
      // 全部线路都被明确判死：不在死频道上空转，自动切到下一个频道（循环）。
      const allDead = settled.length > 0 && settled.every(({ st }) => st === 'dead');
      if (allDead) {
        liveState.autoSwitchTried.add(channel.id);
        switchToNextLiveChannel(channel, '线路状态检测未通过', token);
        return;
      }
      // 探测层不可达（unknown）：无法判定线路已死，仍起播一条未被判死的线路，失败再走切线逻辑。
    }
    // 优先起播探测通过的线路；没有可用线路时退到「待确认」的线路，而不是已被判死的线路。
    const picked = aliveIdx >= 0 ? aliveIdx : (unknownIdx >= 0 ? unknownIdx : order[0]);
    liveState.lineIndex = picked;
    updateLiveActive();
    loadLiveLine(channel, picked);
    scheduleReprobe(channel, token);
  }

  // 频道列表健康度：分批探测每条频道首线路，失效的在列表项上标「疑似失效」。
  // 结果按 channel.id 缓存在 liveState.health，翻页/切分组不重复探测。
  async function markLiveHealth(channels, request) {
    const todo = (channels || []).filter(
      (c) => c.lines && c.lines.length && !liveState.health.has(c.id),
    );
    if (!todo.length) { applyLiveHealthMarks(); return; }
    let cursor = 0;
    const worker = async () => {
      while (cursor < todo.length) {
        if (request !== liveState.request) return;
        const channel = todo[cursor];
        cursor += 1;
        // 并行探测该频道全部线路（最多 5 条），任一可用即视为可用；
        // 只有全部线路都被明确判死才标失效；代理层不可达（unknown）不算死，避免出口
        // 网络抖动把活频道误标成失效。线上出口拉国内线路常在 5~7s，超时给到 6.5s。
        const probes = await Promise.all(
          channel.lines.slice(0, 5).map((line) => probeLiveUrl(line.url, 6500)),
        );
        if (request !== liveState.request) return;
        const alive = probes.includes('alive');
        const allDead = probes.length > 0 && probes.every((p) => p === 'dead');
        liveState.health.set(channel.id, alive ? true : allDead ? false : null);
        // 边探边标，用户能逐步看到失效标记，而不是等整页探完
        if (request === liveState.request) scheduleLiveHealthMarks();
      }
    };
    await Promise.all([worker(), worker()]);
    if (request === liveState.request) applyLiveHealthMarks();
  }

  // 健康度排序权重：已探活可用排最前，未知居中，明确失效沉底；同权重保持原始顺序（稳定排序）。
  function healthRank(id) {
    const h = liveState.health.get(id);
    return h === true ? 0 : h === false ? 2 : 1;
  }

  // 探活是逐频道异步返回的，每次都全量重排会反复强制整列表回流；合并到一帧内只执行一次。
  let liveHealthFrame = 0;
  function scheduleLiveHealthMarks() {
    if (liveHealthFrame) return;
    liveHealthFrame = requestAnimationFrame(() => {
      liveHealthFrame = 0;
      applyLiveHealthMarks();
    });
  }

  // 把健康度结果落到列表 DOM：失效加 .dead 和「疑似失效」角标，恢复的移除角标；并按健康度重排。
  function applyLiveHealthMarks() {
    const listHost = document.getElementById('liveChannelList');
    if (!listHost) return;
    const nodes = [...listHost.querySelectorAll('.live-channel[data-id]')];
    let deadCount = 0;
    for (const node of nodes) {
      const dead = liveState.health.get(node.dataset.id) === false;
      if (dead) deadCount += 1;
      node.classList.toggle('dead', dead);
      let badge = node.querySelector('.live-health');
      if (dead) {
        if (!badge) {
          badge = el('span', { class: 'live-health', title: '该频道多条线路均探测未通过，可能已失效' }, '疑似失效');
          node.appendChild(badge);
        }
      } else if (badge) {
        badge.remove();
      }
    }
    // 列表头部同步显示失效数量，方便一眼判断本页质量
    const count = document.getElementById('liveCount');
    if (count && liveState.total) {
      count.textContent = `${liveState.total} 个频道` + (deadCount ? ` · 本页 ${deadCount} 个疑似失效` : '');
    }
    // 探活结果变化后：可用频道浮到前面、失效沉底；同权重保持原顺序，不跳动。
    // 顺序没变就不写 DOM：appendChild 即便位置相同也会先移除再插入，白白触发回流。
    const sorted = [...nodes].sort((a, b) => healthRank(a.dataset.id) - healthRank(b.dataset.id));
    if (sorted.some((n, i) => n !== nodes[i])) {
      for (const n of sorted) listHost.appendChild(n);
    }
  }

  // 把当前频道各线路的探测结果落到线路按钮：可用 / 失效 / 检测中，一眼看出哪条线有问题。
  function applyLineHealthMarks() {
    const host = document.getElementById('liveLines');
    if (!host) return;
    const results = liveState.probeResults || {};
    host.querySelectorAll('.live-line').forEach((node) => {
      const i = Number(node.dataset.line);
      const st = results[i];
      node.classList.remove('ok', 'bad', 'unknown', 'checking');
      let tag = node.querySelector('.live-line-tag');
      if (st === 'alive') {
        node.classList.add('ok');
        if (!tag) { tag = el('span', { class: 'live-line-tag' }, '可用'); node.appendChild(tag); }
        else tag.textContent = '可用';
        node.title = '探测通过，线路可用';
      } else if (st === 'dead') {
        node.classList.add('bad');
        if (!tag) { tag = el('span', { class: 'live-line-tag' }, '失效'); node.appendChild(tag); }
        else tag.textContent = '失效';
        node.title = '源站拒绝或返回非直播流，线路失效';
      } else {
        // 探测窗口内没返回结果的：unknown 是出口不可达，undefined 可能是这条线还没排到探测；
        // 超过 12 秒仍无结果的按「待确认」展示，避免一直转圈。
        // 连续多次复探仍不可达的转「检测失败」并给出「重试」入口，不再无限期待确认。
        const stale = !liveState.probeStart || Date.now() - liveState.probeStart > 12000;
        const failed = st === 'unknown' && (liveState.probeStrikes[i] || 0) >= LIVE_MAX_UNKNOWN;
        node.classList.add(st === 'unknown' || (st === undefined && stale) ? 'unknown' : 'checking');
        const label = failed ? '检测失败' : (st === 'unknown' || (st === undefined && stale) ? '待确认' : '检测中');
        if (!tag) { tag = el('span', { class: 'live-line-tag' }, label); node.appendChild(tag); }
        else tag.textContent = label;
        node.title = failed ? '多次探测均不可达（代理出口连不上源站），点击「重试」重新检测'
          : st === 'unknown' ? '代理出口暂时不可达，状态待确认' : '正在探测线路…';
        let retry = node.querySelector('.live-line-retry');
        if (failed && !retry) {
          node.appendChild(el('span', {
            class: 'live-line-retry', title: '重新检测这条线路',
            onclick: (ev) => { ev.stopPropagation(); retryLiveProbe(i); },
          }, '重试'));
        } else if (!failed && retry) {
          retry.remove();
        }
      }
    });
  }

  function selectLiveChannel(channel, options = {}) {
    if (!channel) return;
    // 用户手动选台：清掉自动换台记录，自动换台不再覆盖用户选择。
    if (!options.auto) liveState.autoSwitchTried = new Set();
    // 探测结论按频道隔离：切台先清空，避免沿用上一个频道的「可用/失效」标签，
    // 也避免失败回写时拿旧结论把新频道误判成「全部线路不可用」而误换台。
    liveState.probeResults = {};
    liveState.probeStrikes = {};
    liveState.probeStart = Date.now();
    liveState.lineOrder = [];
    liveState.current = channel;
    const name = document.getElementById('liveChannelName');
    const badge = document.getElementById('liveGroupBadge');
    if (name) name.textContent = channel.name;
    if (badge) badge.textContent = channel.group || '直播';
    const lines = document.getElementById('liveLines');
    if (lines) {
      clear(lines);
      channel.lines.forEach((line, index) => {
        const secure = /^https:/i.test(line.url);
        lines.appendChild(el('button', {
          class: `live-line checking${secure ? ' secure' : ''}`, 'data-line': index, title: line.url,
          onclick: () => {
            stopLivePlayback();
            loadLiveLine(channel, index);
            scheduleReprobe(channel, liveState.token);
          },
        }, `线路 ${index + 1}${secure ? ' 🔒' : ''} · ${line.source || '直播源'}`));
      });
      applyLineHealthMarks();
    }
    startLivePlayback(channel);
    if (window.innerWidth < 900) {
      const panel = document.getElementById('livePlayerPanel');
      if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function renderLiveGroupTabs() {
    const host = document.getElementById('liveGroups');
    if (!host) return;
    clear(host);
    const items = [{ id: '', name: '全部', count: liveState.totalAll }, ...liveState.groups];
    items.forEach((group) => {
      host.appendChild(el('button', {
        class: `pill${liveState.group === group.id && !liveState.feature ? ' active' : ''}`,
        onclick: () => { liveState.group = group.id; liveState.feature = ''; liveState.pg = 1; renderLiveGroupTabs(); loadLiveChannels(); },
      }, `${group.name} ${group.count}`));
    });
    // 国际、其他两个大组体量大，再按子分类给一层更细的入口。
    const subHost = document.getElementById('liveSubGroups');
    if (subHost) {
      clear(subHost);
      const parent = liveState.subGroups.find((entry) => entry.parent === liveState.group);
      const items2 = parent ? parent.items : [];
      if (items2.length) {
        subHost.appendChild(el('span', { class: 'live-sub-label' }, '细分'));
        items2.forEach((item) => {
          subHost.appendChild(el('button', {
            class: `pill small${liveState.group === item.id ? ' active' : ''}`,
            onclick: () => { liveState.group = item.id; liveState.feature = ''; liveState.pg = 1; renderLiveGroupTabs(); loadLiveChannels(); },
          }, `${item.name} ${item.count}`));
        });
      }
    }
    const featureHost = document.getElementById('liveFeatures');
    if (featureHost) {
      clear(featureHost);
      liveState.features.forEach((feature) => {
        featureHost.appendChild(el('button', {
          class: `pill feature${liveState.feature === feature.id ? ' active' : ''}`,
          title: feature.desc || '',
          onclick: () => {
            liveState.feature = liveState.feature === feature.id ? '' : feature.id;
            if (liveState.feature) liveState.group = '';
            liveState.pg = 1;
            renderLiveGroupTabs();
            loadLiveChannels();
          },
        }, `${feature.name} ${feature.count}`));
      });
    }
  }

  async function loadLiveGroups() {
    const data = await api(`/api/live/groups?t=${Date.now()}`);
    const meta = document.getElementById('liveMeta');
    if (data.collecting) {
      // 服务端冷启动还在采源：先给提示，几秒后自动重试，避免用户看到 504 或空列表。
      liveState.groups = [];
      liveState.totalAll = 0;
      renderLiveGroupTabs();
      if (meta) meta.textContent = '直播源首次采集中，稍候自动重试…';
      if (liveWarmTries < 10) {
        liveWarmTries += 1;
        clearTimeout(liveWarmTimer);
        liveWarmTimer = setTimeout(() => {
          loadLiveGroups().then(loadLiveChannels).catch(() => {});
        }, 5000);
      } else if (meta) {
        meta.textContent = '直播源仍在采集中，请稍后手动刷新';
      }
      return;
    }
    liveWarmTries = 0;
    clearTimeout(liveWarmTimer);
    liveWarmTimer = null;
    liveState.groups = Array.isArray(data.groups) ? data.groups : [];
    liveState.subGroups = Array.isArray(data.subGroups) ? data.subGroups : [];
    liveState.features = Array.isArray(data.features) ? data.features : [];
    liveState.totalAll = Number(data.total) || 0;
    renderLiveGroupTabs();
    if (meta) {
      const okSources = (data.sources || []).filter((source) => source.ok).length;
      const time = data.updatedAt ? new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
      meta.textContent = `${liveState.totalAll} 个频道 · ${okSources}/${(data.sources || []).length} 个清单源正常${time ? ` · 更新于 ${time}` : ''}${data.stale ? ' · 当前为故障兜底快照' : ''}`;
    }
  }

  async function loadLiveChannels() {
    const request = ++liveState.request;
    const host = document.getElementById('liveChannelList');
    if (!host) return;
    clear(host);
    host.appendChild(spinner('频道加载中…'));
    try {
      const params = new URLSearchParams({ pg: String(liveState.pg), size: String(liveState.size), t: String(Date.now()) });
      if (liveState.group) params.set('group', liveState.group);
      if (liveState.feature) params.set('feature', liveState.feature);
      if (liveState.wd) params.set('wd', liveState.wd);
      const data = await api(`/api/live/channels?${params}`);
      if (request !== liveState.request) return;
      if (data.collecting) {
        clear(host);
        host.appendChild(spinner('直播源首次采集中，稍候自动加载…'));
        return;
      }
      liveState.channels = Array.isArray(data.list) ? data.list : [];
      liveState.total = Number(data.total) || 0;
      liveState.pg = Number(data.page) || 1;
      liveState.pagecount = Number(data.pagecount) || 1;
      // 服务端已带实测健康结论（healthAlive）：可用与已失效的频道都直接采纳，
      // 不再为整页频道重复回源探测——探测走本站代理，每次都要占出口带宽。
      // 用户手动点开某个频道时仍会重新探活，结论过期也不影响单台起播。
      liveState.channels.forEach((channel) => {
        if (channel.healthAlive === true) liveState.health.set(channel.id, true);
        else if (channel.healthAlive === false) liveState.health.set(channel.id, false);
      });
      clear(host);
      const count = document.getElementById('liveCount');
      if (count) count.textContent = `${liveState.total} 个频道`;
      if (!liveState.channels.length) {
        host.appendChild(el('div', { class: 'empty' }, '没有符合条件的频道'));
      } else {
        // 先按已有探活缓存排序：可用在前、未知居中、失效沉底；探活回来后 applyLiveHealthMarks 再重排。
        const ordered = [...liveState.channels].sort((a, b) => healthRank(a.id) - healthRank(b.id));
        ordered.forEach((channel) => {
          const logo = el('span', { class: 'live-channel-logo' }, channel.name.slice(0, 1));
          if (channel.logo) {
            const img = el('img', { src: channel.logo, alt: '', loading: 'lazy', onerror: () => img.remove() });
            logo.appendChild(img);
          }
          host.appendChild(el('button', {
            class: 'live-channel', 'data-id': channel.id,
            onclick: () => selectLiveChannel(channel),
          }, [
            logo,
            el('span', { class: 'live-channel-info' }, [
              el('span', { class: 'live-channel-name', title: channel.name }, channel.name),
              el('span', { class: 'live-channel-meta' }, `${channel.subGroup || channel.group} · ${channel.lines.length} 条线路`),
            ]),
          ]));
        });
        // 列表渲染完再后台批量探活，不阻塞首屏
        markLiveHealth(liveState.channels, request);
      }
      const pager = document.getElementById('livePager');
      if (pager) {
        clear(pager);
        if (liveState.pagecount > 1) {
          pager.appendChild(el('button', { class: 'btn ghost', disabled: liveState.pg <= 1, onclick: () => { liveState.pg -= 1; loadLiveChannels(); } }, '上一页'));
          pager.appendChild(el('span', { class: 'page-info' }, `${liveState.pg} / ${liveState.pagecount}`));
          pager.appendChild(el('button', { class: 'btn ghost', disabled: liveState.pg >= liveState.pagecount, onclick: () => { liveState.pg += 1; loadLiveChannels(); } }, '下一页'));
        }
      }
      const current = liveState.channels.find((channel) => liveState.current && channel.id === liveState.current.id);
      if (current) {
        // 列表刷新不重选当前频道：重新 select 会清空探测结论、重新起播，
        // 用户看到的现象就是「线路检测结果还没出来，节目又换了一次」。只刷新高亮。
        updateLiveActive();
      } else if (!liveState.current && liveState.channels[0]) {
        selectLiveChannel(liveState.channels[0]);
      } else if (liveState.current) {
        // 当前频道不在本页（分组/分页/搜索词变了）：保持正在播的节目，不擅自切台。
        updateLiveActive();
      } else {
        stopLivePlayback();
        liveState.current = null;
        const name = document.getElementById('liveChannelName');
        if (name) name.textContent = '未选择频道';
        liveStatus('请选择其他分组或修改搜索词');
      }
    } catch (error) {
      if (request !== liveState.request) return;
      clear(host);
      host.appendChild(banner('warn', `频道加载失败：${error.message}`));
      host.appendChild(el('button', { class: 'btn ghost', onclick: loadLiveChannels }, '重试'));
    }
  }

  function renderLive() {
    stopLivePlayback();
    // 重新进入直播页：清掉上次的频道选择，让列表加载后重新自动选台起播，
    // 否则「不擅自换台」的逻辑会把已停止的播放留在原地。
    liveState.current = null;
    clear(app);
    app.appendChild(el('section', { class: 'hero live-hero' }, [
      el('h2', {}, '电视直播'),
      el('p', {}, '聚合多份公开 M3U 清单，同名频道自动合并多线路。播放由浏览器直连直播源，失效线路会自动切换。'),
      el('div', { class: 'live-meta', id: 'liveMeta' }, '正在采集直播清单…'),
    ]));
    const search = el('input', {
      type: 'search', id: 'liveSearchInput', placeholder: '搜索频道名…', value: liveState.wd, 'aria-label': '搜索直播频道',
    });
    // 输入防抖 300ms：清单有 4000+ 频道，每敲一个字都请求一次会白白打满服务端过滤。
    let searchTimer = null;
    const runLiveSearch = () => {
      clearTimeout(searchTimer);
      searchTimer = null;
      liveState.wd = search.value.trim();
      liveState.pg = 1;
      loadLiveChannels();
    };
    search.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runLiveSearch, 300);
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') runLiveSearch();
    });
    app.appendChild(el('section', { class: 'cat-panel live-controls' }, [
      el('div', { class: 'live-feature-bar' }, [
        el('span', { class: 'live-sub-label' }, '特色频道'),
        el('div', { class: 'live-group-bar', id: 'liveFeatures' }),
      ]),
      el('div', { class: 'live-group-bar', id: 'liveGroups' }),
      el('div', { class: 'live-group-bar live-sub-bar', id: 'liveSubGroups' }),
      el('div', { class: 'live-search-row' }, [
        search,
        el('button', { class: 'btn', onclick: () => { liveState.wd = search.value.trim(); liveState.pg = 1; loadLiveChannels(); } }, '搜索'),
        el('a', { class: 'btn ghost', href: authLink('/live.m3u'), target: '_blank', rel: 'noopener' }, '合并 M3U'),
      ]),
    ]));
    app.appendChild(el('div', { class: 'live-layout' }, [
      el('section', { class: 'live-player-panel', id: 'livePlayerPanel' }, [
        el('div', { class: 'live-video-wrap' }, [
          el('video', { id: 'liveVideo', controls: true, playsinline: true, autoplay: true, muted: true }),
          el('div', { class: 'live-player-empty', id: 'livePlayerEmpty' }, '选择右侧频道开始播放'),
        ]),
        el('div', { class: 'live-now' }, [
          el('div', { class: 'live-now-title' }, [
            el('h3', { id: 'liveChannelName' }, '未选择频道'),
            el('span', { class: 'live-group-badge', id: 'liveGroupBadge' }, 'LIVE'),
          ]),
          el('p', { id: 'liveStatus' }, '频道加载后将自动尝试首条线路'),
        ]),
        el('div', { class: 'live-lines', id: 'liveLines' }),
      ]),
      el('aside', { class: 'live-channel-panel' }, [
        el('div', { class: 'live-list-head' }, [el('h3', {}, '频道列表'), el('span', { id: 'liveCount' }, '加载中…')]),
        el('div', { class: 'live-channel-list', id: 'liveChannelList' }),
        el('div', { class: 'pager live-pager', id: 'livePager' }),
      ]),
    ]));
    liveWarmTries = 0;
    clearTimeout(liveWarmTimer);
    liveWarmTimer = null;
    loadLiveGroups().then(loadLiveChannels).catch((error) => {
      const meta = document.getElementById('liveMeta');
      if (meta) meta.textContent = `直播清单采集失败：${error.message}`;
      const host = document.getElementById('liveChannelList');
      if (host) { clear(host); host.appendChild(banner('warn', `直播暂不可用：${error.message}`)); host.appendChild(el('button', { class: 'btn ghost', onclick: renderLive }, '重新采集')); }
    });
  }

  // ---- tvbox ----
  async function renderTvbox() {
    clear(app);
    app.appendChild(el('section', { class: 'hero' }, [
      el('h2', {}, 'TVBox 配置'),
      el('p', {}, '将下方配置地址填入 TVBox / 影视仓等播放器的「配置地址」，即可加载「趣影」点播与直播源。'),
    ]));
    const panel = el('div', { class: 'panel' });
    app.appendChild(panel);
    panel.appendChild(el('h3', {}, '配置地址'));
    // 账号 token 注入配置地址（未激活或已过期账号不提供授权令牌）
    const activated = isActivated(auth);
    const token = auth && activated ? auth.token : '';
    if (site.requireCard && !token) {
      const needActivate = Boolean(auth && !activated);
      panel.appendChild(el('div', { class: 'banner warn', style: 'margin-bottom:10px' }, [
        needActivate ? '账号未激活或已过期：请在个人中心填写激活码后再获取 TVBox 配置地址。' : '未登录：登录后即可获取带授权令牌的 TVBox 配置地址。',
        el('button', { class: 'btn small', style: 'margin-left:10px', onclick: () => (needActivate ? openAccountModal() : openAuthModal('login')) }, needActivate ? '去激活' : '登录 / 注册'),
      ]));
    }
    const row = el('div', { class: 'copy-row' });
    const cfgUrl = `${location.origin}/api/vod/tvbox${token ? '?token=' + encodeURIComponent(token) : ''}`;
    row.appendChild(el('code', {}, authPlaceholderText(cfgUrl)));
    const copyBtn = el('button', { class: 'btn', onclick: async () => {
      try { await navigator.clipboard.writeText(cfgUrl); copyBtn.textContent = '已复制 ✓'; setTimeout(() => copyBtn.textContent = '复制', 1500); }
      catch { copyBtn.textContent = '复制失败'; }
    } }, '复制');
    row.appendChild(copyBtn);
    panel.appendChild(row);

    panel.appendChild(el('h3', { style: 'margin-top:18px' }, '使用说明'));
    panel.appendChild(el('ul', { style: 'font-size:13px;color:var(--text-dim);line-height:1.9;padding-left:20px;margin:6px 0 0' }, [
      el('li', {}, '配置为 MacCMS 兼容源，接口为 '),
      el('li', {}, '支持分类筛选与二级分类、搜索、详情；播放地址由本站实时解析为短时有效的 m3u8。'),
      el('li', {}, '配置同时包含「趣影直播」M3U，同名频道的多条线路会保留在直播中。'),
      el('li', {}, '播放源：详情中「趣影一线」为暴风源，「趣影二线」为 4K 源；详情页也可在 Web 端直接播放。'),
      el('li', {}, '如播放器无法加载，请确认配置地址可公网访问，且当前部署域名与 PUBLIC_URL 一致。'),
    ]));
    const apiLi = panel.querySelector('ul li');
    if (apiLi) apiLi.appendChild(el('code', {}, '/api.php/provide/vod'));
    panel.appendChild(el('h3', { style: 'margin-top:18px' }, 'tvbox.json 内容'));
    const pre = el('pre', { class: 'json' }, '加载中…');
    panel.appendChild(pre);
    if (site.requireCard && !token) {
      pre.textContent = auth ? '账号未激活或已过期，请在个人中心填写激活码后刷新。' : '登录后显示配置内容。';
      return;
    }
    try {
      const data = await api('/api/vod/tvbox');
      pre.textContent = authPlaceholderText(JSON.stringify(data, null, 2));
    } catch (e) {
      pre.textContent = `加载失败：${e.message}`;
    }
  }

  // ---- 应用下载 ----
  function appDownloadCard({ platform, name, desc, features, url, pending }) {
    const available = Boolean(url);
    const action = available
      ? el('a', { class: 'btn download-btn', href: url, download: '', rel: 'noopener' }, '下载 APK')
      : el('button', { class: 'btn ghost download-btn', type: 'button', disabled: true }, pending || '安装包待接入');
    return el('article', { class: `download-card ${platform}${available ? ' ready' : ''}` }, [
      el('div', { class: 'download-card-top' }, [
        el('span', { class: `download-device-icon ${platform}`, 'aria-hidden': 'true' }, platform === 'ios' ? 'iOS' : ''),
        el('span', { class: `download-state${available ? ' ready' : ''}` }, available ? '可下载' : (platform === 'ios' ? '开发中' : '准备中')),
      ]),
      el('h3', {}, name),
      el('p', { class: 'download-card-desc' }, desc),
      el('ul', { class: 'download-feature-list' }, features.map((feature) => el('li', {}, feature))),
      el('div', { class: 'download-card-action' }, [
        action,
        el('span', { class: 'download-action-note' }, available ? '点击获取 APK 安装包' : (platform === 'ios' ? '正在适配 iPhone 与 iPad' : '安装包接入后开放下载')),
      ]),
    ]);
  }

  function renderDownload() {
    clear(app);
    app.appendChild(el('section', { class: 'download-hero' }, [
      el('div', { class: 'download-hero-copy' }, [
        el('span', { class: 'download-kicker' }, 'QUYING APP'),
        el('h2', {}, '好内容，陪你到每一块屏幕'),
        el('p', {}, '手机随手追剧，电视沉浸观影。安卓与 TV 端下载入口集中在这里，iOS 版本正在开发中。'),
        el('div', { class: 'download-hero-tags' }, [
          el('span', {}, 'Android 手机'),
          el('span', {}, 'Android TV'),
          el('span', { class: 'muted' }, 'iOS 开发中'),
        ]),
      ]),
      el('div', { class: 'download-devices', 'aria-hidden': 'true' }, [
        el('div', { class: 'download-tv-frame' }, [
          el('div', { class: 'download-tv-screen' }, [
            el('img', { src: '/logo.png', alt: '' }),
            el('strong', {}, '趣影'),
            el('span', {}, '电影 · 剧集 · 直播'),
          ]),
        ]),
        el('div', { class: 'download-phone-frame' }, [
          el('div', { class: 'download-phone-screen' }, [
            el('img', { src: '/logo.png', alt: '' }),
            el('strong', {}, '趣影'),
            el('span', {}, '随时随地，即搜即看'),
          ]),
        ]),
      ]),
    ]));
    app.appendChild(el('section', { class: 'download-grid', 'aria-label': '客户端下载' }, [
      appDownloadCard({
        platform: 'android',
        name: '安卓手机版',
        desc: '为安卓手机与平板打造，移动网络下也能便捷找片、看剧。',
        features: ['影视点播与电视直播', '多线路切换', '账号观看记录同步'],
        url: APP_DOWNLOADS.android,
      }),
      appDownloadCard({
        platform: 'tv',
        name: 'TV 端',
        desc: '适配安卓电视与盒子，用遥控器在大屏上浏览和播放。',
        features: ['大屏海报浏览', '直播频道列表', '遥控器操作优化'],
        url: APP_DOWNLOADS.tv,
      }),
      appDownloadCard({
        platform: 'ios',
        name: 'iOS 版',
        desc: 'iPhone 与 iPad 客户端正在开发中，上线后会第一时间更新。',
        features: ['iPhone 与 iPad 适配', '统一账号体系', '移动端播放体验'],
        url: '',
        pending: 'iOS 开发中',
      }),
    ]));
    app.appendChild(el('section', { class: 'download-guide' }, [
      el('div', {}, [
        el('span', { class: 'download-guide-kicker' }, '安装指南'),
        el('h3', {}, '下载后，几步开始观看'),
      ]),
      el('ol', {}, [
        el('li', {}, '安卓手机下载 APK 后，按系统提示允许本次安装。'),
        el('li', {}, 'TV 端可通过电视浏览器下载，或用 U 盘将 APK 拷贝到电视、盒子安装。'),
        el('li', {}, '打开客户端登录趣影账号，即可使用点播、直播与观看记录功能。'),
      ]),
      el('p', { class: 'download-security-note' }, '请仅通过本页获取安装包；不要安装来源不明的同名应用。'),
    ]));
  }

  // ---- docs ----
  // ---- 购买会员 / 卡密 ----
  const PAY_PLANS = [
    { price: '4.9', days: 30, label: '包月', tag: '轻量体验' },
    { price: '9.9', days: 90, label: '包季', tag: '省 33%' },
    { price: '29', days: 365, label: '包年', tag: '推荐', featured: true },
    { price: '109', days: 0, label: '永久', tag: '一次买断' },
  ];
  const TRIAL_PLAN = { price: '0.01', days: 1, label: '体验卡' };

  async function renderPay() {
    clear(app);
    const accountInfo = auth
      ? el('div', { class: 'pay-account' }, [
          el('span', {}, `当前账号：${auth.username}`),
          el('span', {}, auth.permanent
            ? '永久会员'
            : auth.expiresAt
              ? `有效期至 ${new Date(auth.expiresAt).toLocaleDateString()}`
              : '尚未开通会员'),
        ])
      : null;

    app.appendChild(el('header', { class: 'pay-header' }, [
      el('div', {}, [
        el('h2', {}, '购买会员'),
        el('p', {}, '选择套餐后跳转收银台，支付成功自动生成卡密并绑定到当前账号；已有会员时长会自动叠加。'),
      ]),
      accountInfo,
    ]));

    let selected = TRIAL_PLAN;
    let payChannel = 1;

    const summaryPlan = el('div', { class: 'pay-summary-plan' });
    const summaryPrice = el('div', { class: 'pay-summary-price' });
    const summaryBtn = el('button', { class: 'btn btn-primary', type: 'button' }, '0.01 元体验');

    function renderSummary() {
      summaryPlan.textContent = `${selected.label} · ${selected.days === 0 ? '永久有效' : `${selected.days} 天`}`;
      summaryPrice.innerHTML = '';
      summaryPrice.appendChild(el('span', { class: 'cur' }, '¥'));
      summaryPrice.appendChild(document.createTextNode(selected.price));
      summaryBtn.textContent = selected.price === '0.01' ? '0.01 元体验' : '立即支付';
    }
    renderSummary();
    summaryBtn.addEventListener('click', (e) => handleBuyPlan(e, selected, payChannel));

    const channelBtns = {
      1: el('button', { class: 'pay-channel-btn active', type: 'button' }, '微信支付'),
      2: el('button', { class: 'pay-channel-btn', type: 'button' }, '支付宝'),
    };
    Object.entries(channelBtns).forEach(([key, btn]) => {
      btn.addEventListener('click', () => {
        payChannel = Number(key);
        Object.values(channelBtns).forEach((n) => n.classList.remove('active'));
        btn.classList.add('active');
      });
    });
    const channelPicker = el('div', { class: 'pay-channel' }, [
      el('span', { class: 'pay-channel-label' }, '支付方式'),
      el('div', { class: 'pay-channel-group' }, [channelBtns[1], channelBtns[2]]),
    ]);

    function planRow(plan, extraClass = '') {
      const row = el('button', {
        class: `pay-plan-row${extraClass ? ` ${extraClass}` : ''}`,
        type: 'button',
        'aria-pressed': extraClass.includes('selected') ? 'true' : 'false',
      }, [
        el('span', { class: 'pay-plan-radio' }, ''),
        el('div', { class: 'pay-plan-meta' }, [
          el('div', { class: 'pay-plan-name' }, [
            el('span', {}, plan.label),
            plan.tag ? el('span', { class: 'pay-plan-chip' }, plan.tag) : null,
          ]),
          el('div', { class: 'pay-plan-sub' }, plan.days === 0 ? '永久有效，无需续费' : `${plan.days} 天${plan.days >= 30 ? ` · 日均 ¥${(Number(plan.price) / plan.days).toFixed(2)}` : ''}`),
        ]),
        el('div', { class: 'pay-plan-amount' }, [el('span', { class: 'cur' }, '¥'), plan.price]),
      ]);
      row.addEventListener('click', () => {
        selected = plan;
        panel.querySelectorAll('.pay-plan-row').forEach((n) => {
          n.classList.remove('selected');
          n.setAttribute('aria-pressed', 'false');
        });
        row.classList.add('selected');
        row.setAttribute('aria-pressed', 'true');
        renderSummary();
      });
      return row;
    }

    const panel = el('div', { class: 'panel pay-panel' }, [
      el('div', { class: 'pay-layout' }, [
        el('div', { class: 'pay-main' }, [
          el('div', { class: 'pay-list' }, [
            planRow(TRIAL_PLAN, 'trial selected'),
            ...PAY_PLANS.map((plan) => planRow(plan, plan.featured ? 'featured' : '')),
          ]),
        ]),
        el('aside', { class: 'pay-aside' }, [
          el('h3', {}, '订单摘要'),
          summaryPlan,
          summaryPrice,
          el('ul', { class: 'pay-summary-features' }, [
            '支付成功自动到账',
            '卡密绑定当前账号',
            '会员时长自动叠加',
          ].map((text) => el('li', {}, text))),
          channelPicker,
          summaryBtn,
          el('p', { class: 'pay-tip' }, '若支付成功但会员未到账，请稍等片刻刷新账号中心，或联系管理员核对订单。'),
        ]),
      ]),
    ]);
    app.appendChild(panel);
  }

  // 收银台在新标签页打开后，原页面轮询订单状态：支付系统付完未必自动回跳，
  // 但其异步回调一定会把订单标记为已支付，检测到后直接打开个人中心，
  // 让用户在原页看到会员已到账，不必依赖收银台跳转。
  let payPollTimer = null;
  function stopPayPolling() {
    if (payPollTimer) { clearInterval(payPollTimer); payPollTimer = null; }
  }
  function startPayPolling(payId) {
    stopPayPolling();
    const deadline = Date.now() + 90000; // 异步回调可能有延迟，最多等 90 秒
    payPollTimer = setInterval(async () => {
      if (Date.now() > deadline) {
        stopPayPolling();
        flash('未检测到支付结果，请稍后到账号中心确认会员到账', 'warn');
        return;
      }
      try {
        const res = await fetch(`/api/pay/status?payId=${encodeURIComponent(payId)}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
        if (res.status === 401) { stopPayPolling(); return; }
        const data = await res.json();
        if (data && data.ok && data.data && data.data.state === 'paid') {
          stopPayPolling();
          flash('支付成功，会员已到账！', 'ok');
          await refreshAuth(); // 先拉最新卡密与到期时间，再弹个人中心
          openAccountModal();
        }
      } catch { /* 网络抖动，继续轮询 */ }
    }, 2000);
  }

  async function handleBuyPlan(event, plan, channel = 1) {
    // currentTarget 只在事件分发的同步阶段可读，await 之后再取恒为 null，按钮会既不转圈也无法恢复。
    const btn = event?.currentTarget || null;
    const btnLabel = btn ? btn.textContent : '';
    // 同样必须在任何 await 之前同步弹出空白新标签页：等待 refreshAuth/下单请求会失去用户手势上下文，
    // 之后再 window.open 会被浏览器拦截为 null，导致原页被整页跳走。
    const payWin = window.open('', '_blank');
    await refreshAuth();
    if (!auth) {
      payWin?.close();
      openAuthModal('login');
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '生成订单中...'; }
    try {
      const payId = `pay_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const res = await fetch('/api/pay/create', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ payId, type: channel === 2 ? 2 : 1, price: plan.price }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`下单失败：${res.status} ${errText}`);
      }
      const data = await res.json();
      if (!data.ok || !data.data || !data.data.payUrl) {
        throw new Error(data.error || '下单返回异常');
      }
      if (payWin) {
        payWin.location.href = data.data.payUrl;
      } else {
        // 弹窗仍被浏览器拦截：不跳走原页面，改为展示可点击入口
        const aside = document.querySelector('.pay-aside');
        if (aside) aside.appendChild(el('div', { class: 'pay-manual' }, [
          el('span', {}, '新窗口被浏览器拦截，请点击：'),
          el('a', { class: 'btn small', href: data.data.payUrl, target: '_blank', rel: 'noopener' }, '打开收银台'),
        ]));
      }
      startPayPolling(payId);
      flash('收银台已打开，扫码支付完成后将自动打开个人中心', 'ok');
    } catch (err) {
      stopPayPolling();
      payWin?.close();
      flash(err.message || '下单失败，请稍后重试', 'warn');
      if (btn) { btn.disabled = false; btn.textContent = btnLabel || '立即购买'; }
    }
  }

  function renderDocs() {
    clear(app);
    app.appendChild(el('section', { class: 'hero' }, [
      el('h2', {}, 'API 文档'),
      el('p', {}, '以下接口基于当前站点域名，公开接口以 GET 为主；除播放、直播清单与图片响应外均返回 JSON。播放地址实时解析、不入库。'),
    ]));

    const groups = [
      ['片库', [
        ['GET', '/api/vod/list', '影片列表，支持分类与年份筛选', 'pg 页码；t 分类（见下方分类表）；year 年份'],
        ['GET', '/api/vod/search', '关键词搜索', 'wd（≤60 字）；pg 页码'],
        ['GET', '/api/vod/detail', '影片详情，含剧集与多播放源', 'ids 逗号分隔，最多 20 个'],
        ['GET', '/api/vod/kan', '首页/栏目推荐，仅返回本站可播片源', 'section=home|movie|tv|variety|anime；limit 1–30（默认 12）'],
        ['GET', '/api/vod/channels', '创意频道清单', '—'],
        ['GET/POST', '/api/vod/channel', '频道片源分页；猜你喜欢', 'id、pg；id=guess 时 POST JSON { seeds≤5, exclude≤20 }'],
      ]],
      ['播放', [
        ['GET', '/play.m3u8', '解析并 302 到媒体地址；浏览器播放失败跳回首页提示', 'id；p 集序号（从 0 开始）；r=1 跳过缓存强制重解析'],
        ['GET', '/resolve', '同 /play.m3u8，返回 JSON { code, msg, url, name }', 'id、p、r'],
        ['GET', '/img', '海报代理，仅允许白名单 CDN 域名', 'url'],
      ]],
      ['电视直播', [
        ['GET', '/api/live/groups', '直播分组、频道总数与采集源状态', '—'],
        ['GET', '/api/live/channels', '直播频道与多线路分页', 'group、wd、pg、size（1–100，默认 60）'],
        ['GET', '/live.m3u', '合并后的直播清单（TVBox 用）', 'token（开启账号授权时必填）'],
        ['GET', '/live-proxy.m3u8', '代理 HTTP 直播清单并改写分片地址（HTTPS 页面兜底）', 'url'],
        ['GET', '/live-seg', '代理直播分片', 'url'],
        ['GET', '/api/live/warm', '定时任务预热直播快照，返回 { ok, total, updatedAt }', '—'],
        ['POST', '/api/live/refresh', '强制重新采集直播（需后台会话 + 同源）', '—'],
      ]],
      ['账号', [
        ['POST', '/api/auth/register', '注册并发送邮箱验证邮件（激活码在个人中心填写）', 'username、password、email'],
        ['POST', '/api/auth/verify-email', '用 6 位验证码完成邮箱验证并登录', 'email、code'],
        ['GET', '/api/auth/verify-email', '邮件一键验证链接，成功后跳回首页并登录', 'token'],
        ['POST', '/api/auth/resend-verification', '重新发送验证邮件', 'email'],
        ['POST', '/api/auth/login', '账号登录（需先完成邮箱验证）', 'username、password'],
        ['POST', '/api/auth/logout', '退出当前 token', '—'],
        ['GET', '/api/auth/me', '当前账号与令牌', '—'],
        ['POST', '/api/auth/renew', '使用激活码续期（需登录）', 'code'],
      ]],
      ['站点与授权', [
        ['GET', '/api/health', '健康检查：存储后端、数据库探测与缓存 TTL', '—'],
        ['GET', '/api/site', '站点配置：名称、公告、页脚、广告与授权开关', '—'],
        ['GET', '/api/ads', '公开广告位', 'slot=carousel（默认）或 nav'],
        ['GET', '/api/card/verify', '校验激活码（只查不核销）', 'code'],
      ]],
      ['TVBox / MacCMS 兼容', [
        ['GET', '/api/vod/tvbox', 'TVBox 配置 JSON（正确端点是这里，不是 /tvbox.json）', 'token（开启账号授权时必填）'],
        ['GET', '/api.php/provide/vod', 'MacCMS 兼容入口，别名 /vod', 'ac=list|detail；t、pg、wd、ids、year；token'],
      ]],
    ];
    const bodyRows = [];
    groups.forEach(([title, rows]) => {
      bodyRows.push(el('tr', { class: 'docs-group' }, [el('td', { colspan: '4' }, title)]));
      rows.forEach((r) => bodyRows.push(el('tr', {}, r.map((c, i) => el('td', {}, i === 1 ? el('code', {}, c) : c)))));
    });
    const table = el('table', { class: 'docs' }, [
      el('thead', {}, [el('tr', {}, ['方法', '路径', '说明', '参数'].map((h) => el('th', {}, h)))]),
      el('tbody', {}, bodyRows),
    ]);
    const panel1 = el('div', { class: 'panel' }, [el('h3', {}, '接口列表'), table]);
    app.appendChild(panel1);

    const catRows = [];
    CATEGORIES.forEach((grp) => grp.items.forEach((c) => {
      catRows.push([grp.group, c.name, c.t || '（空）']);
      (c.subs || []).forEach((s) => catRows.push([`${grp.group} · ${c.name}`, s.name, String(s.t)]));
    }));
    RANKS.forEach((r) => catRows.push(['榜单（排序，非一级分类）', r.name, r.t]));
    const catTable = el('table', { class: 'docs' }, [
      el('thead', {}, [el('tr', {}, ['分组', '名称', 't 值'].map((h) => el('th', {}, h)))]),
      el('tbody', {}, catRows.map((r) => el('tr', {}, r.map((c) => el('td', {}, c))))),
    ]);
    app.appendChild(el('div', { class: 'panel' }, [el('h3', {}, '分类参数 t'), catTable]));

    app.appendChild(el('div', { class: 'panel' }, [
      el('h3', {}, '调用约定'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '授权：开启 REQUIRE_CARD 后，片库、播放、直播分组/频道/清单、TVBox 与 MacCMS 接口需携带账号令牌；读取顺序为 ?token= → X-Auth-Token 请求头 → Authorization: Bearer → qy_auth Cookie。卡密仅用于注册/续期激活，旧 ?code= 在迁移期仍可临时访问。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '数据来自公开影视元数据接口，本站不存储影片文件。播放地址为短时有效的 m3u8，访问 /play.m3u8 时实时解析。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '返回：列表与详情使用 MacCMS 字段（code、page、pagecount、total、list）；详情里的播放地址统一改写为本站 /play.m3u8?id=&p=，TVBox 与客户端无需关心上游域名。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '榜单参数：t=new 最新（豆瓣新片榜）、t=hot 最热（豆瓣实时热门电影与剧集）、t=score 高分推荐（豆瓣电影 Top250），标题再按片名精确匹配本站可播片源，均可与 year 组合使用；它们也出现在 TVBox 的分类（class）中。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '播放源：详情 vod_play_from 中「趣影一线」为该条目自身来源，「趣影二线」为另一采集源对位的同片线路；两源按片名（忽略大小写与空格）+年份匹配，vod_play_url 以 $$$ 与之一一对应，跨源对位失败时只有一线。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '创意频道：/api/vod/channels 返回频道清单（高分榜、口碑榜、猜你喜欢、影视系列、明星频道、国漫）。频道片源优先从本站数据库筛选，不足时自动采集并入库；高分榜/口碑榜评分来自采集站点，非豆瓣官方数据。id=guess 需 POST JSON：seeds（最近浏览的影片 ID，≤5 个）、exclude（需排除的 ID，≤20 个），无有效种子时回退口碑榜；该接口响应为 no-store，浏览记录不上共享缓存。'),
      el('p', { style: 'font-size:13px;color:var(--text-dim);line-height:1.8' },
        '推荐片单：/api/vod/kan 采集公开首页与各栏目（section=home/movie/tv/variety/anime）的推荐标题，再用片名精确匹配本站已有的厂长 / 暴风片源，返回的 vod_id 均为本站可播放 ID；推荐来源仅作标题参考，不直接播放。全部匹配失败时回退为对应分类列表（source=fallback）。'),
    ]));

    app.appendChild(el('div', { class: 'panel' }, [
      el('h3', {}, '调用示例'),
      el('pre', { style: 'margin:0;font-size:12.5px;line-height:1.9;color:var(--text-dim);white-space:pre-wrap;word-break:break-all' }, [
        'curl "<站点>/api/vod/list?t=1&pg=1"',
        'curl "<站点>/api/vod/search?wd=庆余年"',
        'curl "<站点>/api/vod/detail?ids=<影片ID>"',
        'curl "<站点>/play.m3u8?id=<影片ID>&p=0"',
        'curl "<站点>/api/live/channels?group=卫视&size=20"',
        'curl "<站点>/api/vod/tvbox?token=<账号令牌>"',
      ].join('\n')),
    ]));
  }

  // ---- router ----
  function setView(v) {
    if (state.view === 'live' && v !== 'live') stopLivePlayback();
    if (state.view === 'pay' && v !== 'pay') stopPayPolling(); // 离开购买页即停轮询，避免 90 秒空转与过期 flash
    state.view = v;
    const viewUrl = new URL(location.href);
    if (ROUTE_VIEWS.includes(v)) viewUrl.searchParams.set('view', v);
    else viewUrl.searchParams.delete('view');
    history.replaceState(null, '', `${viewUrl.pathname}${viewUrl.search}${viewUrl.hash}`);
    document.querySelectorAll('.nav-link').forEach((a) => {
      const active = a.dataset.view === v;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    if (v === 'home') renderHome();
    else if (v === 'search') renderSearch();
    else if (v === 'channels') renderChannels();
    else if (v === 'live') { ensureHls().catch(() => {}); renderLive(); }
    else if (v === 'tvbox') renderTvbox();
    else if (v === 'download') renderDownload();
    else if (v === 'pay') renderPay();
    else if (v === 'docs') renderDocs();
  }

  document.querySelectorAll('.nav-link[data-view]').forEach((a) => {
    a.addEventListener('click', (e) => { e.preventDefault(); setView(a.dataset.view); });
  });

  // ---- boot ----
  async function boot() {
    await Promise.all([refreshAuth(), refreshOAuthProviders()]);
    updateAuthButton();
    const authBtn = document.getElementById('authBtn');
    if (authBtn) authBtn.addEventListener('click', () => { if (auth) openAccountModal(); else openAuthModal('login'); });
    // OAuth 发现文档中的 authorization_endpoint 指向 /?login=1，未登录时直接弹出登录框。
    if (bootParams.get('login') === '1' && !auth) openAuthModal('login');
    // 邮箱一键验证链接跳回：成功时服务端已下发 Cookie，失败时提示重新发送。
    const verified = bootParams.get('verified');
    const verifyError = bootParams.get('verify_error');
    if (verified || verifyError) {
      if (verified) {
        await refreshAuth();
        updateAuthButton();
        if (auth && !isActivated(auth)) {
          flash('邮箱验证成功，请在个人中心填写激活码激活账号');
          openAccountModal();
        } else {
          flash('邮箱验证成功，已登录');
        }
      } else {
        flash('验证链接无效或已过期，请重新发送验证邮件', 'warn');
        openAuthModal('login');
      }
      const clean = new URL(location.href);
      clean.searchParams.delete('verified');
      clean.searchParams.delete('verify_error');
      history.replaceState(null, '', clean.toString());
    }
    // 第三方登录回跳：成功时服务端已下发 Cookie，失败时给出对应原因。
    const oauthOk = bootParams.get('oauth');
    const oauthError = bootParams.get('oauth_error');
    if (oauthOk || oauthError) {
      if (oauthOk === 'bound') {
        flash('第三方账号绑定成功');
        if (auth) openAccountModal();
      } else if (oauthOk) {
        await refreshAuth();
        updateAuthButton();
        flash('已通过第三方账号登录');
      } else {
        flash(OAUTH_ERRORS[oauthError] || OAUTH_ERRORS.failed, 'warn');
        if (oauthError !== 'not_bound' && oauthError !== 'login_required') openAuthModal('login');
      }
      const clean = new URL(location.href);
      clean.searchParams.delete('oauth');
      clean.searchParams.delete('oauth_error');
      history.replaceState(null, '', clean.toString());
    }
    try {
      const conf = await api('/api/site');
      site = { ...site, ...conf };
    } catch { /* 使用默认站点配置 */ }
    document.title = `${site.name} · 影视直播`;
    const nameEl = document.querySelector('.brand-text h1');
    const subEl = document.querySelector('.brand-text .subtitle');
    if (nameEl) nameEl.textContent = site.name;
    if (subEl) subEl.textContent = site.subtitle;
    const footEl = document.querySelector('.footer p');
    if (footEl && site.footer) footEl.textContent = site.footer;
    refreshHealth();
    loadNavAd();
    const initialView = bootParams.get('view');
    setView(ROUTE_VIEWS.includes(initialView) ? initialView : 'home');
    // 空闲预热播放器：用户浏览首页这几秒就把 hls.js 下载好，进直播点台时零等待。
    idleWarm(() => ensureHls().catch(() => {}));
  }

  boot();
})();
