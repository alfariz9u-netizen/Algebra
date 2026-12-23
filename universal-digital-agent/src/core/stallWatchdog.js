"use strict";

/**
 * Stall watchdog: tells the owner (Telegram, private) when no task has completed for a while, with the most
 * common recent failure reason, so a dead LLM key does not go unnoticed for 15 hours. No model calls, no network
 * except the Telegram notice. Reads the in-memory economics events only.
 */
const REASON_MAX = 160;
const scrub = (s) => String(s || "").replace(/\b(?:gsk_|sk-|ot_|xai-)[A-Za-z0-9_-]{8,}/g, "[key]").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);

function topRecentFailure(events, sinceTs) {
  const counts = new Map();
  for (const e of events) {
    if (e.type !== "task_failed" || (e.timestamp || 0) < sinceTs) continue;
    const r = scrub(e.reason || (e.metadata && e.metadata.reason) || "");
    if (r) counts.set(r, (counts.get(r) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0] || null;
}

function startStallWatchdog({ agent, notify, env = process.env, intervalMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  if (String(env.STALL_ALERT || "on").toLowerCase() === "off" || !agent || !agent.economics || typeof notify !== "function") return () => {};
  const thresholdMs = Math.max(0.25, Number(env.STALL_ALERT_HOURS) || 2) * 3600 * 1000;
  const repeatMs = 6 * 3600 * 1000;
  const bootAt = now();
  let alertedAt = 0;
  let alerting = false;

  const check = async () => {
    const events = agent.economics.events || [];
    let lastOk = bootAt;
    for (const e of events) if (e.type === "task_completed" && (e.timestamp || 0) > lastOk) lastOk = e.timestamp;
    const idle = now() - lastOk;
    if (idle >= thresholdMs) {
      if (alerting && now() - alertedAt < repeatMs) return { status: "already_alerted" };
      const top = topRecentFailure(events, lastOk);
      const hours = (idle / 3600000).toFixed(1);
      await notify(`⚠️ الوكيل لم يُكمل أي مهمة منذ ${hours} ساعة.${top ? `\nأكثر سبب فشل حديث (${top[1]} مرة): ${top[0]}` : "\nلا أسباب فشل مسجلة (قد يكون خاملاً أو بلا فرص)."}`);
      alerting = true; alertedAt = now();
      return { status: "alerted", idleMs: idle };
    }
    if (alerting) {
      alerting = false;
      await notify("✅ عاد الوكيل لإكمال المهام.");
      return { status: "recovered" };
    }
    return { status: "ok" };
  };

  const timer = setInterval(() => { check().catch((e) => console.warn(`[stall-watchdog] ${e.message}`)); }, intervalMs);
  if (timer.unref) timer.unref();
  const stop = () => clearInterval(timer);
  stop.check = check;
  return stop;
}

module.exports = { startStallWatchdog, topRecentFailure };
