// 节点纯净度自动选择 for Loon
// 逐个节点查出口 IP 纯净度（ip-api.com 免费接口），选最高分切到目标策略组。
// 参数（插件 [Argument]）：group 策略组名，threshold 切换门槛分差，notify 是否通知

let args = (typeof $argument === "object" && $argument) ? $argument : {};
if (Array.isArray(args)) args = { group: args[0], threshold: args[1], notify: args[2] };
const GROUP = args.group || "PROXY";
const THRESHOLD = Number(args.threshold != null ? args.threshold : 5);
const NOTIFY = args.notify !== false;
const CACHE_KEY = "purity-cache-" + GROUP;
const CACHE_TTL = 6 * 3600 * 1000; // 分数缓存 6 小时

function scoreOf(d) {
  let s = 100;
  if (d.proxy) s -= 40;    // 被标记为代理/VPN
  if (d.hosting) s -= 30;  // 机房/托管 IP
  if (d.mobile) s += 10;   // 移动网络
  return Math.max(0, Math.min(100, s));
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
      cb({ name: name, score: scoreOf(d), ms: ms, ip: d.query, cc: d.countryCode, isp: d.isp, proxy: !!d.proxy, hosting: !!d.hosting, mobile: !!d.mobile });
    } catch (e) { cb(null); }
  });
}

function finish(results) {
  const ok = results.filter(Boolean);
  if (!ok.length) {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, "全部节点检测失败，未切换");
    return $done();
  }
  // 纯净度优先，同分比延迟
  ok.sort((a, b) => b.score - a.score || a.ms - b.ms);
  const best = ok[0];
  const current = $config.getSelectedPolicy(GROUP);
  const cur = ok.find(r => r.name === current);
  console.log(JSON.stringify(ok.map(r => r.name + ":" + r.score + "/" + r.ms + "ms")));

  let msg;
  if (best.name === current) {
    msg = "当前 " + current + " 已是最高分 " + best.score;
  } else if (cur && best.score - cur.score < THRESHOLD) {
    msg = "最高 " + best.name + " " + best.score + " 分，未高出当前 " + current + " " + cur.score + " 分达 " + THRESHOLD + "，不切换";
  } else {
    const changed = $config.setSelectPolicy(GROUP, best.name);
    msg = changed
      ? "已切换 " + current + " → " + best.name + "（纯净度 " + best.score + "，" + best.cc + "，" + best.ms + "ms）"
      : "切换失败：策略组或节点无效（" + GROUP + " / " + best.name + "），确认该组是手动选择类型";
  }
  if (NOTIFY) $notification.post("节点纯净度", GROUP, msg);
  console.log(msg);
  $done();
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
  let pending = todo.length;
  todo.forEach(i => {
    checkNode(nodes[i], function (r) {
      results[i] = r;
      if (r) cache[nodes[i]] = { at: Date.now(), r: r };
      if (--pending === 0) {
        try { $persistentStore.write(JSON.stringify(cache), CACHE_KEY); } catch (e) {}
        finish(results);
      }
    });
  });
});
