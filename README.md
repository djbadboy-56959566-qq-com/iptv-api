# 自建直播源（懒人版） github版------------------>直接复克我的仓库

## 整体架构   

```
GitHub Actions（每天 6:00 / 18:00 自动采集测速）
        │
        ▼
output/result.m3u / result.txt（提交回本仓库）
        │
        ▼
Cloudflare Worker 分发（缓存 1 小时）
        │
        ▼
订阅地址（国内直连可用）
```

## 订阅地址

```
TVBox（手机/电视通用）：https://iptv.pro4.eu.cc/txt
其他播放器（m3u）    ：https://iptv.pro4.eu.cc/m3u
```

## 换订阅源

仓库 → `config/subscribe.txt` → 编辑 → 一行一个地址 → Commit → Actions 里 Run workflow。

- 只填直链，**不要加 ghproxy 之类前缀**（Actions 在海外，直连最快）
- 推荐源：`https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/result.m3u`

## CF 部署 + 绑定域名

1. Cloudflare 控制台 → Workers → 创建 Worker（名字随意，如 `iptv-new`）
2. 在线编辑器 → 全选删除 → 粘贴本仓库 `worker.js` 全部内容 → 部署
3. Worker → 设置 → 域和路由 → 添加自定义域（如 `iptv.pro4.eu.cc`）→ CF 自动建 DNS 和证书，1 分钟生效
4. 换了域名就同步改 `worker.js` 里面的顶部的 `BOUND_DOMAINS`，重新部署一次
<img width="300" height="133" alt="image" src="https://github.com/user-attachments/assets/1b63e4e5-f364-4a18-9a28-1ec64dca65ab" />
<img width="300" height="133" alt="image" src="https://github.com/user-attachments/assets/4fe0352a-936a-44be-b18f-411735bb1024" />
<img width="300" height="133" alt="image" src="https://github.com/user-attachments/assets/29a0363b-219f-4c5d-9b2c-ef5167b382ea" />



## 声明

仅供学习交流，不提供任何频道内容，请使用有合法权限的源。
