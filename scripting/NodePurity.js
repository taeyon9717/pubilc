// 节点纯净度自动选择 for Loon
// 逐个节点查出口 IP 纯净度：ip-api + Net.Coffee 信任分 + ping123 风险分三源平均（后两源借鉴 ip-toolbox 的接口与换算），选最高分切到目标策略组。
// 参数（插件 [Argument]）：group 策略组名，threshold 切换门槛分差，notify 是否通知

let args = (typeof $argument === "object" && $argument) ? $argument : {};
if (Array.isArray(args)) args = { group: args[0], threshold: args[1], notify: args[2] };
const GROUP = args.group || "PROXY";
const THRESHOLD = Number(args.threshold != null ? args.threshold : 5);
const NOTIFY = args.notify !== false;
const CACHE_KEY = "purity-cache-v6-" + GROUP;
const CACHE_TTL = 6 * 3600 * 1000; // 分数缓存 6 小时

function scoreOf(d) {
  let s = 100;
  if (d.proxy) s -= 40;    // 被标记为代理/VPN
  if (d.hosting) s -= 30;  // 机房/托管 IP
  if (d.mobile) s += 10;   // 移动网络
  return Math.max(0, Math.min(100, s));
}

const AI_SITES = [
  { key: "chatgpt", url: "https://chatgpt.com/", block: /unsupported_country|not available in your country|access denied/i },
  { key: "claude", url: "https://claude.ai/", block: /not available in your region|unsupported region|access denied/i },
  { key: "gemini", url: "https://gemini.google.com/", block: /not available in your country|isn.t available/i },
  { key: "muse", url: "https://muse.ai/", block: /not available in your country|unsupported region|access denied/i }
];

function checkAI(name, cb) {
  let pending = AI_SITES.length, pass = 0;
  AI_SITES.forEach(site => {
    $httpClient.get({ url: site.url, node: name, timeout: 8000, headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15" } },
      function (err, resp, data) {
        const status = resp ? resp.status : 0;
        if (!err && status >= 200 && status < 400 && !(data && site.block.test(data))) pass++;
        if (--pending === 0) cb(pass);
      });
  });
}

function checkConn(name, cb) {
  // 连通性门槛：generate_204 和插件资源站都要通，避免选到纯净但实际连不上的节点
  let pending = 2, pass = 0;
  const urls = ["https://www.gstatic.com/generate_204", "https://cdn.jsdelivr.net/"];
  urls.forEach(u => {
    $httpClient.get({ url: u, node: name, timeout: 8000 }, function (err, resp) {
      const status = resp ? resp.status : 0;
      if (!err && status >= 200 && status < 500) pass++;
      if (--pending === 0) cb(pass === 2);
    });
  });
}

function multiScore(ip, name, baseScore, cb) {
  // 借鉴 ip-toolbox：Net.Coffee trust_score 直接作纯净度，ping123 risk.score 换算 100-风险
  let pending = 2;
  const scores = [baseScore];
  const done = () => {
    if (--pending === 0) cb(Math.round(scores.reduce((a, b) => a + b, 0) / scores.length), scores.length);
  };
  $httpClient.get({ url: "https://ip.net.coffee/api/ipv2/lookup/" + encodeURIComponent(ip), timeout: 8000, headers: { "Accept": "application/json" } },
    function (err, resp, data) {
      try { const j = JSON.parse(data); const v = Number(j.trust_score); if (!err && isFinite(v)) scores.push(Math.max(0, Math.min(100, v))); } catch (e) {}
      done();
    });
  $httpClient.get({ url: "https://ping123.app/api/lookup?q=" + encodeURIComponent(ip), node: name, timeout: 8000, headers: { "Accept": "application/json" } },
    function (err, resp, data) {
      try { const j = JSON.parse(data); const v = Number(j.risk && j.risk.score); if (!err && isFinite(v)) scores.push(Math.max(0, Math.min(100, 100 - v))); } catch (e) {}
      done();
    });
}

function checkNode(name, cb) {
  const t0 = Date.now();
  $httpClient.get({
    url: "http://ip-api.com/json/?fields=status,query,countryCode,isp,proxy,hosting,mobile",
    node: name,
    timeout: 8000
  }, function (err, resp, data) {
    const ms = Date.now() - t0;
    if (err || !data) return cb(null);
    try {
      const d = JSON.parse(data);
      if (d.status !== "success") return cb(null);
      const base = { name: name, score: scoreOf(d), ms: ms, ip: d.query, cc: d.countryCode, isp: d.isp, proxy: !!d.proxy, hosting: !!d.hosting, mobile: !!d.mobile };
      multiScore(d.query, name, base.score, function (avg, n) {
        base.score = avg;
        base.sources = n;
        checkAI(name, function (aiPass) {
          base.ai = aiPass;
          checkConn(name, function (conn) { base.conn = conn; cb(base); });
        });
      });
    } catch (e) { cb(null); }
  });
}

function finish(results) {
  const ok = results.filter(Boolean);
  if (!ok.length) {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, "全部节点检测失败，未切换");
    return $done();
  }
  // 先保证主流 AI 可用（ChatGPT/Claude/Gemini/Muse 全通优先），再比纯净度，同分比延迟
  ok.sort((a, b) => (b.conn ? 1 : 0) - (a.conn ? 1 : 0) || (b.ai || 0) - (a.ai || 0) || b.score - a.score || a.ms - b.ms);
  const best = ok[0];
  const current = $config.getSelectedPolicy(GROUP);
  const cur = ok.find(r => r.name === current);
  console.log(JSON.stringify(ok.map(r => r.name + ":" + r.score + "/AI" + (r.ai || 0) + "/4/" + r.ms + "ms")));

  let msg;
  let switched = false;
  if (best.name === current) {
    msg = "当前 " + current + " 已是最高分 " + best.score;
  } else if (cur && cur.conn && (best.ai || 0) <= (cur.ai || 0) && best.score - cur.score < THRESHOLD) {
    msg = "最高 " + best.name + " " + best.score + " 分，未高出当前 " + current + " " + cur.score + " 分达 " + THRESHOLD + "，不切换";
  } else {
    const changed = $config.setSelectPolicy(GROUP, best.name);
    switched = !!changed;
    msg = changed
      ? "已切换 " + current + " → " + best.name + "（纯净度 " + best.score + "，AI " + (best.ai || 0) + "/4，" + best.cc + "，" + best.ms + "ms）"
      : "切换失败：策略组或节点无效（" + GROUP + " / " + best.name + "），确认该组是手动选择类型";
  }
  const end = () => {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, msg);
    console.log(msg);
    $done();
  };
  if (!switched) return end();
  // 强制刷新：脚本切换后 Loon 资源下载可能还拿旧连接池，
  // 延迟后经策略组预热资源站，失败则重新设置一次再试
  const warm = (attempt) => {
    let pending = 2, pass = 0;
    ["https://kelee.one/", "https://cdn.jsdelivr.net/"].forEach(u => {
      $httpClient.get({ url: u, node: GROUP, timeout: 8000 }, function (err, resp) {
        const status = resp ? resp.status : 0;
        if (!err && status >= 200 && status < 500) pass++;
        if (--pending === 0) {
          if (pass === 2) { msg += "，资源站预热成功"; end(); }
          else if (attempt < 2) {
            $config.setSelectPolicy(GROUP, best.name);
            setTimeout(() => warm(attempt + 1), 1000);
          } else { msg += "，资源站预热失败（" + pass + "/2）"; end(); }
        }
      });
    });
  };
  setTimeout(() => warm(1), 800);
}

$config.getSubPolicies(GROUP, function (text) {
  let nodes = [];
  try { nodes = text ? JSON.parse(text) : []; } catch (e) {}
  // getSubPolicies 可能返回字符串数组或对象数组，统一取名称
  nodes = nodes.map(n => (typeof n === "string" ? n : (n.name || n.policy || ""))).filter(Boolean);
  if (!nodes.length) {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, "没拿到节点列表，检查策略组名");
    return $done();
  }

  // 读缓存，未过期的直接用
  let cache = {};
  try { cache = JSON.parse($persistentStore.read(CACHE_KEY) || "{}"); } catch (e) {}
  const now = Date.now();
  const results = new Array(nodes.length).fill(null);
  const todo = [];
  nodes.forEach((name, i) => {
    const c = cache[name];
    if (c && now - c.at < CACHE_TTL) results[i] = c.r;
    else todo.push(i);
  });

  if (!todo.length) return finish(results);
  // 限并发：44 节点 × 每节点多次请求，全并发会把连接打满、拖垮正常流量
  const CONCURRENCY = 4;
  let idx = 0, running = 0, doneCount = 0;
  function next() {
    while (running < CONCURRENCY && idx < todo.length) {
      const i = todo[idx++];
      running++;
      checkNode(nodes[i], function (r) {
        results[i] = r;
        if (r) cache[nodes[i]] = { at: Date.now(), r: r };
        running--;
        if (++doneCount === todo.length) {
          try { $persistentStore.write(JSON.stringify(cache), CACHE_KEY); } catch (e) {}
          finish(results);
        } else next();
      });
    }
  }
  next();
});
