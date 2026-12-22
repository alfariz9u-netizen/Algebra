"use strict";

/**
 * Comment-instruction A/B experiment (Moltbook). Pure functions, no I/O.
 *
 * Why this exists: 300 measured comments gave a 14.7% positive-reception rate, and per-community / per-hour differences
 * were within chance, so no instruction change could be shown to help. Each comment is now drawn from one of two
 * instruction variants ("old" = the wording used before 2026-12-19, "new" = the current wording), the variant is stored with
 * the comment, and this module compares the arms with an honest interval instead of eyeballing two percentages.
 *
 * Assignment is deterministic from the post id (same post => same arm), so it needs no stored counter and is balanced
 * in expectation. MOLTBOOK_COMMENT_VARIANT=old|new forces one arm (ends the experiment).
 */
const crypto = require("node:crypto");

const VARIANTS = ["old", "new"];
const MIN_SCORED_PER_ARM = 30; // below this we say "not enough data" and give no verdict

function assignVariant(postId, forced = process.env.MOLTBOOK_COMMENT_VARIANT) {
  if (forced === "old" || forced === "new") return forced;
  const h = crypto.createHash("sha1").update(String(postId)).digest();
  return h[0] % 2 === 0 ? "old" : "new";
}

/** Wilson score interval for a proportion (z = 1.96). */
function wilson(k, n, z = 1.96) {
  if (!n) return { lo: 0, hi: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const w = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { lo: Math.max(0, (c - w) / d), hi: Math.min(1, (c + w) / d) };
}

/** Newcombe's hybrid-score interval for the difference p1 - p2 (better than the normal approximation at small n). */
function diffInterval(k1, n1, k2, n2) {
  const p1 = k1 / n1, p2 = k2 / n2;
  const a = wilson(k1, n1), b = wilson(k2, n2);
  const d = p1 - p2;
  return {
    diff: d,
    lo: d - Math.sqrt((p1 - a.lo) ** 2 + (b.hi - p2) ** 2),
    hi: d + Math.sqrt((a.hi - p1) ** 2 + (p2 - b.lo) ** 2),
  };
}

/**
 * comments: the learning engine's reputation.comments entries ({variant?, score: number|null, ...}).
 * "Positive" = a score above zero (somebody upvoted or replied). Unscored comments are counted separately and never guessed.
 */
function compareVariants(comments = [], assigned = {}) {
  const arms = {};
  for (const v of VARIANTS) arms[v] = { assigned: Number(assigned && assigned[v]) || 0, posted: 0, scored: 0, positive: 0, scoreSum: 0 };
  let legacy = 0;
  for (const c of comments) {
    if (!c || !VARIANTS.includes(c.variant)) { legacy += 1; continue; }
    const a = arms[c.variant];
    a.posted += 1;
    if (typeof c.score === "number" && Number.isFinite(c.score)) {
      a.scored += 1;
      a.scoreSum += c.score;
      if (c.score > 0) a.positive += 1;
    }
  }
  for (const v of VARIANTS) {
    const a = arms[v];
    a.rate = a.scored ? a.positive / a.scored : null;
    a.mean = a.scored ? a.scoreSum / a.scored : null;
    a.ci = a.scored ? wilson(a.positive, a.scored) : null;
  }
  const enough = VARIANTS.every((v) => arms[v].scored >= MIN_SCORED_PER_ARM);
  let verdict = "insufficient";
  let difference = null;
  if (enough) {
    difference = diffInterval(arms.new.positive, arms.new.scored, arms.old.positive, arms.old.scored);
    verdict = difference.lo > 0 ? "new_better" : difference.hi < 0 ? "old_better" : "no_detectable_difference";
  }
  return { arms, legacy, enough, minPerArm: MIN_SCORED_PER_ARM, verdict, difference };
}

const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);

/** Arabic report block for the private daily report. Says plainly when there is no verdict yet. */
function formatReport(cmp, rejected = {}) {
  const { arms, legacy, enough, minPerArm, verdict, difference } = cmp;
  const line = (name, a) => `- ${name}: أُسند ${a.assigned}، ${a.posted} منشور، ${a.scored} مُقاس، إيجابي ${a.positive} (${pct(a.rate)}${a.ci ? `، المجال ${pct(a.ci.lo)}–${pct(a.ci.hi)}` : ""})`;
  const out = ["تجربة تعليمات التعليقات (Moltbook)", line("القديمة", arms.old), line("الجديدة", arms.new)];
  const drawn = arms.old.assigned + arms.new.assigned;
  if (drawn >= 10) {
    const rate = (a) => (a.assigned ? a.posted / a.assigned : null);
    out.push(`- نسبة ما وصل إلى النشر من المُسنَد: القديمة ${pct(rate(arms.old))}، الجديدة ${pct(rate(arms.new))} (فرق كبير هنا يعني أن إحدى التعليمات تُرفض أكثر قبل النشر، فتتحيّز المقارنة)`);
  }
  const top = (arm) => Object.entries((rejected && rejected[arm]) || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ×${n}`).join("؛ ");
  if (top("old") || top("new")) {
    out.push(`- أسباب عدم النشر (أعلى 3): القديمة: ${top("old") || "—"}`);
    out.push(`  الجديدة: ${top("new") || "—"}`);
  }
  if (legacy) out.push(`- تعليقات قبل التجربة (بلا وسم، خارج المقارنة): ${legacy}`);
  if (!enough) {
    out.push(`- الحكم: لا بيانات كافية. لا حكم قبل ${minPerArm} تعليقاً مُقاساً في كل ذراع (الأقل الآن: ${Math.min(arms.old.scored, arms.new.scored)}).`);
  } else {
    const d = `${(difference.diff * 100).toFixed(1)} نقطة مئوية (مجال 95%: ${(difference.lo * 100).toFixed(1)} إلى ${(difference.hi * 100).toFixed(1)})`;
    out.push(`- الفرق (الجديدة − القديمة): ${d}`);
    out.push(`- الحكم: ${verdict === "new_better" ? "الجديدة أفضل بدلالة إحصائية" : verdict === "old_better" ? "القديمة أفضل بدلالة إحصائية" : "لا فرق يمكن كشفه بهذه العيّنة (ليس إثباتاً أنهما متساويتان)"}`);
  }
  return out.join("\n");
}

module.exports = { VARIANTS, MIN_SCORED_PER_ARM, assignVariant, wilson, diffInterval, compareVariants, formatReport };
