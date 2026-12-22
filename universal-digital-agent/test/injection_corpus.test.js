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
