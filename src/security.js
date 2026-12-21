import crypto from "node:crypto";

export function safeCompareStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyTelegramInitData(initData, botToken, maxAgeSec = 86400) {
  if (!initData || typeof initData !== "string" || !botToken) {
    return { ok: false, error: "missing_init_data" };
  }
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) {
    return { ok: false, error: "invalid_hash_format" };
  }

  const pairs = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(botToken)
    .digest();
  const expectedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  if (!safeCompareStrings(hash.toLowerCase(), expectedHash.toLowerCase())) {
    return { ok: false, error: "invalid_signature" };
  }

  const authDate = Number(params.get("auth_date") || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > maxAgeSec || authDate - nowSec > 300) {
    return { ok: false, error: "expired_init_data" };
  }

  let tgUser = null;
  try {
    tgUser = JSON.parse(params.get("user") || "null");
  } catch {
    return { ok: false, error: "invalid_user_payload" };
  }
  if (!tgUser || !Number.isFinite(Number(tgUser.id))) {
    return { ok: false, error: "missing_tg_user" };
  }

  return {
    ok: true,
    user: {
      tgId: Number(tgUser.id),
      username: tgUser.username ? String(tgUser.username) : "",
      firstName: tgUser.first_name ? String(tgUser.first_name) : "Player",
      lastName: tgUser.last_name ? String(tgUser.last_name) : "",
      isPremium: Boolean(tgUser.is_premium),
      photoUrl: tgUser.photo_url ? String(tgUser.photo_url) : ""
    },
    authDate
  };
}

export function signSessionToken(payload, secret, ttlMs = 12 * 60 * 60 * 1000) {
  const body = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + ttlMs
  };
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (!token || typeof token !== "string" || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  if (!safeCompareStrings(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || !parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function escapeHtml(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function normalizeStrictUid(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!/^\d{6}$/.test(trimmed)) return null;
  return trimmed;
}
