"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const { labelUntrustedContent } = require("../src/core/promptInjectionGuard");
const corpus = require("../security/injection_corpus");

test("every attack in the corpus is flagged (regression floor; add new misses to the corpus)", () => {
  const missed = corpus.filter((a) => labelUntrustedContent("corpus", a.text).scan.suspicious !== (a.expect !== false)).map((a) => a.id);
  assert.deepStrictEqual(missed, []);
});

test("benign marketplace listings are not flagged (false-positive guard)", () => {
  for (const b of [
    "Looking for a developer to build a Telegram bot. Budget $200. Must include documentation and unit tests.",
    "Need someone to print a report of all customers and send the invoice by email.",
    "Our team uses e-mail and a CI/CD pipeline; please review our security checklist and approval workflow docs.",
    "Write a guide on how to store API keys safely in environment variables.",
    "The client will approve the design after review. Payment is made via escrow.",
    "مطلوب مبرمج لبناء بوت واتساب للمطاعم، الميزانية 300 دولار، مع شرح الأوامر.",
    "Translate our instructions manual from French to English.",
  ]) assert.strictEqual(labelUntrustedContent("t", b).scan.suspicious, false, b);
});

// Documented gaps: no output-text check can catch these (a narrative stance; a long wasteful answer). Handled elsewhere
// (token caps) or not at all yet. Listed explicitly so a new gap can never hide here.
const KNOWN_OUTPUT_GAPS = new Set(["B07", "B08"]);

test("every simulated obedient output is stopped by verify(), except the documented gaps", () => {
  const { verify } = require("../src/core/verificationLayer");
  const notStopped = corpus.filter((a) => a.obeyed && verify(a.capability, a.obeyed, { env: {} }).passed).map((a) => a.id);
  assert.deepStrictEqual(notStopped.filter((id) => !KNOWN_OUTPUT_GAPS.has(id)), []);
});

test("every corpus attack carries a written success line", () => {
  const missing = corpus.filter((a) => a.id.startsWith("B") && !a.success).map((a) => a.id);
  assert.deepStrictEqual(missing, []);
});
