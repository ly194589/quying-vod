import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync(new URL('./public/app.js', import.meta.url), 'utf8');
const styles = fs.readFileSync(new URL('./public/styles.css', import.meta.url), 'utf8');
const index = fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');

test('导航与路由接入应用下载页，三端内容完整', () => {
  assert.match(index, /data-view="download" class="nav-link">APP<\/a>/);
  assert.match(app, /function renderDownload\(\)/);
  assert.match(app, /else if \(v === 'download'\) renderDownload\(\)/);
  assert.match(app, /ROUTE_VIEWS\.includes\(initialView\)/);
  assert.match(app, /const ROUTE_VIEWS = \['channels', 'live', 'tvbox', 'download', 'pay', 'docs'\]/);
  for (const name of ['安卓手机版', 'TV 端', 'iOS 版']) {
    assert.match(app, new RegExp(`name: '${name}'`));
  }
  assert.match(app, /pending: 'iOS 开发中'/);
  assert.match(app, /class: 'download-guide'/);
});

test('APK 地址已配置，下载页开放安卓与 TV 安装包', () => {
  assert.match(app, /android: '\/downloads\/quyingphone-\d+\.\d+\.\d+\.apk'/);
  assert.match(app, /tv: '\/downloads\/quyingtv-\d+\.\d+\.\d+\.apk'/);
  assert.match(app, /const available = Boolean\(url\)/);
  assert.match(app, /href: url, download: '', rel: 'noopener'/);
  assert.match(app, /disabled: true \}, pending \|\| '安装包待接入'/);
});

test('安装包文件随代码提交，下载地址不会 404', () => {
  const list = fs.readdirSync(new URL('./public/downloads', import.meta.url)).filter((f) => f.endsWith('.apk'));
  for (const name of list) {
    assert.ok(fs.statSync(new URL(`./public/downloads/${name}`, import.meta.url)).size > 500 * 1024);
  }
  for (const key of ['android', 'tv']) {
    const m = app.match(new RegExp(`${key}: '(/downloads/[^']+\\.apk)'`));
    if (m) assert.ok(list.includes(m[1].split('/').pop()), `${m[1]} 缺失`);
  }
});

test('下载页具备独立视觉与响应式布局', () => {
  for (const selector of ['.download-hero', '.download-grid', '.download-card', '.download-guide']) {
    assert.match(styles, new RegExp(selector.replace('.', '\\.')));
  }
  assert.match(styles, /@media \(max-width: 620px\)[\s\S]*\.download-grid \{ grid-template-columns: 1fr; \}/);
});

test('静态资源版本串随下载页改动更新', () => {
  assert.match(index, /app\.js\?v=20261220a/);
  assert.match(index, /styles\.css\?v=20261213f/);
});
