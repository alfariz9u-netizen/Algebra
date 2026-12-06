"use strict";

/**
 * Fire-and-forget Telegram notice to the owner (TELEGRAM_BOT_TOKEN + TELEGRAM_ALLOWED_CHAT_IDS).
 * Never throws, never blocks the caller; silently a no-op when not configured.
 */
async function notifyOwner(text, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chats = String(env.TELEGRAM_ALLOWED_CHAT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!token || chats.length === 0 || typeof fetchImpl !== "function") return { sent: 0 };
  let sent = 0;
  for (const chat_id of chats) {
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id, text: String(text).slice(0, 3500) }),
      });
      if (res && res.ok !== false) sent += 1;
    } catch (err) {
      console.warn(`[notifier] telegram notice failed: ${err.message}`);
    }
  }
  return { sent };
}

module.exports = { notifyOwner };
