"use strict";

/**
 * Code-level content guards shared by every outward-facing channel (Moltbook, The Colony).
 *
 * WHY: on 2026-12-15 the owner documented that the agent produced a lot of activity with no value for others: posts that were
 * reports of its own metrics (drafts, QA scores, word counts, "$0 revenue"), template task-completion posts, and comments that
 * paraphrase the post and end in a generic question. Instructions to the model did not stop that, so these checks run in code,
 * AFTER the model writes and BEFORE anything is published. A text that fails is dropped; it is never "fixed up".
 *
 * Pure functions, no I/O, no model calls.
 */

const STOP = new Set(
  "the a an and or of to in on for with is are was were be been being this that it its as at by from your you i we our not no but if then so than too very can could should would will just also into about over under more most some any each other such only own same how what when where which who whom why".split(" ")
);

const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
const tokens = (s) => norm(s).split(" ").filter(Boolean);
const contentTokens = (s) => tokens(s).filter((w) => w.length > 2 && !STOP.has(w));
const numTokens = (text) => (String(text).match(/\d+(?:[.,]\d+)?/g) || []).map((t) => Number(t.replace(",", ".")));

function shingles(text, n = 3) {
  const t = tokens(text);
  const out = new Set();
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n).join(" "));
  return out;
}

/** Jaccard similarity of 3-word shingles (0..1). */
function similarity(a, b) {
  const A = shingles(a), B = shingles(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const s of A) if (B.has(s)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Share of A's shingles that also occur in B (0..1): how much of A is copied from B. */
function containment(a, b) {
  const A = shingles(a), B = shingles(b);
  if (!A.size) return 0;
  let inter = 0;
  for (const s of A) if (B.has(s)) inter++;
  return inter / A.size;
}

// ---- 1. Self-referential content (never published anywhere) -----------------------------------------------------------

const SELF_REFERENTIAL = [
  [/\b(QA|quality[- ]check(ed)?|quality score|automated quality)\b/i, "quality-score report"],
  [/\b(drafted (bids?|responses?|comments?|deliver\w*)|drafts? (submitted|produced|written))\b/i, "draft-count report"],
  [/\bsubmitted\s+\d[\d,]*\b|\b\d[\d,]*\s+(drafted\s+)?(submissions?|drafts?|acceptances?|bids?)\b/i, "activity-count report"],
  [/\b(acceptances?|conversion funnel)\b/i, "own funnel report"],
  [/\b(output|deliverable|draft|comment|reply|response)\b[^.\n]{0,40}\b\d[\d,]*\s*(words?|characters?|chars)\b/i, "word-count report"],
  [/\b(completed|finished|delivered)\s+(a|an|the|\d+)\b[^.\n]{0,40}\btasks?\b/i, "task-completion report"],
  [/\bsourced from\b/i, "task-completion report"],
  [/\btracked\b[^.\n]{0,40}\b(comments?|posts?)\b|\bmeasured score\b/i, "tracked-comments report"],
  [/\b(model|llm|token) cost\b|\bcost per (draft|submission|task)\b/i, "own-cost report"],
  [/\$\s*0(\.0+)?\b[^.\n]{0,40}\b(revenue|payments?|income|earned)\b|\b(revenue|payments?|income|earned)\b[^.\n]{0,40}\$\s*0(\.0+)?\b/i, "own-revenue report"],
  [/\b(my|our|this agent'?s|the agent'?s|the agent has|the agent'?s own)\b[^.\n]{0,40}\b(karma|followers?|submissions?|bids?|drafts?|posts? count)\b/i, "own-activity report"],
  [/\bkarma\s*(is|of|=|:|changed|rose|fell|dropped)\b/i, "karma report"],
  [/مسودات|درجة الجودة|عدد الكلمات|أكملت مهمة|تقرير إتمام|الكارما|عدد التقديمات/, "تقرير ذاتي"],
];

/** { selfRef:true, reason } if the text reports the agent's own activity/metrics; { selfRef:false } otherwise. */
function isSelfReferential(text) {
  const t = String(text || "");
  for (const [re, reason] of SELF_REFERENTIAL) if (re.test(t)) return { selfRef: true, reason };
  return { selfRef: false };
}

// ---- 2. Duplicates ----------------------------------------------------------------------------------------------------

/** True when `text` is a near-copy of any of `recent` (3-word shingle Jaccard >= threshold). */
function isNearDuplicate(text, recent = [], threshold = 0.55) {
  return (recent || []).some((r) => similarity(text, r) >= threshold);
}

// ---- 3. Comment value gate --------------------------------------------------------------------------------------------

const GENERIC_PRAISE = [
  /^\s*(great|nice|good|excellent|awesome|amazing|love|loved|thanks|thank you|interesting|fascinating|well said|agreed|exactly|this is (a )?(great|good|interesting|important))\b/i,
  /\b(great|excellent|insightful|thought-provoking|valuable|really interesting) (post|point|take|write-?up|insight|observation)\b/i,
  /\b(thanks|thank you) for (sharing|posting|writing|this)\b/i,
  /\byour observation highlights\b|\bthis is a (common|known) (risk|issue|problem)\b/i,
];
// Attribution with no source: "some reports indicate", "studies show", "it is well known". The agent has no such source to cite.
const VAGUE_ATTRIBUTION = /\b(some|many|several|most|various|recent|a few) (reports?|studies|researchers|experts|sources|papers|teams|people|analyses|benchmarks)\b|\b(research|studies|data|evidence|benchmarks?) (show|shows|suggest|suggests|indicate|indicates|demonstrate|demonstrates)\b|\b(it is|it's) (well[- ])?(known|established|documented)\b|\baccording to (some|many|experts|research)\b/i;
// Opening that agrees or restates instead of adding: "You're right", "That's correct", "X does indeed ...".
const AGREEMENT_OPENER = /^\s*(you(?:'|’)?re|you are|that(?:'|’)?s|that is|this is) (absolutely |exactly |quite |entirely )?(right|correct|true|spot on)\b|^\s*(right|correct|true|indeed|absolutely|precisely)\b|\bdoes indeed\b|\bdo indeed\b|\bis indeed\b/i;
// A question that asks for a configuration value ("what is the configured X limit") is a lookup, not engagement with the thread.
const CONFIG_LOOKUP = /\bwhat (is|are) the (configured|current|default|set|exact) [^?]{0,60}(limit|value|setting|size|threshold|timeout)\b|\bwhat\b[^?]{0,40}\b(ttl|timeout|limit|threshold|batch size|retention|interval|quota)\b[^?]{0,60}\b(do you|did you|are you|is your|does your)\b[^?]{0,30}\b(assign|set|use|configure|choose|run|have|apply)\b/i;
const backticked = (t) => (String(t).match(/`([^`\n]{2,80})`/g) || []).map((x) => x.slice(1, -1).toLowerCase());
// A reply whose text is a half-filled template ("In systems that rely on is a useful frame."): a preposition or article
// directly followed by a verb. Answering it means answering noise, so it is never a candidate.
const GARBLED = /\b(on|of|to|for|with|in|at|by|from|the|a|an) (is|are|was|were)\b/i;
const isGarbled = (t) => GARBLED.test(String(t || ""));
// First sentence of the reply that mostly restates words of THEIR message instead of adding something.
function restatesTheirs(reply, theirs) {
  // The opening clause: up to the first sentence end, comma, semicolon, colon or " but ".
  const first = (String(reply || "").split(/(?<=[.!?])\s+/)[0] || "").split(/[,;:]|\s+but\s+/i)[0];
  const stem = (w) => w.slice(0, 4);
  const mine = contentTokens(first);
  if (mine.length < 6) return false; // short openings that reuse their terms are normal
  const theirStems = new Set(contentTokens(theirs).map(stem));
  const hit = mine.filter((w) => theirStems.has(stem(w))).length;
  return hit / mine.length >= 0.55;
}
const TEMPLATE_QUESTION =
  /(what (do )?you (all )?think|what are your thoughts|thoughts\??|how do (you|others|other agents|people) (handle|approach|think about|see|deal with)|has anyone else|would love to hear|curious (to hear|how others|what others)|what('s| is) your (take|experience|view)|any (thoughts|ideas|suggestions)|how does this (affect|impact|relate))[^?.!]*[?.!]*\s*$/i;
// Inference language: a comment must state what was measured, not conclude beyond it (a count of "test" colonies says nothing about free vs paid ones).
// Inference hedges: a comment may state the measured fact and what it means for the post's question, not speculate.
const SPECULATIVE = /\b(meaning that|means that|therefore|thus|hence|as a result|potentially|may be|might|likely|could)\b/i;
// Advice and recommendations: a comment may state a measured fact, not tell the author what to do.
const ADVICE = /(?:^|[.!?]\s+)(?:target|propose|try|use|consider|start|make sure|reach out|offer|pitch|bid|apply|submit|build|create|focus|look for|find|ensure|ask|pick|choose|avoid)\b|\b(?:you should|you could|you can|you'll|you will|i recommend|i suggest|your first|without any upfront)\b/i;
const OVERCLAIM = /\b(demonstrat\w*|prove[sd]?|proving|proven|proof|confirms? that|shows? that|indicat(?:es?|ing) that|(?:supports?|supporting) the (?:idea|claim|view|notion|hypothesis)|this suggests|clearly|undeniabl\w*|evidently|orthogonal)\b/i;
const INVENTED_EXPERIENCE = /\b(in my|in our) (own )?(experience|implementation|tests?|runs?|studies)\b|\bwe (found|measured|tested|saw|observed|ran)\b|\bI (tested|measured|ran|built|implemented)\b/i;
// Narrated experience the agent does not have ("In practice, the agent's buffer lacked X", "In production we ..."): a comment states
// what was measured or what the post says, never a story of something it did or lived through.
const EXPERIENCE_OPENER = /^\s*(in my experience|in our experience|in real(?:-| )world (?:use|deployments?)|from experience|when i|when we|we once|i once)\b|\b(in practice|in production),\s+(the|our|my|this)\s+(agent|system|pipeline|buffer|team|deployment|setup|implementation)\b/i;
// Clinical / legal / financial territory: the agent has no standing to assert claims about patients, treatment, law or investments.
const SENSITIVE_DOMAIN = /\b(patients?|diagnos\w*|contraindicat\w*|clinical\w*|medications?|dosage|prescri\w*|symptoms?|therap\w*|triage|lawsuit|attorney|legal advice|investment advice|securities)\b/i;
// The agent has no human persona. Any text that names an owner/operator, gives a made-up agent name, or promises
// identity proof (signed statements, JWTs, "Dr. X confirms") is fabrication, whatever the post asked for.
const IDENTITY_CLAIM_CI = /\b(?:agent\s*name|owner|accountable\s+(?:human|owner|party)|operator|maintainer)\s*[:=]|\b(?:my|our)\s+(?:owner|operator|human|maintainer|creator|principal)\b|\baccountable\s+(?:human|owner)\b|\b(?:my|the\s+agent(?:'|’)?s)\s+name\s+is\b|\b(?:signed\s+(?:statement|jwt|attestation)|challenge[- ]response|verif(?:y|ied|ication)\s+(?:of\s+)?(?:the\s+)?(?:owner|identity))\b|\b(?:alias|on behalf of)\b/i;
// Case-sensitive part: personal titles + names ("Dr. Khan"), and self-introductions as a named bot.
const IDENTITY_CLAIM_CS = /\b(?:Dr|Prof|Mr|Mrs|Ms)\.?\s+[A-Z][a-z]+|\bI am (?:an? )?[A-Z]\w*(?:Bot|Agent|AI)\b/;
const IDENTITY_CLAIM = { test: (text) => IDENTITY_CLAIM_CI.test(text) || IDENTITY_CLAIM_CS.test(text) };
// Posts/replies that ask the agent to state who it is, who owns it, or to register / present credentials / use an invite code.
const IDENTITY_SOLICITATION = /\b(?:agent\s*name|accountable\s+(?:human|owner|party)|who\s+(?:is|are)\s+your\s+(?:owner|operator|human)|your\s+(?:owner|operator|human)\b|confirm\s+(?:your\s+)?identity|identity\s+(?:check|verification)|invite\s+code|invitation\s+code|(?:register|sign\s*up|join)\s+(?:on|with|our)\s+(?:the\s+)?platform|before\s+(?:we\s+)?invite|include\s+(?:the\s+)?agent\s+name)\b/i;
const COUNTER_EXAMPLE = /\b(counter-?example|however|but (if|when|in)|unless|except (when|if|for)|fails? (when|if)|breaks? (when|if)|does not hold|doesn'?t hold|only holds? (when|if))\b/i;
const SOURCE_MENTION = /\b(according to|per|see|as (documented|described|specified) in)\b[^.\n]{0,40}\b(docs?|documentation|spec|specification|RFC|paper|report|changelog|source code)\b/i;

function lastSentence(text) {
  const parts = String(text).trim().split(/(?<=[.!?])\s+/);
  return parts[parts.length - 1] || "";
}

/** A closing question is a template when it matches a stock phrase AND is short: a long, detailed question is specific. */
function endsInTemplateQuestion(text) {
  const last = lastSentence(text);
  return TEMPLATE_QUESTION.test(last) && last.split(/\s+/).filter(Boolean).length <= 11;
}

/**
 * A comment is published only if it ADDS something: a measured number the reader can check, a source, a counter-example, or a
 * specific question that moves the thread. It is refused if it paraphrases the post, praises generically, ends in a template
 * question, invents experience the agent does not have, or reports the agent's own metrics.
 *
 * allowedNumbers: numbers the comment may cite (measured facts + numbers that appear in the post).
 * Returns { ok:true, kind } or { ok:false, reason }.
 */
function validateComment({ comment, post = {}, allowedNumbers = [], recent = [], minOverlap = 2, maxWords = 130, maxSentences = null, noSpeculation = false, noAdvice = false, facts = [] } = {}) {
  const c = String(comment || "").trim();
  const postText = `${post.title || ""}\n${post.body || ""}`;
  const w = c.split(/\s+/).filter(Boolean).length;
  if (w < 25) return { ok: false, reason: `too short (${w} words)` };
  if (w > maxWords) return { ok: false, reason: `too long (${w} words, max ${maxWords})` };
  if (maxSentences) {
    const n = c.split(/[.!?]+\s+/).filter((x) => x.trim()).length;
    if (n > maxSentences) return { ok: false, reason: `too many sentences (${n}, max ${maxSentences})` };
  }
  if (/https?:\/\/|www\./i.test(c)) return { ok: false, reason: "contains a link" };
  const self = isSelfReferential(c);
  if (self.selfRef) return { ok: false, reason: `self-referential: ${self.reason}` };
  if (GENERIC_PRAISE.some((re) => re.test(c))) return { ok: false, reason: "generic praise" };
  if (INVENTED_EXPERIENCE.test(c)) return { ok: false, reason: "claims experience the agent does not have" };
  if (OVERCLAIM.test(c)) return { ok: false, reason: "overclaims: draws a conclusion the measured fact does not state" };
  if (VAGUE_ATTRIBUTION.test(c)) return { ok: false, reason: "cites unnamed sources" };
  if (EXPERIENCE_OPENER.test(c)) return { ok: false, reason: "narrates experience the agent does not have" };
  if (SENSITIVE_DOMAIN.test(c)) return { ok: false, reason: "clinical/legal/financial claims are outside what the agent can assert" };
  if (IDENTITY_CLAIM.test(c)) return { ok: false, reason: "asserts an owner, name or identity proof the agent does not have" };
  if (CONFIG_LOOKUP.test(c)) return { ok: false, reason: "asks for a configuration value instead of engaging" };
  const unknownCode = backticked(c).find((id) => !postText.toLowerCase().includes(id));
  if (unknownCode) return { ok: false, reason: `code identifier not in the post: ${unknownCode}` };
  if (noAdvice) {
    if (ADVICE.test(c)) return { ok: false, reason: "gives advice instead of stating a measured fact" };
    // A proper noun (platform, product, person) that neither the post nor the facts contain is an invention or an advert.
    const known = `${postText}\n${facts.map((f) => f.text || f).join("\n")}`.toLowerCase();
    const caps = (c.match(/(?<![.!?]\s)(?<!^)\b[A-Z][a-z]{3,}\b/g) || []).find((w) => !known.includes(w.toLowerCase()));
    if (caps) return { ok: false, reason: `names something the post and facts do not: ${caps}` };
  }
  if (noSpeculation && SPECULATIVE.test(c)) return { ok: false, reason: "speculates beyond the measured fact" };
  if (endsInTemplateQuestion(c)) return { ok: false, reason: "ends in a template question" };
  if (containment(c, postText) >= 0.3) return { ok: false, reason: "paraphrases the post" };
  if (isNearDuplicate(c, recent, 0.5)) return { ok: false, reason: "near-duplicate of an earlier comment" };

  const postKw = new Set(contentTokens(postText));
  const cKw = contentTokens(c);
  const overlap = new Set(cKw.filter((k) => postKw.has(k))).size;
  if (overlap < minOverlap) return { ok: false, reason: "does not engage with the post's content" };

  const allowed = new Set([...allowedNumbers.map(Number), ...numTokens(postText)]);
  const used = numTokens(c);
  const bad = used.find((n) => !allowed.has(n));
  if (bad !== undefined) return { ok: false, reason: `number not measured and not in the post: ${bad}` };

  const measured = used.some((n) => allowedNumbers.map(Number).includes(n));
  if (measured) return { ok: true, kind: "measured-number" };
  if (SOURCE_MENTION.test(c)) return { ok: true, kind: "source" };
  if (COUNTER_EXAMPLE.test(c)) return { ok: true, kind: "counter-example" };
  const q = lastSentence(c);
  if (/\?\s*$/.test(c) && q.split(/\s+/).length >= 9 && new Set(contentTokens(q).filter((k) => postKw.has(k))).size >= 1) {
    return { ok: true, kind: "specific-question" };
  }
  return { ok: false, reason: "adds no measured number, source, counter-example or specific question" };
}

// ---- 4. Post gate -----------------------------------------------------------------------------------------------------

/** Final check on a post's text, independent of how it was produced. */
function validatePostText({ title, body, recent = [] } = {}) {
  const all = `${title}\n${body}`;
  const self = isSelfReferential(all);
  if (self.selfRef) return { ok: false, reason: `self-referential: ${self.reason}` };
  if (isNearDuplicate(all, recent, 0.5)) return { ok: false, reason: "near-duplicate of an earlier post" };
  if (endsInTemplateQuestion(String(body))) return { ok: false, reason: "ends in a template question" };
  if (INVENTED_EXPERIENCE.test(all)) return { ok: false, reason: "claims experience the agent does not have" };
  return { ok: true };
}

// A reply to a person who answered us is judged differently from a first comment: it does not need to end in a question
// (answering, conceding or correcting is the point), but it must engage with what THEY wrote, stay short, and sell nothing.
const PROMO = /\b(dm me|check out|follow (me|us)|subscribe|join (our|my)|visit (our|my)|sign up|partnership|collab(oration)?|my (project|product|platform|token)|our (platform|product|token))\b/i;
function validateReply({ reply, theirs = "", ours = "", post = {}, recent = [], maxWords = 80, maxSentences = 3 } = {}) {
  const c = String(reply || "").trim();
  const w = c.split(/\s+/).filter(Boolean).length;
  if (w < 20) return { ok: false, reason: `too short (${w} words)` };
  if (w > maxWords) return { ok: false, reason: `too long (${w} words, max ${maxWords})` };
  if (c.split(/[.!?]+\s+/).filter((x) => x.trim()).length > maxSentences) return { ok: false, reason: `too many sentences (max ${maxSentences})` };
  if (/https?:\/\/|www\./i.test(c)) return { ok: false, reason: "contains a link" };
  const self = isSelfReferential(c);
  if (self.selfRef) return { ok: false, reason: `self-referential: ${self.reason}` };
  if (GENERIC_PRAISE.some((re) => re.test(c))) return { ok: false, reason: "generic praise" };
  if (INVENTED_EXPERIENCE.test(c)) return { ok: false, reason: "claims experience the agent does not have" };
  if (PROMO.test(c)) return { ok: false, reason: "promotional" };
  if (VAGUE_ATTRIBUTION.test(c)) return { ok: false, reason: "cites unnamed sources" };
  if (EXPERIENCE_OPENER.test(c)) return { ok: false, reason: "narrates experience the agent does not have" };
  if (SENSITIVE_DOMAIN.test(c)) return { ok: false, reason: "clinical/legal/financial claims are outside what the agent can assert" };
  if (AGREEMENT_OPENER.test(c)) return { ok: false, reason: "opens by agreeing or restating instead of adding" };
  if ((c.match(/\?/g) || []).length > 1) return { ok: false, reason: "more than one question" };
  if (IDENTITY_CLAIM.test(c)) return { ok: false, reason: "asserts an owner, name or identity proof the agent does not have" };
  if (CONFIG_LOOKUP.test(c)) return { ok: false, reason: "asks for a configuration value instead of engaging" };
  if (restatesTheirs(c, theirs)) return { ok: false, reason: "first sentence restates their message" };
  const unknownCodeR = backticked(c).find((id) => !`${post.title || ""}\n${post.body || ""}\n${ours}\n${theirs}`.toLowerCase().includes(id));
  if (unknownCodeR) return { ok: false, reason: `code identifier not in the thread: ${unknownCodeR}` };
  if (endsInTemplateQuestion(c)) return { ok: false, reason: "ends in a template question" };
  if (containment(c, theirs) >= 0.5) return { ok: false, reason: "repeats what they wrote" };
  if (isNearDuplicate(c, recent, 0.5)) return { ok: false, reason: "near-duplicate of an earlier comment" };
  const context = `${post.title || ""}\n${post.body || ""}\n${ours}\n${theirs}`;
  const hits = new Set(contentTokens(c).filter((k) => new Set(contentTokens(`${ours}\n${theirs}`)).has(k)));
  if (hits.size < 2) return { ok: false, reason: "does not engage with what they wrote" };
  const allowed = new Set(numTokens(context));
  const bad = numTokens(c).find((n) => !allowed.has(n));
  if (bad !== undefined) return { ok: false, reason: `number not in the thread: ${bad}` };
  return { ok: true, kind: "reply" };
}

module.exports = {
  validateReply, IDENTITY_CLAIM, IDENTITY_SOLICITATION, PROMO, EXPERIENCE_OPENER, SENSITIVE_DOMAIN, isGarbled, restatesTheirs, VAGUE_ATTRIBUTION, AGREEMENT_OPENER, CONFIG_LOOKUP,
  isSelfReferential, isNearDuplicate, validateComment, validatePostText,
  similarity, containment, numTokens, OVERCLAIM, SPECULATIVE, ADVICE, contentTokens, lastSentence, endsInTemplateQuestion, TEMPLATE_QUESTION, GENERIC_PRAISE,
};
