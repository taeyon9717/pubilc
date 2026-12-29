// 节点测速自动选择 for Loon
// 测速方法借鉴 MaYIHEI/paperclip ipquality 的 HTTPS 轻量测速：经节点访问 Cloudflare 测速端点下载样本算 Mbps。
// 参数（插件 [Argument]）：proxy/manual/claude 三个策略组开关，notify 是否通知

let args = {};
if (typeof $argument === "string") {
  try { args = JSON.parse($argument); } catch (e) { args = $argument.split(",").map(x => x.trim()); }
} else if (typeof $argument === "object" && $argument) args = $argument;
if (Array.isArray(args)) args = { proxy: args[0], manual: args[1], claude: args[2], gemini: args[3], notify: args[4] };
const GROUPS = [["PROXY", args.proxy], ["手动策略", args.manual], ["Muse", args.claude], ["Gemini", args.gemini]]
  .filter(x => x[1] === true || x[1] === "true" || x[1] === 1 || x[1] === "1").map(x => x[0]);
const NOTIFY = args.notify !== false && args.notify !== "false";
const BASE = "https://speed.cloudflare.com";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

function download(node, bytes, cb) {
  const t0 = Date.now();
  $httpClient.get({
    url: BASE + "/__down?bytes=" + bytes + "&r=" + Math.random().toString(36).slice(2),
    node: node, timeout: 8000, "binary-mode": true,
    headers: { "User-Agent": UA, Accept: "application/octet-stream" }
  }, (err, resp, body) => {
    if (err) return cb(null);
    const got = body ? (body.byteLength != null ? body.byteLength : String(body).length) : 0;
    const ms = Date.now() - t0;
    if (got < bytes * 0.9 || ms <= 0) return cb(null);
    cb({ mbps: got * 8 / ms / 1000, ms: ms });
  });
}

function testNode(node, cb) {
  download(node, 262144, r1 => cb({ name: node, mbps: r1 ? r1.mbps : 0 }));
}

function runGroup(GROUP, doneCb) {
  $config.getSubPolicies(GROUP, raw => {
    let list = raw;
    try { if (typeof raw === "string") list = JSON.parse(raw); } catch (e) { list = []; }
    const nodes = (list || []).map(x => typeof x === "string" ? x : (x && x.name)).filter(Boolean);
    if (!nodes.length) { console.log(GROUP + " 无节点"); return doneCb(); }
    const results = [];
    let i = 0, running = 0;
    function next() {
      while (running < 2 && i < nodes.length) {
        const n = nodes[i++]; running++;
        testNode(n, r => { results.push(r); running--; next(); });
      }
      if (i >= nodes.length && running === 0) refine();
    }
    function refine() {
      const cur = $config.getSelectedPolicy(GROUP);
      const top = results.filter(r => r.mbps > 0).sort((a, b) => b.mbps - a.mbps).slice(0, 5);
      const targets = top.slice();
      const curR = results.find(r => r.name === cur);
      if (curR && curR.mbps > 0 && !targets.includes(curR)) targets.push(curR);
      let j = 0;
      (function step() {
        if (j >= targets.length) return decide();
        const t = targets[j++];
        download(t.name, 1048576, r2 => { if (r2) t.mbps = r2.mbps; step(); });
      })();
    }
    function decide() {
      const ok = results.filter(r => r.mbps > 0).sort((a, b) => b.mbps - a.mbps);
      console.log(GROUP + " 测速: " + JSON.stringify(ok.map(r => r.name + ":" + r.mbps.toFixed(1) + "Mbps")));
      if (!ok.length) { if (NOTIFY) $notification.post("节点测速", GROUP, "全部节点测速失败，未切换"); return doneCb(); }
      const best = ok[0];
      const cur = $config.getSelectedPolicy(GROUP);
      const curR = ok.find(r => r.name === cur);
      if (best.name === cur) {
        if (NOTIFY) $notification.post("节点测速", GROUP, "当前 " + cur + " 已是最快 " + best.mbps.toFixed(1) + " Mbps");
      } else if (!curR || best.mbps > curR.mbps * 1.2) {
        const done = $config.setSelectPolicy(GROUP, best.name);
        if (NOTIFY) $notification.post("节点测速", GROUP,
          (done ? "已切换到 " : "切换失败 ") + best.name + " " + best.mbps.toFixed(1) + " Mbps" +
          (curR ? "（原 " + cur + " " + curR.mbps.toFixed(1) + " Mbps）" : ""));
      } else if (NOTIFY) {
        $notification.post("节点测速", GROUP, "保持 " + cur + " " + curR.mbps.toFixed(1) + " Mbps（最快 " + best.name + " " + best.mbps.toFixed(1) + "，未快过 20%）");
      }
      doneCb();
    }
    next();
  });
}

if (!GROUPS.length) GROUPS.push("PROXY");
let gi = 0;
(function nextGroup() {
  if (gi >= GROUPS.length) return $done();
  runGroup(GROUPS[gi++], nextGroup);
})();
