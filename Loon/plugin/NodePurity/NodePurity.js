// 节点纯净度自动选择 for Loon
// 逐个节点查出口 IP 纯净度：ip-api + Net.Coffee 信任分 + ping123 风险分三源平均（后两源借鉴 ip-toolbox 的接口与换算），选最高分切到目标策略组。
// 参数（插件 [Argument]）：group 策略组名，threshold 切换门槛分差，notify 是否通知

let args = {};
if (typeof $argument === "string") {
  try { args = JSON.parse($argument); } catch (e) { args = $argument.split(",").map(x => x.trim()); }
} else if (typeof $argument === "object" && $argument) args = $argument;
if (Array.isArray(args)) args = { proxy: args[0], manual: args[1], Muse: args[2], threshold: args[3], notify: args[4] };
$notification.post("NodePurity 调试", "argument 类型: " + typeof $argument, JSON.stringify($argument));
const GROUPS = [["PROXY", args.proxy], ["手动策略", args.manual], ["Muse", args.Muse]].filter(x => x[1] === true || x[1] === "true" || x[1] === 1 || x[1] === "1").map(x => x[0]);
const THRESHOLD = Number(args.threshold != null ? args.threshold : 5);
const NOTIFY = args.notify !== false;
const CACHE_KEY = "purity-cache-v10"; // 节点分数跨组共用缓存
const CACHE_TTL = 6 * 3600 * 1000; // 分数缓存 6 小时

function scoreOf(d) {
  let s = 100;
  if (d.proxy) s -= 40;    // 被标记为代理/VPN
  if (d.hosting) s -= 30;  // 机房/托管 IP
  if (d.mobile) s += 10;   // 移动网络
  return Math.max(0, Math.min(100, s));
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
  let pending = 4;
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
  $httpClient.get({ url: "https://checkmyip.com/json?ip=" + encodeURIComponent(ip), timeout: 8000, headers: { "Accept": "application/json" } },
    function (err, resp, data) {
      try { const j = JSON.parse(data); const v = Number(j.risk && j.risk.score); if (!err && isFinite(v)) scores.push(Math.max(0, Math.min(100, 100 - v))); } catch (e) {}
      done();
    });
  $httpClient.get({ url: "https://cdnping.org/json/" + encodeURIComponent(ip), timeout: 8000, headers: { "Accept": "application/json" } },
    function (err, resp, data) {
      try { const j = JSON.parse(data); const v = Number(j.quality); if (!err && isFinite(v)) scores.push(Math.max(0, Math.min(100, v))); } catch (e) {}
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
        checkConn(name, function (conn) { base.conn = conn; cb(base); });
      });
    } catch (e) { cb(null); }
  });
}


// ---- 前 5 名精查：IPPure（签名接口）+ IPFinal（PoW+AES），接口与换算借鉴 ip-toolbox ----
const UA2 = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
function utf8Bytes(str){const out=[];for(let i=0;i<str.length;i++){let c=str.charCodeAt(i);if(c<128)out.push(c);else if(c<2048){out.push(192|(c>>6),128|(c&63));}else if(c>=0xD800&&c<0xDC00&&i+1<str.length){const c2=str.charCodeAt(++i);c=0x10000+((c&0x3FF)<<10)+(c2&0x3FF);out.push(240|(c>>18),128|((c>>12)&63),128|((c>>6)&63),128|(c&63));}else out.push(224|(c>>12),128|((c>>6)&63),128|(c&63));}return out;}
function sha256(msg){
  const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  let H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const bytes=msg.slice();const bitLen=bytes.length*8;
  bytes.push(0x80);while(bytes.length%64!==56)bytes.push(0);
  for(let i=7;i>=0;i--)bytes.push(Math.floor(bitLen/Math.pow(2,i*8))&255);
  const rotr=(x,n)=>((x>>>n)|(x<<(32-n)))>>>0;
  for(let off=0;off<bytes.length;off+=64){
    const w=new Array(64);
    for(let i=0;i<16;i++)w[i]=((bytes[off+i*4]<<24)|(bytes[off+i*4+1]<<16)|(bytes[off+i*4+2]<<8)|bytes[off+i*4+3])>>>0;
    for(let i=16;i<64;i++){const s0=(rotr(w[i-15],7)^rotr(w[i-15],18)^(w[i-15]>>>3))>>>0;const s1=(rotr(w[i-2],17)^rotr(w[i-2],19)^(w[i-2]>>>10))>>>0;w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0;}
    let[a,b,c,d,e,f,g,h]=H;
    for(let i=0;i<64;i++){
      const S1=(rotr(e,6)^rotr(e,11)^rotr(e,25))>>>0,ch=((e&f)^(~e&g))>>>0,t1=(h+S1+ch+K[i]+w[i])>>>0;
      const S0=(rotr(a,2)^rotr(a,13)^rotr(a,22))>>>0,maj=((a&b)^(a&c)^(b&c))>>>0,t2=(S0+maj)>>>0;
      h=g;g=f;f=e;e=(d+t1)>>>0;d=c;c=b;b=a;a=(t1+t2)>>>0;
    }
    H=[(H[0]+a)>>>0,(H[1]+b)>>>0,(H[2]+c)>>>0,(H[3]+d)>>>0,(H[4]+e)>>>0,(H[5]+f)>>>0,(H[6]+g)>>>0,(H[7]+h)>>>0];
  }
  const out=[];H.forEach(x=>{out.push((x>>>24)&255,(x>>>16)&255,(x>>>8)&255,x&255);});return out;
}
function hexOf(bytes){return bytes.map(b=>(b<16?"0":"")+b.toString(16)).join("");}
function hmacHex(message,key){
  let k=utf8Bytes(key);if(k.length>64)k=sha256(k);while(k.length<64)k.push(0);
  const ipad=k.map(b=>b^0x36),opad=k.map(b=>b^0x5c);
  return hexOf(sha256(opad.concat(sha256(ipad.concat(utf8Bytes(message))))));
}
function headerOf(headers,name){
  if(!headers)return"";
  for(const k in headers)if(k.toLowerCase()===name)return headers[k];
  return"";
}
let ippureAuth={xk:"",serverTime:0,localTime:0};
function ippureGet(path,attempt,cb){
  const url="https://api.123169.xyz"+path;
  const headers={"User-Agent":UA2,"Accept":"application/json, text/plain, */*","Origin":"https://ippure.com","Referer":"https://ippure.com/"};
  if(ippureAuth.xk){
    const ts=ippureAuth.serverTime?Date.now()-ippureAuth.localTime+ippureAuth.serverTime:Date.now();
    headers["x-k"]=ippureAuth.xk;
    headers["x-t"]=ts+"-"+hmacHex("GET-"+url+"--"+ts,ippureAuth.xk);
  }
  $httpClient.get({url:url,timeout:10000,headers:headers},function(err,resp,data){
    const hk=headerOf(resp&&resp.headers,"x-k"),ht=headerOf(resp&&resp.headers,"x-t");
    if(hk)ippureAuth.xk=hk;
    if(ht){ippureAuth.serverTime=parseInt(ht,10)||0;ippureAuth.localTime=Date.now();}
    let j=null;try{j=JSON.parse(data);}catch(e){}
    if(!err&&resp&&resp.status===200&&j&&j.ok===true)return cb(j);
    if(attempt<4)return setTimeout(()=>ippureGet(path,attempt+1,cb),150);
    cb(null);
  });
}
function fetchIppureScore(ip,cb){
  ippureGet("/api/info/ip-risk/"+encodeURIComponent(ip),0,function(risk){
    const v=risk&&Number(risk.data&&risk.data.risk_score);
    cb(isFinite(v)?Math.max(0,Math.min(100,100-v)):null);
  });
}
function fetchIpfinalScore(ip,cb){
  const base="https://api.ipfinal.com/api";
  const h={"x-client":"ip-risk-client","Origin":"https://ipfinal.com","Referer":"https://ipfinal.com/","User-Agent":UA2};
  $httpClient.get({url:base+"/pow",timeout:10000,headers:h},function(err,resp,data){
    let j=null;try{j=JSON.parse(data);}catch(e){}
    if(err||!j||!j.ok||!j.data)return cb(null);
    const challenge=j.data.challenge,difficulty=Number(j.data.difficulty)||0;
    let nonce=null;
    for(let n=0;n<2000000;n++){
      const hex=hexOf(sha256(utf8Bytes(challenge+":"+n)));
      let ok=true;const full=Math.floor(difficulty/4);
      for(let i=0;i<full;i++)if(hex.charAt(i)!=="0"){ok=false;break;}
      if(ok&&difficulty%4>0)ok=parseInt(hex.charAt(full),16)<(1<<(4-(difficulty%4)));
      if(ok){nonce=String(n);break;}
    }
    if(nonce===null)return cb(null);
    const hh=Object.assign({},h,{"x-pow-challenge":challenge,"x-pow-nonce":nonce});
    $httpClient.get({url:base+"/report/"+encodeURIComponent(ip),timeout:10000,headers:hh,"binary-mode":true},function(err2,resp2,data2){
      if(err2||!resp2||resp2.status!==200)return cb(null);
      try{
        let text;
        const ct=headerOf(resp2.headers,"content-type");
        if(ct.indexOf("application/x-ipf-enc")!==-1){
          if(typeof $crypto==="undefined"||!$crypto.aes||!$crypto.aes.decrypt)return cb(null);
          let buf=data2;
          if(typeof ArrayBuffer!=="undefined"&&buf instanceof ArrayBuffer)buf=new Uint8Array(buf);
          if(typeof buf==="string"){const arr=new Uint8Array(buf.length);for(let i=0;i<buf.length;i++)arr[i]=buf.charCodeAt(i)&255;buf=arr;}
          const iv=buf.slice(0,12),tag=buf.slice(buf.length-16),cipher=buf.slice(12,buf.length-16);
          const key=sha256(utf8Bytes("aes:"+challenge));
          const plain=$crypto.aes.decrypt(cipher,{mode:"gcm",key:key,iv:iv,tag:tag});
          text=typeof plain==="string"?plain:String.fromCharCode.apply(null,new Uint8Array(plain));
          // UTF-8 还原
          try{text=decodeURIComponent(escape(text));}catch(e){}
        }else text=typeof data2==="string"?data2:String.fromCharCode.apply(null,new Uint8Array(data2));
        const jj=JSON.parse(text),d=jj.data||jj,total=Number(d.score&&d.score.total);
        cb(isFinite(total)?Math.max(0,Math.min(100,total)):null);
      }catch(e){cb(null);}
    });
  });
}

function fetchCleanipScore(ip,cb){
  const h={"User-Agent":UA2,"Accept":"text/html,application/xhtml+xml"};
  $httpClient.get({url:"https://cleanip.io/"+encodeURIComponent(ip),timeout:10000,headers:h},function(err,resp,data){
    if(!err&&resp&&resp.status>=200&&resp.status<300&&data){
      const m=String(data).match(/data-score="(\d+)"/);
      if(m)return cb(Math.max(0,Math.min(100,Number(m[1]))));
    }
    const bh={"User-Agent":UA2,"Accept":"application/json","Referer":"https://cleanip.io/"};
    $httpClient.get({url:"https://cleanip.io/api/v2/challenge",timeout:10000,headers:bh},function(e1,r1,d1){
      let c=null;try{c=JSON.parse(d1);}catch(e){}
      if(e1||!r1||r1.status!==200||!c||!c.ok||!c.seed)return cb(null);
      const diff=Number(c.difficulty)||0;let prefix="";for(let i=0;i<diff;i++)prefix+="0";
      let nonce=null;
      for(let n=0;n<5000000;n++){if(hexOf(sha256(utf8Bytes(c.seed+":"+n))).indexOf(prefix)===0){nonce=String(n);break;}}
      if(nonce===null)return cb(null);
      const th=Object.assign({},bh,{"Content-Type":"application/json"});
      $httpClient.post({url:"https://cleanip.io/api/v2/token",timeout:10000,headers:th,body:JSON.stringify({seed:c.seed,nonce:nonce})},function(e2,r2,d2){
        let tk=null;try{tk=JSON.parse(d2);}catch(e){}
        if(e2||!r2||r2.status!==200||!tk||!tk.ok||!tk.token)return cb(null);
        const rh={"User-Agent":UA2,"Accept":"application/json","Referer":"https://cleanip.io/"+encodeURIComponent(ip),"x-anti-bot-token":tk.token};
        $httpClient.get({url:"https://cleanip.io/api/v2/"+encodeURIComponent(ip),timeout:10000,headers:rh},function(e3,r3,d3){
          let j=null;try{j=JSON.parse(d3);}catch(e){}
          const v=j&&j.assessment&&Number(j.assessment.score);
          cb(!e3&&r3&&r3.status===200&&j&&j.ok&&isFinite(v)?Math.max(0,Math.min(100,v)):null);
        });
      });
    });
  });
}
function refineTop(ok,cb){
  const top=ok.slice(0,5);
  let idx=0;
  const next=()=>{
    if(idx>=top.length)return cb();
    const r=top[idx++];
    fetchIppureScore(r.ip,function(s1){
      fetchIpfinalScore(r.ip,function(s2){
       fetchCleanipScore(r.ip,function(s3){
        const added=[s1,s2,s3].filter(v=>v!==null);
        if(added.length){
          const n=r.sources||1;
          r.score=Math.round((r.score*n+added.reduce((a,b)=>a+b,0))/(n+added.length));
          r.sources=n+added.length;
        }
        next();
       });
      });
    });
  };
  next();
}

function finish(results, GROUP, doneCb) {
  const ok = results.filter(Boolean);
  if (!ok.length) {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, "全部节点检测失败，未切换");
    return doneCb();
  }
  // 连通性过关优先，再比纯净度，同分比延迟
  const sortOk = () => ok.sort((a, b) => (b.conn ? 1 : 0) - (a.conn ? 1 : 0) || b.score - a.score || a.ms - b.ms);
  sortOk();
  // 前 5 名精查 IPPure + IPFinal + CleanIP 后再定名次（七源全借鉴 ip-toolbox）
  refineTop(ok, function () { sortOk(); decide(ok, GROUP, doneCb); });
}

function decide(ok, GROUP, doneCb) {
  const best = ok[0];
  const current = $config.getSelectedPolicy(GROUP);
  const cur = ok.find(r => r.name === current);
  console.log(JSON.stringify(ok.map(r => r.name + ":" + r.score + "/" + r.ms + "ms")));

  let msg;
  let switched = false;
  if (best.name === current) {
    msg = "当前 " + current + " 已是最高分 " + best.score;
  } else if (cur && cur.conn && best.score - cur.score < THRESHOLD) {
    msg = "最高 " + best.name + " " + best.score + " 分，未高出当前 " + current + " " + cur.score + " 分达 " + THRESHOLD + "，不切换";
  } else {
    const changed = $config.setSelectPolicy(GROUP, best.name);
    switched = !!changed;
    msg = changed
      ? "已切换 " + current + " → " + best.name + "（纯净度 " + best.score + "，" + best.cc + "，" + best.ms + "ms）"
      : "切换失败：策略组或节点无效（" + GROUP + " / " + best.name + "），确认该组是手动选择类型";
  }
  const end = () => {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, msg);
    console.log(msg);
    doneCb();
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

function runGroup(GROUP, doneCb) {
$config.getSubPolicies(GROUP, function (text) {
  let nodes = [];
  try { nodes = text ? JSON.parse(text) : []; } catch (e) {}
  // getSubPolicies 可能返回字符串数组或对象数组，统一取名称
  nodes = nodes.map(n => (typeof n === "string" ? n : (n.name || n.policy || ""))).filter(Boolean);
  if (!nodes.length) {
    if (NOTIFY) $notification.post("节点纯净度", GROUP, "没拿到节点列表，检查策略组名");
    return doneCb();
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

  if (!todo.length) return finish(results, GROUP, doneCb);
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
          finish(results, GROUP, doneCb);
        } else next();
      });
    }
  }
  next();
});
}

// 逐个策略组顺序检测（插件里三个开关控制）
if (!GROUPS.length) GROUPS.push("PROXY"); // 开关全关时默认 PROXY
let gi = 0;
(function nextGroup() {
  if (gi >= GROUPS.length) return $done();
  runGroup(GROUPS[gi++], nextGroup);
})();
