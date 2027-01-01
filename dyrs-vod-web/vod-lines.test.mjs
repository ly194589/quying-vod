// 双源线路回归测试：详情要同时给出「自身源一线 + 跨源对位二线」，
// 且 /play.m3u8 的 p 序号在两线之间连续编号、分别解析到各自的直链。
// 用假上游代替真实采集站，避免测试依赖外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.REQUIRE_CARD = '0';
process.env.DISABLE_DB = '1';
process.env.ALLOW_LOCAL_PROXY = '1';
// 避免导入 server.mjs 时启动监听与直播预热（测试自己起 http 服务）。
process.env.VERCEL = '1';

const serverSrc = fs.readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function request(port, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: target, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function json(res, data) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// 厂长侧：ids=100 是「测试剧集」(2026)，ids=101 是「跨年剧集」(2025)。
const CZ_ROWS = {
  100: { vod_id: 100, vod_name: '测试剧集', vod_year: '2026', type_id: 1, type_name: '电影', vod_pic: 'https://p1.czzyplay.com/images/100/poster', vod_play_from: 'changzhang', vod_play_url: '' },
  101: { vod_id: 101, vod_name: '跨年剧集', vod_year: '2025', type_id: 1, type_name: '电影', vod_pic: 'https://p1.czzyplay.com/images/101/poster', vod_play_from: 'changzhang', vod_play_url: '' },
};

// 暴风侧：同名同年份可对位；同名不同年份不可对位。
const BFZY_ROWS = {
  测试剧集: { vod_id: 555, vod_name: '测试剧集', vod_year: '2026', type_id: 1, type_name: '电影', vod_play_from: 'bfzy', vod_play_url: '' },
  跨年剧集: { vod_id: 666, vod_name: '跨年剧集', vod_year: '2024', type_id: 1, type_name: '电影', vod_play_from: 'bfzy', vod_play_url: '' },
};

async function startFakes() {
  // 分片 CDN 常把请求 302 到另一个 CDN 域名；这里用两个不同端口模拟跨源跳转。
  const media2 = http.createServer((req, res) => {
    if (req.url.startsWith('/media/seg')) {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      res.end(Buffer.alloc(1024, 7));
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  const media2Port = await listen(media2);

  let mediaPort = 0;
  const media = http.createServer((req, res) => {
    if (req.url === '/media/cz.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nhttp://127.0.0.1:${mediaPort}/media/redir-cz.ts\n#EXT-X-ENDLIST\n`);
      return;
    }
    if (req.url === '/media/bfzy.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nhttp://127.0.0.1:${mediaPort}/media/redir-bfzy.ts\n#EXT-X-ENDLIST\n`);
      return;
    }
    if (req.url.startsWith('/media/redir-')) {
      const name = req.url.includes('cz') ? 'seg-cz.ts' : 'seg-bfzy.ts';
      res.writeHead(302, { Location: `http://127.0.0.1:${media2Port}/media/${name}` });
      res.end();
      return;
    }
    res.writeHead(404); res.end('not found');
  });
  mediaPort = await listen(media);

  const cz = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    if (q.get('ids')) {
      const row = CZ_ROWS[q.get('ids')];
      json(res, row ? { list: [{ ...row, vod_play_url: `第01集$http://127.0.0.1:${mediaPort}/media/cz.m3u8` }] } : { list: [] });
      return;
    }
    // 厂长侧不提供暴风条目的对位结果。
    json(res, { list: [] });
  });
  const czPort = await listen(cz);

  const bfzy = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const wd = q.get('wd');
    const row = wd ? BFZY_ROWS[wd] : null;
    if (row) {
      json(res, { list: [{ ...row, vod_play_url: `HD$http://127.0.0.1:${mediaPort}/media/bfzy.m3u8` }] });
      return;
    }
    json(res, { list: [] });
  });
  const bfzyPort = await listen(bfzy);

  return { media, media2, cz, bfzy, mediaPort, media2Port, czPort, bfzyPort };
}

const fakes = await startFakes();
process.env.CZ_UPSTREAM_HOST = `http://127.0.0.1:${fakes.czPort}`;
process.env.VOD_UPSTREAM_HOST = `http://127.0.0.1:${fakes.bfzyPort}`;

const { requestHandler } = await import('./server.mjs');
const app = http.createServer(requestHandler);
const port = await listen(app);

test.after(async () => {
  await close(app);
  await close(fakes.media);
  await close(fakes.media2);
  await close(fakes.cz);
  await close(fakes.bfzy);
});

test('详情给出自身源一线 + 跨源对位二线，p 序号跨线连续', async () => {
  const res = await request(port, '/api/vod/detail?ids=cz-100');
  assert.equal(res.status, 200);
  const d = JSON.parse(res.body).list[0];
  assert.equal(d.vod_play_from, '趣影一线$$$趣影二线');
  const groups = d.vod_play_url.split('$$$');
  assert.equal(groups.length, 2);
  assert.match(groups[0], /p=0$/);
  assert.match(groups[1], /p=1$/);
});

test('同名不同年份不串线，只返回一线', async () => {
  const res = await request(port, '/api/vod/detail?ids=cz-101');
  assert.equal(res.status, 200);
  const d = JSON.parse(res.body).list[0];
  assert.equal(d.vod_play_from, '趣影一线');
  assert.equal(d.vod_play_url.split('$$$').length, 1);
});

test('两条线的播放地址分别解析到各自上游直链', async () => {
  const first = await request(port, '/play.m3u8?id=cz-100&p=0');
  const second = await request(port, '/play.m3u8?id=cz-100&p=1');
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.match(first.body, /#EXTM3U/);
  assert.match(second.body, /#EXTM3U/);
  // 两线内容不同，说明 p=1 走的是跨源对位那一条，而不是重复自身源。
  assert.notEqual(first.body, second.body);
});

test('海报回源放宽超时并在失败时回退浏览器直取', () => {
  assert.match(serverSrc, /const IMAGE_TIMEOUT_MS = Number\(ENV\.IMAGE_TIMEOUT_MS\) \|\| 20000;/);
  assert.match(serverSrc, /async function fetchImage\(target\) \{\s*\n\s*return httpGetText\(target, \{\s*\n\s*timeout: IMAGE_TIMEOUT_MS,/);
  assert.match(serverSrc, /res\.writeHead\(302, \{ Location: parsed\.toString\(\), 'Cache-Control': 'public, max-age=60' \}\);/);
  assert.doesNotMatch(serverSrc, /img-debug/);
});

test('点播分片 302 到上游 CDN 直连：不再由 Worker 中转分片', async () => {
  // 分片经 Worker 中转在线上实测 20–40 秒，超过 hls.js 分片超时；改为 302 让播放器直连 CDN。
  const res = await request(port, '/watch.m3u8?id=cz-100&p=0');
  assert.equal(res.status, 200);
  assert.match(res.body, /#EXTM3U/);
  const seg = res.body.split('\n').find((line) => line.includes('/vod-seg'));
  assert.ok(seg, '清单里应有改写后的分片链接');
  const segRes = await request(port, seg.replace(/^https?:\/\/[^/]+/, ''));
  assert.equal(segRes.status, 302);
  assert.match(String(segRes.headers.location || ''), /^http:\/\/127\.0\.0\.1:\d+\/media\//);
});
