import dns from "node:dns";
import net from "node:net";
import express from "express";
import cors from "cors";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}
import {
  OWNER_TG_ID,
  computeUserProfile,
  getSettings,
  initDb,
  isAdminTgId,
  isOwnerTgId,
  pool,
  recordAudit,
  updateSettings,
  upsertUser
} from "./db.js";
import {
  addAdminAction,
  alertLimitEndedForUser,
  approveUserAction,
  banUserAction,
  broadcastAction,
  extendUserDaysAction,
  freezeUserAction,
  rejectDepositAction,
  removeAdminAction,
  resetUserAction,
  setUserConfigAction,
  sweepExpiredUsersAndAlert,
  unbindUidAction,
  unbanUserAction,
  unfreezeUserAction
} from "./actions.js";
import { fetchBinaryIpv4, tgCall } from "./bot/emoji.js";
import { handleTelegramUpdate } from "./bot/handlers.js";
import {
  normalizeStrictUid,
  safeCompareStrings,
  signSessionToken,
  verifySessionToken,
  verifyTelegramInitData
} from "./security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const BOT_TOKEN = (process.env.BOT_TOKEN || "").trim();
const SESSION_SECRET = (
  process.env.SESSION_SECRET ||
  crypto.createHash("sha256").update(BOT_TOKEN || "dev-darwin-secret").digest("hex")
).trim();
const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || "").trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
const APP_URL = (process.env.APP_URL || "").trim().replace(/\/+$/, "");

const PUBLIC_RAILWAY_DOMAIN = (process.env.RAILWAY_PUBLIC_DOMAIN || "").trim();
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL || "").trim();
const SELF_PUBLIC_URL = (
  process.env.PUBLIC_BACKEND_URL ||
  RENDER_EXTERNAL_URL ||
  (PUBLIC_RAILWAY_DOMAIN ? `https://${PUBLIC_RAILWAY_DOMAIN}` : "")
)
  .trim()
  .replace(/\/+$/, "");

let botUsername = (process.env.BOT_USERNAME || "darwinxaibot").replace(/^@/, "");
let dbReady = false;

function buildPublicConfig(settings) {
  return {
    brandName: settings.brand_name,
    platformName: settings.platform_name,
    registerUrl: settings.register_url,
    inviteCode: settings.invite_code,
    channelLink: settings.channel_link,
    minDeposit: settings.min_deposit,
    defaultApprovalDays: settings.default_approval_days,
    defaultApprovalHours: settings.default_approval_hours ?? 24,
    freeTrialDays: settings.free_trial_days,
    defaultVipLimit: settings.default_vip_limit,
    announcementActive: Boolean(settings.announcement_active),
    announcementTitle: settings.announcement_title || "",
    announcementMessage: settings.announcement_message || "",
    gameUrl: settings.game_url,
    popupEnabled: Boolean(settings.popup_enabled),
    soundEnabled: Boolean(settings.sound_enabled),
    botUsername
  };
}

function getAllowedOrigins() {
  const configured = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const set = new Set([
    ...configured,
    "https://web.telegram.org",
    "https://webk.telegram.org",
    "https://webz.telegram.org",
    "http://localhost:5173",
    "http://127.0.0.1:5173"
  ]);
  if (APP_URL) set.add(APP_URL);
  if (SELF_PUBLIC_URL) set.add(SELF_PUBLIC_URL);
  return set;
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

// Sliding-window in-memory rate limiters (anti-flood + admin brute-force protection)
const ipApiHits = new Map();
const adminLoginFailures = new Map();

function getClientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.ip || "unknown";
}

function createRateLimiter(maxHits, windowMs) {
  return (req, res, next) => {
    const ip = getClientIp(req);
    const now = Date.now();
    let entry = ipApiHits.get(ip);
    if (!entry || now > entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      ipApiHits.set(ip, entry);
      if (ipApiHits.size > 4000) {
        for (const [k, v] of ipApiHits) if (now > v.resetAt) ipApiHits.delete(k);
      }
    }
    entry.count++;
    if (entry.count > maxHits) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      return res.status(429).json({ ok: false, error: "rate_limited" });
    }
    return next();
  };
}

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  if (req.path.startsWith("/api/admin") || req.path.startsWith("/api/me") || req.path.startsWith("/api/auth")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

app.use("/api/", createRateLimiter(160, 60 * 1000));

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const cleanOrigin = origin.replace(/\/+$/, "");
      const allowed = getAllowedOrigins();
      if (allowed.has(cleanOrigin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(cleanOrigin)) {
        return callback(null, true);
      }
      if ((process.env.CORS_ALLOW_ALL || "").toLowerCase() === "true") {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Password"]
  })
);

function extractBearer(req) {
  const h = req.headers.authorization || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  return "";
}

function buildAvatarUrl(tgId, photoUrl = "", firstName = "") {
  if (!SELF_PUBLIC_URL) return photoUrl || "";
  const token = signSessionToken(
    {
      tgId: Number(tgId),
      purpose: "avatar",
      photoUrl: photoUrl || "",
      fn: String(firstName || "D").slice(0, 2)
    },
    SESSION_SECRET,
    24 * 60 * 60 * 1000
  );
  return `${SELF_PUBLIC_URL}/api/avatar?t=${encodeURIComponent(token)}`;
}

function enrichProfile(userRow, settings, initPhotoUrl = "") {
  const base = computeUserProfile(userRow, settings);
  const avatarUrl = buildAvatarUrl(base.tgId, initPhotoUrl || "", base.firstName);
  return {
    ...base,
    photoUrl: initPhotoUrl || avatarUrl,
    avatarUrl
  };
}

async function requireUserAuth(req, res, next) {
  try {
    const token = extractBearer(req);
    const claims = verifySessionToken(token, SESSION_SECRET);
    if (!claims || !Number.isFinite(Number(claims.tgId))) {
      return res.status(401).json({ ok: false, error: "unauthorized", telegramOnly: true });
    }
    const settings = await getSettings();
    const { rows } = await pool.query("SELECT * FROM users WHERE tg_id = $1", [Number(claims.tgId)]);
    if (!rows.length) {
      return res.status(401).json({ ok: false, error: "user_not_found", telegramOnly: true });
    }
    req.auth = claims;
    req.settings = settings;
    req.userRow = rows[0];
    req.profile = computeUserProfile(rows[0], settings);
    return next();
  } catch (err) {
    return res.status(500).json({ ok: false, error: "auth_error" });
  }
}

async function requireAdminAuth(req, res, next) {
  try {
    const settings = await getSettings();
    const pass = req.headers["x-admin-password"];
    if (ADMIN_PASSWORD && typeof pass === "string" && safeCompareStrings(pass, ADMIN_PASSWORD)) {
      req.adminActorId = OWNER_TG_ID;
      req.settings = settings;
      return next();
    }

    const token = extractBearer(req);
    const claims = verifySessionToken(token, SESSION_SECRET);
    if (!claims || !claims.isAdmin) {
      return res.status(401).json({ ok: false, error: "admin_unauthorized" });
    }
    if (claims.adminPasswordAuth === true) {
      req.adminActorId = Number(claims.tgId || OWNER_TG_ID);
      req.settings = settings;
      return next();
    }
    if (Number.isFinite(Number(claims.tgId)) && isAdminTgId(claims.tgId, settings)) {
      req.adminActorId = Number(claims.tgId);
      req.settings = settings;
      return next();
    }
    return res.status(403).json({ ok: false, error: "forbidden" });
  } catch {
    return res.status(500).json({ ok: false, error: "admin_auth_error" });
  }
}

function requireOwnerAuth(req, res, next) {
  return requireAdminAuth(req, res, () => {
    if (!isOwnerTgId(req.adminActorId)) {
      return res.status(403).json({ ok: false, error: "owner_only" });
    }
    return next();
  });
}

// ---------- Health & Static Admin ----------
app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({
      ok: true,
      dbReady,
      service: "darwin-ai-v3-backend",
      botUsername,
      time: Date.now()
    });
  } catch (err) {
    res.status(503).json({ ok: false, error: "db_unavailable" });
  }
});

app.get("/admin", (_req, res) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors https://web.telegram.org https://webk.telegram.org https://webz.telegram.org 'self'; object-src 'none'; base-uri 'self'"
  );
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get("/api/config/public", async (_req, res) => {
  try {
    const settings = await getSettings();
    res.json({ ok: true, config: buildPublicConfig(settings) });
  } catch {
    res.status(500).json({ ok: false, error: "config_unavailable" });
  }
});

// ---------- Telegram Mini App Auth ----------
app.post("/api/auth/session", async (req, res) => {
  try {
    if (!BOT_TOKEN) {
      return res.status(500).json({ ok: false, error: "bot_not_configured" });
    }
    const initData = typeof req.body?.initData === "string" ? req.body.initData : "";
    const check = verifyTelegramInitData(initData, BOT_TOKEN, 86400);
    if (!check.ok) {
      return res.status(401).json({
        ok: false,
        error: check.error,
        telegramOnly: true
      });
    }

    const userRow = await upsertUser(check.user);
    const settings = await getSettings();
    const profile = computeUserProfile(userRow, settings);
    const token = signSessionToken(
      {
        tgId: profile.tgId,
        isAdmin: profile.isAdmin,
        photoUrl: check.user.photoUrl || ""
      },
      SESSION_SECRET,
      12 * 60 * 60 * 1000
    );

    if (profile.isExpired || profile.limitExceeded) {
      alertLimitEndedForUser({
        botToken: BOT_TOKEN,
        userRow,
        reasonType: profile.isExpired ? "expired" : "daily_limit",
        settings
      }).catch(() => { });
    }

    const avatarUrl = buildAvatarUrl(profile.tgId, check.user.photoUrl || "", profile.firstName);

    return res.json({
      ok: true,
      token,
      profile: {
        ...profile,
        photoUrl: check.user.photoUrl || avatarUrl,
        avatarUrl
      },
      config: buildPublicConfig(settings)
    });
  } catch (err) {
    console.error("/api/auth/session error:", err);
    return res.status(500).json({ ok: false, error: "session_failed" });
  }
});

// ---------- Signed Telegram Avatar Proxy ----------
app.get("/api/avatar", async (req, res) => {
  try {
    const token = typeof req.query.t === "string" ? req.query.t : "";
    const claims = verifySessionToken(token, SESSION_SECRET);
    if (!claims || claims.purpose !== "avatar" || !Number.isFinite(Number(claims.tgId))) {
      return res.status(401).end();
    }

    if (BOT_TOKEN) {
      let fileId = null;
      try {
        const photos = await tgCall(BOT_TOKEN, "getUserProfilePhotos", {
          user_id: Number(claims.tgId),
          limit: 1
        });
        const sizes = photos?.photos?.[0];
        if (Array.isArray(sizes) && sizes.length > 0) {
          const pick = sizes[Math.min(1, sizes.length - 1)] || sizes[0];
          fileId = pick?.file_id || null;
        }
      } catch { }

      if (!fileId) {
        try {
          const chat = await tgCall(BOT_TOKEN, "getChat", { chat_id: Number(claims.tgId) });
          fileId = chat?.photo?.big_file_id || chat?.photo?.small_file_id || null;
        } catch { }
      }

      if (fileId) {
        try {
          const info = await tgCall(BOT_TOKEN, "getFile", { file_id: fileId });
          if (info?.file_path) {
            const imgRes = await fetchBinaryIpv4(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.file_path}`);
            if (imgRes.status >= 200 && imgRes.status < 300) {
              const rawCt = String(imgRes.headers["content-type"] || "");
              const extCt = info.file_path.endsWith(".png")
                ? "image/png"
                : info.file_path.endsWith(".webp")
                  ? "image/webp"
                  : "image/jpeg";
              res.setHeader("Content-Type", rawCt.startsWith("image/") ? rawCt : extCt);
              res.setHeader("Cache-Control", "public, max-age=300");
              return res.send(imgRes.buffer);
            }
          }
        } catch { }
      }
    }

    if (claims.photoUrl && String(claims.photoUrl).startsWith("https://")) {
      try {
        const fbRes = await fetchBinaryIpv4(String(claims.photoUrl));
        if (fbRes.status >= 200 && fbRes.status < 300) {
          const rawCt = String(fbRes.headers["content-type"] || "");
          res.setHeader("Content-Type", rawCt.startsWith("image/") ? rawCt : "image/jpeg");
          res.setHeader("Cache-Control", "public, max-age=300");
          return res.send(fbRes.buffer);
        }
      } catch { }
    }

    const ch = String(claims.fn || "D").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "D";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#147143"/><stop offset="100%" stop-color="#052A21"/></linearGradient></defs><rect width="128" height="128" rx="64" fill="url(#g)"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#F9E01E" font-family="Arial, sans-serif" font-weight="800" font-size="48">${ch}</text></svg>`;
    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "public, max-age=120");
    return res.send(svg);
  } catch {
    return res.status(404).end();
  }
});

// ---------- Authenticated Member Endpoints ----------
app.get("/api/me", requireUserAuth, async (req, res) => {
  if (req.profile.isExpired || req.profile.limitExceeded) {
    alertLimitEndedForUser({
      botToken: BOT_TOKEN,
      userRow: req.userRow,
      reasonType: req.profile.isExpired ? "expired" : "daily_limit",
      settings: req.settings
    }).catch(() => { });
  }
  const avatarUrl = buildAvatarUrl(req.profile.tgId, req.auth?.photoUrl || "", req.profile.firstName);
  res.json({
    ok: true,
    profile: {
      ...req.profile,
      photoUrl: req.auth?.photoUrl || avatarUrl,
      avatarUrl
    },
    config: buildPublicConfig(req.settings)
  });
});

app.post("/api/me/usage", requireUserAuth, async (req, res) => {
  try {
    const profile = req.profile;
    if (!profile.hasAccess) {
      const code = profile.limitExceeded ? "limit_exceeded" : "no_access";
      return res.status(403).json({ ok: false, error: code, profile });
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const now = Date.now();
    const defaultLimit = Number(req.settings.default_vip_limit ?? 0);

    const { rows } = await pool.query(
      `UPDATE users SET
        used_today = CASE
          WHEN usage_date = $2 THEN used_today + 1
          ELSE 1
        END,
        usage_date = $2,
        updated_at = $3
      WHERE tg_id = $1
        AND approved = TRUE
        AND status NOT IN ('banned', 'frozen')
        AND (expires_at IS NULL OR expires_at > $3)
        AND (
          COALESCE(daily_limit, $4) <= 0
          OR (CASE WHEN usage_date = $2 THEN used_today ELSE 0 END) < COALESCE(daily_limit, $4)
        )
      RETURNING *`,
      [profile.tgId, todayStr, now, defaultLimit]
    );

    if (!rows.length) {
      const fresh = (await pool.query("SELECT * FROM users WHERE tg_id = $1", [profile.tgId])).rows[0];
      const freshProfile = computeUserProfile(fresh || req.userRow, req.settings);
      if (freshProfile.isExpired || freshProfile.limitExceeded) {
        alertLimitEndedForUser({
          botToken: BOT_TOKEN,
          userRow: fresh || req.userRow,
          reasonType: freshProfile.isExpired ? "expired" : "daily_limit",
          settings: req.settings
        }).catch(() => { });
      }
      return res.status(403).json({
        ok: false,
        error: freshProfile.limitExceeded ? "limit_exceeded" : "no_access",
        profile: freshProfile
      });
    }

    const avatarUrl = buildAvatarUrl(profile.tgId, req.auth?.photoUrl || "", profile.firstName);
    return res.json({
      ok: true,
      profile: {
        ...computeUserProfile(rows[0], req.settings),
        photoUrl: req.auth?.photoUrl || avatarUrl,
        avatarUrl
      }
    });
  } catch (err) {
    console.error("/api/me/usage error:", err);
    return res.status(500).json({ ok: false, error: "usage_failed" });
  }
});

app.post("/api/me/uid", requireUserAuth, async (req, res) => {
  try {
    const profile = req.profile;
    if (profile.isBanned || profile.isFrozen) {
      return res.status(403).json({ ok: false, error: "account_locked", profile });
    }
    const cleanUid = normalizeStrictUid(req.body?.gameUid || "");
    if (!cleanUid) {
      return res.status(400).json({ ok: false, error: "invalid_uid" });
    }

    const dup = await pool.query(
      `SELECT tg_id, status, step FROM users
       WHERE game_uid = $1 AND tg_id <> $2 AND status NOT IN ('reset', 'unregistered')`,
      [cleanUid, profile.tgId]
    );
    if (dup.rows.length) {
      const hit = dup.rows[0];
      if (hit.status === "banned" || hit.step === "banned") {
        return res.status(403).json({ ok: false, error: "uid_banned" });
      }
      return res.status(409).json({ ok: false, error: "uid_already_linked" });
    }

    const now = Date.now();
    const isAlreadyActive = Boolean(
      req.userRow.approved &&
      req.userRow.status !== "banned" &&
      req.userRow.status !== "frozen" &&
      (!req.userRow.expires_at || Number(req.userRow.expires_at) > now)
    );
    const nextStep = isAlreadyActive ? "approved" : "awaiting_screenshot";
    const nextStatus = isAlreadyActive
      ? req.userRow.status === "trial"
        ? "trial"
        : "approved"
      : "awaiting_screenshot";

    const { rows } = await pool.query(
      `UPDATE users
       SET game_uid = $2,
           channel_verified = TRUE,
           approved = $6,
           step = $3,
           status = $4,
           reset_reason = '',
           updated_at = $5
       WHERE tg_id = $1 RETURNING *`,
      [profile.tgId, cleanUid, nextStep, nextStatus, now, isAlreadyActive]
    );

    return res.json({
      ok: true,
      profile: enrichProfile(rows[0], req.settings, req.auth?.photoUrl)
    });
  } catch (err) {
    if (err?.code === "23505") {
      return res.status(409).json({ ok: false, error: "uid_already_linked" });
    }
    console.error("/api/me/uid error:", err);
    return res.status(500).json({ ok: false, error: "uid_update_failed" });
  }
});

app.post("/api/me/verify-channel", requireUserAuth, async (req, res) => {
  try {
    const profile = req.profile;
    if (profile.isBanned || profile.isFrozen) {
      return res.status(403).json({ ok: false, error: "account_locked", profile });
    }
    const channelId = String(req.settings.channel_id || "").trim();
    if (channelId && BOT_TOKEN) {
      try {
        const member = await tgCall(BOT_TOKEN, "getChatMember", {
          chat_id: channelId,
          user_id: profile.tgId
        });
        const okStatuses = new Set(["member", "administrator", "creator", "restricted"]);
        if (!okStatuses.has(member?.status)) {
          return res.status(403).json({ ok: false, error: "not_in_channel", profile });
        }
      } catch {
        // Bot not yet promoted to channel admin; gracefully allow until configured
      }
    }

    const now = Date.now();
    const nextStep =
      profile.step === "start" || profile.step === "channel_pending" ? "uid_pending" : profile.step;
    const nextStatus = profile.approved
      ? req.userRow.status
      : req.userRow.status === "unregistered"
        ? "uid_pending"
        : req.userRow.status;

    const { rows } = await pool.query(
      `UPDATE users SET channel_verified = TRUE, step = $2, status = $3, updated_at = $4
       WHERE tg_id = $1 RETURNING *`,
      [profile.tgId, nextStep, nextStatus, now]
    );
    return res.json({
      ok: true,
      profile: enrichProfile(rows[0], req.settings, req.auth?.photoUrl)
    });
  } catch {
    return res.status(500).json({ ok: false, error: "channel_verify_failed" });
  }
});

app.post("/api/me/reset", requireUserAuth, async (req, res) => {
  try {
    const profile = req.profile;
    // Security rule: banned or frozen users CANNOT self-reset
    if (profile.isBanned || profile.isFrozen) {
      return res.status(403).json({ ok: false, error: "self_reset_forbidden", profile });
    }
    const now = Date.now();
    const nextStep = profile.channelVerified ? "uid_pending" : "channel_pending";
    const { rows } = await pool.query(
      `UPDATE users SET
        approved = FALSE,
        step = $2,
        status = $2,
        game_uid = NULL,
        approved_at = NULL,
        expires_at = NULL,
        limit_alerted_at = NULL,
        reset_reason = 'User requested UID reset',
        updated_at = $3
       WHERE tg_id = $1 RETURNING *`,
      [profile.tgId, nextStep, now]
    );
    await pool.query(
      `UPDATE deposits SET status = 'cancelled', reviewed_by = $1, reviewed_at = $2
       WHERE tg_id = $1 AND status = 'pending'`,
      [profile.tgId, now]
    );
    await recordAudit(profile.tgId, "user_self_reset", profile.tgId, {});
    return res.json({
      ok: true,
      profile: enrichProfile(rows[0], req.settings, req.auth?.photoUrl)
    });
  } catch {
    return res.status(500).json({ ok: false, error: "reset_failed" });
  }
});

// ---------- Admin Endpoints ----------
app.post("/api/admin/login", async (req, res) => {
  const ip = getClientIp(req);
  const now = Date.now();
  const failInfo = adminLoginFailures.get(ip);
  if (failInfo && failInfo.blockedUntil > now) {
    const retrySec = Math.ceil((failInfo.blockedUntil - now) / 1000);
    res.setHeader("Retry-After", String(retrySec));
    return res.status(429).json({ ok: false, error: `too_many_attempts_retry_${retrySec}s` });
  }

  try {
    const settings = await getSettings();
    const { initData, password } = req.body || {};

    if (typeof initData === "string" && initData.trim()) {
      const check = verifyTelegramInitData(initData, BOT_TOKEN, 14400);
      if (!check.ok || !isAdminTgId(check.user.tgId, settings)) {
        return res.status(403).json({ ok: false, error: "not_telegram_admin" });
      }
      adminLoginFailures.delete(ip);
      const token = signSessionToken(
        { tgId: check.user.tgId, isAdmin: true, adminAuth: true, jti: crypto.randomUUID() },
        SESSION_SECRET,
        12 * 60 * 60 * 1000
      );
      await recordAudit(check.user.tgId, "admin_login_tg", null, { ip });
      return res.json({ ok: true, token, actorId: check.user.tgId });
    }

    if (ADMIN_PASSWORD && typeof password === "string" && safeCompareStrings(password, ADMIN_PASSWORD)) {
      adminLoginFailures.delete(ip);
      const actorId = OWNER_TG_ID;
      const token = signSessionToken(
        { tgId: actorId, isAdmin: true, adminPasswordAuth: true, jti: crypto.randomUUID() },
        SESSION_SECRET,
        12 * 60 * 60 * 1000
      );
      await recordAudit(actorId, "admin_login_password", null, { ip });
      return res.json({ ok: true, token, actorId });
    }

    const cur = adminLoginFailures.get(ip) || { count: 0, firstAt: now, blockedUntil: 0 };
    if (now - cur.firstAt > 15 * 60 * 1000) {
      cur.count = 0;
      cur.firstAt = now;
    }
    cur.count++;
    if (cur.count >= 5) {
      cur.blockedUntil = now + 15 * 60 * 1000;
      await recordAudit(null, "admin_login_blocked", null, { ip, attempts: cur.count });
    }
    adminLoginFailures.set(ip, cur);
    return res.status(401).json({ ok: false, error: "invalid_credentials" });
  } catch {
    return res.status(500).json({ ok: false, error: "login_failed" });
  }
});

app.get("/api/admin/overview", requireAdminAuth, async (req, res) => {
  try {
    const settings = req.settings;
    const rawQ = String(req.query.q || "").trim();
    const cleanQ = rawQ.replace(/^@/, "");
    const statusFilter = String(req.query.status || "all").trim();
    const depStatus = String(req.query.depStatus || "pending").trim();
    const now = Date.now();

    const statsRow = (
      await pool.query(
        `SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE approved = TRUE AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned', 'frozen'))::int AS active,
          COUNT(*) FILTER (WHERE plan_type = 'free_trial' AND approved = TRUE AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned', 'frozen'))::int AS trial,
          (
            SELECT COUNT(*)::int FROM deposits d
            LEFT JOIN users u ON u.tg_id = d.tg_id
            WHERE d.status = 'pending'
              AND NOT (u.approved = TRUE AND (u.expires_at IS NULL OR u.expires_at > $1) AND u.status NOT IN ('banned', 'frozen'))
          ) AS pending,
          COUNT(*) FILTER (WHERE status = 'frozen' OR step = 'frozen')::int AS frozen,
          COUNT(*) FILTER (WHERE status = 'banned' OR step = 'banned')::int AS banned,
          COUNT(*) FILTER (WHERE approved = TRUE AND expires_at IS NOT NULL AND expires_at <= $1 AND status NOT IN ('banned', 'frozen'))::int AS expired
        FROM users`,
        [now]
      )
    ).rows[0];

    const whereParts = [];
    const params = [];
    if (cleanQ) {
      params.push(`%${cleanQ}%`);
      const idx = params.length;
      whereParts.push(
        `(CAST(tg_id AS TEXT) ILIKE $${idx} OR COALESCE(game_uid, '') ILIKE $${idx} OR COALESCE(username, '') ILIKE $${idx} OR COALESCE(first_name, '') ILIKE $${idx})`
      );
    }
    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "active") {
        params.push(now);
        whereParts.push(
          `(approved = TRUE AND (expires_at IS NULL OR expires_at > $${params.length}) AND status NOT IN ('banned','frozen'))`
        );
      } else if (statusFilter === "vip") {
        params.push(now);
        whereParts.push(
          `(plan_type <> 'free_trial' AND approved = TRUE AND (expires_at IS NULL OR expires_at > $${params.length}) AND status NOT IN ('banned','frozen'))`
        );
      } else if (statusFilter === "trial") {
        params.push(now);
        whereParts.push(
          `(plan_type = 'free_trial' AND approved = TRUE AND (expires_at IS NULL OR expires_at > $${params.length}) AND status NOT IN ('banned','frozen'))`
        );
      } else if (statusFilter === "expired") {
        params.push(now);
        whereParts.push(
          `(approved = TRUE AND expires_at IS NOT NULL AND expires_at <= $${params.length} AND status NOT IN ('banned','frozen'))`
        );
      } else {
        params.push(statusFilter);
        whereParts.push(`status = $${params.length}`);
      }
    }

    const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
    const usersRes = await pool.query(
      `SELECT * FROM users ${whereSql} ORDER BY updated_at DESC LIMIT 200`,
      params
    );

    const depWhere = [];
    const depParams = [now];
    if (depStatus === "pending") {
      depWhere.push(
        `d.status = 'pending' AND NOT (u.approved = TRUE AND (u.expires_at IS NULL OR u.expires_at > $1) AND u.status NOT IN ('banned', 'frozen'))`
      );
    } else if (depStatus === "processed") {
      depWhere.push(
        `(d.status <> 'pending' OR (u.approved = TRUE AND (u.expires_at IS NULL OR u.expires_at > $1) AND u.status NOT IN ('banned', 'frozen')))`
      );
    }
    if (cleanQ) {
      depParams.push(`%${cleanQ}%`);
      const qIdx = depParams.length;
      depWhere.push(
        `(CAST(d.tg_id AS TEXT) ILIKE $${qIdx} OR COALESCE(u.username, '') ILIKE $${qIdx} OR COALESCE(u.first_name, '') ILIKE $${qIdx} OR COALESCE(d.game_uid, '') ILIKE $${qIdx} OR COALESCE(d.request_code, '') ILIKE $${qIdx})`
      );
    }
    const depWhereSql = depWhere.length ? `WHERE ${depWhere.join(" AND ")}` : "";

    const depositsRes = await pool.query(
      `SELECT d.*, u.username, u.first_name, u.last_name, u.approved AS user_approved, u.status AS user_status, u.plan_type AS user_plan, u.expires_at AS user_expires_at
       FROM deposits d
       LEFT JOIN users u ON u.tg_id = d.tg_id
       ${depWhereSql}
       ORDER BY d.created_at DESC
       LIMIT 120`,
      depParams
    );

    const isOwner = isOwnerTgId(req.adminActorId);
    const logsRes = await pool.query(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 80`);

    return res.json({
      ok: true,
      botUsername,
      appUrl: APP_URL,
      selfUrl: SELF_PUBLIC_URL,
      isOwner,
      ownerTgId: OWNER_TG_ID,
      stats: statsRow,
      settings,
      users: usersRes.rows.map((r) => computeUserProfile(r, settings)),
      deposits: depositsRes.rows.map((d) => {
        const userCurrentlyActive = Boolean(
          d.user_approved &&
          d.user_status !== "banned" &&
          d.user_status !== "frozen" &&
          (!d.user_expires_at || Number(d.user_expires_at) > now)
        );
        return {
          id: d.id,
          requestCode: d.request_code,
          tgId: Number(d.tg_id),
          username: d.username || "",
          firstName: d.first_name || "Player",
          gameUid: d.game_uid || "",
          amount: d.amount,
          fileId: d.telegram_file_id || "",
          mediaType: d.media_type,
          notes: d.notes || "",
          status: userCurrentlyActive && d.status === "pending" ? "approved" : d.status,
          userApproved: userCurrentlyActive,
          userStatus: d.user_status || "",
          userPlan: d.user_plan || "",
          reviewNote: d.review_note || "",
          createdAt: Number(d.created_at),
          reviewedAt: d.reviewed_at ? Number(d.reviewed_at) : null
        };
      }),
      auditLogs: logsRes.rows.map((l) => ({
        id: l.id,
        actorTgId: l.actor_tg_id ? Number(l.actor_tg_id) : null,
        action: l.action,
        targetTgId: l.target_tg_id ? Number(l.target_tg_id) : null,
        details: l.details || {},
        createdAt: Number(l.created_at)
      }))
    });
  } catch (err) {
    console.error("/api/admin/overview error:", err);
    return res.status(500).json({ ok: false, error: "overview_failed" });
  }
});

app.post("/api/admin/users/grant", requireAdminAuth, async (req, res) => {
  try {
    const rawTarget = String(req.body?.target || "").trim();
    if (!rawTarget) return res.status(400).json({ ok: false, error: "target_required" });

    let tgId = null;
    if (/^\d{5,15}$/.test(rawTarget)) {
      tgId = Number(rawTarget);
    } else {
      const uname = rawTarget.replace(/^@/, "");
      const found = await pool.query(
        "SELECT tg_id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1",
        [uname]
      );
      if (!found.rows.length) {
        return res.status(404).json({ ok: false, error: "username_not_found_use_tg_id" });
      }
      tgId = Number(found.rows[0].tg_id);
    }

    const cleanUid = req.body?.gameUid ? normalizeStrictUid(req.body.gameUid) : null;
    if (req.body?.gameUid && !cleanUid) {
      return res.status(400).json({ ok: false, error: "uid_must_be_exact_6_digits" });
    }

    const profile = await approveUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId,
      actorId: req.adminActorId,
      hours: req.body?.hours,
      days: req.body?.days,
      planType: req.body?.planType || "vip",
      dailyLimit: req.body?.dailyLimit ?? 0,
      gameUid: cleanUid
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "grant_failed" });
  }
});

app.get("/api/admin/deposit-photo/:fileId", requireAdminAuth, async (req, res) => {
  try {
    const fileId = req.params.fileId;
    if (!fileId || !BOT_TOKEN) return res.status(404).end();
    const info = await tgCall(BOT_TOKEN, "getFile", { file_id: fileId });
    if (!info?.file_path) return res.status(404).end();
    const fileRes = await fetchBinaryIpv4(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.file_path}`);
    if (fileRes.status < 200 || fileRes.status >= 300) return res.status(502).end();
    const rawCt = String(fileRes.headers["content-type"] || "");
    const extCt = info.file_path.endsWith(".png") ? "image/png" : "image/jpeg";
    res.setHeader("Content-Type", rawCt.startsWith("image/") ? rawCt : extCt);
    res.setHeader("Cache-Control", "private, max-age=300");
    return res.send(fileRes.buffer);
  } catch {
    return res.status(404).end();
  }
});

app.post("/api/admin/users/:tgId/approve", requireAdminAuth, async (req, res) => {
  try {
    const profile = await approveUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      hours: req.body?.hours,
      days: req.body?.days,
      planType: req.body?.planType || "vip",
      dailyLimit: req.body?.dailyLimit,
      gameUid: req.body?.gameUid
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "approve_failed" });
  }
});

app.post("/api/admin/users/:tgId/trial", requireAdminAuth, async (req, res) => {
  try {
    const profile = await approveUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      days: req.body?.days || req.settings.free_trial_days || 30,
      planType: "free_trial",
      dailyLimit: req.body?.dailyLimit,
      gameUid: req.body?.gameUid
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "trial_failed" });
  }
});

app.post("/api/admin/users/:tgId/extend", requireAdminAuth, async (req, res) => {
  try {
    const profile = await extendUserDaysAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      days: Number(req.body?.days || 30)
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "extend_failed" });
  }
});

app.post("/api/admin/users/:tgId/freeze", requireAdminAuth, async (req, res) => {
  try {
    const profile = await freezeUserAction({
      botToken: BOT_TOKEN,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      reason: req.body?.reason || ""
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "freeze_failed" });
  }
});

app.post("/api/admin/users/:tgId/unfreeze", requireAdminAuth, async (req, res) => {
  try {
    const profile = await unfreezeUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "unfreeze_failed" });
  }
});

app.post("/api/admin/users/:tgId/ban", requireAdminAuth, async (req, res) => {
  try {
    const profile = await banUserAction({
      botToken: BOT_TOKEN,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      reason: req.body?.reason || ""
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "ban_failed" });
  }
});

app.post("/api/admin/users/:tgId/unban", requireAdminAuth, async (req, res) => {
  try {
    const profile = await unbanUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "unban_failed" });
  }
});

app.post("/api/admin/users/:tgId/reset", requireAdminAuth, async (req, res) => {
  try {
    const profile = await resetUserAction({
      botToken: BOT_TOKEN,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      reason: req.body?.reason || ""
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "reset_failed" });
  }
});

app.post("/api/admin/users/:tgId/unbind", requireAdminAuth, async (req, res) => {
  try {
    const profile = await unbindUidAction({
      botToken: BOT_TOKEN,
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "unbind_failed" });
  }
});

app.post("/api/admin/users/:tgId/config", requireAdminAuth, async (req, res) => {
  try {
    const profile = await setUserConfigAction({
      tgId: Number(req.params.tgId),
      actorId: req.adminActorId,
      dailyLimit: req.body?.dailyLimit,
      planType: req.body?.planType,
      expiresAt: req.body?.expiresAt
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "config_failed" });
  }
});

app.post("/api/admin/deposits/:id/approve", requireAdminAuth, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM deposits WHERE id = $1", [Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "deposit_not_found" });
    const dep = rows[0];
    const profile = await approveUserAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      tgId: Number(dep.tg_id),
      actorId: req.adminActorId,
      days: req.body?.days,
      planType: req.body?.planType || "vip",
      dailyLimit: req.body?.dailyLimit,
      gameUid: dep.game_uid
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "deposit_approve_failed" });
  }
});

app.post("/api/admin/deposits/:id/reject", requireAdminAuth, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM deposits WHERE id = $1", [Number(req.params.id)]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "deposit_not_found" });
    const dep = rows[0];
    const profile = await rejectDepositAction({
      botToken: BOT_TOKEN,
      tgId: Number(dep.tg_id),
      depositId: dep.id,
      actorId: req.adminActorId,
      reason: req.body?.reason || ""
    });
    res.json({ ok: true, profile });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "deposit_reject_failed" });
  }
});

app.post("/api/admin/admins/add", requireOwnerAuth, async (req, res) => {
  try {
    const newId = Number(String(req.body?.tgId || "").trim());
    if (!Number.isFinite(newId) || newId <= 0) {
      return res.status(400).json({ ok: false, error: "invalid_telegram_id" });
    }
    const adminTgIds = await addAdminAction({
      botToken: BOT_TOKEN,
      appUrl: APP_URL,
      actorId: req.adminActorId,
      newAdminTgId: newId
    });
    return res.json({ ok: true, adminTgIds });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err?.message || "add_admin_failed" });
  }
});

app.post("/api/admin/admins/remove", requireOwnerAuth, async (req, res) => {
  try {
    const targetId = Number(String(req.body?.tgId || "").trim());
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ ok: false, error: "invalid_telegram_id" });
    }
    const adminTgIds = await removeAdminAction({
      botToken: BOT_TOKEN,
      actorId: req.adminActorId,
      targetAdminTgId: targetId
    });
    return res.json({ ok: true, adminTgIds });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err?.message || "remove_admin_failed" });
  }
});

app.put("/api/admin/settings", requireAdminAuth, async (req, res) => {
  try {
    const patch = { ...(req.body || {}) };
    if (patch.admin_tg_ids !== undefined) {
      if (!isOwnerTgId(req.adminActorId)) {
        return res.status(403).json({ ok: false, error: "only_master_admin_can_manage_coadmins" });
      }
      if (Array.isArray(patch.admin_tg_ids)) {
        const cleaned = patch.admin_tg_ids.map(Number).filter((x) => Number.isFinite(x) && x > 0);
        if (!cleaned.includes(OWNER_TG_ID)) cleaned.unshift(OWNER_TG_ID);
        patch.admin_tg_ids = [...new Set(cleaned)];
      }
    }
    const updated = await updateSettings(patch);
    await recordAudit(req.adminActorId, "update_settings", null, { keys: Object.keys(patch) });
    res.json({ ok: true, settings: updated });
  } catch (err) {
    res.status(400).json({ ok: false, error: err?.message || "settings_update_failed" });
  }
});

app.post("/api/admin/broadcast", requireAdminAuth, async (req, res) => {
  try {
    const { title, message, sendTelegram } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ ok: false, error: "empty_message" });
    }
    const result = await broadcastAction({
      botToken: BOT_TOKEN,
      actorId: req.adminActorId,
      title: String(title || "DARWIN AI V3 ANNOUNCEMENT").trim(),
      message: String(message).trim(),
      sendTelegram: sendTelegram !== false
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err?.message || "broadcast_failed" });
  }
});

app.post("/api/admin/broadcast/clear", requireAdminAuth, async (req, res) => {
  try {
    await updateSettings({
      announcement_active: false,
      announcement_title: "",
      announcement_message: ""
    });
    await recordAudit(req.adminActorId, "clear_broadcast", null, {});
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false, error: "clear_failed" });
  }
});

app.post("/api/admin/channel/check", requireAdminAuth, async (req, res) => {
  try {
    const channelId = String(req.body?.channelId || req.settings.channel_id || "").trim();
    if (!channelId) {
      return res.status(400).json({ ok: false, error: "no_channel_id_configured" });
    }
    const chat = await tgCall(BOT_TOKEN, "getChat", { chat_id: channelId });
    const me = await tgCall(BOT_TOKEN, "getMe", {});
    const membership = await tgCall(BOT_TOKEN, "getChatMember", {
      chat_id: channelId,
      user_id: me.id
    });
    return res.json({
      ok: true,
      chatTitle: chat?.title || channelId,
      botStatus: membership?.status || "unknown",
      isAdmin: membership?.status === "administrator" || membership?.status === "creator"
    });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err?.message || "channel_check_failed" });
  }
});

// ---------- Telegram Webhook & Polling Fallback ----------
app.post("/api/telegram/webhook/:secret", (req, res) => {
  if (!WEBHOOK_SECRET || !safeCompareStrings(req.params.secret || "", WEBHOOK_SECRET)) {
    return res.status(403).end();
  }
  res.status(200).json({ ok: true });
  const update = req.body;
  if (update && typeof update === "object") {
    const adminUrl = SELF_PUBLIC_URL ? `${SELF_PUBLIC_URL}/admin` : "";
    handleTelegramUpdate({ update, botToken: BOT_TOKEN, appUrl: APP_URL, adminUrl }).catch((err) => {
      console.error("Webhook update handler error:", err);
    });
  }
});

async function startPollingLoop() {
  if (!BOT_TOKEN) return;
  let offset = 0;
  console.log("Telegram Bot polling loop started.");
  while (true) {
    try {
      const updates = await tgCall(BOT_TOKEN, "getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message", "callback_query"]
      });
      if (Array.isArray(updates)) {
        const adminUrl = SELF_PUBLIC_URL ? `${SELF_PUBLIC_URL}/admin` : "";
        for (const upd of updates) {
          offset = Math.max(offset, Number(upd.update_id) + 1);
          await handleTelegramUpdate({
            update: upd,
            botToken: BOT_TOKEN,
            appUrl: APP_URL,
            adminUrl
          }).catch((err) => console.error("Polling update error:", err));
        }
      }
    } catch (err) {
      console.warn("Telegram getUpdates retry:", err?.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function setupBotTransport() {
  if (!BOT_TOKEN) {
    console.warn("BOT_TOKEN missing — Telegram bot inactive.");
    return;
  }
  try {
    const me = await tgCall(BOT_TOKEN, "getMe", {});
    if (me?.username) botUsername = me.username;
    console.log(`Telegram Bot ready: @${botUsername} (ID ${me?.id})`);

    await tgCall(BOT_TOKEN, "setMyCommands", {
      commands: [
        { command: "start", description: "Start DARWIN AI V3 verification & predictor" },
        { command: "uid", description: "Bind your 6-digit 6E CLUB UID" },
        { command: "status", description: "Check VIP approval & status" },
        { command: "profile", description: "View your DARWIN AI V3 profile" },
        { command: "reset", description: "Reset UID link" },
        { command: "admin", description: "Admin command console & Broadcast Studio" },
        { command: "broadcast", description: "Open Bot Broadcast Studio (Admin)" },
        { command: "bcstats", description: "View broadcast campaign statistics (Admin)" },
        { command: "admins", description: "Manage co-admins (Owner only)" }
      ]
    }).catch(() => { });

    if (APP_URL && APP_URL.startsWith("https://")) {
      await tgCall(BOT_TOKEN, "setChatMenuButton", {
        menu_button: {
          type: "web_app",
          text: "DARWIN AI V3",
          web_app: { url: APP_URL }
        }
      }).catch((e) => console.warn("setChatMenuButton warning:", e?.message));
    }

    if (SELF_PUBLIC_URL.startsWith("https://") && WEBHOOK_SECRET) {
      const hookUrl = `${SELF_PUBLIC_URL}/api/telegram/webhook/${WEBHOOK_SECRET}`;
      await tgCall(BOT_TOKEN, "setWebhook", {
        url: hookUrl,
        allowed_updates: ["message", "callback_query"]
      });
      console.log(`Telegram Webhook active: ${SELF_PUBLIC_URL}/api/telegram/webhook/[REDACTED]`);
    } else {
      await tgCall(BOT_TOKEN, "deleteWebhook", { drop_pending_updates: false }).catch(() => { });
      startPollingLoop();
    }
  } catch (err) {
    console.error("setupBotTransport failed:", err?.message);
  }
}

async function boot() {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`DARWIN AI V3 Backend listening on port ${PORT}`);
  });

  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await initDb();
      dbReady = true;
      console.log("PostgreSQL schema verified.");
      break;
    } catch (err) {
      console.warn(`Postgres init attempt ${attempt} failed:`, err?.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  await setupBotTransport();

  if (dbReady && BOT_TOKEN) {
    sweepExpiredUsersAndAlert({ botToken: BOT_TOKEN }).catch(() => { });
    setInterval(() => {
      sweepExpiredUsersAndAlert({ botToken: BOT_TOKEN }).catch(() => { });
    }, 60 * 1000);
  }
}

boot();
