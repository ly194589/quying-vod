// 创意频道与首页栏目扩展回归：频道分组、新 kind（type/classic/latest/hot）、前端栏目接入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const server = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const sqlite = fs.readFileSync(new URL('./catalog-store.mjs', import.meta.url), 'utf8');
const pg = fs.readFileSync(new URL('./pg-store.mjs', import.meta.url), 'utf8');
const app = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const styles = fs.readFileSync(new URL('./public/styles.css', import.meta.url), 'utf8');
const index = fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');

test('频道清单显著扩充且每个频道都带分组，新类型覆盖四大 kind', () => {
  const kinds = ['hot', 'latest', 'classic', 'type'];
  for (const k of kinds) {
    assert.match(server, new RegExp(`kind: '${k}'`), `缺少 kind=${k} 频道定义`);
  }
  const groups = ['为你精选', '系列宇宙', '明星专场', '类型片单', '动漫短剧'];
  for (const g of groups) assert.match(server, new RegExp(`group: '${g}'`));
  // 既有频道保留分组后仍工作；新增频道采用已验证命中率的演员/关键词。
  for (const id of ['fourclassics', 'tomb', 'star-liu-dehua', 'type-scifi', 'type-short', 'type-football']) {
    assert.match(server, new RegExp(`id: '${id}'`));
  }
  assert.match(server, /typeIds: \['24'\]/);
  assert.match(server, /maxYear: 2015/);
});

test('频道规则、匹配与采集同步支持新 kind，避免频道成空池', () => {
  // channelRule 把新 kind 透传给库筛选（否则库内筛选直接返回空）。
  assert.match(server, /if \(ch\.kind === 'type'\) return \{ kind: 'type', typeIds:/);
  assert.match(server, /if \(ch\.kind === 'classic'\) return \{ kind: 'classic', maxYear:/);
  // 匹配：类型按 type_id，经典按年份+评分。
  assert.match(server, /if \(ch\.kind === 'type'\) return \(ch\.typeIds \|\| \[\]\)\.map\(String\)\.includes/);
  assert.match(server, /ch\.kind === 'classic'[\s\S]{0,200}channelScore\(v\) > 0/);
  // 排序：latest 按 vod_time 倒序；hot 与 praise 一样按热度。
  assert.match(server, /channelTime\(b\)\.localeCompare\(channelTime\(a\)\)/);
  assert.match(server, /ch\.kind === 'praise' \|\| ch\.kind === 'hot'/);
  // 采集：类型按 type_id 拉分类页，经典用 year 参数，热更/热门拉最新页。
  assert.match(server, /upstreamJson\(\{ ac: 'detail', t: id, pg \}/);
  assert.match(server, /upstreamJson\(\{ ac: 'detail', year: String\(y\), pg: 1 \}/);
  assert.match(server, /ch\.kind === 'latest' \|\| ch\.kind === 'hot'[\s\S]{0,120}upstreamJson\(\{ ac: 'detail', pg \}/);
});

test('频道接口返回分组字段供前端按栏目渲染', () => {
  assert.match(server, /\/api\/vod\/channels[\s\S]{0,400}\(\{ id, name, icon, desc, kind, group \}\)/);
});

test('两种存储都支持新 kind 的库内筛选，Postgres 与 SQLite 语义一致', () => {
  for (const [label, src] of [['sqlite', sqlite], ['pg', pg]]) {
    assert.match(src, /rule\.kind === 'type'/, `${label} 缺 type 分支`);
    assert.match(src, /rule\.kind === 'classic'/, `${label} 缺 classic 分支`);
    assert.match(src, /rule\.kind === 'latest'/, `${label} 缺 latest 分支`);
    assert.match(src, /rule\.kind === 'hot'/, `${label} 缺 hot 分支`);
    assert.match(src, /type_id IN/, `${label} 缺 type_id 筛选`);
  }
  // SQLite/PG 都按 vod_time 倒序、按热度倒序，与排序规则对齐。
  assert.match(sqlite, /json_extract\(payload_json,'\$\.vod_time'\) DESC/);
  assert.match(pg, /payload_json::jsonb->>'vod_time' DESC/);
  assert.match(pg, /vod_year' \$\d+\$|vod_year'::int|::int ELSE 0 END <=/, 'PG 年份过滤需数值化避免字符串比较');
});

test('首页新增特色栏目并复用频道池数据源，不再多打上游推荐接口', () => {
  // loadPortalSection 支持 channel 参数，直接取频道池第一页。
  assert.match(app, /params\.channel[\s\S]{0,120}\/api\/vod\/channel\?id=/);
  for (const [title, ch] of [['高分佳作', 'score'], ['科幻冒险', 'type-scifi'], ['经典老片', 'classic'], ['最近热更', 'latest'], ['短剧速看', 'type-short']]) {
    assert.match(app, new RegExp(`'${title}'[\\s\\S]{0,80}channel: '${ch}'`), `首页缺栏目 ${title}`);
  }
});

test('频道页按栏目分组渲染，分组标题有样式', () => {
  assert.match(app, /function channelCardEl\(c, mini\)/);
  assert.match(app, /const key = c\.group \|\| '特色频道'/);
  assert.match(app, /class: 'channel-group-title'/);
  assert.match(app, /items\.forEach\(\(c\) => grid\.appendChild\(channelCardEl\(c, false\)\)\)/);
  // 首页创意专题预览复用同一卡片构造函数，避免两处渲染分叉。
  assert.match(app, /channel-preview-grid[\s\S]{0,200}channelCardEl\(c, true\)/);
  assert.match(styles, /\.channel-group-title/);
});

test('静态资源版本串随本次前端改动更新', () => {
  assert.match(index, /app\.js\?v=20261212b/);
  assert.match(index, /styles\.css\?v=20261212a/);
});
