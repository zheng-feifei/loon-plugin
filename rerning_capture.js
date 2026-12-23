/**
 * Re-Ring 能量站 —— 自动保存登录态（Loon Request / Response Script）
 *
 * 触发时机：在微信中打开「重庆光环」小程序 → 个人中心 →「Re-Ring 能量站 / 绿喵信息」
 * H5 站点 mio.cqringpark.com 的 /api/ 请求头中带有 Cookie、ccMemberId、phone，
 * 本脚本把它们持久化到 Loon 本地存储，供 rerning_daily.js 定时兑换使用。
 *
 * 安全原则：脚本任何分支、任何异常都必须调用 $done() 放行原始请求/响应，
 * 绝不阻断页面加载或修改响应内容。
 */

var K_COOKIE = "RERING_COOKIE";
var K_MEMBER = "RERING_CCMEMBERID";
var K_PHONE = "RERING_PHONE";
var K_UPDATED = "RERING_UPDATED";
var K_NOTIFIED = "RERING_NOTIFIED_FINGERPRINT";

function getHeader(headers, name) {
  try {
    if (!headers) return "";
    var target = name.toLowerCase();
    for (var k in headers) {
      if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
      if (k.toLowerCase() !== target) continue;
      var v = headers[k];
      if (v === null || typeof v === "undefined") return "";
      if (Object.prototype.toString.call(v) === "[object Array]") return v.join("; ");
      return String(v);
    }
  } catch (e) {}
  return "";
}

function queryParam(url, key) {
  try {
    var m = new RegExp("[?&#]" + key + "=([^&#]+)").exec(url || "");
    return m ? decodeURIComponent(m[1]) : "";
  } catch (e) {
    return "";
  }
}

// 把 "a=1; b=2" 解析成有序数组 [[name, value], ...]，方便按名合并去重
function parseCookie(str) {
  var out = [];
  if (!str) return out;
  var parts = String(str).split(";");
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].replace(/^\s+|\s+$/g, "");
    if (!p) continue;
    var eq = p.indexOf("=");
    if (eq <= 0) continue;
    out.push([p.slice(0, eq).replace(/^\s+|\s+$/g, ""), p.slice(eq + 1).replace(/^\s+|\s+$/g, "")]);
  }
  return out;
}

function mergeCookie() {
  var map = {};
  var order = [];
  for (var i = 0; i < arguments.length; i++) {
    var pairs = parseCookie(arguments[i]);
    for (var j = 0; j < pairs.length; j++) {
      var n = pairs[j][0];
      var v = pairs[j][1];
      if (!Object.prototype.hasOwnProperty.call(map, n)) order.push(n);
      map[n] = v;
    }
  }
  var result = [];
  for (var k = 0; k < order.length; k++) {
    if (map[order[k]]) result.push(order[k] + "=" + map[order[k]]);
  }
  return result.join("; ");
}

// 从 Set-Cookie 头中仅提取 name=value，丢弃 Path/Expires/HttpOnly 等属性
function stripSetCookieAttrs(str) {
  if (!str) return "";
  var keep = [];
  try {
    var lines = String(str).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/^\s+|\s+$/g, "");
      if (!line) continue;
      // 多条 Set-Cookie 可能被拼成 "a=1; Path=/, b=2; Path=/" 或 "a=1; Path=/; b=2; Path=/"
      var chunks = line.split(/,\s*(?=[^;,=\s]+=[^;,\s]*;)/);
      for (var c = 0; c < chunks.length; c++) {
        var first = chunks[c].split(";")[0].replace(/^\s+|\s+$/g, "");
        if (first.indexOf("=") > 0) keep.push(first);
      }
    }
  } catch (e) {}
  return keep.join("; ");
}

function fingerprint(str) {
  var h = 5381;
  for (var i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) & 0x7fffffff;
  return String(h);
}

function nowText() {
  var d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace("T", " ").slice(0, 19) + " (UTC+8)";
}

function cookieNames(cookieStr) {
  var pairs = parseCookie(cookieStr);
  var names = [];
  for (var i = 0; i < pairs.length; i++) names.push(pairs[i][0]);
  return names;
}

function maskPhone(phone) {
  var s = String(phone || "");
  if (s.length < 7) return s || "未知";
  return s.slice(0, 3) + "****" + s.slice(-4);
}

// 保存并通知：首次捕获或登录态发生变化时都发一条 Loon 通知
function saveAndNotify(cookieStr, member, phone, subtitle) {
  var fp = fingerprint(cookieStr + "|" + member + "|" + phone);
  var oldFp = $persistentStore.read(K_NOTIFIED) || "";
  if (!(cookieStr || member || phone)) return false;
  if (fp === oldFp) return false;
  $persistentStore.write(fp, K_NOTIFIED);
  var names = cookieNames(cookieStr);
  var summary = names.length ? names.join(", ") : "无";
  if (summary.length > 80) summary = summary.slice(0, 77) + "...";
  try {
    $notification.post(
      "Re-Ring 能量站",
      subtitle,
      "会员号: " + (member || "未知") +
      " | 手机: " + maskPhone(phone) +
      " | Cookie 字段(" + names.length + "): " + summary +
      "\n" + nowText()
    );
  } catch (e) {}
  return true;
}

function handleResponse() {
  var res = $response || {};
  // 服务端下发 Set-Cookie 时，合并进已保存的 Cookie，并通知更新
  var setCookie = stripSetCookieAttrs(getHeader(res.headers, "Set-Cookie"));
  if (setCookie) {
    var oldCookie = $persistentStore.read(K_COOKIE) || "";
    var merged = mergeCookie(oldCookie, setCookie);
    if (merged !== oldCookie) {
      $persistentStore.write(merged, K_COOKIE);
      $persistentStore.write(nowText(), K_UPDATED);
      console.log("[Re-Ring] Set-Cookie merged, length=" + merged.length);
      saveAndNotify(
        merged,
        $persistentStore.read(K_MEMBER) || "",
        $persistentStore.read(K_PHONE) || "",
        "Cookie 已自动更新"
      );
    }
  }
}

function handleRequest() {
  var req = $request || {};
  var hCookie = getHeader(req.headers, "Cookie");
  var hMember = getHeader(req.headers, "ccMemberId") || queryParam(req.url, "hdMbrId") || queryParam(req.url, "ccMemberId");
  var hPhone = getHeader(req.headers, "phone") || queryParam(req.url, "phone");

  if (!hCookie && !hMember && !hPhone) return;

  var savedCookie = $persistentStore.read(K_COOKIE) || "";
  var savedMember = $persistentStore.read(K_MEMBER) || "";
  var savedPhone = $persistentStore.read(K_PHONE) || "";

  var finalCookie = mergeCookie(savedCookie, hCookie);
  var finalMember = hMember || savedMember;
  var finalPhone = hPhone || savedPhone;

  if (finalCookie) $persistentStore.write(finalCookie, K_COOKIE);
  if (finalMember) $persistentStore.write(finalMember, K_MEMBER);
  if (finalPhone) $persistentStore.write(finalPhone, K_PHONE);
  if (finalCookie || finalMember) $persistentStore.write(nowText(), K_UPDATED);

  saveAndNotify(finalCookie, finalMember, finalPhone, "Cookie 已自动保存（进入能量站）");
}

try {
  var mode = String($argument || "").toLowerCase();
  if (mode.indexOf("response") !== -1) {
    handleResponse();
  } else {
    handleRequest();
  }
} catch (e) {
  console.log("[Re-Ring] capture error: " + String(e));
}

// 始终放行，不修改原始请求/响应
$done({});
