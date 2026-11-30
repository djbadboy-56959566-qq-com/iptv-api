# 自建 IPTV 直播源说明（fork 自 wcb1969/iptv-api）

> 本仓库在 wcb1969/iptv-api 基础上做了个性化定制，配合 Cloudflare Worker 分发网关，
> 形成一条全自动的直播源「采集 → 产出 → 分发」链路。本文记录全部配置与使用方法。

---

## 一、整体架构

```
GitHub Actions（海外服务器，定时采集测速）
        │  每天 北京时间 06:00 / 18:00 自动运行（约 50 秒）
        ▼
output/result.m3u + output/result.txt   ←─ 自动 commit 回本仓库
        │
        ▼
Cloudflare Worker 分发网关（iptv-new）
        │  读取 raw 地址 → 缓存 1 小时 → 提供 m3u / txt / json
        ▼
订阅地址（Cloudflare 边缘，国内可直连）
```

- 采集与测速全部在 GitHub 海外服务器上执行，不受国内网络影响
- Worker 只做分发，不采集、不测速、不存储频道内容
- 播放时视频流直接连各频道源站，不经订阅地址

---

## 二、订阅地址

| 用途 | 地址 |
|---|---|
| **TVBox（手机/电视通用）** | `https://iptv.pro4.eu.cc/txt` |
| **M3U 播放器（TiviMate/PotPlayer 等）** | `https://iptv.pro4.eu.cc/m3u` |
| JSON 数据（开发用） | `https://iptv.pro4.eu.cc/json` |
| 健康检查 | `https://iptv.pro4.eu.cc/health` |
| 备用域名（如已修复） | `https://iptv.p4.netlib.re/txt`、`/m3u` |
| GitHub raw 直链（国内不稳，仅备用） | `https://raw.githubusercontent.com/djbadboy-56959566-qq-com/iptv-api/master/output/result.m3u` |

- TVBox 填 `/txt`；M3U 播放器填 `/m3u`
- 首次访问 1~2 秒（回源拉清单），之后命中缓存，很快
- 浏览器直接打开 `/m3u` 显示黑屏播放器是正常现象（Chrome 不支持 HLS 清单展示），按 Ctrl+U 可查看源码

---

## 三、相对上游的改动清单

### 1. `.github/workflows/main.yml`
- `operating-system: ['ubuntu-20.04']` → `['ubuntu-latest']`
- 原因：ubuntu-20.04 runner 镜像 2025 年 4 月已被 GitHub 退役，不改会永远排队

### 2. `config/demo.txt`（频道模板）
- 替换为精简模板（约 450 频道）：保留央视/卫视/各省市级主干 + 港澳台 + 电影/体育/动画等分类
- 删除了大量县级小台（公开源匹配不到，白白拖慢检索）

### 3. `config/config.ini`（提速配置，只改 7 项）

| 配置项 | 改为 | 作用 |
|---|---|---|
| `open_hotel` | `False` | 关 FOFA 酒店源采集（提速大头） |
| `open_multicast` | `False` | 关组播源采集（提速大头） |
| `open_filter_speed` | `False` | 不按速率删台（保留更多频道） |
| `open_filter_resolution` | `False` | 不按分辨率删台 |
| `open_sort` | `False` | 关闭测速排序 |
| `urls_limit` | `3` | 每频道保留 3 个接口 |
| `subscribe_num` | `5` | 每订阅源取 5 个接口 |

> 效果：单次运行从 30+ 分钟降到约 50 秒。

### 4. `config/subscribe.txt`（订阅源，9 条）

```
https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/result.m3u
https://iptv-org.github.io/iptv/countries/cn.m3u
https://iptv-org.github.io/iptv/countries/hk.m3u
https://iptv-org.github.io/iptv/countries/tw.m3u
https://iptv-org.github.io/iptv/countries/mo.m3u
https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u
https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv6.m3u
https://raw.githubusercontent.com/vbskycn/iptv/master/tv/iptv4.txt
https://raw.githubusercontent.com/YanG-1989/m3u/main/Gather.m3u
```

> 覆盖：中国大陆 + 中国香港 + 中国台湾 + 中国澳门。

---

## 四、Cloudflare Worker 网关（worker.js）

代码见本仓库 `worker.js`（若未提交，请与本说明一起放入仓库根目录）。

**部署方式**：Cloudflare Dashboard → Workers → 创建/编辑 Worker → 在线编辑器全选粘贴 → 部署
**绑定域名**：Worker → 设置 → 域和路由 → 添加自定义域（CF 自动建 DNS 和证书）

**代码内需要维护的两处常量**：

```js
const DEFAULT_UPSTREAMS = [
  // 上游清单地址，本仓库产出变化时无需改动
  "https://raw.githubusercontent.com/djbadboy-56959566-qq-com/iptv-api/master/output/user_result.m3u",
  "https://raw.githubusercontent.com/djbadboy-56959566-qq-com/iptv-api/master/output/result.m3u",
];

const BOUND_DOMAINS = [
  // 绑定的自定义域名，首页按此列表生成可复制地址；增删域名后同步改这里并重新部署
  "https://iptv.pro4.eu.cc",
  "https://iptv.p4.netlib.re",
];
```

其他能力：边缘缓存 1 小时（`CACHE_TTL` 环境变量）、多上游自动 fallback、
可选访问口令（`ACCESS_TOKEN` 环境变量）、CORS、自动过滤上游「更新时间」伪频道。

---

## 五、日常使用与维护

| 想做什么 | 怎么做 |
|---|---|
| 手动更新一次 | Actions → Update schedule → Run workflow |
| 加频道 | 编辑 `config/demo.txt`，一行一个频道名（分类用 `xxx,#genre#`） |
| 换/加订阅源 | 编辑 `config/subscribe.txt`，一行一个直链 |
| 调每频道接口数 | `config/config.ini` 的 `urls_limit` |
| 恢复质量过滤（宁缺毋滥） | `open_filter_speed` / `open_filter_resolution` 改回 `True` |
| 看结果 | 仓库 `output/` 目录，或直接打开订阅地址 |

---

## 六、避坑记录（血泪教训）

1. **ubuntu-20.04 已退役**：Fork 老仓库先检查工作流的 `runs-on`，卡在 "Waiting for a runner" 就是它
2. **订阅源不要加 ghproxy 类代理前缀**：Actions 在海外，直连 raw 才是最稳的；代理中转反而全部拉取失败
3. **配置文件只读第一个存在的**：`user_config.ini` 存在时完全不读 `config.ini`，没写的项回退到程序内置默认值——直接改 `config.ini` 最省心
4. **加速链/优选域名不能经过 Cloudflare 橙色代理**：CNAME 链里任何一环是 CF 代理域名就会报 error 1034
5. **结果为空先查订阅源**：日志里每个频道 `Subscribe: 0` 就是源没拉到，回查 `subscribe.txt`

---

## 七、声明

本项目及所有订阅源仅用于学习交流，不生产、不存储任何频道内容。
请仅使用你有合法访问权限的数据源，遵守所在地法律法规。
