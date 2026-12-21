import https from "node:https";
import { escapeHtml } from "../security.js";

/**
 * Curated animated Telegram custom_emoji_ids selected from the user's
 * official packs (`marketment` & `Udif7rr7_by_fStikBot`) with Unicode fallback.
 */
export const DEFAULT_CUSTOM_EMOJI_MAP = {
  rocket: "5800956853462504394",
  crown: "6025908089167810753",
  diamond: "5803233241963959320",
  check: "5911504849190527538",
  cross: "5929358014627713883",
  warn: "6008233706039284019",
  siren: "5967317893367468926",
  fire: "5931344368282636710",
  flame: "5042225965518816316",
  money: "5931293928186713205",
  bag: "5967360061356380748",
  clock: "6010111371251815589",
  lock: "5800781378278658230",
  unlock: "5890882606668452641",
  spark: "5801170880272797821",
  ban: "5039671744172917707",
  freeze: "5039672577396573147",
  user: "5039531487720899631",
  id: "5803151379887297481",
  bell: "5800798128651112782",
  announce: "6008220984346152956",
  gift: "5929216723088576715",
  gear: "5801018335919347111",
  shield: "5042328396193864923",
  link: "5042101437237036298",
  brain: "5927026418616636353",
  infinity: "5967617883948192905",
  globe: "5967688634944459185",
  chart: "5042290883949495533",
  game: "6008006717017690954",
  medal: "5803357151770449172",
  green: "6025882727385928184",
  red: "5970055887774028039",
  hundred: "5803420575552508108",
  party: "5039529134078821602",
  refresh: "5926964914684957537",
  search: "5803403369913520877",
  orb: "5042302287087666158",
  arrow: "5042341817966658405",
  top: "5042102141611672423",
  step1: "5800923472976679740",
  step2: "5802912291942830882",
  step3: "5801094885121463194"
};

const UNICODE_DEFAULTS = {
  rocket: "🚀",
  crown: "👑",
  diamond: "💎",
  check: "✅",
  cross: "❌",
  warn: "⚠️",
  siren: "🚨",
  fire: "🔥",
  flame: "🔥",
  money: "💵",
  bag: "💰",
  clock: "⏳",
  lock: "🔒",
  unlock: "🔓",
  spark: "⚡",
  ban: "🚫",
  freeze: "❄️",
  user: "👤",
  id: "🔖",
  bell: "🔔",
  announce: "📣",
  gift: "🎁",
  gear: "⚙️",
  shield: "🛡",
  link: "🔗",
  brain: "🧠",
  infinity: "♾",
  globe: "🌐",
  chart: "📊",
  game: "🎮",
  medal: "🏅",
  green: "🟢",
  red: "🔴",
  hundred: "💯",
  party: "🎉",
  refresh: "🔄",
  search: "🔍",
  orb: "🔮",
  arrow: "➡️",
  top: "🔝",
  step1: "1️⃣",
  step2: "2️⃣",
  step3: "3️⃣"
};

/**
 * Resolves {{em:key}} placeholders into Telegram <tg-emoji emoji-id="...">fallback</tg-emoji> tags
 * using curated marketment & Udif7rr7_by_fStikBot custom emojis when enabled.
 */
export function renderRichHtml(template, settings) {
  const enabled = settings?.premium_emojis_enabled !== false;
  const map = {
    ...DEFAULT_CUSTOM_EMOJI_MAP,
    ...(settings?.custom_emoji_map || {})
  };
  return String(template).replace(/\{\{em:([a-z0-9_]+)\}\}/gi, (_, key) => {
    const k = key.toLowerCase();
    const uni = UNICODE_DEFAULTS[k] || "⚡";
    const cid = map[k];
    if (enabled && cid && /^\d{15,24}$/.test(String(cid))) {
      return `<tg-emoji emoji-id="${escapeHtml(String(cid))}">${uni}</tg-emoji>`;
    }
    return uni;
  });
}

export function stripTgEmojiTags(html) {
  return String(html).replace(/<tg-emoji\s+emoji-id="[^"]*">([^<]*)<\/tg-emoji>/gi, "$1");
}

const tgAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15000,
  maxSockets: 24,
  family: 4
});

function httpsRequestIpv4(url, { method = "GET", headers = {}, body = null, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method, headers, agent: tgAgent, family: 4, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 500,
            headers: res.headers,
            buffer: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

export async function fetchBinaryIpv4(url) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await httpsRequestIpv4(url, { method: "GET", timeoutMs: 10000 });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        return await httpsRequestIpv4(res.headers.location, { method: "GET", timeoutMs: 10000 });
      }
      return res;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

export async function tgCall(botToken, method, payload = {}) {
  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  const rawBody = JSON.stringify(payload);
  let res;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await httpsRequestIpv4(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(rawBody)
        },
        body: rawBody,
        timeoutMs: 10000
      });
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!res) throw lastErr;
  const data = JSON.parse(res.buffer.toString("utf8") || "{}");
  if (!data.ok) {
    const err = new Error(data.description || `Telegram API error (${method})`);
    err.code = data.error_code;
    throw err;
  }
  return data.result;
}

/**
 * Sends a rich HTML Telegram message with automatic custom-emoji -> Unicode fallback
 * if a premium custom emoji ID is expired, unauthorized, or rejected by Telegram.
 */
export async function tgSafeSend(botToken, method, payload) {
  try {
    return await tgCall(botToken, method, payload);
  } catch (err) {
    const msg = String(err?.message || "");
    if (
      (msg.includes("CUSTOM_EMOJI") || msg.includes("emoji") || err?.code === 400) &&
      (payload.text?.includes("<tg-emoji") || payload.caption?.includes("<tg-emoji"))
    ) {
      const cleanPayload = { ...payload };
      if (cleanPayload.text) cleanPayload.text = stripTgEmojiTags(cleanPayload.text);
      if (cleanPayload.caption) cleanPayload.caption = stripTgEmojiTags(cleanPayload.caption);
      return await tgCall(botToken, method, cleanPayload);
    }
    throw err;
  }
}

export async function tgSafeBroadcastSend(botToken, method, payload) {
  try {
    return await tgCall(botToken, method, payload);
  } catch (err) {
    if (err?.code === 429) {
      const retrySec = Number(String(err.message || "").match(/retry after (\d+)/i)?.[1] || 2);
      await new Promise((r) => setTimeout(r, Math.min(10, retrySec) * 1000));
      return await tgSafeSend(botToken, method, payload);
    }
    const msg = String(err?.message || "");
    if (msg.includes("CUSTOM_EMOJI") || msg.includes("custom_emoji") || err?.code === 400) {
      const fallback = { ...payload };
      if (fallback.text) fallback.text = stripTgEmojiTags(fallback.text);
      if (fallback.caption) fallback.caption = stripTgEmojiTags(fallback.caption);
      if (Array.isArray(fallback.entities)) {
        fallback.entities = fallback.entities.filter((e) => e.type !== "custom_emoji");
        if (!fallback.entities.length) delete fallback.entities;
      }
      if (Array.isArray(fallback.caption_entities)) {
        fallback.caption_entities = fallback.caption_entities.filter((e) => e.type !== "custom_emoji");
        if (!fallback.caption_entities.length) delete fallback.caption_entities;
      }
      if (fallback.parse_mode && !fallback.text?.includes("<") && !fallback.caption?.includes("<")) {
        delete fallback.parse_mode;
      }
      return await tgCall(botToken, method, fallback);
    }
    throw err;
  }
}
