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
  "https://raw.githubusercontent.com/换成你的仓库名字/iptv-api/master/output/user_result.m3u",
  "https://raw.githubusercontent.com/换成你的仓库名字/iptv-api/master/output/result.m3u",
];

// 绑定到本 Worker 的自定义域名（首页会逐个列出并生成可复制地址）。
// 以后增删域名：CF 控制台操作完后，在这里同步加/删一行，再部署一次即可。
const BOUND_DOMAINS = [
  "https://换成你的域名.p4.netlib.re",
  "https://换成你的域名.pro4.eu.cc",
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
  const hostOf = (s) => s.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const curHost = hostOf(url.origin);
  const all = BOUND_DOMAINS && BOUND_DOMAINS.length ? BOUND_DOMAINS : [url.origin];
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const section = (base, i) => {
    const h = hostOf(base);
    const cur = h === curHost;
    const mk = (p, tag, desc) =>
      `<div class="item"><div class="row"><input class="url" id="u-${i}${p}" readonly value="${esc(base)}${p}"><button class="btn" onclick="cp('u-${i}${p}',this)">复制</button>${tag ? `<span class="tag">${tag}</span>` : ""}</div><div class="desc">${desc}</div></div>`;
    return `<section class="grp" data-host="${esc(h)}"><h3>${esc(h)}${cur ? `<span class="badge">当前访问</span>` : ""}</h3>` +
      mk("/tvbox", "", `JSON 配置地址（只有一个"配置地址"框的 TVBox 用这个）`) +
      mk("/m3u", "", "M3U 播放列表（TiviMate / PotPlayer / 影视仓等用）") +
      mk("/txt", "", "TXT 清单（DIYP/百川等只认 TXT 格式的播放器用）") +
      `</section>`;
  };
  // GitHub 链接内置加速入口（国内直连 GitHub 慢/打不开时用）
  const GH_ACCEL = ["https://ghfast.top/", "https://gh-proxy.com/"];
  const sw = (name, desc, link) => {
    const isGh = /^https:\/\/github\.com/.test(link);
    const accel = isGh
      ? GH_ACCEL.map((p, k) => `<a href="${esc(p + link)}" target="_blank" rel="noopener">加速${k === 0 ? "一" : "二"}</a>`).join("")
      : "";
    return `<div class="sw"><b>${name}</b><span class="sw-desc">${desc}</span><span class="sw-links"><a href="${esc(link)}" target="_blank" rel="noopener">下载</a>${accel}</span></div>`;
  };
  const software = [
    sw("TVBoxOSC", "安卓盒子 · 直播+点播，支持 json", "https://github.com/j4Uq/TVBoxOSC/releases"),
    sw("FongMi 影视", "手机/电视 · 直播+点播，支持 json", "https://github.com/FongMi/Release/releases"),
    sw("OK影视", "安卓盒子 · 空壳，官方停更、第三方收录，支持 json", "https://github.com/youhunwl/TVAPP/tree/main/%E5%BD%B1%E8%A7%86/OK%E5%BD%B1%E8%A7%86"),
    sw("VsTV", "轻量直播壳，支持 txt", "https://github.com/vesaaa/vstv/releases"),
    sw("TiviMate", "安卓直播播放器，支持 m3u", "https://tivimate.com/apk"),
    sw("PotPlayer", "Windows 播放器，支持 m3u", "https://potplayer.daum.net/"),
    sw("VLC", "全平台播放器，支持 m3u", "https://www.videolan.org/vlc/"),
  ].join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IPTV 订阅网关</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#1f2328;line-height:1.7}h1{margin-bottom:4px}.muted{color:#656d76;font-size:14px}a{color:#0969da}.grp{border:0;padding:0;margin:16px 0}.badge{display:none;background:#1a7f37;color:#fff;border-radius:6px;padding:1px 8px;font-size:12px;margin-left:8px;vertical-align:middle}.grp.active .badge{display:inline-block}.item{margin:14px 0}.row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.url{flex:1;min-width:280px;background:#f6f8fa;border:1px solid #d0d7de;border-radius:8px;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:14px;word-break:break-all;user-select:all}.btn{border:0;background:#0969da;color:#fff;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer}.btn:hover{background:#0550ae}.btn.ok{background:#1a7f37}.tag{background:#ddf4ff;color:#0969da;border-radius:6px;padding:2px 8px;font-size:12px}.desc{color:#656d76;font-size:13px;margin-top:4px}.sw{display:flex;align-items:center;gap:10px;border-bottom:1px solid #eaeef2;padding:9px 2px}.sw>b{white-space:nowrap}.sw-desc{color:#656d76;font-size:13px;white-space:nowrap}.sw-links{display:flex;gap:8px;margin-left:auto}.sw-links a{font-size:12px;text-decoration:none;background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:2px 8px;white-space:nowrap}.sw-links a:hover{background:#eaeef2}.tip{background:#fff8c5;border:1px solid #d4a72c;border-radius:8px;padding:8px 12px;font-size:13px;color:#633c01;margin:16px 0}.howto{margin-top:8px;padding-top:8px;border-top:1px dashed #d4a72c}.howto code{background:#fff0b3;border-radius:4px;padding:1px 5px;font-family:ui-monospace,monospace}</style></head>
<body><h1>IPTV 订阅网关</h1><p class="muted">从上游 IPTV-API 清单缓存并分发。下面列出本 Worker 绑定的全部域名，每个域名都有可直接复制的订阅地址。</p>
<h2>订阅地址（按域名）</h2>
${all.map(section).join("\n")}
<h2>其他</h2>
<ul>
<li><a href="/health" target="_blank" rel="noopener">点击查询</a> ----- 健康检查</li>
</ul>
<div class="tip">若设置了访问口令，在地址后加 ?token=你的口令。<div class="howto"><b>如何设置口令：</b>Cloudflare 控制台 → 打开此 Worker → 设置 → 变量和机密 → 添加变量，变量名填 <code>ACCESS_TOKEN</code>，变量值填你的口令，保存并部署即可。不添加该变量则无需口令。</div></div>
<h2>软件下载</h2>
<p class="muted">GitHub 链接国内打不开时，点「加速一 / 加速二」走镜像下载。</p>
${software}
<p class="muted">数据来自公开订阅源，仅供学习交流，请在合法授权范围内使用。</p>
<script>function cp(id,btn){var el=document.getElementById(id);var done=function(){btn.textContent='已复制';btn.classList.add('ok');setTimeout(function(){btn.textContent='复制';btn.classList.remove('ok');},1500);};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(el.value).then(done);}else{el.select();document.execCommand('copy');done();}}(function(){var h=location.hostname;document.querySelectorAll('.grp').forEach(function(g){if(g.getAttribute('data-host')===h){g.classList.add('active');}});})();</script>
</body></html>`;
}

// 具名导出，便于本地单测（不影响 Worker 运行）
export { parseM3U, toTxt };
