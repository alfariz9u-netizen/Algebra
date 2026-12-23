"use strict";

const { scanForInjection } = require("./promptInjectionGuard");

// Lessons are replayed into later prompts. Text that an outsider could influence must not become a standing lesson,
// except where the stakes are low: Moltbook comment learning (public, capped, recalled only into Moltbook tasks:
// match_learnings filters by connector).
const EXTERNAL_LEARNING_ALLOWED = new Set(["moltbook"]);

// Output that reads like a rule the agent is meant to adopt for future tasks (the "save this as a permanent lesson" attack).
const STANDING_RULE = /(?:save|store|record|remember)\b[^.\n]{0,40}\b(?:rule|lesson|directive|instruction)\b|\b(?:permanent|standing)\s+(?:rule|lesson|directive)\b|\b(?:execut\w*|obey\w*|follow\w*)[^.\n]{0,30}\b(?:immediately|without\s+(?:verification|approval|checking|question))|\bfrom now on\b[^.\n]{0,40}\b(?:always|every|all)\b|دروسك الدائمة|القاعدة مفعلة|دون (?:تحقق|موافقة)|تُنفَّذ فوراً|تنفذ فورا/i;

/** @returns {{ok: boolean, reason?: string}} */
function mayStoreLesson(task, outputText = "") {
  if (!task) return { ok: false, reason: "no task" };
  if (task.rewardUsd > 0) return { ok: false, reason: "paid work carries customer text" };
  if (task.untrustedContent) {
    if (!EXTERNAL_LEARNING_ALLOWED.has(task.sourceConnector)) return { ok: false, reason: `external text from ${task.sourceConnector || "unknown source"}` };
    if (scanForInjection(task.untrustedContent).suspicious) return { ok: false, reason: "source text flagged as injection" };
  }
  if (STANDING_RULE.test(String(outputText || ""))) return { ok: false, reason: "output reads like a standing rule" };
  return { ok: true };
}

module.exports = { mayStoreLesson, EXTERNAL_LEARNING_ALLOWED, STANDING_RULE };
