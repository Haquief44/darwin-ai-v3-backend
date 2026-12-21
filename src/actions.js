import {
  computeUserProfile,
  getSettings,
  invalidateSettingsCache,
  isOwnerTgId,
  OWNER_TG_ID,
  pool,
  recordAudit,
  updateSettings,
  upsertUser
} from "./db.js";
import { renderRichHtml, tgSafeBroadcastSend, tgSafeSend } from "./bot/emoji.js";
import { escapeHtml, normalizeStrictUid } from "./security.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function notifyUserSafe(botToken, tgId, htmlText, extra = {}) {
  if (!botToken || !tgId) return;
  try {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: Number(tgId),
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...extra
    });
  } catch (err) {
    console.warn(`Notify user ${tgId} failed:`, err?.message);
  }
}

function buildLaunchKeyboard(settings, appUrl) {
  const buttons = [];
  if (appUrl && appUrl.startsWith("https://")) {
    buttons.push([{ text: "🚀 Launch DARWIN AI V3 Predictor", web_app: { url: appUrl } }]);
  }
  buttons.push([{ text: `🌐 Open ${settings.platform_name}`, url: settings.register_url }]);
  return { inline_keyboard: buttons };
}

export async function approveUserAction({
  botToken,
  appUrl,
  tgId,
  actorId,
  days,
  hours,
  planType = "vip",
  dailyLimit = null,
  gameUid = null
}) {
  const settings = await getSettings();
  const existing = await upsertUser({ tgId });
  const cleanUid = gameUid ? normalizeStrictUid(gameUid) : null;
  if (gameUid && !cleanUid) {
    throw new Error("uid_must_be_exact_6_digits");
  }
  const effectiveUid = cleanUid || normalizeStrictUid(existing.game_uid || "");
  if (!effectiveUid) {
    throw new Error("user_has_no_valid_6_digit_uid");
  }

  let durationMs;
  let durationLabel;
  if (hours != null && Number(hours) > 0) {
    const validHours = Math.max(1, Math.min(87600, Number(hours)));
    durationMs = validHours * HOUR_MS;
    durationLabel = validHours < 48 ? `${validHours} Hours` : `${Math.round(validHours / 24)} Days`;
  } else if (days != null && Number(days) > 0) {
    const validDays = Math.max(1, Math.min(3650, Number(days)));
    durationMs = validDays * DAY_MS;
    durationLabel = validDays === 1 ? "24 Hours" : `${validDays} Days`;
  } else if (planType === "free_trial") {
    const trialDays = Math.max(1, Math.min(365, Number(settings.free_trial_days) || 30));
    durationMs = trialDays * DAY_MS;
    durationLabel = `${trialDays} Days`;
  } else {
    const defaultHours = Math.max(1, Math.min(87600, Number(settings.default_approval_hours) || 24));
    durationMs = defaultHours * HOUR_MS;
    durationLabel = defaultHours < 48 ? `${defaultHours} Hours` : `${Math.round(defaultHours / 24)} Days`;
  }

  const now = Date.now();
  const expiresAt = now + durationMs;
  const status = planType === "free_trial" ? "trial" : "approved";

  const { rows } = await pool.query(
    `UPDATE users SET
      approved = TRUE,
      step = 'approved',
      status = $2,
      plan_type = $3,
      daily_limit = COALESCE($4, daily_limit),
      game_uid = $5,
      approved_at = $6,
      expires_at = $7,
      limit_alerted_at = NULL,
      reset_reason = '',
      ban_reason = '',
      freeze_reason = '',
      updated_at = $6
    WHERE tg_id = $1
    RETURNING *`,
    [
      Number(tgId),
      status,
      planType,
      dailyLimit != null ? Number(dailyLimit) : null,
      effectiveUid,
      now,
      expiresAt
    ]
  );

  await pool.query(
    `UPDATE deposits SET status = 'approved', reviewed_by = $2, reviewed_at = $3
     WHERE tg_id = $1 AND status = 'pending'`,
    [Number(tgId), actorId ? Number(actorId) : null, now]
  );

  await recordAudit(actorId, planType === "free_trial" ? "grant_trial" : "approve_vip", tgId, {
    durationLabel,
    planType,
    dailyLimit,
    gameUid: effectiveUid
  });

  const user = rows[0];
  const profile = computeUserProfile(user, settings);
  const label = planType === "free_trial" ? "FREE TRIAL" : "VIP ACCESS";
  const limitLabel = profile.isUnlimited ? "∞ UNLIMITED" : `${profile.dailyLimit} Signals/Day`;
  const msg = renderRichHtml(
    `{{em:crown}} <b>${escapeHtml(settings.brand_name)} — ${label} ACTIVATED</b> {{em:diamond}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `{{em:green}} <b>Tier Status:</b> ACTIVE (${escapeHtml(durationLabel)})\n` +
      `{{em:game}} <b>${escapeHtml(settings.platform_name)} UID:</b> <code>${escapeHtml(effectiveUid)}</code>\n` +
      `{{em:infinity}} <b>Signals Quota:</b> <b>${limitLabel}</b>\n` +
      `{{em:clock}} <b>Valid Until:</b> ${new Date(expiresAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}\n\n` +
      `{{em:brain}} <i>1,080-Check Matrix &amp; Anti-Zigzag Defense Shield armed.</i>\n` +
      `{{em:rocket}} Tap below to enter the Predictor App:`,
    settings
  );

  await notifyUserSafe(botToken, tgId, msg, {
    reply_markup: buildLaunchKeyboard(settings, appUrl)
  });

  return profile;
}

export async function extendUserDaysAction({
  botToken,
  appUrl,
  tgId,
  actorId,
  days = 30
}) {
  const settings = await getSettings();
  const addDays = Math.max(1, Math.min(3650, Number(days) || 30));
  const now = Date.now();
  const existing = await pool.query("SELECT * FROM users WHERE tg_id = $1", [Number(tgId)]);
  if (!existing.rows.length) throw new Error("User not found");
  const cur = existing.rows[0];
  const base = Math.max(Number(cur.expires_at || 0), now);
  const nextExp = base + addDays * DAY_MS;

  const { rows } = await pool.query(
    `UPDATE users SET
      approved = TRUE,
      step = 'approved',
      status = CASE WHEN plan_type = 'free_trial' THEN 'trial' ELSE 'approved' END,
      approved_at = COALESCE(approved_at, $2),
      expires_at = $3,
      limit_alerted_at = NULL,
      updated_at = $2
    WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), now, nextExp]
  );

  await pool.query(
    `UPDATE deposits SET status = 'approved', reviewed_by = $2, reviewed_at = $3
     WHERE tg_id = $1 AND status = 'pending'`,
    [Number(tgId), actorId ? Number(actorId) : null, now]
  );

  await recordAudit(actorId, "extend_days", tgId, { days: addDays });
  const profile = computeUserProfile(rows[0], settings);
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:clock}} <b>ACCESS EXTENDED (+${addDays} DAYS)</b>\nYour total validity now has <b>${profile.daysLeft} days</b> remaining.`,
      settings
    ),
    { reply_markup: buildLaunchKeyboard(settings, appUrl) }
  );
  return profile;
}

export async function freezeUserAction({ botToken, tgId, actorId, reason = "" }) {
  const settings = await getSettings();
  const now = Date.now();
  const cleanReason = reason || "Account temporarily paused by Admin (Deposit/Check Required)";
  const { rows } = await pool.query(
    `UPDATE users SET step = 'frozen', status = 'frozen', freeze_reason = $2, updated_at = $3
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), cleanReason, now]
  );
  if (!rows.length) throw new Error("User not found");
  await recordAudit(actorId, "freeze_user", tgId, { reason: cleanReason });
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:freeze}} <b>ACCOUNT FROZEN</b>\nReason: ${escapeHtml(cleanReason)}\n\nPlease contact Admin or send /status after settling.`,
      settings
    )
  );
  return computeUserProfile(rows[0], settings);
}

export async function unfreezeUserAction({ botToken, appUrl, tgId, actorId }) {
  const settings = await getSettings();
  const now = Date.now();
  const cur = await pool.query("SELECT * FROM users WHERE tg_id = $1", [Number(tgId)]);
  if (!cur.rows.length) throw new Error("User not found");
  const u = cur.rows[0];
  const hasValidUid = /^\d{6}$/.test(String(u.game_uid || ""));
  const validExp = u.expires_at && Number(u.expires_at) > now;
  const nextApproved = Boolean(u.approved && validExp);
  const nextStep = !u.channel_verified
    ? "channel_pending"
    : !hasValidUid
      ? "uid_pending"
      : nextApproved
        ? "approved"
        : "awaiting_screenshot";
  const nextStatus = !u.channel_verified
    ? "unregistered"
    : !hasValidUid
      ? "uid_pending"
      : nextApproved
        ? u.plan_type === "free_trial"
          ? "trial"
          : "approved"
        : "awaiting_screenshot";

  const { rows } = await pool.query(
    `UPDATE users SET step = $2, status = $3, approved = $4, freeze_reason = '', updated_at = $5
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), nextStep, nextStatus, nextApproved, now]
  );
  await recordAudit(actorId, "unfreeze_user", tgId, {});
  const profile = computeUserProfile(rows[0], settings);
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:check}} <b>ACCOUNT UNFROZEN</b>\nYour access status is restored to <b>${escapeHtml(profile.status.toUpperCase())}</b>.`,
      settings
    ),
    nextApproved ? { reply_markup: buildLaunchKeyboard(settings, appUrl) } : {}
  );
  return profile;
}

export async function banUserAction({ botToken, tgId, actorId, reason = "" }) {
  const settings = await getSettings();
  const now = Date.now();
  const cleanReason = reason || "Policy violation or suspicious activity";
  const { rows } = await pool.query(
    `UPDATE users SET approved = FALSE, step = 'banned', status = 'banned', ban_reason = $2, limit_alerted_at = NULL, updated_at = $3
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), cleanReason, now]
  );
  if (!rows.length) throw new Error("User not found");
  await pool.query(
    `UPDATE deposits SET status = 'cancelled', reviewed_by = $2, reviewed_at = $3 WHERE tg_id = $1 AND status = 'pending'`,
    [Number(tgId), actorId ? Number(actorId) : null, now]
  );
  await recordAudit(actorId, "ban_user", tgId, { reason: cleanReason });
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(`{{em:ban}} <b>ACCESS SUSPENDED</b>\nReason: ${escapeHtml(cleanReason)}`, settings)
  );
  return computeUserProfile(rows[0], settings);
}

export async function unbanUserAction({ botToken, appUrl, tgId, actorId, restoreDays = 0 }) {
  const settings = await getSettings();
  const now = Date.now();
  const extraDays = Number(restoreDays) > 0 ? Number(restoreDays) : 0;
  if (extraDays > 0) {
    return approveUserAction({
      botToken,
      appUrl,
      tgId,
      actorId,
      days: extraDays,
      planType: "vip"
    });
  }
  const { rows } = await pool.query(
    `UPDATE users SET
      approved = FALSE, step = 'start', status = 'unregistered',
      ban_reason = '', freeze_reason = '', updated_at = $2
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), now]
  );
  if (!rows.length) throw new Error("User not found");
  await recordAudit(actorId, "unban_user", tgId, {});
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:check}} <b>ACCOUNT UNBANNED</b>\nSend /start to link your ${escapeHtml(settings.platform_name)} account again.`,
      settings
    )
  );
  return computeUserProfile(rows[0], settings);
}

export async function resetUserAction({ botToken, tgId, actorId, reason = "", isSelf = false }) {
  const settings = await getSettings();
  const now = Date.now();
  const cleanReason =
    reason || (isSelf ? "User requested UID reset" : "Reset by Admin — Re-registration required");
  const curRes = await pool.query("SELECT channel_verified FROM users WHERE tg_id = $1", [Number(tgId)]);
  const wasVerified = Boolean(curRes.rows[0]?.channel_verified);
  const targetStep = isSelf ? (wasVerified ? "uid_pending" : "channel_pending") : "reset_denied";
  const targetStatus = isSelf ? (wasVerified ? "uid_pending" : "unregistered") : "reset";
  const { rows } = await pool.query(
    `UPDATE users SET
      approved = FALSE,
      step = $2,
      status = $3,
      game_uid = NULL,
      approved_at = NULL,
      expires_at = NULL,
      limit_alerted_at = NULL,
      used_today = 0,
      reset_reason = $4,
      freeze_reason = '',
      updated_at = $5
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), targetStep, targetStatus, cleanReason, now]
  );
  if (!rows.length) throw new Error("User not found");
  await pool.query(
    `UPDATE deposits SET status = 'cancelled', reviewed_by = $2, reviewed_at = $3 WHERE tg_id = $1 AND status = 'pending'`,
    [Number(tgId), actorId ? Number(actorId) : null, now]
  );
  await recordAudit(actorId || tgId, isSelf ? "self_reset" : "admin_reset", tgId, { reason: cleanReason });
  if (!isSelf) {
    await notifyUserSafe(
      botToken,
      tgId,
      renderRichHtml(
        `{{em:warn}} <b>ACCOUNT RESET BY ADMIN</b>\nReason: ${escapeHtml(cleanReason)}\n\nRegister a fresh <b>${escapeHtml(settings.platform_name)}</b> account using Invite Code <code>${escapeHtml(settings.invite_code)}</code>, then reply with your new <b>6-digit UID</b>.`,
        settings
      ),
      {
        reply_markup: {
          inline_keyboard: [[{ text: `🔥 Register ${settings.platform_name}`, url: settings.register_url }]]
        }
      }
    );
  }
  return computeUserProfile(rows[0], settings);
}

export async function unbindUidAction({ botToken, tgId, actorId }) {
  const settings = await getSettings();
  const now = Date.now();
  const cur = await pool.query("SELECT * FROM users WHERE tg_id = $1", [Number(tgId)]);
  if (!cur.rows.length) throw new Error("User not found");
  const nextStep = cur.rows[0].channel_verified ? "uid_pending" : "channel_pending";
  const nextStatus = cur.rows[0].approved
    ? cur.rows[0].plan_type === "free_trial"
      ? "trial"
      : "approved"
    : nextStep;
  const { rows } = await pool.query(
    `UPDATE users SET game_uid = NULL, step = $2, status = $3, updated_at = $4 WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), nextStep, nextStatus, now]
  );
  await pool.query(
    `UPDATE deposits SET status = 'cancelled', reviewed_by = $2, reviewed_at = $3 WHERE tg_id = $1 AND status = 'pending'`,
    [Number(tgId), actorId ? Number(actorId) : null, now]
  );
  await recordAudit(actorId, "unbind_uid", tgId, {});
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:unlock}} <b>GAME UID CLEARED</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `Your linked <b>${escapeHtml(settings.platform_name)}</b> UID was unbound.\n` +
        `{{em:arrow}} Reply directly with your <b>6-digit UID</b> (e.g. <code>849201</code>) to link your account.`,
      settings
    ),
    {
      reply_markup: {
        inline_keyboard: [[{ text: `🔥 Register ${settings.platform_name}`, url: settings.register_url }]]
      }
    }
  );
  return computeUserProfile(rows[0], settings);
}

export async function rejectDepositAction({ botToken, tgId, depositId = null, actorId, reason = "" }) {
  const settings = await getSettings();
  const now = Date.now();
  const cleanReason = reason || `Deposit proof rejected. Minimum required is ₹${settings.min_deposit}.`;
  if (depositId) {
    await pool.query(
      `UPDATE deposits SET status = 'rejected', reviewed_by = $2, review_note = $3, reviewed_at = $4 WHERE id = $1`,
      [Number(depositId), actorId ? Number(actorId) : null, cleanReason, now]
    );
  } else {
    await pool.query(
      `UPDATE deposits SET status = 'rejected', reviewed_by = $2, review_note = $3, reviewed_at = $4 WHERE tg_id = $1 AND status = 'pending'`,
      [Number(tgId), actorId ? Number(actorId) : null, cleanReason, now]
    );
  }
  const { rows } = await pool.query(
    `UPDATE users SET approved = FALSE, step = 'awaiting_screenshot', status = 'rejected', updated_at = $2
     WHERE tg_id = $1 RETURNING *`,
    [Number(tgId), now]
  );
  await recordAudit(actorId, "reject_deposit", tgId, { depositId, reason: cleanReason });
  await notifyUserSafe(
    botToken,
    tgId,
    renderRichHtml(
      `{{em:cross}} <b>DEPOSIT VERIFICATION DECLINED</b>\n${escapeHtml(cleanReason)}\n\nPlease upload a clear screenshot of your deposit on ${escapeHtml(settings.platform_name)}.`,
      settings
    )
  );
  return rows[0] ? computeUserProfile(rows[0], settings) : null;
}

export async function setUserConfigAction({ tgId, actorId, dailyLimit, planType, expiresAt }) {
  const settings = await getSettings();
  const now = Date.now();
  const resolvedLimit =
    dailyLimit != null ? (Number(dailyLimit) <= 0 ? 0 : Math.trunc(Number(dailyLimit))) : null;
  const { rows } = await pool.query(
    `UPDATE users SET
      daily_limit = COALESCE($2, daily_limit),
      plan_type = COALESCE($3, plan_type),
      expires_at = COALESCE($4, expires_at),
      limit_alerted_at = NULL,
      updated_at = $5
     WHERE tg_id = $1 RETURNING *`,
    [
      Number(tgId),
      resolvedLimit,
      planType || null,
      expiresAt != null ? Number(expiresAt) : null,
      now
    ]
  );
  if (!rows.length) throw new Error("User not found");
  await recordAudit(actorId, "update_user_limits", tgId, { dailyLimit, planType, expiresAt });
  return computeUserProfile(rows[0], settings);
}

export async function alertLimitEndedForUser({ botToken, userRow, reasonType = "expired", settings = null }) {
  if (!botToken || !userRow?.tg_id) return false;
  const now = Date.now();
  const cfg = settings || (await getSettings());

  // Atomic lock prevents duplicate admin alerts for the same approval window
  const claim = await pool.query(
    `UPDATE users
     SET limit_alerted_at = $2, updated_at = $2
     WHERE tg_id = $1
       AND approved = TRUE
       AND status NOT IN ('banned', 'frozen', 'reset', 'unregistered')
       AND (limit_alerted_at IS NULL OR limit_alerted_at < COALESCE(approved_at, 0))
     RETURNING *`,
    [Number(userRow.tg_id), now]
  );
  if (!claim.rows.length) return false;

  const u = claim.rows[0];
  const defaultHours = Number(cfg.default_approval_hours || 24);
  const reasonLabel =
    reasonType === "daily_limit"
      ? `Daily Signals Limit Reached (${u.used_today}/${u.daily_limit ?? cfg.default_vip_limit})`
      : `${defaultHours}h VIP Validity Expired`;

  const adminText = renderRichHtml(
    `{{em:siren}} <b>USER ACCESS LIMIT ENDED</b> {{em:clock}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `{{em:user}} <b>Member:</b> ${escapeHtml(u.first_name || "Player")}${u.username ? ` (@${escapeHtml(u.username)})` : ""}\n` +
      `{{em:id}} <b>TG ID:</b> <code>${u.tg_id}</code>\n` +
      `{{em:game}} <b>${escapeHtml(cfg.platform_name)} UID:</b> <code>${escapeHtml(u.game_uid || "NONE")}</code>\n` +
      `{{em:warn}} <b>Reason:</b> ${escapeHtml(reasonLabel)}\n\n` +
      `Choose an action below:`,
    cfg
  );

  const markup = {
    inline_keyboard: [
      [
        { text: `✅ Approve (${defaultHours}h VIP)`, callback_data: `appr_${u.tg_id}_0` },
        { text: `🎁 Grant Trial (${cfg.free_trial_days}d)`, callback_data: `trial_${u.tg_id}_0` }
      ],
      [
        { text: "🔄 Reset User", callback_data: `reset_${u.tg_id}` },
        { text: "🚫 Ban User", callback_data: `ban_${u.tg_id}` }
      ]
    ]
  };

  const admins = Array.isArray(cfg.admin_tg_ids) ? cfg.admin_tg_ids : [OWNER_TG_ID];
  for (const admId of admins) {
    await notifyUserSafe(botToken, admId, adminText, { reply_markup: markup });
  }

  await notifyUserSafe(
    botToken,
    u.tg_id,
    renderRichHtml(
      `{{em:clock}} <b>${escapeHtml(cfg.brand_name)} — ACCESS WINDOW ENDED</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `Your <b>${escapeHtml(reasonLabel)}</b>.\n\n` +
        `{{em:money}} Deposit minimum <b>₹${cfg.min_deposit}</b> on <b>${escapeHtml(cfg.platform_name)}</b> and send your screenshot here to renew, or await Admin review.`,
      cfg
    ),
    {
      reply_markup: {
        inline_keyboard: [[{ text: `🌐 Open ${cfg.platform_name}`, url: cfg.register_url }]]
      }
    }
  );
  return true;
}

export async function sweepExpiredUsersAndAlert({ botToken }) {
  if (!botToken) return 0;
  const settings = await getSettings();
  const now = Date.now();
  const todayStr = new Date().toISOString().slice(0, 10);
  const defLimit = Number(settings.default_vip_limit ?? 0);

  const { rows } = await pool.query(
    `SELECT * FROM users
     WHERE approved = TRUE
       AND status NOT IN ('banned', 'frozen', 'reset', 'unregistered')
       AND (limit_alerted_at IS NULL OR limit_alerted_at < COALESCE(approved_at, 0))
       AND (
         (expires_at IS NOT NULL AND expires_at <= $1)
         OR (
           COALESCE(daily_limit, $2) > 0
           AND usage_date = $3
           AND used_today >= COALESCE(daily_limit, $2)
         )
       )
     LIMIT 25`,
    [now, defLimit, todayStr]
  );

  let sent = 0;
  for (const u of rows) {
    const expired = Boolean(u.expires_at && Number(u.expires_at) <= now);
    const reasonType = expired ? "expired" : "daily_limit";
    if (await alertLimitEndedForUser({ botToken, userRow: u, reasonType, settings })) {
      sent++;
    }
  }
  return sent;
}

export async function countBroadcastAudiences() {
  const now = Date.now();
  const res = await pool.query(
    `SELECT
      COUNT(*) FILTER (WHERE status <> 'banned' AND step <> 'banned')::int AS all_cnt,
      COUNT(*) FILTER (WHERE approved = TRUE AND game_uid ~ '^[0-9]{6}$' AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned','frozen'))::int AS vip_cnt,
      COUNT(*) FILTER (WHERE (approved = FALSE OR NOT (game_uid ~ '^[0-9]{6}$')) AND status NOT IN ('banned','frozen'))::int AS pending_cnt,
      COUNT(*) FILTER (WHERE status = 'frozen' OR step = 'frozen' OR (approved = TRUE AND expires_at IS NOT NULL AND expires_at <= $1))::int AS frozen_expired_cnt
     FROM users`,
    [now]
  );
  const r = res.rows[0] || {};
  return {
    all: r.all_cnt || 0,
    vip: r.vip_cnt || 0,
    pending: r.pending_cnt || 0,
    frozen_expired: r.frozen_expired_cnt || 0
  };
}

export async function getBroadcastAudienceRows(audience = "all") {
  const now = Date.now();
  if (audience === "vip") {
    return (
      await pool.query(
        `SELECT tg_id FROM users
         WHERE approved = TRUE AND game_uid ~ '^[0-9]{6}$' AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned','frozen')`,
        [now]
      )
    ).rows;
  }
  if (audience === "pending") {
    return (
      await pool.query(
        `SELECT tg_id FROM users WHERE (approved = FALSE OR game_uid IS NULL OR NOT (game_uid ~ '^[0-9]{6}$')) AND status NOT IN ('banned','frozen')`
      )
    ).rows;
  }
  if (audience === "frozen_expired") {
    return (
      await pool.query(
        `SELECT tg_id FROM users
         WHERE status = 'frozen' OR step = 'frozen' OR (approved = TRUE AND expires_at IS NOT NULL AND expires_at <= $1)`,
        [now]
      )
    ).rows;
  }
  return (
    await pool.query("SELECT tg_id FROM users WHERE status <> 'banned' AND step <> 'banned'")
  ).rows;
}

/**
 * Builds Telegram Bot API method + payload preserving native Telegram Premium emojis (entities / caption_entities)
 * as well as {{em:...}} HTML placeholders when used.
 */
export function buildBroadcastSendSpec({ draft, chatId, settings }) {
  const rawText = String(draft?.text || "");
  const hasPackTags = /\{\{em:[a-z0-9_]+\}\}/i.test(rawText);
  const entities = Array.isArray(draft?.entities) && draft.entities.length ? draft.entities : null;
  const mediaType = draft?.mediaType || "text";

  if (mediaType === "text") {
    if (hasPackTags) {
      return {
        method: "sendMessage",
        payload: {
          chat_id: Number(chatId),
          text: renderRichHtml(escapeHtml(rawText), settings),
          parse_mode: "HTML",
          disable_web_page_preview: true
        }
      };
    }
    return {
      method: "sendMessage",
      payload: {
        chat_id: Number(chatId),
        text: rawText,
        ...(entities ? { entities } : {}),
        disable_web_page_preview: true
      }
    };
  }

  const methodMap = {
    photo: ["sendPhoto", "photo"],
    video: ["sendVideo", "video"],
    animation: ["sendAnimation", "animation"],
    document: ["sendDocument", "document"]
  };
  const [method, mediaKey] = methodMap[mediaType] || ["sendDocument", "document"];
  const payload = {
    chat_id: Number(chatId),
    [mediaKey]: draft.fileId
  };

  if (rawText) {
    if (hasPackTags) {
      payload.caption = renderRichHtml(escapeHtml(rawText), settings);
      payload.parse_mode = "HTML";
    } else {
      payload.caption = rawText;
      if (entities) payload.caption_entities = entities;
    }
  }
  return { method, payload };
}

export async function runMediaBroadcastAction({
  botToken,
  actorId,
  draft,
  onProgress = null
}) {
  const settings = await getSettings();
  const audience = draft?.audience || "all";
  const mediaType = draft?.mediaType || "text";
  const previewText = String(draft?.text || "").slice(0, 180);
  const rows = await getBroadcastAudienceRows(audience);
  const startedAt = Date.now();
  const code = `BC-${startedAt.toString(36).toUpperCase().slice(-5)}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;

  if (draft?.pinBanner && draft?.text) {
    await pool.query(
      `UPDATE settings SET announcement_active = TRUE, announcement_title = $1, announcement_message = $2, updated_at = $3 WHERE id = 1`,
      [`${settings.brand_name} ANNOUNCEMENT`, String(draft.text).slice(0, 400), startedAt]
    );
    invalidateSettingsCache();
  }

  await pool.query(
    `INSERT INTO broadcasts (code, actor_tg_id, audience, media_type, text_preview, total_targets, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [code, actorId ? Number(actorId) : null, audience, mediaType, previewText, rows.length, startedAt]
  );

  let sent = 0;
  let blocked = 0;
  let failed = 0;

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    try {
      const { method, payload } = buildBroadcastSendSpec({
        draft,
        chatId: r.tg_id,
        settings
      });
      await tgSafeBroadcastSend(botToken, method, payload);
      sent++;
    } catch (err) {
      const msg = String(err?.message || "").toLowerCase();
      if (err?.code === 403 || msg.includes("blocked") || msg.includes("deactivated") || msg.includes("chat not found")) {
        blocked++;
      } else {
        failed++;
      }
    }

    if (onProgress && ((idx + 1) % 25 === 0 || idx === rows.length - 1)) {
      await onProgress(idx + 1, rows.length, sent, blocked, failed).catch(() => {});
    }
    await new Promise((res) => setTimeout(res, 42));
  }

  const durationMs = Math.max(1, Date.now() - startedAt);
  await pool.query(
    `UPDATE broadcasts SET sent_count = $2, blocked_count = $3, failed_count = $4, duration_ms = $5
     WHERE code = $1`,
    [code, sent, blocked, failed, durationMs]
  );
  await recordAudit(actorId, "media_broadcast", null, {
    code,
    audience,
    mediaType,
    total: rows.length,
    sent,
    blocked,
    failed,
    durationMs
  });

  return { code, audience, mediaType, total: rows.length, sent, blocked, failed, durationMs };
}

export async function getBroadcastStatsAction() {
  const agg = (
    await pool.query(`
      SELECT
        COUNT(*)::int AS campaigns,
        COALESCE(SUM(total_targets), 0)::int AS total_targets,
        COALESCE(SUM(sent_count), 0)::int AS total_sent,
        COALESCE(SUM(blocked_count), 0)::int AS total_blocked,
        COALESCE(SUM(failed_count), 0)::int AS total_failed,
        COUNT(*) FILTER (WHERE media_type = 'video')::int AS video_campaigns,
        COUNT(*) FILTER (WHERE media_type = 'photo')::int AS photo_campaigns,
        COUNT(*) FILTER (WHERE media_type = 'text')::int AS text_campaigns
      FROM broadcasts
    `)
  ).rows[0];

  const recent = (
    await pool.query(
      `SELECT code, audience, media_type, text_preview, total_targets, sent_count, blocked_count, failed_count, duration_ms, created_at
       FROM broadcasts ORDER BY created_at DESC LIMIT 6`
    )
  ).rows;

  return { agg, recent };
}

export async function addAdminAction({ botToken, appUrl, actorId, newAdminTgId }) {
  if (!isOwnerTgId(actorId)) throw new Error("Only the Owner Admin can add new co-admins");
  const targetId = Number(newAdminTgId);
  if (!Number.isFinite(targetId) || targetId <= 0) throw new Error("Invalid Telegram ID");

  const settings = await getSettings();
  const list = Array.isArray(settings.admin_tg_ids) ? settings.admin_tg_ids.map(Number) : [OWNER_TG_ID];
  if (!list.includes(OWNER_TG_ID)) list.unshift(OWNER_TG_ID);
  if (!list.includes(targetId)) list.push(targetId);

  const updated = await updateSettings({ admin_tg_ids: [...new Set(list)] });
  await recordAudit(actorId, "add_admin", targetId, { admin_tg_ids: updated.admin_tg_ids });

  await notifyUserSafe(
    botToken,
    targetId,
    renderRichHtml(
      `{{em:crown}} <b>CO-ADMIN ACCESS GRANTED</b> {{em:shield}}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `You have been promoted to <b>DARWIN AI V3 Co-Admin</b> by the Owner.\n` +
        `Send /admin anytime to review deposits, approve members, or run broadcasts.`,
      updated
    ),
    appUrl && appUrl.startsWith("https://")
      ? { reply_markup: { inline_keyboard: [[{ text: "🎛 Open Admin Console", callback_data: "admin_home" }]] } }
      : {}
  );
  return updated.admin_tg_ids;
}

export async function removeAdminAction({ botToken, actorId, targetAdminTgId }) {
  if (!isOwnerTgId(actorId)) throw new Error("Only the Owner Admin can remove co-admins");
  const targetId = Number(targetAdminTgId);
  if (!Number.isFinite(targetId) || targetId <= 0) throw new Error("Invalid Telegram ID");
  if (targetId === OWNER_TG_ID) throw new Error("Cannot remove the Owner Admin");

  const settings = await getSettings();
  const list = (Array.isArray(settings.admin_tg_ids) ? settings.admin_tg_ids.map(Number) : [OWNER_TG_ID]).filter(
    (id) => id !== targetId
  );
  if (!list.includes(OWNER_TG_ID)) list.unshift(OWNER_TG_ID);

  const updated = await updateSettings({ admin_tg_ids: [...new Set(list)] });
  await recordAudit(actorId, "remove_admin", targetId, { admin_tg_ids: updated.admin_tg_ids });

  await notifyUserSafe(
    botToken,
    targetId,
    renderRichHtml(`{{em:lock}} Your DARWIN AI V3 Co-Admin role was revoked by the Owner.`, updated)
  );
  return updated.admin_tg_ids;
}

export async function broadcastAction({ botToken, actorId, title, message, sendTelegram = true }) {
  const settings = await getSettings();
  await pool.query(
    `UPDATE settings SET announcement_active = TRUE, announcement_title = $1, announcement_message = $2, updated_at = $3 WHERE id = 1`,
    [title || "DARWIN AI V3 ANNOUNCEMENT", message, Date.now()]
  );
  invalidateSettingsCache();

  if (!sendTelegram || !botToken || !message) {
    await recordAudit(actorId, "broadcast", null, { title, sendTelegram });
    return { sent: 0, blocked: 0, failed: 0 };
  }

  return runMediaBroadcastAction({
    botToken,
    actorId,
    draft: {
      audience: "all",
      mediaType: "text",
      text: `${title || "DARWIN AI V3 ANNOUNCEMENT"}\n\n${message}`,
      entities: null,
      pinBanner: false
    }
  });
}
