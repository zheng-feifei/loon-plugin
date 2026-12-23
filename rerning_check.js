/**
 * Re-Ring 能量站 —— 登录态/Cookie 每日主动检查（Loon Cron Script）
 *
 * 目的：不用等到 18:00 兑换时才发现登录态失效。
 * 每天 08:30 调用 GET /api/cc-ring/step 轻量探测：
 *   - 返回 401/403、code=-1、result 为空或提示登录过期 → 主动通知「Re-Ring Cookie 已失效」；
 *   - 若捕获到 Set-Cookie 有效期，过期或剩余 24 小时内也会提醒；
 *   - 登录态正常时不发通知，保持安静。
 *
 * 失效标记与 rerning_daily.js 共用（RERING_AUTH_INVALID），
 * 每次失效只通知一次，重新进入能量站捕获新登录态后由 capture 脚本清除标记。
 */

var BASE = "https://mio.cqringpark.com";

var K_COOKIE = "RERING_COOKIE";
var K_MEMBER = "RERING_CCMEMBERID";
var K_PHONE = "RERING_PHONE";
var K_COOKIE_EXPIRE = "RERING_COOKIE_EXPIRE";
var K_AUTH_INVALID = "RERING_AUTH_INVALID";
var K_EXPIRE_NOTIFIED = "RERING_EXPIRE_NOTIFIED";
var K_NO_LOGIN_NOTIFIED = "RERING_NO_LOGIN_NOTIFIED";

function todayCN() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseBody(data) {
  if (data === null || typeof data === "undefined") return {};
  if (typeof data === "object") return data;
  try {
    return JSON.parse(String(data));
  } catch (e) {
    return { raw: String(data) };
  }
}

function notify(title, subtitle, content) {
  if (typeof $notification !== "undefined" && $notification.post) {
    $notification.post(title, subtitle, content);
  }
}

function isAuthInvalid(status, body) {
  if (status === 401 || status === 403) return true;
  if (!body || typeof body !== "object") return false;
  if (body.code === -1) return true;
  var msg = String(body.message || body.msg || body.raw || "");
  if (/登录|登陆|失效|过期|未授权|unauthori[sz]ed|forbidden|token|session|expire/i.test(msg)) return true;
  if (body.code !== undefined && body.result === null) return true;
  return false;
}

function notifyAuthInvalid(reason, source) {
  if (($persistentStore.read(K_AUTH_INVALID) || "") === "1") return;
  $persistentStore.write("1", K_AUTH_INVALID);
  notify(
    "Re-Ring Cookie 已失效",
    "每日检查发现登录态失效，自动兑换可能失败",
    "在微信打开 重庆光环小程序 → 个人中心 → Re-Ring 能量站 加载一次即可自动保存新登录态\n" +
    "会员号: " + ($persistentStore.read(K_MEMBER) || "未知") +
    " | 来源: " + (source || "每日检查") +
    "\n原因: " + String(reason || "登录失效").slice(0, 160)
  );
}

function checkCookieExpire() {
  var exp = parseInt($persistentStore.read(K_COOKIE_EXPIRE) || "0", 10);
  if (!exp || isNaN(exp)) return "unknown";
  var left = exp - Date.now();
  var state = left <= 0 ? "expired" : (left <= 24 * 3600 * 1000 ? "soon" : "ok");
  if (state === "ok") return state;

  var d = new Date(exp + 8 * 3600 * 1000);
  var expText = d.toISOString().replace("T", " ").slice(0, 19) + " (UTC+8)";
  var mark = todayCN() + ":" + state;
  if (($persistentStore.read(K_EXPIRE_NOTIFIED) || "") === mark) return state;
  $persistentStore.write(mark, K_EXPIRE_NOTIFIED);

  if (state === "expired") {
    notify(
      "Re-Ring Cookie 已过期",
      "请重新进入能量站刷新登录态",
      "服务端下发的有效期止于 " + expText + "，自动兑换可能失败\n" +
      "在微信打开 重庆光环小程序 → 个人中心 → Re-Ring 能量站 加载一次即可自动刷新"
    );
    notifyAuthInvalid("Cookie 已过期（" + expText + "）", "有效期检查");
  } else {
    var hours = Math.max(1, Math.round(left / 360000 * 10) / 10);
    notify(
      "Re-Ring Cookie 即将过期",
      "剩余约 " + hours + " 小时",
      "有效期至 " + expText + "，建议提前打开一次能量站自动刷新登录态"
    );
  }
  return state;
}

function buildStepHeaders() {
  return {
    "Cookie": $persistentStore.read(K_COOKIE) || "",
    "ccMemberId": $persistentStore.read(K_MEMBER) || "",
    "phone": $persistentStore.read(K_PHONE) || "",
    "Accept": "application/json, text/plain, */*",
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50"
  };
}

var cookie = $persistentStore.read(K_COOKIE) || "";
var member = $persistentStore.read(K_MEMBER) || "";

if (!cookie && !member) {
  if (($persistentStore.read(K_NO_LOGIN_NOTIFIED) || "") !== todayCN()) {
    $persistentStore.write(todayCN(), K_NO_LOGIN_NOTIFIED);
    notify(
      "Re-Ring 能量站",
      "尚未捕获登录态",
      "请打开微信 → 重庆光环小程序 → 个人中心 → Re-Ring 能量站，加载后重试"
    );
  }
  $done();
} else {
  checkCookieExpire();

  $httpClient.get({ url: BASE + "/api/cc-ring/step", headers: buildStepHeaders(), timeout: 15000, "auto-cookie": false }, function (err, resp, data) {
    if (err) {
      console.log("[Re-Ring] login check network error: " + String(err));
      $done();
      return;
    }
    var status = resp ? resp.status : 0;
    if (status === 401 || status === 403) {
      notifyAuthInvalid("检查接口 HTTP " + status, "每日检查");
      $done();
      return;
    }
    if (status !== 200) {
      console.log("[Re-Ring] login check HTTP " + status);
      $done();
      return;
    }
    var body = parseBody(data);
    if (isAuthInvalid(status, body)) {
      notifyAuthInvalid("接口返回: " + (body.message || JSON.stringify(body).slice(0, 160)), "每日检查");
      $done();
      return;
    }
    var result = body.result;
    if (!result || typeof result.pointToCollect === "undefined" || result.pointToCollect === null) {
      notifyAuthInvalid("接口未返回可领取步数: " + JSON.stringify(body).slice(0, 160), "每日检查");
      $done();
      return;
    }
    // 登录态正常，清除失效标记
    if (($persistentStore.read(K_AUTH_INVALID) || "") !== "") $persistentStore.write("", K_AUTH_INVALID);
    console.log("[Re-Ring] login check OK");
    $done();
  });
}
