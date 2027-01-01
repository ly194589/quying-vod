# 趣影片库 API 文档

Base URL：`https://quying.aiclaw007.cn`

面向第三方客户端 / 播放器的公开接口。所有接口均 GET、返回 JSON（播放与清单类除外），支持跨域。

## 鉴权（默认强制）

片库、播放、直播类接口**默认必须携带有效卡密**，未携带或卡密失效返回 `401`，播放受限。三选一：

- Query：`?code=你的卡密`
- 请求头：`X-Auth-Code: 你的卡密`
- Cookie：`qy_card=你的卡密`

未携带或卡密失效返回 `401`。卡密只替换成你自己的，下文示例一律用 `QY-XXXX-XXXX-XXXX` 占位。

## ID 与序号约定

- `vod_id` 带 `cz-` 前缀（如 `cz-150101`）或为纯数字，两种 ID 属于不同命名空间，**不可互换使用**。
- 播放接口的 `p` 为详情返回的剧集序号，从 `0` 开始，按 `vod_play_url` 展开后的全局顺序取值。

## 1. 片库

### 列表 `GET /api/vod/list`

| 参数 | 说明 |
| --- | --- |
| `t` | 一级分类 `1` 电影 / `2` 电视剧 / `3` 综艺 / `4` 动漫 / `5` 短剧；也支持二级分类 id；`new` 最新、`hot` 最热、`score` 高分 |
| `year` | 年份，如 `2026`；`older` 为更早 |
| `pg` | 页码，默认 `1` |
| `pagesize` | 每页条数，默认 `40`，范围 `10–100` |

别名：`/api.php/provide/vod?ac=list`、`/vod`，参数相同。

### 搜索 `GET /api/vod/search?wd=关键词`

支持 `pg`、`pagesize`，返回结构同列表。

### 详情 `GET /api/vod/detail?ids=cz-150101`

`ids` 支持逗号分隔多个 id。返回 MacCMS 结构，主要字段：

```json
{
  "code": 1,
  "total": 1,
  "list": [{
    "vod_id": "cz-150101",
    "vod_name": "朋友之名",
    "type_name": "电视剧",
    "vod_year": "2026",
    "vod_area": "其它",
    "vod_pic": "https://…/poster.jpg",
    "vod_remarks": "已完结",
    "vod_play_from": "趣影一线$$$趣影二线",
    "vod_play_url": "第01集$https://quying.de5.net/play.m3u8?id=cz-150101&p=0#第02集$…$$$HD$https://quying.de5.net/play.m3u8?id=cz-150101&p=12"
  }]
}
```

`vod_play_url` 为 MacCMS 格式：剧集之间用 `#` 分隔，集名与地址用 `$` 分隔，多组线路用 `$$$` 分隔。

「趣影一线」是该条目自身的采集源（厂长或暴风），「趣影二线」是另一采集源里对位的同片线路；两源按片名（忽略大小写与空格）+年份匹配，对位不到时只返回一线。

## 2. 播放

| 接口 | 返回 | 用途 |
| --- | --- | --- |
| `/play.m3u8?id=<vod_id>&p=<序号>` | `302` 到实际 m3u8 | 播放器直接点播 |
| `/resolve?id=<vod_id>&p=<序号>` | `{"code":1,"msg":"ok","url":"…","name":"…"}` | 只要播放地址 |
| `/watch.m3u8?id=<vod_id>&p=<序号>` | m3u8 清单文本 | 网页内播放（经本站代理改写） |

失败约定：剧集不存在返回 `404`；上游全部不可用返回 `502` JSON；浏览器文档导航会回跳 `/?error=playback`。

## 3. TVBox 配置

`GET /api/vod/tvbox`

返回 TVBox 可用站点配置（含站点请求头）。开启卡密时订阅地址需带 `?code=`，返回的 `api` 地址会自动透传卡密。

## 4. 直播

| 接口 | 说明 |
| --- | --- |
| `/live.m3u` | 全量直播清单（M3U） |
| `/live-mini.m3u` | 精选清单（央视 / 卫视 / 主要地方，人工核验后固化） |
| `/api/live/groups` | 分组与源统计 |
| `/api/live/channels?group=央视&wd=&page=1&size=60` | 频道查询，返回频道名、分组、台标、线路列表 |

清单支持 `#EXTVLCOPT` / `#KODIPROP` 等播放器扩展，客户端按自身能力解析。

## 5. 其他公开接口

| 接口 | 说明 |
| --- | --- |
| `/api/site` | 站点名、副标题、公告等前台配置 |
| `/api/ads?slot=carousel` 或 `nav` | 启用的广告位 |
| `/api/card/verify?code=` | 卡密有效性查询（只查询，不核销） |
| `/api/health` | 健康检查 |
| `/img?url=<海报地址>` | 海报同源代理（白名单域名） |

## 错误与限流

- `401` 未授权 / 卡密失效；`404` 资源不存在；`502` 上游暂不可用。
- 登录、卡密校验等敏感接口有频率限制，触发返回 `429`，客户端应退避重试。
- 列表、详情有 CDN 缓存，调试时可加 `&_=<时间戳>` 穿透。
