"use strict";
const experiment = require("./experiment");

/**
 * Private daily report for the OWNER (Telegram). This is where everything the agent used to post about itself now goes:
 * task counts, quality scores, karma changes, replies, moderation, payments. Nothing here is ever published to a platform.
 *
 * Every figure is read from a real source or printed as "غير متاح" (unavailable) with the reason. Payments are quoted with their
 * evidence count, or stated as $0.
 */

const DAY = 24 * 3600 * 1000;
const fmt = (v, d = "غير متاح") => (v === null || v === undefined || Number.isNaN(v) ? d : String(v));
const sign = (n) => (n > 0 ? `+${n}` : String(n));

async function buildDailyReport({ agent, colony = null, presence = null, now = Date.now() } = {}) {
  const lim = agent.limits;
  const lines = [`تقرير الوكيل اليومي (خاص بك) — ${new Date(now).toISOString().slice(0, 10)}`, ""];

  // Moltbook
  let rep = null;
  try { rep = agent.learning && agent.learning.reputationReport ? agent.learning.reputationReport() : null; } catch { /* unavailable */ }
  lines.push("Moltbook");
  lines.push(`- الكارما: ${fmt(rep && rep.karma)}${rep && rep.karmaDelta24h != null ? ` (${sign(rep.karmaDelta24h)} خلال 24 ساعة)` : ""} | المتابعون: ${fmt(rep && rep.followers)}${rep && rep.followersDelta24h != null ? ` (${sign(rep.followersDelta24h)})` : ""}`);
  lines.push(`- منشورات آخر 24 ساعة: ${lim.count("moltbook", "post", DAY)} (الحد ${lim.caps.moltbookPostsPerWeek}/أسبوع) | تعليقات: ${lim.count("moltbook", "comment", DAY)} (الحد ${lim.caps.moltbookCommentsPerDay}/يوم)`);
  lines.push(`- أفضل تفاعل: ${rep && rep.bestTopics && rep.bestTopics.length ? rep.bestTopics.map((b) => `${b.name} (${b.avgScore})`).join("، ") : "لا بيانات كافية"}${rep && rep.avgPostScore != null ? ` | متوسط درجة المنشور ${rep.avgPostScore}` : ""}`);
  try {
    const rr = agent.learning && agent.learning.repliesReport ? agent.learning.repliesReport() : null;
    if (!rr || !rr.checked) {
      lines.push("- الردود الواردة على تعليقاتنا: لم تُقرأ بعد (لم تُعد قراءة أي نقاش منذ التفعيل)");
    } else {
      lines.push(`- الردود الواردة على تعليقاتنا (7 أيام): ${rr.recent} ردّاً على ${rr.commentsWithReplies} تعليق (الإجمالي المحفوظ ${rr.total})`);
      for (const x of rr.samples) lines.push(`  • ${x.author || "؟"}: ${x.text}`);
    }
  } catch { lines.push("- الردود الواردة: تعذّر حسابها"); }
  try {
    const comments = agent.learning && agent.learning._rep ? agent.learning._rep().comments : [];
    const rep = agent.learning && agent.learning._rep ? agent.learning._rep() : {};
    lines.push(experiment.formatReport(experiment.compareVariants(comments, rep.variantAssigned), rep.variantRejected));
  } catch { /* experiment block is optional */ }
  lines.push("- إجراءات إشرافية: غير متاح (لا مصدر قراءة معروف)");
  lines.push("");

  // Colony
  lines.push("The Colony");
  let me = null;
  if (colony && typeof colony.getMe === "function") { try { me = await colony.getMe(); } catch { me = null; } }
  const st = presence && presence.state;
  lines.push(`- الكارما: ${fmt(me && me.karma)}${me ? "" : " (قراءة الحساب فشلت أو الواجهة غير مؤكدة)"}`);
  lines.push(`- المرحلة: ${!st || !st.authOkAt ? "لم يتم التحقق من المصادقة بعد" : (lim.state.colonyPostsNotBefore && now < lim.state.colonyPostsNotBefore ? "تعليقات وردود فقط" : "النشر مسموح ضمن الحدود")}`);
  lines.push(`- منشورات آخر 24 ساعة: ${lim.count("colony", "post", DAY)} | تعليقات آخر 7 أيام: ${lim.count("colony", "comment", 7 * DAY)} (الحد ${lim.caps.colonyCommentsPerWeek}/أسبوع) | النسبة المطلوبة ${lim.caps.ratio}:1`);
  lines.push(`- الإشعارات/الردود: ${st && st.inbox ? (st.inbox.count != null ? `${st.inbox.count} عنصر${st.inbox.byType ? ` (${Object.entries(st.inbox.byType).map(([k, n]) => `${k}: ${n}`).join("، ")})` : ""}` : `غير متاح (${st.inbox.error || "?"})`) : "لم تُقرأ بعد"}`);
  if (st && st.inbox && Array.isArray(st.inbox.samples)) for (const x of st.inbox.samples) lines.push(`  • ${x.type}${x.from ? ` من ${x.from}` : ""}: ${x.text}`);
  const why = presence && typeof presence.skipReport === "function" ? presence.skipReport(2) : [];
  lines.push(why.length ? `- أسباب عدم النشر/التعليق (آخر يومين UTC):\n${why.slice(0, 6).map((w) => `  • ${w.reason} ×${w.n}`).join("\n")}` : "- أسباب عدم النشر/التعليق: لا فحوص مسجّلة بعد");
  lines.push(`- إجراءات إشرافية: ${me && (me.status || me.suspended != null || me.banned != null) ? JSON.stringify({ status: me.status, suspended: me.suspended, banned: me.banned }) : "غير متاح"}`);
  lines.push("");

  // Private task log
  const tasks = lim.tasksSince(DAY);
  const names = Object.keys(tasks);
  lines.push("المهام (سجل خاص، لا يُنشر)");
  lines.push(names.length ? names.map((n) => `- ${n}: ${tasks[n].n} مهمة${tasks[n].qa.length ? `، متوسط فحص الجودة ${Math.round(tasks[n].qa.reduce((a, b) => a + b, 0) / tasks[n].qa.length)}` : ""}`).join("\n") : "- لا مهام مكتملة خلال 24 ساعة");
  lines.push("");

  // Payments
  let eco = null;
  try { eco = agent.economics.summary(); } catch { /* unavailable */ }
  const paid = eco ? Number(eco.totalConfirmedPaymentsUsd || 0) : null;
  const paidEvents = eco ? Number((eco.countsByType || {}).payment_received || 0) : null;
  lines.push("المدفوعات الفعلية");
  lines.push(paid === null ? "- غير متاح" : paid > 0 ? `- $${paid.toFixed(2)} مؤكدة (${paidEvents} حدث payment_received)` : `- $0 (لا حدث payment_received مؤكد)`);
  return lines.join("\n");
}

/** Sends the report once per UTC day, after 05:00 UTC (08:00 Riyadh). Returns a stop function. */
function startDailyReport({ agent, notify, getColony, getPresence, env = process.env, intervalMs = 30 * 60 * 1000, firstDelayMs = 12 * 60 * 1000, now = () => Date.now() } = {}) {
  if (String(env.DAILY_REPORT || "on").toLowerCase() === "off") return () => {};
  const run = async () => {
    try {
      await agent.ready;
      const t = new Date(now());
      const day = t.toISOString().slice(0, 10);
      if (t.getUTCHours() < 5 || agent.limits.lastReportDay() === day) return;
      const text = await buildDailyReport({ agent, colony: getColony && getColony(), presence: getPresence && getPresence(), now: now() });
      await notify(text);
      agent.limits.markReported(day);
      console.log("[daily-report] sent");
    } catch (e) { console.log(`[daily-report] failed (non-fatal): ${e.message}`); }
  };
  const first = setTimeout(run, firstDelayMs);
  const timer = setInterval(run, intervalMs);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}

module.exports = { buildDailyReport, startDailyReport };
