import pg from "pg";

const { Pool } = pg;

const dbUrl = process.env.DATABASE_URL || "";
const useSsl =
  process.env.DATABASE_SSL === "true" ||
  dbUrl.includes(".proxy.rlwy.net") ||
  dbUrl.includes(".render.com") ||
  dbUrl.includes(".neon.tech") ||
  dbUrl.includes(".supabase.") ||
  dbUrl.includes("sslmode=require");

export const pool = new Pool({
  connectionString: dbUrl,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: 12,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  keepAlive: true
});

let settingsCache = null;
let settingsCacheExpiresAt = 0;

export function invalidateSettingsCache() {
  settingsCache = null;
  settingsCacheExpiresAt = 0;
}

const DEFAULT_ADMINS = (process.env.ADMIN_USER_IDS || "8321201239,1703151951")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);

export const OWNER_TG_ID = Number(process.env.OWNER_USER_ID || 8321201239);

export function isOwnerTgId(tgId) {
  return Number(tgId) === OWNER_TG_ID;
}

const DEFAULT_SETTINGS = {
  brand_name: "DARWIN AI V3",
  platform_name: "6E CLUB",
  register_url: "https://6eclub2.com/register?from=web&inviteCode=JFE2HCN",
  invite_code: "JFE2HCN",
  channel_link: process.env.CHANNEL_LINK || "https://t.me/+b8y6tXwW4PRiYTBl",
  channel_id: process.env.CHANNEL_ID || "",
  min_deposit: 100,
  default_approval_days: 1,
  default_approval_hours: 24,
  free_trial_days: 30,
  default_vip_limit: 0,
  auto_trial_enabled: false,
  premium_emojis_enabled: true,
  custom_emoji_map: {},
  announcement_active: false,
  announcement_title: "",
  announcement_message: "",
  game_url: "https://6eclub2.com/register?from=web&inviteCode=JFE2HCN",
  popup_enabled: true,
  sound_enabled: true,
  admin_tg_ids: DEFAULT_ADMINS.length ? DEFAULT_ADMINS : [8321201239, 1703151951]
};

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      tg_id BIGINT PRIMARY KEY,
      username TEXT DEFAULT '',
      first_name TEXT DEFAULT 'Player',
      last_name TEXT DEFAULT '',
      step TEXT NOT NULL DEFAULT 'start',
      status TEXT NOT NULL DEFAULT 'unregistered',
      channel_verified BOOLEAN NOT NULL DEFAULT FALSE,
      game_uid TEXT,
      plan_type TEXT NOT NULL DEFAULT 'free_trial',
      daily_limit INTEGER,
      used_today INTEGER NOT NULL DEFAULT 0,
      usage_date TEXT DEFAULT '',
      approved BOOLEAN NOT NULL DEFAULT FALSE,
      approved_at BIGINT,
      expires_at BIGINT,
      limit_alerted_at BIGINT,
      reset_reason TEXT,
      ban_reason TEXT,
      freeze_reason TEXT,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_uid
      ON users (game_uid)
      WHERE game_uid IS NOT NULL AND status NOT IN ('reset', 'unregistered');

    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY,
      request_code TEXT UNIQUE NOT NULL,
      tg_id BIGINT NOT NULL REFERENCES users(tg_id) ON DELETE CASCADE,
      game_uid TEXT,
      amount INTEGER NOT NULL DEFAULT 300,
      telegram_file_id TEXT,
      media_type TEXT NOT NULL DEFAULT 'photo',
      notes TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by BIGINT,
      review_note TEXT DEFAULT '',
      created_at BIGINT NOT NULL,
      reviewed_at BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_deposits_status ON deposits (status, created_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY,
      brand_name TEXT NOT NULL,
      platform_name TEXT NOT NULL,
      register_url TEXT NOT NULL,
      invite_code TEXT NOT NULL,
      channel_link TEXT NOT NULL,
      channel_id TEXT NOT NULL DEFAULT '',
      min_deposit INTEGER NOT NULL DEFAULT 100,
      default_approval_days INTEGER NOT NULL DEFAULT 1,
      default_approval_hours INTEGER NOT NULL DEFAULT 24,
      free_trial_days INTEGER NOT NULL DEFAULT 30,
      default_vip_limit INTEGER NOT NULL DEFAULT 0,
      auto_trial_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      premium_emojis_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      custom_emoji_map JSONB NOT NULL DEFAULT '{}'::jsonb,
      announcement_active BOOLEAN NOT NULL DEFAULT FALSE,
      announcement_title TEXT NOT NULL DEFAULT '',
      announcement_message TEXT NOT NULL DEFAULT '',
      game_url TEXT NOT NULL,
      popup_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      sound_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      admin_tg_ids JSONB NOT NULL DEFAULT '[1703151951]'::jsonb,
      updated_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      actor_tg_id BIGINT,
      action TEXT NOT NULL,
      target_tg_id BIGINT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at BIGINT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS broadcasts (
      id SERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      actor_tg_id BIGINT,
      audience TEXT NOT NULL DEFAULT 'all',
      media_type TEXT NOT NULL DEFAULT 'text',
      text_preview TEXT DEFAULT '',
      total_targets INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      blocked_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    );
  `);

  const now = Date.now();
  await pool.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS limit_alerted_at BIGINT`
  ).catch(() => {});
  await pool.query(
    `ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_approval_hours INTEGER NOT NULL DEFAULT 24`
  ).catch(() => {});

  await pool.query(
    `INSERT INTO settings (
      id, brand_name, platform_name, register_url, invite_code, channel_link, channel_id,
      min_deposit, default_approval_days, default_approval_hours, free_trial_days, default_vip_limit,
      auto_trial_enabled, premium_emojis_enabled, custom_emoji_map,
      announcement_active, announcement_title, announcement_message,
      game_url, popup_enabled, sound_enabled, admin_tg_ids, updated_at
    ) VALUES (
      1, $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10, $11,
      $12, $13, $14::jsonb,
      $15, $16, $17,
      $18, $19, $20, $21::jsonb, $22
    )
    ON CONFLICT (id) DO NOTHING`,
    [
      DEFAULT_SETTINGS.brand_name,
      DEFAULT_SETTINGS.platform_name,
      DEFAULT_SETTINGS.register_url,
      DEFAULT_SETTINGS.invite_code,
      DEFAULT_SETTINGS.channel_link,
      DEFAULT_SETTINGS.channel_id,
      DEFAULT_SETTINGS.min_deposit,
      DEFAULT_SETTINGS.default_approval_days,
      DEFAULT_SETTINGS.default_approval_hours,
      DEFAULT_SETTINGS.free_trial_days,
      DEFAULT_SETTINGS.default_vip_limit,
      DEFAULT_SETTINGS.auto_trial_enabled,
      DEFAULT_SETTINGS.premium_emojis_enabled,
      JSON.stringify(DEFAULT_SETTINGS.custom_emoji_map),
      DEFAULT_SETTINGS.announcement_active,
      DEFAULT_SETTINGS.announcement_title,
      DEFAULT_SETTINGS.announcement_message,
      DEFAULT_SETTINGS.game_url,
      DEFAULT_SETTINGS.popup_enabled,
      DEFAULT_SETTINGS.sound_enabled,
      JSON.stringify(DEFAULT_SETTINGS.admin_tg_ids),
      now
    ]
  );

  // Ensure banned UIDs stay protected inside idx_users_active_uid
  await pool.query(`DROP INDEX IF EXISTS idx_users_active_uid`).catch(() => {});
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_uid
     ON users (game_uid)
     WHERE game_uid IS NOT NULL AND status NOT IN ('reset', 'unregistered')`
  ).catch(() => {});

  // Cleanly normalize legacy defaults (999 cap -> 0 unlimited; 300 min_deposit -> 100)
  await pool.query(
    `UPDATE settings SET default_vip_limit = 0 WHERE id = 1 AND default_vip_limit = 999`
  );
  await pool.query(
    `UPDATE settings SET min_deposit = 100, default_approval_days = 1, default_approval_hours = 24 WHERE id = 1 AND min_deposit = 300 AND default_approval_days = 30`
  );
  await pool.query(
    `ALTER TABLE settings ALTER COLUMN default_vip_limit SET DEFAULT 0`
  ).catch(() => {});

  // Ensure Master Admin ID is always present in settings.admin_tg_ids
  const sRow = (await pool.query(`SELECT admin_tg_ids FROM settings WHERE id = 1`)).rows[0];
  if (sRow) {
    const existing = Array.isArray(sRow.admin_tg_ids) ? sRow.admin_tg_ids.map(Number).filter((x) => Number.isFinite(x) && x > 0) : [];
    const merged = [...new Set([OWNER_TG_ID, ...existing])];
    if (merged[0] !== existing[0] || merged.length !== existing.length) {
      await pool.query(`UPDATE settings SET admin_tg_ids = $1::jsonb WHERE id = 1`, [JSON.stringify(merged)]);
    }
  }
}

export async function getSettings() {
  const now = Date.now();
  if (settingsCache && now < settingsCacheExpiresAt) {
    return settingsCache;
  }
  const { rows } = await pool.query("SELECT * FROM settings WHERE id = 1");
  settingsCache = rows[0] || DEFAULT_SETTINGS;
  settingsCacheExpiresAt = now + 10000;
  return settingsCache;
}

export async function updateSettings(patch) {
  const cur = await getSettings();
  const next = {
    brand_name: patch.brand_name ?? cur.brand_name,
    platform_name: patch.platform_name ?? cur.platform_name,
    register_url: patch.register_url ?? cur.register_url,
    invite_code: patch.invite_code ?? cur.invite_code,
    channel_link: patch.channel_link ?? cur.channel_link,
    channel_id: patch.channel_id ?? cur.channel_id,
    min_deposit: Number.isFinite(Number(patch.min_deposit))
      ? Math.max(0, Math.trunc(Number(patch.min_deposit)))
      : cur.min_deposit,
    default_approval_days: Number.isFinite(Number(patch.default_approval_days))
      ? Math.max(1, Math.min(3650, Math.trunc(Number(patch.default_approval_days))))
      : cur.default_approval_days,
    default_approval_hours: Number.isFinite(Number(patch.default_approval_hours))
      ? Math.max(1, Math.min(87600, Math.trunc(Number(patch.default_approval_hours))))
      : (cur.default_approval_hours ?? 24),
    free_trial_days: Number.isFinite(Number(patch.free_trial_days))
      ? Math.max(1, Math.min(365, Math.trunc(Number(patch.free_trial_days))))
      : cur.free_trial_days,
    default_vip_limit: Number.isFinite(Number(patch.default_vip_limit))
      ? Math.max(0, Math.trunc(Number(patch.default_vip_limit)))
      : cur.default_vip_limit,
    auto_trial_enabled:
      typeof patch.auto_trial_enabled === "boolean"
        ? patch.auto_trial_enabled
        : cur.auto_trial_enabled,
    premium_emojis_enabled:
      typeof patch.premium_emojis_enabled === "boolean"
        ? patch.premium_emojis_enabled
        : cur.premium_emojis_enabled,
    custom_emoji_map:
      patch.custom_emoji_map && typeof patch.custom_emoji_map === "object"
        ? { ...(cur.custom_emoji_map || {}), ...patch.custom_emoji_map }
        : cur.custom_emoji_map,
    announcement_active:
      typeof patch.announcement_active === "boolean"
        ? patch.announcement_active
        : cur.announcement_active,
    announcement_title: patch.announcement_title ?? cur.announcement_title,
    announcement_message: patch.announcement_message ?? cur.announcement_message,
    game_url: patch.game_url ?? cur.game_url,
    popup_enabled:
      typeof patch.popup_enabled === "boolean" ? patch.popup_enabled : cur.popup_enabled,
    sound_enabled:
      typeof patch.sound_enabled === "boolean" ? patch.sound_enabled : cur.sound_enabled,
    admin_tg_ids: Array.isArray(patch.admin_tg_ids)
      ? patch.admin_tg_ids.map(Number).filter((x) => Number.isFinite(x) && x > 0)
      : cur.admin_tg_ids
  };

  const { rows } = await pool.query(
    `UPDATE settings SET
      brand_name = $1, platform_name = $2, register_url = $3, invite_code = $4,
      channel_link = $5, channel_id = $6, min_deposit = $7, default_approval_days = $8,
      default_approval_hours = $9, free_trial_days = $10, default_vip_limit = $11, auto_trial_enabled = $12,
      premium_emojis_enabled = $13, custom_emoji_map = $14::jsonb,
      announcement_active = $15, announcement_title = $16, announcement_message = $17,
      game_url = $18, popup_enabled = $19, sound_enabled = $20,
      admin_tg_ids = $21::jsonb, updated_at = $22
    WHERE id = 1 RETURNING *`,
    [
      next.brand_name,
      next.platform_name,
      next.register_url,
      next.invite_code,
      next.channel_link,
      next.channel_id,
      next.min_deposit,
      next.default_approval_days,
      next.default_approval_hours,
      next.free_trial_days,
      next.default_vip_limit,
      next.auto_trial_enabled,
      next.premium_emojis_enabled,
      JSON.stringify(next.custom_emoji_map || {}),
      next.announcement_active,
      next.announcement_title,
      next.announcement_message,
      next.game_url,
      next.popup_enabled,
      next.sound_enabled,
      JSON.stringify(next.admin_tg_ids || DEFAULT_ADMINS),
      Date.now()
    ]
  );
  settingsCache = rows[0];
  settingsCacheExpiresAt = Date.now() + 10000;
  return rows[0];
}

export function isAdminTgId(tgId, settings) {
  const n = Number(tgId);
  if (!Number.isFinite(n)) return false;
  if (n === OWNER_TG_ID) return true;
  const list =
    Array.isArray(settings?.admin_tg_ids) && settings.admin_tg_ids.length
      ? settings.admin_tg_ids.map(Number)
      : DEFAULT_ADMINS;
  return list.includes(n);
}

export async function upsertUser({ tgId, username = "", firstName = "Player", lastName = "" }) {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO users (
      tg_id, username, first_name, last_name, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $5)
    ON CONFLICT (tg_id) DO UPDATE SET
      username = CASE WHEN EXCLUDED.username <> '' THEN EXCLUDED.username ELSE users.username END,
      first_name = CASE WHEN EXCLUDED.first_name <> '' THEN EXCLUDED.first_name ELSE users.first_name END,
      last_name = CASE WHEN EXCLUDED.last_name <> '' THEN EXCLUDED.last_name ELSE users.last_name END,
      updated_at = EXCLUDED.updated_at
    RETURNING *`,
    [Number(tgId), username, firstName, lastName, now]
  );
  return rows[0];
}

export function computeUserProfile(user, settings) {
  if (!user) return null;
  const now = Date.now();
  const todayStr = new Date().toISOString().slice(0, 10);
  const usedToday = user.usage_date === todayStr ? Number(user.used_today || 0) : 0;
  const rawLimit =
    user.daily_limit != null
      ? Number(user.daily_limit)
      : Number(settings.default_vip_limit ?? 0);
  const isUnlimited = !Number.isFinite(rawLimit) || rawLimit <= 0;
  const dailyLimit = isUnlimited ? null : rawLimit;
  const expiresAt = user.expires_at ? Number(user.expires_at) : null;
  const hasValidUid = /^\d{6}$/.test(String(user.game_uid || ""));
  const isBanned = user.status === "banned" || user.step === "banned";
  const isFrozen = user.status === "frozen" || user.step === "frozen";
  const isExpired = Boolean(user.approved && expiresAt && expiresAt <= now);
  const hasActiveAccess = Boolean(
    user.approved && hasValidUid && !isBanned && !isFrozen && !isExpired && (!expiresAt || expiresAt > now)
  );
  const msLeft = expiresAt ? Math.max(0, expiresAt - now) : 0;
  const hoursLeft = expiresAt ? Math.max(0, Math.ceil(msLeft / (60 * 60 * 1000))) : 0;
  const daysLeft = expiresAt
    ? Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000)))
    : 0;
  const validityLabel = !expiresAt
    ? "—"
    : msLeft <= 0
      ? "Expired"
      : hoursLeft <= 48
        ? `${hoursLeft}h`
        : `${daysLeft}d`;
  const limitExceeded = !isUnlimited && hasActiveAccess && usedToday >= dailyLimit;

  return {
    tgId: Number(user.tg_id),
    username: user.username || "",
    firstName: user.first_name || "Player",
    lastName: user.last_name || "",
    step: user.step,
    status: isExpired ? "expired" : user.status,
    channelVerified: Boolean(user.channel_verified),
    gameUid: hasValidUid ? String(user.game_uid) : null,
    hasValidUid,
    planType: user.plan_type || "free_trial",
    isUnlimited,
    dailyLimit,
    usedToday,
    remainingToday: isUnlimited ? null : Math.max(0, dailyLimit - usedToday),
    approved: Boolean(user.approved),
    hasAccess: hasActiveAccess && !limitExceeded,
    limitExceeded,
    isBanned,
    isFrozen,
    isExpired,
    daysLeft,
    hoursLeft,
    validityLabel,
    approvedAt: user.approved_at ? Number(user.approved_at) : null,
    expiresAt,
    resetReason: user.reset_reason || "",
    banReason: user.ban_reason || "",
    freezeReason: user.freeze_reason || "",
    isAdmin: isAdminTgId(user.tg_id, settings),
    isOwner: isOwnerTgId(user.tg_id),
    createdAt: Number(user.created_at),
    updatedAt: Number(user.updated_at)
  };
}

export async function recordAudit(actorTgId, action, targetTgId = null, details = {}) {
  try {
    await pool.query(
      `INSERT INTO audit_logs (actor_tg_id, action, target_tg_id, details, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [
        actorTgId ? Number(actorTgId) : null,
        action,
        targetTgId ? Number(targetTgId) : null,
        JSON.stringify(details || {}),
        Date.now()
      ]
    );
  } catch (err) {
    console.warn("Audit log warning:", err?.message);
  }
}
