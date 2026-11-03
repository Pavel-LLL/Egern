// thxnk.cc 每日签到 · Egern schedule 脚本
// 原理（来自本站前端代码，未用真实账号登录验证）：
//   先登录 POST /api/v1/auth/login，再签到 POST /api/v1/finance/checkins
//   鉴权是 Cookie 会话 + X-CSRF-Token，不是 Bearer token。
//   所以脚本每次运行时自己登录一次，不依赖 Safari / App 里已登录的会话。
//   关键修复（2026-11-03 实测）：只带 X-CSRF-Token 不够，服务端还会校验
//   请求来源（security.csrf_origin_invalid）。浏览器发 POST 时会自动带
//   Origin，Egern 的 ctx.http 默认不带，所以 POST 必须手动补
//   Origin: https://thxnk.cc 和 Referer: https://thxnk.cc/。
//   签到接口本身是幂等的：重复调用不会重复领奖，只会返回已签到。
//
// 配置（用 env 传入，不要把账号密码写进脚本正文；模块版和普通 scriptings 版通用）：
//   THXNK_ACCOUNT_NAME（模块版，兼容旧名 ACCOUNT_NAME）: thxnk.cc 账号
//   THXNK_PASSWORD（模块版，兼容旧名 PASSWORD）: thxnk.cc 密码
//   THXNK_OTP_CODE（模块版，兼容旧名 OTP_CODE）: 可选，仅当账号开了二次验证
//             且你这次想手动提供时才填，平时留空；若服务端要求 OTP，
//             脚本会通知你手动处理，不会硬猜。

export default async function (ctx) {
  const BASE = "https://thxnk.cc";
  const account = ctx.env.THXNK_ACCOUNT_NAME || ctx.env.ACCOUNT_NAME;
  const password = ctx.env.THXNK_PASSWORD || ctx.env.PASSWORD;
  const otpCode = ctx.env.THXNK_OTP_CODE || ctx.env.OTP_CODE;

  if (!account || !password) {
    ctx.notify({ title: "thxnk 签到失败", body: "未配置 THXNK_ACCOUNT_NAME / THXNK_PASSWORD" });
    return;
  }

  // device_id：前端存在 localStorage 里，脚本里用 storage 存一份固定值，
  // 避免每天换一个新设备 ID 被风控。
  let deviceId = ctx.storage.get("thxnk_device_id");
  if (!deviceId) {
    deviceId =
      (typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : "egern-" + Math.random().toString(36).slice(2) + Date.now().toString(36));
    ctx.storage.set("thxnk_device_id", deviceId);
  }

  let csrf = "";

  function updateCsrfFrom(resp) {
    try {
      const cookies = resp.headers.getAll ? resp.headers.getAll("set-cookie") : [];
      for (const c of cookies || []) {
        const m = String(c).match(/(?:^|,\s*)next_csrf=([^;]+)/);
        if (m) csrf = decodeURIComponent(m[1]);
      }
    } catch (e) {
      // 拿不到也继续跑：有的运行环境不暴露 set-cookie，靠 credentials 携带 Cookie
    }
  }

  async function readJson(resp) {
    try {
      return await resp.json();
    } catch (e) {
      try {
        return { ok: false, raw: await resp.text() };
      } catch (_) {
        return { ok: false, raw: "" };
      }
    }
  }

  function headers(extra) {
    const h = {
      "Accept": "application/json",
      "Content-Type": "application/json",
      "X-Requested-With": "next-portal",
      // 模拟浏览器同源 POST：没有这两行，服务端会报 csrf_origin_invalid
      "Origin": BASE,
      "Referer": BASE + "/",
    };
    if (csrf) h["X-CSRF-Token"] = csrf;
    return Object.assign(h, extra || {});
  }

  function fail(title, body) {
    ctx.notify({ title, body: String(body || "").slice(0, 200) });
  }

  try {
    // 1. 先 GET 首页，拿到会话 Cookie 和 next_csrf
    try {
      const home = await ctx.http.get(BASE + "/", { credentials: "include", timeout: 15000 });
      updateCsrfFrom(home);
      try { await home.text(); } catch (_) {}
    } catch (_) {
      // 首页拿不到 Cookie 不致命，继续尝试登录
    }

    // 2. 登录
    const loginBody = { account_name: account, password, device_id: deviceId };
    if (otpCode) loginBody.otp_code = otpCode;

    const loginResp = await ctx.http.post(BASE + "/api/v1/auth/login", {
      headers: headers(),
      body: loginBody,
      credentials: "include",
      timeout: 15000,
    });
    updateCsrfFrom(loginResp);
    const login = await readJson(loginResp);

    if (!login || login.ok !== true) {
      const code = login && login.error ? login.error.code : "";
      const msg = login && login.error ? login.error.message : "";
      if (code === "identity.otp_required") {
        fail("thxnk 签到需要二次验证", "账号要求 OTP，请在 App / 网页手动登录签到一次，或在 env 里填入本次 THXNK_OTP_CODE 再跑一次。");
      } else if (loginResp.status === 401 || code === "identity.unauthenticated") {
        fail("thxnk 登录失败", "登录状态无效，请检查账号密码。");
      } else {
        fail("thxnk 登录失败", (code ? code + " " : "") + (msg || ("HTTP " + loginResp.status)));
      }
      return;
    }

    // 2.5 登录后先 GET 一次仪表盘，模拟浏览器登录后进 dashboard 再点签到，
    //     顺便刷新登录后可能轮换的 next_csrf
    try {
      const dash = await ctx.http.get(BASE + "/dashboard", { credentials: "include", timeout: 15000 });
      updateCsrfFrom(dash);
      try { await dash.text(); } catch (_) {}
    } catch (_) {
      // 拿不到也不致命，继续签到
    }

    // 3. 签到：空对象请求体
    const checkResp = await ctx.http.post(BASE + "/api/v1/finance/checkins", {
      headers: headers(),
      body: {},
      credentials: "include",
      timeout: 15000,
    });
    updateCsrfFrom(checkResp);
    const result = await readJson(checkResp);

    if (!result || result.ok !== true) {
      const code = result && result.error ? result.error.code : "";
      const msg = result && result.error ? result.error.message : "";
      if (checkResp.status === 401 || code === "identity.unauthenticated") {
        fail("thxnk 签到失败", "登录后会话失效，请手动登录一次再试。(HTTP " + checkResp.status + ")");
      } else {
        fail("thxnk 签到失败", "(HTTP " + checkResp.status + ") " + (code ? code + " " : "") + msg);
      }
      return;
    }

    const data = result.data || {};
    const checkin = data.checkin || {};
    const date = checkin.checkin_date || "";
    if (data.idempotent === true) {
      ctx.notify({ title: "thxnk 今日已签到", body: date ? date + " 已签到，无需重复" : "已经签到过了" });
    } else {
      ctx.notify({ title: "thxnk 签到成功", body: date ? date + " 签到成功" : "签到成功" });
    }
  } catch (e) {
    fail("thxnk 签到异常", e && e.message ? e.message : String(e));
  }
}
