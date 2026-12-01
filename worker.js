/**
 * IPTV 订阅分发网关 (Cloudflare Workers)
 * ---------------------------------------------------------------
 * 上游：你 Fork 的 wcb1969/iptv-api 由 GitHub Actions 产出并提交回仓库的清单
 *       （raw.githubusercontent.com，Worker 在 CF 海外边缘拉取，不受国内网络影响）
 * 能力：缓存 + 多源 fallback + m3u/txt/json 输出 + 可选访问口令 + CORS
 * 说明：本 Worker 只做「分发」，不采集、不测速、不提供任何频道内容。
 *      数据来自公开订阅源，仅供学习交流，请在合法授权范围内使用。
 *
 * 部署前无需再改上游：已按你的仓库（djbadboy-56959566-qq-com/iptv-api）填好。
 *   - user_result.m3u：配置了 user_config.ini（final_file=output/user_result.txt）时的产出
 *   - result.m3u      ：未配置时回退到默认产出
 *   两个都列上做 fallback，无论用哪种配置都能取到结果。
 */

const DEFAULT_UPSTREAMS = [
  "https://raw.githubusercontent.com/djbadboy-56959566-qq-com/iptv-api/master/output/user_result.m3u",
  "https://raw.githubusercontent.com/djbadboy-56959566-qq-com/iptv-api/master/output/result.m3u",
];

// 绑定到本 Worker 的自定义域名（首页会逐个列出并生成可复制地址）。
// 以后增删域名：CF 控制台操作完后，在这里同步加/删一行，再部署一次即可。
const BOUND_DOMAINS = [
  "https://tv.p4.netlib.re",
  "https://iptv.pro4.eu.cc",
];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Token",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method_not_allowed" }, 405);
    }

    // 可选访问口令：?token=xxx 或请求头 X-Token
    if (env.ACCESS_TOKEN) {
      const provided = url.searchParams.get("token") || request.headers.get("X-Token");
      if (provided !== env.ACCESS_TOKEN) {
        return json({ error: "unauthorized" }, 401);
      }
    }

    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      switch (path) {
        case "/":
          return html(homePage(url));
        case "/health":
          return json({ ok: true, ts: Date.now() });
        case "/tvbox":
          return json(tvboxConfig(url.origin));
        case "/m3u":
        case "/txt":
        case "/json": {
          const raw = await getPlaylist(request, env, ctx);
          const channels = parseM3U(raw);
          if (path === "/m3u") {
            return text(raw, "application/vnd.apple.mpegurl; charset=utf-8");
          }
          if (path === "/txt") {
            return text(toTxt(channels), "text/plain; charset=utf-8");
          }
          return json(channels);
        }
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (e) {
      return json(
        { error: "upstream_failed", detail: String((e && e.message) || e) },
        502
      );
    }
  },
};

/** 取清单：先查缓存，未命中则按上游顺序 fallback，成功后写入缓存 */
async function getPlaylist(request, env, ctx) {
  const keyUrl = new URL("/m3u", request.url);
  keyUrl.search = ""; // 缓存 key 忽略 token 参数
  const cacheReq = new Request(keyUrl.toString());

  const cache = caches.default;
  const cached = await cache.match(cacheReq);
  if (cached) return cached.text();

  let lastErr;
  for (const upstream of upstreams(env)) {
    try {
      const res = await fetch(upstream, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; IPTV-Gateway/1.0)" },
        cf: { cacheTtl: 0 },
      });
      if (!res.ok) throw new Error(`${upstream} -> HTTP ${res.status}`);
      const body = await res.text();
      if (!body.includes("#EXTM3U")) throw new Error(`${upstream} -> 不是有效的 m3u`);

      const ttl = parseInt(env.CACHE_TTL || "3600", 10) || 3600;
      ctx.waitUntil(
        cache.put(
          cacheReq,
          new Response(body, {
            headers: {
              "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
              "Cache-Control": `public, max-age=${ttl}`,
            },
          })
        )
      );
      return body;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("没有可用的上游");
}

function upstreams(env) {
  const raw = env.UPSTREAM_M3U;
  if (raw && raw.trim()) {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_UPSTREAMS;
}

/** 解析 m3u：#EXTINF 行取名称/分组/台标，下一行取播放地址 */
function parseM3U(raw) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  let pending = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("#EXTINF:")) {
      pending = parseExtInf(t);
    } else if (!t.startsWith("#")) {
      // 跳过上游的「更新时间」伪条目（它复用下一条频道的地址，进播放器只会是个怪频道）
      if (pending && /更新时间/.test(pending.group || "")) {
        pending = null;
        continue;
      }
      out.push({
        name: (pending && pending.name) || t,
        url: t,
        group: (pending && pending.group) || "未分类",
        logo: (pending && pending.logo) || "",
      });
      pending = null;
    }
  }
  return out;
}

function parseExtInf(line) {
  const rest = line.slice(8);
  const comma = rest.lastIndexOf(",");
  const attrs = comma >= 0 ? rest.slice(0, comma) : rest;
  const name = comma >= 0 ? rest.slice(comma + 1).trim() : "";
  const get = (k) => {
    const m = attrs.match(new RegExp(`${k}="([^"]*)"`));
    return m ? m[1] : "";
  };
  return { name, group: get("group-title"), logo: get("tvg-logo") };
}

/** 按分组输出 TXT（,#genre# 为 IPTV-API 的分组标记） */
function toTxt(channels) {
  const groups = new Map();
  for (const c of channels) {
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(`${c.name},${c.url}`);
  }
  const blocks = [];
  for (const [g, lines] of groups) {
    blocks.push(`${g},#genre#`);
    blocks.push(...lines);
  }
  return blocks.join("\n");
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS },
  });
}

function text(body, type = "text/plain; charset=utf-8", status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": type, ...CORS },
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", ...CORS },
  });
}

/** 生成 TVBox 最小配置：只有直播（lives），指向本域名的 txt 清单 */
function tvboxConfig(origin) {
  return {
    lives: [
      {
        name: "IPTV 直播",
        type: 0, // 0 = TXT 格式直播源
        url: `${origin}/txt`,
        epg: "http://epg.51zmt.top:8000/api/diyp/?ch={name}&date={date}",
      },
    ],
    sites: [],
  };
}

function homePage(url) {
  const cur = url.origin;
  const domains = (BOUND_DOMAINS && BOUND_DOMAINS.length ? BOUND_DOMAINS : [cur])
    .slice()
    .sort((a, b) => (a === cur ? -1 : b === cur ? 1 : 0));
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const section = (base, i) => {
    const tag = base === cur ? '<span style="background:#1a7f37;color:#fff;border-radius:6px;padding:1px 8px;font-size:12px;margin-left:6px">当前访问</span>' : "";
    const mk = (p, d) => `<div class="item"><input class="url" id="u-${i}${p}" readonly value="${esc(base)}${p}"><button class="btn" onclick="cp('u-${i}${p}',this)">复制</button></div><p class="desc">${d}</p>`;
    return `<h3>${esc(base.replace(/^https:\/\//, ""))}${tag}</h3>${mk("/tvbox", "TVBox 配置地址（只有一个\"配置地址\"框的 TVBox 用这个）")}${mk("/m3u", "M3U 播放列表（TiviMate / PotPlayer / 影视仓等用）")}${mk("/txt", "TXT 清单（DIYP/百川等只认 TXT 格式的播放器用）")}`;
  };
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IPTV 订阅网关</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#1f2328;line-height:1.7}h1{margin-bottom:4px}.muted{color:#656d76}a{color:#0969da}.item{display:flex;align-items:center;gap:8px;margin:12px 0;flex-wrap:wrap}.url{flex:1;min-width:280px;background:#f6f8fa;border:1px solid #d0d7de;border-radius:8px;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:14px;word-break:break-all;user-select:all}.btn{border:0;background:#0969da;color:#fff;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer}.btn:hover{background:#0550ae}.btn.ok{background:#1a7f37}.desc{color:#656d76;font-size:13px;margin:2px 0 6px}</style></head>
<body><h1>IPTV 订阅网关</h1><p class="muted">从上游 IPTV-API 清单缓存并分发。下面列出本 Worker 绑定的全部域名，每个域名都有可直接复制的订阅地址。</p>
<h2>订阅地址（按域名）</h2>
${domains.map(section).join("\n")}
<h2>其他</h2><ul>
<li><a href="/health">/health</a> — 健康检查</li>
<li><a href="/json">/json</a> — JSON 数据（当前域名）</li>
</ul>
<p>若设置了访问口令，在地址后加 <code>?token=你的口令</code>。</p>
<p class="muted">数据来自公开订阅源，仅供学习交流，请在合法授权范围内使用。</p>
<script>function cp(id,btn){var el=document.getElementById(id);var done=function(){btn.textContent='已复制';btn.classList.add('ok');setTimeout(function(){btn.textContent='复制';btn.classList.remove('ok');},1500);};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(el.value).then(done);}else{el.select();document.execCommand('copy');done();}}</script>
</body></html>`;
}

// 具名导出，便于本地单测（不影响 Worker 运行）
export { parseM3U, toTxt };
