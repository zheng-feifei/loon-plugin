/**
 * Re-Ring 能量站 —— 结合 mimotion 刷步数成功后，18:00 起自动用步数兑换 Re 值
 * （Loon Cron / Generic Script，远程订阅版）
 *
 * 前置条件：
 *   1. mimotion 仓库（默认 zheng-feifei/mimotion）的「刷步数」Action 当天成功执行；
 *      通过公开 GitHub Actions API 判定，失败/未执行则跳过并等待下一个 cron 检查点。
 *   2. rerning_capture.js 已捕获 mio.cqringpark.com 的登录态（Cookie / ccMemberId / phone）。
 *
 * 接口来源：mio.cqringpark.com H5 (Re-Ring 能量站)
 *   GET  /api/cc-ring/step  -> result.pointToCollect（可领取 Re 值）
 *   POST /api/cc-ring/step  -> 领取并兑换
 *
 * 登录态失效：
 *   - 接口返回 HTTP 401/403、code=-1、result 为空或提示登录过期时，
 *     主动发送「Re-Ring Cookie 已失效」通知（每次失效只通知一次，重新捕获登录态后恢复）；
 *   - 若捕获到 Set-Cookie 有效期，过期前 24 小时内会提前提醒。
 */

var BASE = "https://mio.cqringpark.com";
var DEFAULT_REPO = "zheng-feifei/mimotion";
var DEFAULT_WORKFLOW = "run.yml";

var K_COOKIE = "RERING_COOKIE";
var K_MEMBER = "RERING_CCMEMBERID";
var K_PHONE = "RERING_PHONE";
var K_UPDATED = "RERING_UPDATED";
var K_LAST_DATE = "RERING_LAST_CLAIM_DATE";
var K_LAST_STEP = "RERING_LAST_STEP_SUCCESS";
var K_COOKIE_EXPIRE = "RERING_COOKIE_EXPIRE";
var K_AUTH_INVALID = "RERING_AUTH_INVALID";
var K_EXPIRE_NOTIFIED = "RERING_EXPIRE_NOTIFIED";
var K_NO_LOGIN_NOTIFIED = "RERING_NO_LOGIN_NOTIFIED";
var K_EMPTY_NOTIFIED = "RERING_EMPTY_NOTIFIED";
var K_WAIT_NOTIFIED = "RERING_WAIT_NOTIFIED";
var K_ERROR_NOTIFIED = "RERING_ERROR_NOTIFIED";
var K_CLAIMED_NOTIFIED = "RERING_CLAIMED_NOTIFIED";

// 兼容三种传参：插件对象参数、旧版字符串参数、无参数
function readArg(key, def) {
  var a = $argument;
  if (a && typeof a === "object") {
    var v = a[key];
    return (typeof v === "undefined" || v === null || v === "") ? def : v;
  }
  var s = String(a || "");
  var m = new RegExp("(?:^|&)" + key + "=([^&]+)").exec(s);
  return m ? decodeURIComponent(m[1]) : def;
}

var repo = String(readArg("githubRepo", DEFAULT_REPO) || DEFAULT_REPO).replace(/^\/+|\/+$/g, "");
var requireStepSuccess = readArg("requireStepSuccess", true);
if (typeof requireStepSuccess === "string") {
  requireStepSuccess = requireStepSuccess !== "false" && requireStepSuccess !== "0";
}
var githubToken = String(readArg("githubToken", "") || "").replace(/^\s+|\s+$/g, "");
var force = readArg("manualForce", false);
if (typeof force === "string") {
  force = force === "true" || force === "1";
}
if (String($argument || "").indexOf("force=1") !== -1) force = true;

// verbose：手动运行「立即检查并兑换」时使用。行为与定时完全一致（不跳过前置检查），
// 但每次运行都返回明确结果，不受「同类通知每天只发一次」限制。
var verbose = readArg("verbose", false);
if (typeof verbose === "string") {
  verbose = verbose === "true" || verbose === "1";
}
if (String($argument || "").indexOf("verbose=1") !== -1) verbose = true;
var loud = force || verbose;

function nowCNText() {
  var d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

function triggerName() {
  return force ? "手动测试" : (verbose ? "手动检查" : "定时自动");
}

function todayCN() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 今日北京时间 00:00 对应的 UTC 毫秒时间戳
function todayStartUtcMs() {
  return Date.parse(todayCN() + "T00:00:00Z") - 8 * 3600 * 1000;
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

// 同类型通知每天只发一次（避免 18:00 起每半小时的检查点重复刷屏）；always=true 时（手动测试）不限制
function notifyDaily(key, title, subtitle, content, always) {
  if (!always) {
    var mark = todayCN();
    if (($persistentStore.read(key) || "") === mark) return false;
    $persistentStore.write(mark, key);
  }
  notify(title, subtitle, content);
  return true;
}

// 判断接口响应是否代表登录态/Cookie 失效
function isAuthInvalid(status, body) {
  if (status === 401 || status === 403) return true;
  if (!body || typeof body !== "object") return false;
  if (body.code === -1) return true;
  var msg = String(body.message || body.msg || body.raw || "");
  if (/登录|登陆|失效|过期|未授权|unauthori[sz]ed|forbidden|token|session|expire/i.test(msg)) return true;
  if (body.code !== undefined && body.result === null) return true;
  return false;
}

// 登录失效主动通知：每次失效只发一次，重新捕获登录态（capture 脚本）后清除标记
function notifyAuthInvalid(reason, source) {
  if (($persistentStore.read(K_AUTH_INVALID) || "") === "1") return;
  $persistentStore.write("1", K_AUTH_INVALID);
  notify(
    "Re-Ring Cookie 已失效",
    "自动兑换已暂停，请重新进入能量站刷新登录态",
    "在微信打开 重庆光环小程序 → 个人中心 → Re-Ring 能量站 加载一次即可自动保存新登录态\n" +
    "会员号: " + ($persistentStore.read(K_MEMBER) || "未知") +
    " | 来源: " + (source || "自动兑换") +
    "\n原因: " + String(reason || "登录失效").slice(0, 160)
  );
}

function clearAuthInvalid() {
  if (($persistentStore.read(K_AUTH_INVALID) || "") !== "") $persistentStore.write("", K_AUTH_INVALID);
}

// 若捕获到服务端 Set-Cookie 的有效期，则提前提醒/过期通知（同一天同一状态只发一次）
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
    "Referer": BASE + "/",
    "Origin": BASE,
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50"
  };
}

function maskTail(v) {
  var s = String(v || "");
  if (!s) return "未知";
  return s.length <= 4 ? s : "****" + s.slice(-4);
}

function cookieFieldCount(cookieStr) {
  if (!cookieStr) return 0;
  var n = 0;
  var parts = String(cookieStr).split(";");
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].indexOf("=") > 0) n++;
  }
  return n;
}

/**
 * 检查 mimotion 的「刷步数」工作流今天是否成功执行。
 * 主信号：GitHub Actions REST API（公开仓库免 Token）
 * 备信号：master/cron_change_time（仅在「刷步数」成功且由 schedule 触发后由 Random Cron 提交）
 * cb({ ok, success, time, source, error })
 */
function checkMimotionSuccess(cb) {
  var apiHeaders = {
    "Accept": "application/vnd.github+json",
    "User-Agent": "Loon-ReRing",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (githubToken) apiHeaders["Authorization"] = "Bearer " + githubToken;

  var apiUrl = "https://api.github.com/repos/" + repo + "/actions/workflows/" + DEFAULT_WORKFLOW + "/runs?per_page=30";
  $httpClient.get({ url: apiUrl, headers: apiHeaders, timeout: 15000, "auto-cookie": false }, function (err, resp, data) {
    var startMs = todayStartUtcMs();

    if (!err && resp && resp.status === 200) {
      var body = parseBody(data);
      var runs = body.workflow_runs || [];
      for (var i = 0; i < runs.length; i++) {
        var r = runs[i];
        var ts = Date.parse(r.created_at || "");
        if (r.conclusion === "success" && !isNaN(ts) && ts >= startMs) {
          $persistentStore.write(String(r.created_at), K_LAST_STEP);
          cb({ ok: true, success: true, time: String(r.created_at), source: "GitHub Actions API" });
          return;
        }
      }
      cb({ ok: true, success: false, source: "GitHub Actions API" });
      return;
    }

    // API 不可用（限流 / 网络波动）时退回到 cron_change_time 文件
    var rawUrl = "https://raw.githubusercontent.com/" + repo + "/master/cron_change_time";
    $httpClient.get({ url: rawUrl, headers: { "User-Agent": "Loon-ReRing" }, timeout: 15000, "auto-cookie": false }, function (e2, r2, d2) {
      if (!e2 && r2 && r2.status === 200 && d2) {
        var m = /北京时间[:：]\s*(\d{2})-(\d{2})-(\d{2})\s+(\d{2}:\d{2}:\d{2})/.exec(String(d2));
        if (m) {
          var dstr = "20" + m[1] + "-" + m[2] + "-" + m[3];
          if (dstr === todayCN()) {
            var tstr = dstr + " " + m[4];
            $persistentStore.write(tstr, K_LAST_STEP);
            cb({ ok: true, success: true, time: tstr, source: "cron_change_time" });
            return;
          }
        }
        cb({ ok: true, success: false, source: "cron_change_time" });
        return;
      }
      cb({ ok: false, success: false, error: String(err || e2 || (resp ? "API HTTP " + resp.status : "API unavailable")), source: "both" });
    });
  });
}

function doExchange() {
  var headers = buildStepHeaders();
  $httpClient.get({ url: BASE + "/api/cc-ring/step", headers: headers, timeout: 15000, "auto-cookie": false }, function (err, resp, data) {
    if (err) {
      notifyDaily(K_ERROR_NOTIFIED, "Re-Ring 兑换失败", "查询可领取步数出错", String(err), loud);
      $done();
      return;
    }
    var status = resp ? resp.status : 0;
    if (isAuthInvalid(status, null)) {
      notifyAuthInvalid("查询接口 HTTP " + status, triggerName());
      $done();
      return;
    }
    if (!resp || status !== 200) {
      notifyDaily(K_ERROR_NOTIFIED, "Re-Ring 兑换失败", "查询接口返回异常", "HTTP " + (resp ? resp.status : "null"), loud);
      $done();
      return;
    }

    var body = parseBody(data);
    if (isAuthInvalid(status, body)) {
      notifyAuthInvalid("接口返回: " + (body.message || JSON.stringify(body).slice(0, 160)), triggerName());
      $done();
      return;
    }

    var result = body.result || {};
    if (typeof result.pointToCollect === "undefined" || result.pointToCollect === null) {
      notifyAuthInvalid("接口未返回可领取步数: " + JSON.stringify(body).slice(0, 160), triggerName());
      $done();
      return;
    }

    // 接口正常，清除失效标记
    clearAuthInvalid();
    try { console.log("[Re-Ring] GET step result=" + JSON.stringify(result)); } catch (eLog) {}

    var point = Number(result.pointToCollect);
    var curStep = (result.currentStep === null || typeof result.currentStep === "undefined") ? "未返回" : result.currentStep;
    if (!point || point <= 0) {
      // 今日已在别处（App/小程序手动）领取，或光环小程序尚未同步微信运动会得到 0：
      // 不标记为已领取（后续同步出步数仍可自动兑换），但同一天只提醒一次，避免每个检查点重复通知
      var reason = Number(curStep) > 0
        ? "服务器已有今日步数 " + curStep + "，可领取为 0：说明今日已领取过（可能刚在 App/小程序手动领了）"
        : "服务器返回今日步数 0（未看到同步的步数）：若页面已显示「待领取」，说明登录态还没更新或请求未带上完整身份，请重新进入一次光环小程序 → 能量站";
      notifyDaily(
        K_EMPTY_NOTIFIED,
        "Re-Ring 能量站",
        force ? "今日暂无可兑换步数（手动测试）" : (verbose ? "今日暂无可兑换步数（手动检查）" : "今日暂无可兑换步数"),
        "可领取 Re 值: " + point + " | 今日步数: " + curStep + " | 今日上限: " + (typeof result.maxValue === "undefined" ? "-" : result.maxValue) + "\n" +
        reason + "\n" +
        "登录态: 会员号 " + maskTail($persistentStore.read(K_MEMBER)) +
        " | Cookie " + cookieFieldCount($persistentStore.read(K_COOKIE)) + " 项" +
        " | 保存于 " + ($persistentStore.read(K_UPDATED) || "未知") +
        (loud ? "" : "\n今日不再重复提醒；若之后同步出步数，下一次检查仍会自动兑换"),
        loud
      );
      $done();
      return;
    }

    $httpClient.post({ url: BASE + "/api/cc-ring/step", headers: headers, timeout: 15000, "auto-cookie": false }, function (e2, r2, d2) {
      if (e2) {
        notifyDaily(K_ERROR_NOTIFIED, "Re-Ring 兑换失败", "提交领取请求出错", String(e2), loud);
        $done();
        return;
      }
      var s2 = r2 ? r2.status : 0;
      var b2 = parseBody(d2);
      if (isAuthInvalid(s2, b2)) {
        notifyAuthInvalid("领取被拒绝: " + (b2.message || "HTTP " + s2), triggerName());
        $done();
        return;
      }
      var postCode = (typeof b2.code === "undefined") ? 0 : Number(b2.code);
      if (s2 !== 200 || (postCode !== 0 && postCode !== 200)) {
        notifyDaily(
          K_ERROR_NOTIFIED,
          "Re-Ring 兑换失败",
          "领取接口未成功",
          "HTTP " + s2 + " | code=" + (typeof b2.code === "undefined" ? "-" : b2.code) + " | " + String(b2.message || b2.msg || JSON.stringify(b2).slice(0, 120)),
          loud
        );
        $done();
        return;
      }
      $persistentStore.write(todayCN(), K_LAST_DATE);
      notify(
        "Re-Ring 兑换成功",
        "已用步数兑换 " + point + " Re 值" + (force ? "（手动测试）" : (verbose ? "（手动检查）" : "")),
        "会员号: " + ($persistentStore.read(K_MEMBER) || "未知") +
        " | 日期: " + todayCN() +
        " | 刷步数成功: " + ($persistentStore.read(K_LAST_STEP) || "未校验") +
        " | 触发: " + triggerName() +
        " | CK保存于: " + ($persistentStore.read(K_UPDATED) || "未知")
      );
      $done();
    });
  });
}

var cookie = $persistentStore.read(K_COOKIE) || "";
var member = $persistentStore.read(K_MEMBER) || "";

if (!cookie && !member) {
  // 没捕获到登录态时每天只提醒一次，避免每个检查点重复刷屏
  if (verbose || ($persistentStore.read(K_NO_LOGIN_NOTIFIED) || "") !== todayCN()) {
    if (!verbose) $persistentStore.write(todayCN(), K_NO_LOGIN_NOTIFIED);
    notify(
      "Re-Ring 能量站",
      "尚未捕获登录态",
      "请打开微信 → 重庆光环小程序 → 个人中心 → Re-Ring 能量站，加载后重试"
    );
  }
  $done();
} else {
  // 若服务端下发过 Cookie 有效期，先做即将过期/已过期提醒
  checkCookieExpire();

  var today = todayCN();
  var lastDate = $persistentStore.read(K_LAST_DATE) || "";
  if (!force && lastDate === today) {
    // 今天已成功领取过：定时检查点静默跳过，但每天第一次仍给出一次提醒，
    // 这样手动运行「步数兑换Re值（定时）」时也能看到明确结果，不会像“没反应”。
    // 「立即检查并兑换」(verbose) 每次运行都会提醒。
    notifyDaily(
      K_CLAIMED_NOTIFIED,
      "Re-Ring 能量站",
      verbose ? "今日已兑换过（手动检查）" : "今日已兑换过，无需重复",
      "北京时间 " + today + " 已成功领取过 Re 值，按规则跳过重复提交\n" +
      "如需忽略该限制立即重试，请使用「Re-Ring-手动兑换测试」" +
      (loud ? "" : "\n今天的内置检查点不再重复此提醒"),
      loud
    );
    $done();
  } else if (requireStepSuccess && !force) {
    checkMimotionSuccess(function (chk) {
      if (!chk.ok) {
        // 网络/限流问题：每天只提醒一次，后续检查点静默重试
        notifyDaily(
          K_ERROR_NOTIFIED,
          "Re-Ring 兑换暂停",
          "无法确认 mimotion 刷步数结果",
          String(chk.error || "网络异常") + (verbose ? "" : "（今日仅提醒一次，稍后的检查点会继续重试）"),
          verbose
        );
        $done();
        return;
      }
      if (!chk.success) {
        // 等待刷步数：每天只提醒一次，避免 18:00 起每个检查点重复通知
        notifyDaily(
          K_WAIT_NOTIFIED,
          "Re-Ring 等待刷步数",
          "mimotion 今日尚未成功执行",
          "仓库 " + repo + " 今日暂无「刷步数」成功记录" + (verbose ? "；自动模式下将在下一个检查点重试" : "，等待下一个检查点自动兑换（今日仅提醒一次）"),
          verbose
        );
        $done();
        return;
      }
      doExchange();
    });
  } else {
    doExchange();
  }
}
