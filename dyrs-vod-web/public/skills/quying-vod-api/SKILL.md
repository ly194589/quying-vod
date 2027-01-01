---
name: quying-vod-api
description: 查询趣影（quying.aiclaw007.cn）的影视目录、搜索、详情、TVBox 配置与直播清单接口。
---

# 趣影 VOD API

趣影把公开采集接口适配为 TVBox / MacCMS 兼容的 JSON 片库和 M3U 直播清单。本站不存储影片文件，播放地址是上游直链 m3u8。

## 何时使用

- 需要按分类、年份或关键词查询影视条目
- 需要获取某部影片的剧集与播放地址
- 需要 TVBox / MacCMS 兼容的配置或接口
- 需要央视、卫视与地方台的直播清单

## 鉴权

片库、详情、播放解析与直播接口需要账号令牌，任选一种传递方式：

- 查询参数：`?token=<token>`
- 请求头：`X-Auth-Token: <token>`
- 请求头：`Authorization: Bearer <token>`

令牌由站点注册/登录获得。未携带令牌时返回 HTTP 401。

## 常用接口

- 健康检查：`GET /api/health`（公开）
- 影片列表：`GET /api/vod/list?pg=1&t=1&year=2025`
  - `t`：1 电影、2 连续剧、3 综艺、4 动漫、5 短剧
- 搜索：`GET /api/vod/search?wd=关键词&pg=1`
- 详情：`GET /api/vod/detail?ids=cz-123`
- TVBox 配置：`GET /api/vod/tvbox`
- 直播清单：`GET /live.m3u`、`GET /live-mini.m3u`
- 播放解析：`GET /resolve?id=cz-123&p=0`

## Markdown 版本

请求首页时携带 `Accept: text/markdown` 可获取纯 Markdown 站点说明。

## 发现文档

- 站点地图：`/sitemap.xml`
- 接口目录：`/.well-known/api-catalog`
- OpenAPI：`/openapi.json`
