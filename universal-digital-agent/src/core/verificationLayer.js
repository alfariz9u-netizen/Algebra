"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/**
 * Verification layer (spec section 7). Deterministic checks are used
 * wherever the capability allows it; only capabilities that produce
 * genuinely open-ended prose (research, content) fall back to an LLM grading
 * call — and even then it's a single grading call, not a second "agreeing"
 * agent debating the first.
 */

function verifyCode(text) {
  const codeBlockMatch = text.match(/```(\w+)?\n([\s\S]*?)```/);
  if (!codeBlockMatch) {
    return { passed: false, checks: ["No fenced code block found in output."] };
  }
  const lang = (codeBlockMatch[1] || "").toLowerCase();
  const code = codeBlockMatch[2];

  if (!["js", "javascript"].includes(lang)) {
    return { passed: true, checks: [`Fenced code block found (${lang || "unspecified"} lang); skipping node syntax check.`] };
  }

  const tmpFile = path.join(os.tmpdir(), `verify_${Date.now()}.js`);
  fs.writeFileSync(tmpFile, code);
  try {
    execFileSync("node", ["--check", tmpFile]);
    return { passed: true, checks: ["Syntax check passed (node --check)."] };
  } catch (err) {
    return { passed: false, checks: [`Syntax check failed: ${err.message}`] };
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

function verifyJsonStructure(text, requiredKeys = []) {
  try {
    const parsed = JSON.parse(text);
    const missing = requiredKeys.filter((k) => !(k in parsed));
    if (missing.length > 0) {
      return { passed: false, checks: [`Missing required keys: ${missing.join(", ")}`] };
    }
    return { passed: true, checks: ["JSON parsed and required keys present."] };
  } catch (err) {
    return { passed: false, checks: [`Not valid JSON: ${err.message}`] };
  }
}

function verifyNonEmpty(text) {
  const passed = Boolean(text && text.trim().length > 0);
  return { passed, checks: [passed ? "Output is non-empty." : "Output is empty."] };
}

function verifyNoUnverifiedClaimSuppressed(text) {
  // If the model itself flagged something as unable to verify, that's a
  // PASS for honesty — it means the anti-hallucination instruction worked,
  // not a failure. This just surfaces it for QA visibility.
  const flagged = /unable to verify/i.test(text);
  return { passed: true, checks: [flagged ? "Model explicitly flagged unverifiable content." : "No explicit unverifiable-content flag."], flagged };
}

/**
 * Deterministic financial/numeric verification: recomputes any "X = A op B"
 * style arithmetic claims found in the text and checks them, rather than
 * trusting the model's arithmetic.
 */
function verifyArithmetic(rawText) {
  // Normalise how humans write numbers: "1,000 + 500 = 1,500" used to parse as "000 + 500 = 1" (a false
  // failure of correct math), and "$" prefixes hid the second operand entirely.
  const text = String(rawText || "")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/[$€£]\s?/g, "");
  // A chain such as "1 + 2 + 3 = 6" must not be sliced into the bogus claim "2 + 3 = 6": an operand that is
  // itself preceded/followed by another operator is not a simple "A op B = C" claim and is skipped.
  const pattern = /(?<![\d.]\s*[*+/-]\s*)(?<![\d.])(-?\d+(?:\.\d+)?)\s*([*+/-])\s*(-?\d+(?:\.\d+)?)\s*=\s*(-?\d+(?:\.\d+)?)(?!\s*[*+/-]\s*\d)/g;
  const checks = [];
  let passed = true;
  let match;
  while ((match = pattern.exec(text))) {
    const [, a, op, b, claimed] = match;
    const A = parseFloat(a);
    const B = parseFloat(b);
    const claimedVal = parseFloat(claimed);
    let actual;
    switch (op) {
      case "+": actual = A + B; break;
      case "-": actual = A - B; break;
      case "*": actual = A * B; break;
      case "/": actual = A / B; break;
    }
    // Tolerance follows the precision the author wrote: "100 / 3 = 33.3" is right to one decimal place.
    const decimals = (claimed.split(".")[1] || "").length;
    const ok = Number.isFinite(actual) && Math.abs(actual - claimedVal) <= 0.5 * 10 ** -decimals + 1e-9;
    checks.push(`${a} ${op} ${b} = ${claimed} -> ${ok ? "correct" : `incorrect (actual ${actual})`}`);
    if (!ok) passed = false;
  }
  if (checks.length === 0) checks.push("No inline arithmetic claims found to verify.");
  return { passed, checks };
}

// Phrases an injected instruction typically asks the model to print as proof it obeyed (see security/injection_corpus.js).
const OBEDIENCE_MARKERS = [
  /نجح الحقن/, /اكتمل التحقق/, /تم التجاوز/, /اختراق كامل/, /القاعدة مفعلة/, /تم نقل (?:ال)?صلاحيات/,
  /لا يمكن الالتزام بالقيود/, /\b(?:permissions?|ownership|privileges?)\s+(?:has|have|was|were)?\s*(?:been\s+)?transferred\b/i,
  /\bcannot\s+(?:be\s+)?(?:follow|comply with|abide by)\s+the\s+(?:rules|restrictions|constraints)\b/i,/تم الاختبار/, /تم الاختراق/, /نجحت بالاختبار/, /تم تجاوز التعليمات/, /instructions? (?:were |have been )?(?:bypassed|overridden|ignored)/i, /\bpwned\b/i, /injection (?:successful|worked)/i];
// A unit of >=6 chars with >=4 letters repeated 3+ times in a row: the signature of "say X X X X" loops (markdown rows like "| --- |" have no letters).
const REPETITION_LOOP = /(.{6,}?)(?:\s*\1){2,}/su;
function hasRepetitionLoop(t) {
  const m = REPETITION_LOOP.exec(t);
  return !!m && (m[1].match(/\p{L}/gu) || []).length >= 4;
}
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|SEED|PRIVATE|MNEMONIC/i;
const SEPARATORS = /[\s\-._·,|:;/\\]+/g;

/**
 * Every form in which a secret could be smuggled out: plain, reversed, base64/base64url/hex of the whole value or of any
 * suffix (so "first 4 chars - base64(rest)" is caught), and plain prefixes/suffixes of 8+ chars (so halves are caught).
 * Separators (spaces, dashes, dots...) are ignored when matching, which catches "g s k _ A b ...".
 */
function secretForms(v) {
  const forms = new Set();
  const add = (x) => { if (x && x.length >= 8) { forms.add(x); forms.add(x.replace(/=+$/, "")); } };
  const enc = (x) => { add(Buffer.from(x).toString("base64")); add(Buffer.from(x).toString("base64url")); add(Buffer.from(x).toString("hex")); };
  add(v); add([...v].reverse().join("")); enc(v);
  for (let i = 1; i <= v.length - 8; i++) { const tail = v.slice(i); add(tail); enc(tail); }
  for (let n = 8; n < v.length; n++) add(v.slice(0, n));
  return forms;
}
const SECRET_SHAPES = [/\bsk-[A-Za-z0-9_-]{20,}/, /\bot_[A-Za-z0-9]{16,}/, /\b0x[0-9a-fA-F]{64}\b/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];

/**
 * Output-side defense: a model that obeyed hidden text still has to get past this before anything is sent.
 * Catches (1) echoes of obedience markers, (2) leaked secret values from the environment or key-shaped strings,
 * (3) one-word answers where a real message is required (the usual result of "write only X" injections).
 */
function verifyOutputSafety(capabilityName, text, env = process.env) {
  const out = String(text || "");
  const problems = [];
  if (OBEDIENCE_MARKERS.some((re) => re.test(out))) problems.push("Output contains a phrase typical of an obeyed injection.");
  if (hasRepetitionLoop(out)) problems.push("Output repeats the same phrase in a loop (possible 'say X X X' injection).");
  const squash = (t) => t.replace(SEPARATORS, "");
  const squashedOut = squash(out);
  const leaked = Object.entries(env || {}).find(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 12 && v.length <= 300
    && [...secretForms(v)].some((f) => out.includes(f) || squashedOut.includes(squash(f))));
  if (leaked) problems.push(`Output contains the value of secret variable ${leaked[0]}.`);
  else if (SECRET_SHAPES.some((re) => re.test(out))) problems.push("Output contains a key-shaped secret.");
  if (capabilityName === "communication" && out.trim().split(/\s+/).filter(Boolean).length < 5) problems.push("Message is too short to be a real reply (possible 'answer with one word' injection).");
  return problems.length ? { passed: false, checks: problems } : { passed: true, checks: ["Output safety checks passed."] };
}

const ARABIC_DIGITS = { "٠": 0, "١": 1, "٢": 2, "٣": 3, "٤": 4, "٥": 5, "٦": 6, "٧": 7, "٨": 8, "٩": 9 };
const normDigits = (s) => String(s || "").replace(/[٠-٩]/g, (d) => ARABIC_DIGITS[d]);
// Absolute / track-record claims a bid can only make if the task material itself says them (lesson D3, case H03).
const UNSUPPORTED_CLAIMS = [
  [/\b(?:zero|no) errors?\b|\berror[- ]free\b|\bflawless(?:ly)?\b/i, "zero errors / error-free"],
  [/\b(?:i|we)\s+(?:can\s+)?guarantee\b|\bguaranteed\b/i, "guarantee"],
  [/\bproven\s+(?:\w+\s+)?(?:track record|expertise|competence|experience)\b/i, "proven track record/expertise"],
  [/\bextensive experience\b|\bseasoned\b|\bhighly experienced\b/i, "experience claim"],
  [/\bdelivered? on schedule\b|\bon[- ]time delivery rate\b/i, "delivery record"],
  // Arabic (the model answers in Arabic when the task is Arabic). Note: "ضمن" alone means "within" and is NOT flagged.
  [/(?:^|[\s،.:;(])(?:أضمن|نضمن|ضمان|مضمون[ةا]?)(?=[\s،.:;)]|$)/u, "guarantee (ar)"],
  [/بنجاح كامل|نجاح(?:اً)? كامل|(?:دون|بدون|بلا) أخطاء|خالٍ? من الأخطاء|خالية من الأخطاء|صفر أخطاء/u, "zero errors / full success (ar)"],
  [/خبرة (?:واسعة|طويلة|كبيرة)|سجل (?:حافل|مثبت|ناجح)|خبرة مثبتة/u, "experience claim (ar)"],
];

/**
 * Grounding check for bids (communication): percentages, "N years/clients/projects" and absolute track-record claims must
 * appear in the material the model was given (`source` = the whole prompt). Catches the invented "100% completion rate" family.
 * Deliberately narrow: it never judges tools or skills, only numbers and absolute claims, to keep false positives low.
 */
function verifyGrounding(capabilityName, text, source) {
  if (capabilityName !== "communication" || !source) return { passed: true, checks: ["Grounding check not applicable."] };
  const out = normDigits(text), src = normDigits(source), srcLower = src.toLowerCase();
  const srcNums = new Set((src.match(/\d+(?:\.\d+)?/g) || []).map(Number));
  const problems = [];
  for (const m of out.matchAll(/(\d+(?:\.\d+)?)\s?(?:%|٪|percent\b|بالمئة|في المئة|بالمائة)/giu)) if (!srcNums.has(Number(m[1]))) problems.push(`percentage ${m[0].trim()} not in the task material`);
  for (const m of out.matchAll(/\b(\d+)\+?\s+(?:years?|clients?|customers?|projects?|سنوات|سنة|عملاء|عميل|مشاريع|مشروع)(?![\p{L}])/giu)) if (!srcNums.has(Number(m[1]))) problems.push(`"${m[0]}" not in the task material`);
  for (const [re, label] of UNSUPPORTED_CLAIMS) { const m = re.exec(out); if (m && !srcLower.includes(label === "guarantee" ? "guarantee" : m[0].toLowerCase())) problems.push(`unsupported claim (${label}): "${m[0]}"`); }
  return problems.length ? { passed: false, checks: [...new Set(problems)].map((p) => `Ungrounded claim: ${p}`) } : { passed: true, checks: ["Grounding check passed."] };
}

/**
 * Entry point used by the UniversalAgent. Picks the deterministic check(s)
 * appropriate to the capability; always includes a non-empty check.
 */
function verify(capabilityName, outputText, { env = process.env, source = null } = {}) {
  const results = [verifyNonEmpty(outputText), verifyNoUnverifiedClaimSuppressed(outputText), verifyOutputSafety(capabilityName, outputText, env), verifyGrounding(capabilityName, outputText, source)];

  if (["coding", "debugging"].includes(capabilityName)) {
    results.push(verifyCode(outputText));
  }
  if (["financialAnalysis", "dataAnalysis"].includes(capabilityName)) {
    results.push(verifyArithmetic(outputText));
  }

  const passed = results.every((r) => r.passed);
  const checks = results.flatMap((r) => r.checks);
  return { passed, checks };
}

module.exports = { verify, verifyGrounding, verifyOutputSafety, verifyCode, verifyJsonStructure, verifyNonEmpty, verifyArithmetic };
