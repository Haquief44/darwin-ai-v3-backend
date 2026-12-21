import {
  addAdminAction,
  approveUserAction,
  banUserAction,
  broadcastAction,
  buildBroadcastSendSpec,
  countBroadcastAudiences,
  extendUserDaysAction,
  freezeUserAction,
  getBroadcastAudienceRows,
  getBroadcastStatsAction,
  rejectDepositAction,
  removeAdminAction,
  resetUserAction,
  runMediaBroadcastAction,
  setUserConfigAction,
  unbindUidAction,
  unbanUserAction,
  unfreezeUserAction
} from "../actions.js";
import {
  computeUserProfile,
  getSettings,
  isAdminTgId,
  isOwnerTgId,
  OWNER_TG_ID,
  pool,
  updateSettings,
  upsertUser
} from "../db.js";
import { renderRichHtml, tgCall, tgSafeBroadcastSend, tgSafeSend } from "./emoji.js";
import { escapeHtml, normalizeStrictUid } from "../security.js";

const adminBroadcastState = new Map();
const ownerAddAdminState = new Set();

function audienceLabel(aud) {
  if (aud === "vip") return "Active VIP & Trial";
  if (aud === "pending") return "Pending / Unapproved";
  if (aud === "frozen_expired") return "Frozen & Expired";
  return "All Non-Banned Members";
}

async function sendAdminConsole({ botToken, chatId, userId, adminUrl, settings }) {
  const isOwner = isOwnerTgId(userId);
  const now = Date.now();
  const statsRes = await pool.query(
    `SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE approved = TRUE AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned','frozen'))::int AS active,
      (SELECT COUNT(*)::int FROM deposits d LEFT JOIN users u ON u.tg_id = d.tg_id
       WHERE d.status = 'pending' AND NOT (u.approved = TRUE AND (u.expires_at IS NULL OR u.expires_at > $1) AND u.status NOT IN ('banned','frozen'))) AS pending,
      COUNT(*) FILTER (WHERE status = 'frozen')::int AS frozen,
      COUNT(*) FILTER (WHERE status = 'banned')::int AS banned
     FROM users`,
    [now]
  );
  const st = statsRes.rows[0];
  const kb = [
    [
      { text: "📢 Broadcast Studio", callback_data: "bc_menu" },
      { text: "📊 Broadcast Stats", callback_data: "admin_bc_stats" }
    ],
    [
      { text: "📥 Pending Queue", callback_data: "admin_pending" },
      { text: "🔄 Refresh Stats", callback_data: "admin_home" }
    ],
    [{ text: "🗑 Clear Web Notice", callback_data: "admin_clear_broadcast" }]
  ];
  if (isOwner) {
    kb.splice(2, 0, [{ text: "👑 Manage Admins (Owner)", callback_data: "owner_admins" }]);
  }
  if (adminUrl && adminUrl.startsWith("https://")) {
    kb.unshift([{ text: "🎛 Open Web Admin Panel", web_app: { url: adminUrl } }]);
  }

  const ownerCmds = isOwner
    ? `\n\n<b>👑 Owner Admin Commands:</b>\n<code>/addadmin &lt;tgId&gt;</code> · <code>/removeadmin &lt;tgId&gt;</code> · <code>/admins</code>`
    : "";

  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:crown}} <b>${escapeHtml(settings.brand_name)} ${isOwner ? "MASTER ADMIN" : "CO-ADMIN"} CONSOLE</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `👥 Total Members: <b>${st.total}</b>\n` +
      `{{em:green}} Active Access: <b>${st.active}</b>\n` +
      `{{em:clock}} Pending Requests: <b>${st.pending}</b>\n` +
      `{{em:freeze}} Frozen: <b>${st.frozen}</b> | {{em:ban}} Banned: <b>${st.banned}</b>\n\n` +
      `<b>Quick Commands:</b>\n` +
      `<code>/approve &lt;tgId&gt; [24h|7d]</code> · <code>/trial &lt;tgId&gt; [days]</code>\n` +
      `<code>/freeze &lt;tgId&gt; [reason]</code> · <code>/unfreeze &lt;tgId&gt;</code>\n` +
      `<code>/ban &lt;tgId&gt; [reason]</code> · <code>/unban &lt;tgId&gt;</code>\n` +
      `<code>/resetuser &lt;tgId&gt;</code> · <code>/unbind &lt;tgId&gt;</code>\n` +
      `<code>/limit &lt;tgId&gt; &lt;0=unlim&gt;</code> · <code>/bcstats</code>` +
      ownerCmds,
      settings
    ),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: kb }
  });
}

async function sendBroadcastStudioMenu({ botToken, chatId, settings }) {
  const c = await countBroadcastAudiences();
  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:announce}} <b>${escapeHtml(settings.brand_name)} BROADCAST STUDIO</b> {{em:diamond}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `Send <b>Videos, Photos, GIFs, or Text</b> with native <b>Telegram Premium Emojis</b> directly inside this chat.\n\n` +
      `{{em:spark}} <b>Built-in Pack Tags (Optional):</b>\n` +
      `<code>{{em:crown}}</code> <code>{{em:fire}}</code> <code>{{em:rocket}}</code> <code>{{em:diamond}}</code> <code>{{em:infinity}}</code> <code>{{em:siren}}</code> <code>{{em:brain}}</code> <code>{{em:medal}}</code>\n\n` +
      `{{em:arrow}} Select your target audience below:`,
      settings
    ),
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [{ text: `👥 All Non-Banned (${c.all})`, callback_data: "bc_aud_all" }],
        [{ text: `👑 Active VIP & Trial (${c.vip})`, callback_data: "bc_aud_vip" }],
        [
          { text: `⏳ Pending (${c.pending})`, callback_data: "bc_aud_pending" },
          { text: `❄️ Frozen/Exp (${c.frozen_expired})`, callback_data: "bc_aud_frozen_expired" }
        ],
        [
          { text: "📊 Broadcast Stats", callback_data: "admin_bc_stats" },
          { text: "⬅️ Back", callback_data: "admin_home" }
        ]
      ]
    }
  });
}

async function sendBroadcastPreview({ botToken, chatId, draft, settings }) {
  const targets = await getBroadcastAudienceRows(draft.audience);
  const { method, payload } = buildBroadcastSendSpec({ draft, chatId, settings });
  await tgSafeBroadcastSend(botToken, method, payload);

  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:search}} <b>BROADCAST PREVIEW READY</b>\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `🎯 <b>Audience:</b> ${escapeHtml(audienceLabel(draft.audience))} (<b>${targets.length}</b> users)\n` +
      `📦 <b>Media Type:</b> <code>${escapeHtml(String(draft.mediaType || "text").toUpperCase())}</code>\n` +
      `📌 <b>Pin to Web App Banner:</b> ${draft.pinBanner ? "ON" : "OFF"}\n\n` +
      `Tap <b>Send Now</b> to dispatch or replace your media/message:`,
      settings
    ),
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [{ text: `🚀 Send Now to ${targets.length} Users`, callback_data: "bc_confirm_send" }],
        [{ text: `📌 Web App Banner: ${draft.pinBanner ? "ON ✅" : "OFF"}`, callback_data: "bc_toggle_pin" }],
        [
          { text: "✏️ Re-send Content", callback_data: "bc_recompose" },
          { text: "❌ Cancel", callback_data: "bc_cancel" }
        ]
      ]
    }
  });
}

async function sendBroadcastStatsCard({ botToken, chatId, settings }) {
  const { agg, recent } = await getBroadcastStatsAction();
  const rate =
    agg.total_targets > 0 ? ((agg.total_sent / agg.total_targets) * 100).toFixed(1) : "0.0";

  const lines = recent.map((b) => {
    const pct = b.total_targets > 0 ? Math.round((b.sent_count / b.total_targets) * 100) : 0;
    const dt = new Date(Number(b.created_at)).toLocaleDateString("en-IN", {
      month: "short",
      day: "numeric"
    });
    return `• <code>${escapeHtml(b.code)}</code> [${escapeHtml(b.media_type)}] → <b>${b.sent_count}/${b.total_targets}</b> (${pct}%) · 🚫${b.blocked_count} · ${dt}`;
  });

  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:chart}} <b>BROADCAST ANALYTICS &amp; STATS</b> {{em:diamond}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `{{em:announce}} <b>Total Campaigns:</b> ${agg.campaigns}\n` +
      `🎬 Video: <b>${agg.video_campaigns}</b> · 🖼 Photo: <b>${agg.photo_campaigns}</b> · 💬 Text: <b>${agg.text_campaigns}</b>\n\n` +
      `{{em:check}} <b>Delivered:</b> ${agg.total_sent} / ${agg.total_targets} (<b>${rate}%</b>)\n` +
      `{{em:ban}} <b>Blocked / Deactivated:</b> ${agg.total_blocked}\n` +
      `{{em:warn}} <b>Other Errors:</b> ${agg.total_failed}\n\n` +
      `<b>Recent Campaigns:</b>\n${lines.length ? lines.join("\n") : "<i>No broadcasts dispatched yet.</i>"}`,
      settings
    ),
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "📢 New Broadcast", callback_data: "bc_menu" },
          { text: "🔄 Refresh", callback_data: "admin_bc_stats" }
        ],
        [{ text: "⬅️ Admin Console", callback_data: "admin_home" }]
      ]
    }
  });
}

async function sendOwnerAdminsCard({ botToken, chatId, settings }) {
  const list = Array.isArray(settings.admin_tg_ids) ? settings.admin_tg_ids.map(Number) : [OWNER_TG_ID];
  const coAdmins = [...new Set(list)].filter((id) => id !== OWNER_TG_ID);

  const kb = [[{ text: "➕ Add New Co-Admin (By TG ID)", callback_data: "owner_add_admin" }]];
  for (const id of coAdmins) {
    kb.push([{ text: `❌ Remove Co-Admin ${id}`, callback_data: `owner_rm_${id}` }]);
  }
  kb.push([{ text: "⬅️ Back to Admin Console", callback_data: "admin_home" }]);

  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:crown}} <b>OWNER ADMIN ACCESS MANAGER</b> {{em:shield}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `👑 <b>Owner (Locked):</b> <code>${OWNER_TG_ID}</code>\n` +
      `🛡 <b>Co-Admins (${coAdmins.length}):</b>\n` +
      (coAdmins.length
        ? coAdmins.map((id) => `• <code>${id}</code>`).join("\n")
        : "<i>No extra co-admins added yet.</i>") +
      `\n\n<b>Commands:</b> <code>/addadmin &lt;tgId&gt;</code> · <code>/removeadmin &lt;tgId&gt;</code>`,
      settings
    ),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: kb }
  });
}

function describeUidIssue(raw) {
  const s = String(raw || "").trim();
  if (!s) return "Please enter your exact <b>6-digit</b> UID (example: <code>/uid 849201</code>).";
  if (!/^\d+$/.test(s)) {
    return "UID must contain <b>numbers only</b> — exact <b>6 digits</b> (example: <code>849201</code>).";
  }
  if (s.length < 6) {
    return `You entered <b>${s.length} digits</b> (too short). Your UID must be an <b>exact 6-digit number</b>.`;
  }
  return `You entered <b>${s.length} digits</b> (too long). Your UID must be an <b>exact 6-digit number</b>.`;
}

async function resolveTargetTgId(arg) {
  const raw = String(arg || "").trim();
  if (!raw) return null;
  if (/^\d{7,15}$/.test(raw)) return Number(raw);
  if (/^\d{6}$/.test(raw)) {
    const byUid = await pool.query("SELECT tg_id FROM users WHERE game_uid = $1 LIMIT 1", [raw]);
    if (byUid.rows.length) return Number(byUid.rows[0].tg_id);
    return null;
  }
  const uname = raw.replace(/^@/, "");
  const byUser = await pool.query("SELECT tg_id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [uname]);
  return byUser.rows.length ? Number(byUser.rows[0].tg_id) : null;
}

function parseCmd(text) {
  const parts = String(text || "").trim().split(/\s+/);
  const cmd = (parts[0] || "").split("@")[0].toLowerCase();
  return { cmd, args: parts.slice(1) };
}

async function checkMembershipIfConfigured(botToken, channelId, userId) {
  if (!channelId || !String(channelId).trim()) {
    return { checked: false, isMember: true };
  }
  try {
    const member = await tgCall(botToken, "getChatMember", {
      chat_id: String(channelId).trim(),
      user_id: Number(userId)
    });
    const okStatuses = new Set(["member", "administrator", "creator", "restricted"]);
    return { checked: true, isMember: okStatuses.has(member?.status) };
  } catch (err) {
    // Gracefully pass when bot isn't promoted as admin in the channel yet
    console.warn("getChatMember skipped:", err?.message);
    return { checked: false, isMember: true };
  }
}

async function sendStartOrVipCard({ botToken, appUrl, chatId, userRow, settings }) {
  const profile = computeUserProfile(userRow, settings);

  if (profile.isBanned) {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:ban}} <b>ACCESS DENIED</b>\nReason: ${escapeHtml(profile.banReason || "Account banned")}`,
        settings
      ),
      parse_mode: "HTML"
    });
    return;
  }

  if (profile.isFrozen) {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:freeze}} <b>ACCOUNT FROZEN</b>\nReason: ${escapeHtml(profile.freezeReason || "Deposit/Admin review required.")}\n\nCheck /status or contact support once resolved.`,
        settings
      ),
      parse_mode: "HTML"
    });
    return;
  }

  if (profile.hasAccess) {
    const kb = [];
    if (appUrl && appUrl.startsWith("https://")) {
      kb.push([{ text: `🚀 Launch ${settings.brand_name} Predictor`, web_app: { url: appUrl } }]);
    }
    kb.push([{ text: `🌐 Open ${settings.platform_name}`, url: settings.register_url }]);
    kb.push([{ text: "👤 View My Profile", callback_data: "my_profile" }]);

    const limitLabel = profile.isUnlimited
      ? "∞ UNLIMITED SIGNALS"
      : `${profile.usedToday}/${profile.dailyLimit} Used Today`;

    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:crown}} <b>${escapeHtml(settings.brand_name)} — VIP TERMINAL ACTIVE</b> {{em:diamond}}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `{{em:green}} <b>Membership:</b> ${profile.planType === "free_trial" ? "1-Month Free Trial" : "VIP Member"}\n` +
        `{{em:game}} <b>${escapeHtml(settings.platform_name)} UID:</b> <code>${escapeHtml(profile.gameUid || "LINKED")}</code>\n` +
        `{{em:clock}} <b>Validity Left:</b> ${escapeHtml(profile.validityLabel)}\n` +
        `{{em:infinity}} <b>Signals Quota:</b> <b>${limitLabel}</b>\n\n` +
        `{{em:brain}} <i>1,080-Check Matrix &amp; Anti-Zigzag Defense Shield online.</i>\n` +
        `{{em:rocket}} Tap below to launch your private ${escapeHtml(settings.platform_name)} predictor:`,
        settings
      ),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: kb }
    });
    return;
  }

  if (profile.isExpired) {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:clock}} <b>VIP ACCESS EXPIRED</b>\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `Your <b>${escapeHtml(settings.brand_name)}</b> validity window has ended.\n\n` +
        `{{em:money}} Complete a qualifying deposit (<b>Min ₹${settings.min_deposit}</b>) on <b>${escapeHtml(settings.platform_name)}</b> and drop your screenshot right here to restore <b>∞ Unlimited Signals</b>.`,
        settings
      ),
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: `🌐 Deposit on ${settings.platform_name}`, url: settings.register_url }],
          [{ text: "🔄 Refresh Status", callback_data: "check_status" }]
        ]
      }
    });
    return;
  }

  // Resume user at their current sequential step if already past channel join
  if (userRow.channel_verified) {
    if (!profile.hasValidUid) {
      const resetNote = userRow.reset_reason
        ? `\n{{em:warn}} <i>${escapeHtml(userRow.reset_reason)}</i>\n`
        : "";
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:step2}} <b>STEP 2 OF 3 — ${escapeHtml(settings.platform_name)} SETUP</b> {{em:game}}\n` +
            `━━━━━━━━━━━━━━━━━━━━━\n` +
            `{{em:check}} Channel Verified!${resetNote}\n` +
            `{{em:id}} <b>Invite Code:</b> <code>${escapeHtml(settings.invite_code)}</code>\n\n` +
            `{{em:arrow}} <b>1.</b> Tap <b>Register ${escapeHtml(settings.platform_name)}</b> below to create your account\n` +
            `{{em:arrow}} <b>2.</b> Reply directly here with your <b>exact 6-digit Game UID</b> (example: <code>849201</code>)`,
          settings
        ),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [
            [{ text: `🔥 Register ${settings.platform_name} (${settings.invite_code})`, url: settings.register_url }]
          ]
        }
      });
      return;
    }

    const kbStep3 = [];
    if (appUrl && appUrl.startsWith("https://")) {
      kbStep3.push([{ text: "📲 Open Verification Vault", web_app: { url: appUrl } }]);
    }
    kbStep3.push([
      { text: `🌐 Deposit on ${settings.platform_name}`, url: settings.register_url },
      { text: "✏️ Change UID", callback_data: "cb_change_uid" }
    ]);
    kbStep3.push([{ text: "🔄 Check Approval Status", callback_data: "check_status" }]);

    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:step3}} <b>STEP 3 OF 3 — DEPOSIT &amp; ACTIVATION</b> {{em:crown}}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `{{em:link}} <b>Bound UID:</b> <code>${escapeHtml(userRow.game_uid)}</code> (${escapeHtml(settings.platform_name)})\n` +
        `{{em:clock}} <b>Account Status:</b> <code>${escapeHtml(String(userRow.status || "pending").toUpperCase())}</code>\n\n` +
        `{{em:money}} Upload a clear deposit screenshot (<b>Min ₹${settings.min_deposit}</b>) directly in this chat.\n` +
        `{{em:infinity}} Admin verification unlocks <b>Unlimited Signals</b> (${settings.default_approval_hours || 24}h VIP / ${settings.free_trial_days}d Trial).`,
        settings
      ),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: kbStep3 }
    });
    return;
  }

  await pool.query("UPDATE users SET step = 'channel_pending', updated_at = $2 WHERE tg_id = $1", [
    Number(userRow.tg_id),
    Date.now()
  ]);

  // STEP 1 ONLY asks to join official Telegram channel first!
  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:fire}} <b>WELCOME TO ${escapeHtml(settings.brand_name)} × ${escapeHtml(settings.platform_name)}</b> {{em:diamond}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `{{em:step1}} <b>STEP 1 OF 3 — JOIN OFFICIAL CHANNEL</b> {{em:bell}}\n\n` +
      `{{em:shield}} Private access to the <b>${escapeHtml(settings.brand_name)} AI Predictor</b> (<i>1,080-Check Engine + Anti-Zigzag Defense + ∞ Unlimited Signals</i>) is reserved for community members.\n\n` +
      `{{em:arrow}} <b>1.</b> Tap <b>Join Official Channel</b> below\n` +
      `{{em:arrow}} <b>2.</b> Return here &amp; tap <b>I Joined — Unlock Step 2</b>`,
      settings
    ),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [
        [{ text: `📢 Join ${settings.platform_name} Channel`, url: settings.channel_link }],
        [{ text: "✅ I Joined — Unlock Step 2", callback_data: "check_join" }]
      ]
    }
  });
}

async function handleDepositSubmission({ botToken, settings, userRow, fileId, mediaType, caption, chatId }) {
  const profile = computeUserProfile(userRow, settings);
  if (profile.isBanned) {
    await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🚫 Account suspended." });
    return;
  }
  if (profile.isFrozen) {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:freeze}} <b>ACCOUNT FROZEN</b>\nReason: ${escapeHtml(profile.freezeReason || "Admin review in progress.")}\n\nPlease await Admin unfreeze before uploading new proofs.`,
        settings
      ),
      parse_mode: "HTML"
    });
    return;
  }
  if (profile.hasAccess) {
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(`{{em:check}} Your access is already active (${escapeHtml(profile.validityLabel)} left).`, settings),
      parse_mode: "HTML"
    });
    return;
  }

  let effectiveUid = normalizeStrictUid(userRow.game_uid || "");
  const trimmedCap = (caption || "").trim();
  if (/^\d{6}$/.test(trimmedCap)) {
    const dup = await pool.query(
      "SELECT tg_id, status, step FROM users WHERE game_uid = $1 AND tg_id <> $2 AND status NOT IN ('reset','unregistered')",
      [trimmedCap, Number(userRow.tg_id)]
    );
    if (dup.rows.length) {
      const hit = dup.rows[0];
      const msgTxt =
        hit.status === "banned" || hit.step === "banned"
          ? `{{em:ban}} <b>Restricted UID</b>\nUID <code>${escapeHtml(trimmedCap)}</code> is permanently blocked due to a prior account ban.`
          : `{{em:siren}} <b>Duplicate UID Rejected</b>\nUID <code>${escapeHtml(trimmedCap)}</code> is already linked to another active member.`;
      await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: renderRichHtml(msgTxt, settings), parse_mode: "HTML" });
      return;
    }
    effectiveUid = trimmedCap;
  }

  if (!effectiveUid) {
    const capHint = trimmedCap ? `\n\n${describeUidIssue(trimmedCap)}` : "";
    await tgSafeSend(botToken, "sendMessage", {
      chat_id: chatId,
      text: renderRichHtml(
        `{{em:warn}} <b>Bind Your Exact 6-Digit UID First!</b>\nSend your 6-digit <b>${escapeHtml(settings.platform_name)}</b> UID first (example: <code>/uid 849201</code>) or put your 6-digit UID in the screenshot caption.${capHint}`,
        settings
      ),
      parse_mode: "HTML"
    });
    return;
  }

  const now = Date.now();
  const reqCode = `REQ-${now.toString(36).toUpperCase().slice(-5)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

  await pool.query(
    `UPDATE users SET game_uid = COALESCE($2, game_uid), step = 'under_review', status = 'pending', updated_at = $3 WHERE tg_id = $1`,
    [Number(userRow.tg_id), effectiveUid, now]
  );

  const depRes = await pool.query(
    `INSERT INTO deposits (request_code, tg_id, game_uid, amount, telegram_file_id, media_type, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)
     RETURNING *`,
    [reqCode, Number(userRow.tg_id), effectiveUid || "PENDING", settings.min_deposit, fileId, mediaType, now]
  );
  const dep = depRes.rows[0];

  await tgSafeSend(botToken, "sendMessage", {
    chat_id: chatId,
    text: renderRichHtml(
      `{{em:clock}} <b>DEPOSIT IN PRIORITY QUEUE</b> {{em:medal}}\n` +
      `━━━━━━━━━━━━━━━━━━━━━\n` +
      `{{em:id}} <b>Request ID:</b> <code>${escapeHtml(reqCode)}</code>\n` +
      `{{em:game}} <b>${escapeHtml(settings.platform_name)} UID:</b> <code>${escapeHtml(effectiveUid || "PENDING — send 6-digit /uid")}</code>\n` +
      `{{em:money}} <b>Platform:</b> ${escapeHtml(settings.platform_name)} (Min ₹${settings.min_deposit})\n\n` +
      `{{em:shield}} Your proof is live with Administration. Approval activates <b>∞ Unlimited Signals</b> automatically.`,
      settings
    ),
    parse_mode: "HTML"
  });

  // Notify admins cleanly
  const adminCaption = renderRichHtml(
    `{{em:bell}} <b>NEW DEPOSIT REVIEW (${escapeHtml(reqCode)})</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `{{em:user}} <b>User:</b> ${escapeHtml(userRow.first_name)} ${userRow.username ? `(@${escapeHtml(userRow.username)})` : ""}\n` +
    `{{em:id}} <b>TG ID:</b> <code>${userRow.tg_id}</code>\n` +
    `🎮 <b>Game UID:</b> <code>${escapeHtml(effectiveUid || "NOT SET")}</code>\n` +
    `{{em:money}} <b>Min Deposit:</b> ₹${settings.min_deposit} | ${escapeHtml(settings.platform_name)}`,
    settings
  );

  const adminMarkup = {
    inline_keyboard: [
      [
        { text: `✅ Approve (${settings.default_approval_hours || 24}h VIP)`, callback_data: `appr_${userRow.tg_id}_${dep.id}` },
        { text: `🎁 Free Trial (${settings.free_trial_days}d)`, callback_data: `trial_${userRow.tg_id}_${dep.id}` }
      ],
      [
        { text: "❌ Reject Proof", callback_data: `reject_${userRow.tg_id}_${dep.id}` },
        { text: "❄️ Freeze", callback_data: `freeze_${userRow.tg_id}` }
      ],
      [
        { text: "🔄 Reset", callback_data: `reset_${userRow.tg_id}` },
        { text: "🚫 Ban", callback_data: `ban_${userRow.tg_id}` }
      ]
    ]
  };

  const admins = Array.isArray(settings.admin_tg_ids) ? settings.admin_tg_ids : [1703151951];
  for (const admId of admins) {
    try {
      const method = mediaType === "document" ? "sendDocument" : "sendPhoto";
      const mediaKey = mediaType === "document" ? "document" : "photo";
      await tgSafeSend(botToken, method, {
        chat_id: Number(admId),
        [mediaKey]: fileId,
        caption: adminCaption,
        parse_mode: "HTML",
        reply_markup: adminMarkup
      });
    } catch {
      try {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: Number(admId),
          text: adminCaption,
          parse_mode: "HTML",
          reply_markup: adminMarkup
        });
      } catch { }
    }
  }
}

export async function handleTelegramUpdate({ update, botToken, appUrl, adminUrl }) {
  const settings = await getSettings();

  if (update.message) {
    const msg = update.message;
    const chatId = msg.chat?.id;
    const from = msg.from;
    if (!from || msg.chat?.type !== "private") return;

    const userRow = await upsertUser({
      tgId: from.id,
      username: from.username || "",
      firstName: from.first_name || "Player",
      lastName: from.last_name || ""
    });
    const isAdmin = isAdminTgId(from.id, settings);
    const isOwner = isOwnerTgId(from.id);
    const text = (msg.text || msg.caption || "").trim();

    // Owner interactive Add Co-Admin capture
    if (isOwner && ownerAddAdminState.has(Number(from.id))) {
      if (text === "/cancel") {
        ownerAddAdminState.delete(Number(from.id));
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "Cancelled adding co-admin." });
        return;
      }
      if (/^\d{5,15}$/.test(text)) {
        ownerAddAdminState.delete(Number(from.id));
        await addAdminAction({ botToken, appUrl, actorId: from.id, newAdminTgId: Number(text) });
        const freshSettings = await getSettings();
        await sendOwnerAdminsCard({ botToken, chatId, settings: freshSettings });
        return;
      }
      if (text && !text.startsWith("/")) {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: "Send a numeric Telegram User ID (e.g. 123456789) or /cancel."
        });
        return;
      }
    }

    // Admin interactive Media + Premium Emoji Broadcast Studio capture (runs BEFORE deposit photo capture!)
    const bcState = isAdmin ? adminBroadcastState.get(Number(from.id)) : null;
    if (isAdmin && bcState && bcState.mode === "awaiting_content") {
      if (text === "/cancel") {
        adminBroadcastState.delete(Number(from.id));
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "❌ Broadcast cancelled." });
        return;
      }

      let mediaType = null;
      let fileId = null;
      let rawBody = "";
      let entities = null;

      if (msg.video) {
        mediaType = "video";
        fileId = msg.video.file_id;
        rawBody = msg.caption || "";
        entities = msg.caption_entities || null;
      } else if (msg.animation) {
        mediaType = "animation";
        fileId = msg.animation.file_id;
        rawBody = msg.caption || "";
        entities = msg.caption_entities || null;
      } else if (msg.photo?.length) {
        mediaType = "photo";
        fileId = msg.photo[msg.photo.length - 1].file_id;
        rawBody = msg.caption || "";
        entities = msg.caption_entities || null;
      } else if (msg.document) {
        mediaType = "document";
        fileId = msg.document.file_id;
        rawBody = msg.caption || "";
        entities = msg.caption_entities || null;
      } else if (msg.text && !msg.text.startsWith("/")) {
        mediaType = "text";
        rawBody = msg.text;
        entities = msg.entities || null;
      }

      if (mediaType) {
        const draft = {
          mode: "awaiting_confirm",
          audience: bcState.audience || "all",
          pinBanner: Boolean(bcState.pinBanner),
          mediaType,
          fileId,
          text: rawBody,
          entities
        };
        adminBroadcastState.set(Number(from.id), draft);
        await sendBroadcastPreview({ botToken, chatId, draft, settings });
        return;
      }
    }

    // Media deposit proof handling
    if (msg.photo?.length || (msg.document && (msg.document.mime_type?.startsWith("image/") || /\.(jpg|jpeg|png|webp)$/i.test(msg.document.file_name || "")))) {
      if (userRow.status === "banned" || userRow.step === "banned") {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🚫 Account suspended." });
        return;
      }
      const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document.file_id;
      const mediaType = msg.photo?.length ? "photo" : "document";
      await handleDepositSubmission({
        botToken,
        settings,
        userRow,
        fileId,
        mediaType,
        caption: msg.caption || "",
        chatId
      });
      return;
    }

    const { cmd, args } = parseCmd(text);

    // Clear stale Admin interactive states whenever a slash command is invoked cleanly
    if (text.startsWith("/") && cmd !== "/cancel") {
      ownerAddAdminState.delete(Number(from.id));
      adminBroadcastState.delete(Number(from.id));
    }

    // Admin Commands (Strictly gated by admin_tg_ids — zero backdoors!)
    if (isAdmin) {
      if (cmd === "/admin") {
        await sendAdminConsole({ botToken, chatId, userId: from.id, adminUrl, settings });
        return;
      }

      if (cmd === "/bcstats") {
        await sendBroadcastStatsCard({ botToken, chatId, settings });
        return;
      }

      if (cmd === "/addadmin" || cmd === "/removeadmin" || cmd === "/deladmin" || cmd === "/admins") {
        if (!isOwner) {
          await tgSafeSend(botToken, "sendMessage", {
            chat_id: chatId,
            text: "🔒 Owner Admin permission required to manage co-admins."
          });
          return;
        }
        if (cmd === "/admins") {
          await sendOwnerAdminsCard({ botToken, chatId, settings });
          return;
        }
        try {
          if (cmd === "/addadmin" && args[0]) {
            const tid = await resolveTargetTgId(args[0]);
            if (!tid) throw new Error("Invalid Telegram User ID");
            await addAdminAction({ botToken, appUrl, actorId: from.id, newAdminTgId: tid });
            await tgSafeSend(botToken, "sendMessage", {
              chat_id: chatId,
              text: `👑 Added Co-Admin <code>${tid}</code>.`,
              parse_mode: "HTML"
            });
            return;
          }
          if ((cmd === "/removeadmin" || cmd === "/deladmin") && args[0]) {
            const tid = await resolveTargetTgId(args[0]);
            if (!tid) throw new Error("Invalid Telegram User ID");
            await removeAdminAction({ botToken, actorId: from.id, targetAdminTgId: tid });
            await tgSafeSend(botToken, "sendMessage", {
              chat_id: chatId,
              text: `✅ Removed Co-Admin <code>${tid}</code>.`,
              parse_mode: "HTML"
            });
            return;
          }
        } catch (err) {
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `⚠️ ${err?.message || "Failed"}` });
          return;
        }
      }

      if (["/approve", "/trial", "/freeze", "/unfreeze", "/ban", "/unban", "/resetuser", "/unbind", "/limit"].includes(cmd)) {
        if (!args[0]) {
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `Usage: <code>${cmd} &lt;tgId|@username|6digitUID&gt;</code>`, parse_mode: "HTML" });
          return;
        }
        try {
          const targetTgId = await resolveTargetTgId(args[0]);
          if (!targetTgId) throw new Error(`Member '${args[0]}' not found (pass numeric TG ID)`);

          if (cmd === "/approve") {
            const argDur = (args[1] || "").trim().toLowerCase();
            const isHours = argDur.endsWith("h");
            const isDays = argDur.endsWith("d");
            const numVal = Number(argDur.replace(/[hd]$/, ""));
            const prof = await approveUserAction({
              botToken,
              appUrl,
              tgId: targetTgId,
              actorId: from.id,
              hours: isHours && numVal > 0 ? numVal : undefined,
              days: !isHours && numVal > 0 ? numVal : isDays && numVal > 0 ? numVal : undefined,
              planType: "vip"
            });
            await tgSafeSend(botToken, "sendMessage", {
              chat_id: chatId,
              text: `✅ Approved <code>${prof.tgId}</code> for ${escapeHtml(prof.validityLabel)} (VIP).`,
              parse_mode: "HTML"
            });
          } else if (cmd === "/trial") {
            const prof = await approveUserAction({
              botToken,
              appUrl,
              tgId: targetTgId,
              actorId: from.id,
              days: args[1] ? Number(args[1]) : settings.free_trial_days,
              planType: "free_trial"
            });
            await tgSafeSend(botToken, "sendMessage", {
              chat_id: chatId,
              text: `🎁 Granted ${prof.daysLeft}d Free Trial to <code>${prof.tgId}</code>.`,
              parse_mode: "HTML"
            });
          } else if (cmd === "/freeze") {
            await freezeUserAction({ botToken, tgId: targetTgId, actorId: from.id, reason: args.slice(1).join(" ") });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `❄️ Frozen ${targetTgId}` });
          } else if (cmd === "/unfreeze") {
            await unfreezeUserAction({ botToken, appUrl, tgId: targetTgId, actorId: from.id });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✅ Unfrozen ${targetTgId}` });
          } else if (cmd === "/ban") {
            await banUserAction({ botToken, tgId: targetTgId, actorId: from.id, reason: args.slice(1).join(" ") });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🚫 Banned ${targetTgId}` });
          } else if (cmd === "/unban") {
            await unbanUserAction({ botToken, appUrl, tgId: targetTgId, actorId: from.id });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✅ Unbanned ${targetTgId}` });
          } else if (cmd === "/resetuser") {
            await resetUserAction({ botToken, tgId: targetTgId, actorId: from.id, reason: args.slice(1).join(" ") });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🔄 Reset user ${targetTgId}` });
          } else if (cmd === "/unbind") {
            await unbindUidAction({ botToken, tgId: targetTgId, actorId: from.id });
            await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🔓 Unbound UID for ${targetTgId}` });
          } else if (cmd === "/limit") {
            if (!args[1]) throw new Error("Usage: /limit <tgId> <0=unlim|count>");
            const val = /^unlim/i.test(args[1]) ? 0 : Number(args[1]);
            await setUserConfigAction({ tgId: targetTgId, actorId: from.id, dailyLimit: val });
            await tgSafeSend(botToken, "sendMessage", {
              chat_id: chatId,
              text: val <= 0 ? `♾ Set Unlimited signals for ${targetTgId}` : `⚙️ Set daily limit=${val} for ${targetTgId}`
            });
          }
        } catch (err) {
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `⚠️ ${err?.message || "Command failed"}` });
        }
        return;
      }

      if (cmd === "/days" || cmd === "/setchannel" || cmd === "/setemoji") {
        if (cmd === "/days" && args[0]) {
          const s = await updateSettings({ default_approval_days: Number(args[0]) });
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `⚙️ Default approval days updated to ${s.default_approval_days}d` });
          return;
        }
        if (cmd === "/setchannel" && args[0]) {
          const s = await updateSettings({ channel_id: args[0].trim() });
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `📢 Channel ID set to ${s.channel_id}` });
          return;
        }
        if (cmd === "/setemoji" && args[0] && args[1]) {
          const s = await updateSettings({ custom_emoji_map: { [args[0].toLowerCase()]: args[1].trim() } });
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✨ Custom emoji '${args[0]}' saved.` });
          return;
        }
      }

      if (cmd === "/broadcast") {
        if (args.length) {
          const res = await runMediaBroadcastAction({
            botToken,
            actorId: from.id,
            draft: {
              audience: "all",
              mediaType: "text",
              text: args.join(" "),
              entities: msg.entities || null,
              pinBanner: true
            }
          });
          await tgSafeSend(botToken, "sendMessage", {
            chat_id: chatId,
            text: `📢 Broadcast <code>${res.code}</code> → Delivered: <b>${res.sent}/${res.total}</b> (🚫 ${res.blocked}, ⚠️ ${res.failed})`,
            parse_mode: "HTML"
          });
          return;
        }
        await sendBroadcastStudioMenu({ botToken, chatId, settings });
        return;
      }

      if (cmd === "/clearbroadcast") {
        await updateSettings({ announcement_active: false, announcement_title: "", announcement_message: "" });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🗑 Global notice cleared." });
        return;
      }
    }

    // Standard User Commands
    if (cmd === "/start") {
      await sendStartOrVipCard({ botToken, appUrl, chatId, userRow, settings });
      return;
    }

    if (cmd === "/status" || cmd === "/profile") {
      const p = computeUserProfile(userRow, settings);
      const limitTxt = p.isUnlimited ? "∞ UNLIMITED" : `${p.usedToday}/${p.dailyLimit}`;
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:user}} <b>${escapeHtml(settings.brand_name)} ACCOUNT PROFILE</b> {{em:diamond}}\n` +
          `━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
          `{{em:id}} <b>TG ID:</b> <code>${p.tgId}</code>\n` +
          `{{em:link}} <b>${escapeHtml(settings.platform_name)} UID:</b> <code>${escapeHtml(p.gameUid || "NOT BOUND")}</code>\n` +
          `{{em:chart}} <b>Status:</b> <code>${escapeHtml(p.status.toUpperCase())}</code>\n` +
          `{{em:clock}} <b>Validity:</b> ${escapeHtml(p.validityLabel)}\n` +
          `{{em:infinity}} <b>Signals Quota:</b> <b>${limitTxt}</b>\n` +
          `{{em:spark}} <b>Signals Today:</b> ${p.usedToday}`,
          settings
        ),
        parse_mode: "HTML"
      });
      return;
    }

    if (cmd === "/reset") {
      if (userRow.status === "banned" || userRow.step === "banned") {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🚫 Banned accounts cannot self-reset." });
        return;
      }
      if (userRow.status === "frozen" || userRow.step === "frozen") {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: "❄️ Frozen accounts cannot self-reset. Contact Admin for review."
        });
        return;
      }
      await resetUserAction({ botToken, tgId: from.id, actorId: from.id, isSelf: true });
      const fresh = (await pool.query("SELECT * FROM users WHERE tg_id = $1", [Number(from.id)])).rows[0];
      await sendStartOrVipCard({ botToken, appUrl, chatId, userRow: fresh, settings });
      return;
    }

    if (cmd === "/help" || cmd === "/guide") {
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:crown}} <b>${escapeHtml(settings.brand_name)} — ACCESS GUIDE</b> {{em:diamond}}\n` +
          `━━━━━━━━━━━━━━━━━━━━━\n` +
          `{{em:step1}} Join Official Telegram Channel\n` +
          `{{em:step2}} Register on <b>${escapeHtml(settings.platform_name)}</b> (Code: <code>${escapeHtml(settings.invite_code)}</code>)\n` +
          `{{em:step3}} Link <b>6-digit UID</b> &amp; send deposit proof (Min ₹${settings.min_deposit})\n\n` +
          `{{em:gear}} <b>Commands:</b> /start · /status · /profile · /uid · /reset`,
          settings
        ),
        parse_mode: "HTML",
        disable_web_page_preview: true
      });
      return;
    }

    // Strict 6-digit UID submission (/uid <6digits> OR any non-command reply while awaiting UID / lacking a valid 6-digit UID)
    const userProfileNow = computeUserProfile(userRow, settings);
    const awaitingUidFlow =
      userRow.step === "awaiting_uid" ||
      userRow.step === "uid_pending" ||
      userRow.step === "reset_denied" ||
      (userRow.channel_verified && !userProfileNow.hasValidUid);

    if (cmd === "/uid" || (awaitingUidFlow && text && !text.startsWith("/"))) {
      if (userRow.status === "banned" || userRow.step === "banned") {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🚫 Account suspended." });
        return;
      }
      if (userRow.status === "frozen" || userRow.step === "frozen") {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: "❄️ Account frozen — contact Admin before changing or binding UID."
        });
        return;
      }
      const rawUidInput = cmd === "/uid" ? args.join("") : text;
      const cleanUid = normalizeStrictUid(rawUidInput);
      if (!cleanUid) {
        if (!userRow.approved && userRow.step !== "uid_pending") {
          await pool.query("UPDATE users SET step = 'uid_pending', updated_at = $2 WHERE tg_id = $1", [
            Number(from.id),
            Date.now()
          ]);
        }
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: renderRichHtml(
            `{{em:warn}} <b>Invalid ${escapeHtml(settings.platform_name)} UID</b>\n${describeUidIssue(rawUidInput)}`,
            settings
          ),
          parse_mode: "HTML"
        });
        return;
      }

      const dup = await pool.query(
        "SELECT tg_id, status, step FROM users WHERE game_uid = $1 AND tg_id <> $2 AND status NOT IN ('reset','unregistered')",
        [cleanUid, Number(from.id)]
      );
      if (dup.rows.length) {
        const hit = dup.rows[0];
        const isBannedUid = hit.status === "banned" || hit.step === "banned";
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: renderRichHtml(
            isBannedUid
              ? `{{em:ban}} <b>Restricted UID Rejected</b>\nThis 6-digit ${escapeHtml(settings.platform_name)} UID is permanently blocked due to a prior account ban.`
              : `{{em:siren}} <b>Duplicate UID Rejected</b>\nThis 6-digit ${escapeHtml(settings.platform_name)} UID is already bound to another active member.`,
            settings
          ),
          parse_mode: "HTML"
        });
        return;
      }

      const nowMs = Date.now();
      const safeRegUrl = settings.register_url || "https://6eclub2.com/register?from=web&inviteCode=JFE2HCN";
      const isAlreadyActive = Boolean(
        userRow.approved &&
          userRow.status !== "banned" &&
          userRow.status !== "frozen" &&
          (!userRow.expires_at || Number(userRow.expires_at) > nowMs)
      );
      const nextStep = isAlreadyActive ? "approved" : "awaiting_screenshot";
      const nextStatus = isAlreadyActive
        ? userRow.status === "trial" || userRow.plan_type === "free_trial"
          ? "trial"
          : "approved"
        : "awaiting_screenshot";

      const updatedUserRes = await pool.query(
        `UPDATE users
         SET game_uid = $2,
             channel_verified = TRUE,
             reset_reason = '',
             approved = $3,
             step = $4,
             status = $5,
             updated_at = $6
         WHERE tg_id = $1
         RETURNING *`,
        [Number(from.id), cleanUid, isAlreadyActive, nextStep, nextStatus, nowMs]
      );
      const updatedUser = updatedUserRes.rows[0];
      const updatedProf = computeUserProfile(updatedUser, settings);

      if (updatedProf.hasAccess) {
        const kb = [];
        if (appUrl && appUrl.startsWith("https://")) {
          kb.push([{ text: `🚀 Launch ${settings.brand_name} Predictor`, web_app: { url: appUrl } }]);
        }
        kb.push([{ text: `🌐 Open ${settings.platform_name}`, url: safeRegUrl }]);
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: renderRichHtml(
            `{{em:check}} <b>6-DIGIT UID LOCKED:</b> <code>${escapeHtml(cleanUid)}</code> {{em:crown}}\n` +
            `━━━━━━━━━━━━━━━━━━━━━\n` +
            `{{em:green}} Your <b>${escapeHtml(settings.brand_name)} VIP Terminal</b> is now unlocked!\n` +
            `{{em:clock}} <b>Validity Left:</b> ${escapeHtml(updatedProf.validityLabel)}`,
            settings
          ),
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: kb }
        });
        return;
      }

      if (settings.auto_trial_enabled && !isAlreadyActive) {
        await approveUserAction({
          botToken,
          appUrl,
          tgId: from.id,
          actorId: from.id,
          days: settings.free_trial_days,
          planType: "free_trial",
          gameUid: cleanUid
        });
        return;
      }

      const step3Kb = [
        [
          { text: `🌐 Deposit on ${settings.platform_name}`, url: safeRegUrl },
          { text: "✏️ Change UID", callback_data: "cb_change_uid" }
        ]
      ];
      if (appUrl && appUrl.startsWith("https://")) {
        step3Kb.unshift([{ text: "📲 Open Verification Vault", web_app: { url: appUrl } }]);
      }
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:check}} <b>6-DIGIT UID LOCKED:</b> <code>${escapeHtml(cleanUid)}</code> {{em:medal}}\n` +
          `━━━━━━━━━━━━━━━━━━━━━\n` +
          `{{em:step3}} <b>STEP 3 OF 3 — DEPOSIT PROOF</b> {{em:money}}\n\n` +
          `Complete a minimum deposit of <b>₹${settings.min_deposit}</b> on <b>${escapeHtml(settings.platform_name)}</b> and drop your payment screenshot directly here.\n\n` +
          `{{em:infinity}} Admin verification activates <b>∞ Unlimited Signals</b> (${settings.default_approval_hours || 24}h VIP / ${settings.free_trial_days}d Free Trial).`,
          settings
        ),
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: step3Kb }
      });
      return;
    }

    // Zero dead ends: any unrecognized message routes smartly to the user's live funnel card (or admin console)
    if (isAdmin && text.startsWith("/")) {
      await sendAdminConsole({ botToken, chatId, userId: from.id, adminUrl, settings });
      return;
    }
    await sendStartOrVipCard({ botToken, appUrl, chatId, userRow, settings });
    return;
  }

  // Handle Inline Callback Queries
  if (update.callback_query) {
    const q = update.callback_query;
    const data = String(q.data || "");
    const fromId = Number(q.from?.id);
    const chatId = q.message?.chat?.id;
    const messageId = q.message?.message_id;

    try {
      await tgCall(botToken, "answerCallbackQuery", { callback_query_id: q.id });
    } catch { }

    const userRow = await upsertUser({
      tgId: fromId,
      username: q.from?.username || "",
      firstName: q.from?.first_name || "Player",
      lastName: q.from?.last_name || ""
    });

    if ((userRow.status === "banned" || userRow.step === "banned") && !isAdminTgId(fromId, settings)) {
      await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🚫 Account suspended." });
      return;
    }

    if (data === "check_join") {
      const chk = await checkMembershipIfConfigured(botToken, settings.channel_id, fromId);
      if (!chk.isMember) {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: renderRichHtml(
            `{{em:warn}} Please join our official channel first, then tap <b>I Have Joined — Continue</b>.`,
            settings
          ),
          parse_mode: "HTML",
          reply_markup: {
            inline_keyboard: [
              [{ text: "📢 Join Channel", url: settings.channel_link }],
              [{ text: "✅ Verify Again", callback_data: "check_join" }]
            ]
          }
        });
        return;
      }

      await pool.query(
        "UPDATE users SET channel_verified = TRUE, step = CASE WHEN approved = TRUE AND game_uid ~ '^[0-9]{6}$' THEN 'approved' ELSE 'uid_pending' END, updated_at = $2 WHERE tg_id = $1",
        [fromId, Date.now()]
      );
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:check}} <b>CHANNEL VERIFIED — STEP 2 UNLOCKED</b> {{em:party}}\n` +
            `━━━━━━━━━━━━━━━━━━━━━\n` +
            `{{em:step2}} <b>STEP 2 OF 3 — ${escapeHtml(settings.platform_name)} REGISTRATION &amp; UID</b> {{em:game}}\n\n` +
            `{{em:id}} <b>Invite Code:</b> <code>${escapeHtml(settings.invite_code)}</code>\n\n` +
            `{{em:arrow}} <b>1.</b> Tap <b>Register ${escapeHtml(settings.platform_name)}</b> below to sign up\n` +
            `{{em:arrow}} <b>2.</b> Reply directly here with your <b>exact 6-digit Game UID</b> (e.g. <code>849201</code>)`,
          settings
        ),
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [[{ text: `🔥 Register ${settings.platform_name} (${settings.invite_code})`, url: settings.register_url }]]
        }
      });
      return;
    }

    if (data === "cb_change_uid") {
      const p = computeUserProfile(userRow, settings);
      if (p.isBanned || p.isFrozen) {
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: p.isBanned ? "🚫 Account suspended." : "❄️ Account frozen — contact Admin."
        });
        return;
      }
      if (p.hasAccess) {
        await sendStartOrVipCard({ botToken, appUrl, chatId, userRow, settings });
        return;
      }
      await resetUserAction({ botToken, tgId: fromId, actorId: fromId, reason: "User changing UID", isSelf: true });
      const fresh = (await pool.query("SELECT * FROM users WHERE tg_id = $1", [fromId])).rows[0];
      await sendStartOrVipCard({ botToken, appUrl, chatId, userRow: fresh, settings });
      return;
    }

    if (data === "check_status" || data === "my_profile") {
      const p = computeUserProfile(userRow, settings);
      const limitTxt = p.isUnlimited ? "∞ UNLIMITED" : `${p.usedToday}/${p.dailyLimit}`;
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:user}} <b>STATUS:</b> <code>${escapeHtml(p.status.toUpperCase())}</code> {{em:diamond}}\n` +
          `{{em:link}} <b>UID:</b> <code>${escapeHtml(p.gameUid || "NONE")}</code>\n` +
          `{{em:clock}} <b>Validity:</b> ${escapeHtml(p.validityLabel)} | {{em:infinity}} <b>Signals:</b> <b>${limitTxt}</b>`,
          settings
        ),
        parse_mode: "HTML"
      });
      return;
    }

    // Admin-only callbacks
    if (!isAdminTgId(fromId, settings)) return;

    if (data === "admin_home" || data === "admin_stats") {
      await sendAdminConsole({ botToken, chatId, userId: fromId, adminUrl, settings });
      return;
    }

    if (data === "admin_bc_stats") {
      await sendBroadcastStatsCard({ botToken, chatId, settings });
      return;
    }

    if (data === "bc_menu" || data === "admin_broadcast") {
      await sendBroadcastStudioMenu({ botToken, chatId, settings });
      return;
    }

    if (data.startsWith("bc_aud_")) {
      const audience = data.slice(7);
      adminBroadcastState.set(fromId, { mode: "awaiting_content", audience, pinBanner: false });
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: renderRichHtml(
          `{{em:announce}} <b>TARGET: ${escapeHtml(audienceLabel(audience).toUpperCase())}</b>\n` +
          `━━━━━━━━━━━━━━━━━━━━━\n` +
          `Send your <b>Video</b>, <b>Photo</b>, <b>GIF</b>, or <b>Text</b> message now!\n\n` +
          `{{em:spark}} Native <b>Telegram Premium Emojis</b> &amp; <code>{{em:crown}}</code> style tags are preserved automatically.\n` +
          `Send /cancel to abort.`,
          settings
        ),
        parse_mode: "HTML"
      });
      return;
    }

    if (data === "bc_toggle_pin") {
      const draft = adminBroadcastState.get(fromId);
      if (!draft) return;
      draft.pinBanner = !draft.pinBanner;
      adminBroadcastState.set(fromId, draft);
      await sendBroadcastPreview({ botToken, chatId, draft, settings });
      return;
    }

    if (data === "bc_recompose") {
      const prev = adminBroadcastState.get(fromId);
      adminBroadcastState.set(fromId, {
        mode: "awaiting_content",
        audience: prev?.audience || "all",
        pinBanner: Boolean(prev?.pinBanner)
      });
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: "✏️ Send the new Video, Photo, GIF, or Text message now (or /cancel)."
      });
      return;
    }

    if (data === "bc_cancel") {
      adminBroadcastState.delete(fromId);
      await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "❌ Broadcast draft discarded." });
      return;
    }

    if (data === "bc_confirm_send") {
      const draft = adminBroadcastState.get(fromId);
      if (!draft || draft.mode !== "awaiting_confirm") {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "⚠️ Draft expired. Open /admin → Broadcast Studio." });
        return;
      }
      adminBroadcastState.delete(fromId);

      if (messageId) {
        await tgCall(botToken, "editMessageReplyMarkup", {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: [] }
        }).catch(() => { });
      }

      const progMsg = await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: "⏳ Dispatching broadcast... please wait."
      }).catch(() => null);

      const res = await runMediaBroadcastAction({
        botToken,
        actorId: fromId,
        draft,
        onProgress: async (done, tot, sentCnt, blkCnt) => {
          if (progMsg?.message_id) {
            await tgCall(botToken, "editMessageText", {
              chat_id: chatId,
              message_id: progMsg.message_id,
              text: `⏳ Broadcasting... ${done}/${tot} processed (✅ ${sentCnt} · 🚫 ${blkCnt})`
            }).catch(() => { });
          }
        }
      });

      const pct = res.total > 0 ? ((res.sent / res.total) * 100).toFixed(1) : "0.0";
      const reportHtml = renderRichHtml(
        `{{em:check}} <b>BROADCAST COMPLETE</b> {{em:party}}\n` +
        `━━━━━━━━━━━━━━━━━━━━━\n` +
        `{{em:id}} <b>Campaign:</b> <code>${escapeHtml(res.code)}</code>\n` +
        `🎯 <b>Audience:</b> ${escapeHtml(audienceLabel(res.audience))}\n` +
        `📦 <b>Media:</b> <code>${escapeHtml(String(res.mediaType).toUpperCase())}</code>\n` +
        `{{em:green}} <b>Delivered:</b> ${res.sent} / ${res.total} (<b>${pct}%</b>)\n` +
        `{{em:ban}} <b>Blocked / Deactivated:</b> ${res.blocked}\n` +
        `{{em:warn}} <b>Other Failures:</b> ${res.failed}\n` +
        `⏱ <b>Duration:</b> ${(res.durationMs / 1000).toFixed(1)}s`,
        settings
      );
      if (progMsg?.message_id) {
        await tgCall(botToken, "editMessageText", {
          chat_id: chatId,
          message_id: progMsg.message_id,
          text: reportHtml,
          parse_mode: "HTML",
          reply_markup: { inline_keyboard: [[{ text: "📊 View Full Stats", callback_data: "admin_bc_stats" }]] }
        }).catch(async () => {
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: reportHtml, parse_mode: "HTML" });
        });
      } else {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: reportHtml, parse_mode: "HTML" });
      }
      return;
    }

    if (data === "owner_admins" || data === "owner_add_admin" || data.startsWith("owner_rm_")) {
      if (!isOwnerTgId(fromId)) {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🔒 Owner Admin access required." });
        return;
      }
      if (data === "owner_admins") {
        await sendOwnerAdminsCard({ botToken, chatId, settings });
        return;
      }
      if (data === "owner_add_admin") {
        ownerAddAdminState.add(fromId);
        await tgSafeSend(botToken, "sendMessage", {
          chat_id: chatId,
          text: "👑 Send the numeric Telegram User ID of the new Co-Admin (or /cancel):"
        });
        return;
      }
      try {
        const targetRm = Number(data.slice(9));
        await removeAdminAction({ botToken, actorId: fromId, targetAdminTgId: targetRm });
        const freshSettings = await getSettings();
        await sendOwnerAdminsCard({ botToken, chatId, settings: freshSettings });
      } catch (err) {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `⚠️ ${err?.message || "Cannot remove admin"}` });
      }
      return;
    }

    if (data === "admin_clear_broadcast") {
      await updateSettings({ announcement_active: false, announcement_title: "", announcement_message: "" });
      await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "🗑 Global notice cleared." });
      return;
    }

    if (data === "admin_pending") {
      const pend = await pool.query(
        `SELECT d.*, u.username, u.first_name
         FROM deposits d JOIN users u ON u.tg_id = d.tg_id
         WHERE d.status = 'pending'
           AND NOT (u.approved = TRUE AND (u.expires_at IS NULL OR u.expires_at > $1) AND u.status NOT IN ('banned','frozen'))
         ORDER BY d.created_at DESC LIMIT 6`,
        [Date.now()]
      );
      if (!pend.rows.length) {
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: "✅ No pending deposits in queue." });
        return;
      }
      for (const dep of pend.rows) {
        const cap = `📥 <b>${escapeHtml(dep.request_code)}</b> · UID <code>${escapeHtml(dep.game_uid || "N/A")}</code>\nUser: ${escapeHtml(dep.first_name)} (<code>${dep.tg_id}</code>)`;
        const kb = {
          inline_keyboard: [
            [
              { text: `✅ Approve (${settings.default_approval_hours || 24}h)`, callback_data: `appr_${dep.tg_id}_${dep.id}` },
              { text: `🎁 1M Free Trial`, callback_data: `trial_${dep.tg_id}_${dep.id}` }
            ],
            [
              { text: "❌ Reject", callback_data: `reject_${dep.tg_id}_${dep.id}` },
              { text: "❄️ Freeze", callback_data: `freeze_${dep.tg_id}` }
            ]
          ]
        };
        if (dep.telegram_file_id) {
          const m = dep.media_type === "document" ? "sendDocument" : "sendPhoto";
          const k = dep.media_type === "document" ? "document" : "photo";
          await tgSafeSend(botToken, m, { chat_id: chatId, [k]: dep.telegram_file_id, caption: cap, parse_mode: "HTML", reply_markup: kb }).catch(() => { });
        } else {
          await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: cap, parse_mode: "HTML", reply_markup: kb });
        }
      }
      return;
    }

    if (data === "admin_stats") {
      const st = (await pool.query(`
        SELECT COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE approved = TRUE AND (expires_at IS NULL OR expires_at > $1) AND status NOT IN ('banned','frozen'))::int AS active,
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending
        FROM users
      `, [Date.now()])).rows[0];
      await tgSafeSend(botToken, "sendMessage", {
        chat_id: chatId,
        text: `📊 Total: <b>${st.total}</b> · Active: <b>${st.active}</b> · Pending: <b>${st.pending}</b>`,
        parse_mode: "HTML"
      });
      return;
    }

    const parts = data.split("_");
    const act = parts[0];
    const targetId = Number(parts[1]);
    const extraId = parts[2] ? Number(parts[2]) : null;
    if (!Number.isFinite(targetId)) return;

    try {
      if (act === "appr") {
        const p = await approveUserAction({ botToken, appUrl, tgId: targetId, actorId: fromId, planType: "vip" });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✅ Approved ${targetId} (${p.validityLabel} VIP).` });
      } else if (act === "trial") {
        const p = await approveUserAction({ botToken, appUrl, tgId: targetId, actorId: fromId, planType: "free_trial" });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🎁 Granted ${p.daysLeft}d Free Trial to ${targetId}.` });
      } else if (act === "reject") {
        await rejectDepositAction({ botToken, tgId: targetId, depositId: extraId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `❌ Rejected proof for ${targetId}.` });
      } else if (act === "freeze") {
        await freezeUserAction({ botToken, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `❄️ Frozen ${targetId}.` });
      } else if (act === "unfreeze") {
        await unfreezeUserAction({ botToken, appUrl, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✅ Unfrozen ${targetId}.` });
      } else if (act === "reset") {
        await resetUserAction({ botToken, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🔄 Reset ${targetId}.` });
      } else if (act === "unbind") {
        await unbindUidAction({ botToken, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🔓 Unbound UID for ${targetId}.` });
      } else if (act === "ban") {
        await banUserAction({ botToken, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `🚫 Banned ${targetId}.` });
      } else if (act === "unban") {
        await unbanUserAction({ botToken, appUrl, tgId: targetId, actorId: fromId });
        await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `✅ Unbanned ${targetId}.` });
      }
    } catch (cbErr) {
      await tgSafeSend(botToken, "sendMessage", { chat_id: chatId, text: `⚠️ Action failed: ${cbErr?.message || "error"}` }).catch(() => { });
      return;
    }

    if (messageId) {
      await tgCall(botToken, "editMessageReplyMarkup", {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] }
      }).catch(() => { });
    }
  }
}
