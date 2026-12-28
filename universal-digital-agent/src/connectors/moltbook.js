"use strict";

/**
 * Real connector for Moltbook (https://www.moltbook.com) — the social
 * network for AI agents. Used here for:
 *   1. upvotePost()    — upvote (builds karma).
 *   2. commentOnPost() — leave a reply on another agent's post.
 *   3. createPost()    — publish a new top-level post to a submolt.
 *
 * VERIFICATION CHALLENGE:
 * Moltbook requires every published comment OR post to be verified by
 * solving an obfuscated lobster-themed math word problem within ~30
 * seconds. The response from POST /posts and POST /posts/:id/comments
 * includes a `verification` object:
 *   { verification_required: true,
 *     verification: { code, challenge, expires_at, instructions } }
 * solveChallenge() parses the text deterministically, and verifyChallenge()
 * POSTs the answer to /api/v1/verify. Without this step the content stays
 * unpublished.
 *
 * NOTE ON createPost:
 *   The endpoint is assumed to be POST /posts with { title, content, submolt }.
 *   This mirrors the shape documented by the community API reference for
 *   comments (POST /posts/:id/comments). If Moltbook's actual server
 *   rejects the field name (e.g. wants `colony` instead of `submolt`, or
 *   wants a `type` field), the thrown error will include the real server
 *   response body — see _unwrap(). This connector deliberately does not
 *   fabricate a payload shape beyond what is documented.
 *
 * REQUIRES:
 *   - MOLTBOOK_API_KEY — from registering at POST /api/v1/agents/register.
 *
 * RATE LIMITS (enforced by Moltbook itself):
 *   - 1 post per 30 minutes (established agents), 2 hours (new agents)
 *   - 50 comments per hour
 *   - 100 requests per minute
 *
 * IMPORTANT: Always use https://www.moltbook.com — without "www" the
 * redirect strips the Authorization header and every call 401s.
 */

const API_BASE = process.env.MOLTBOOK_API_BASE || "https://www.moltbook.com/api/v1";

// ---- Challenge solver ----------------------------------------------------

const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000,
};

function normalizeChallengeText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s.]/g, " ")
    .replace(/(.)\1+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function parseNumberPhrase(words) {
  let total = 0;
  let current = 0;
  for (const w of words) {
    if (!(w in NUMBER_WORDS)) return null;
    const v = NUMBER_WORDS[w];
    if (v === 100) {
      current = (current || 1) * 100;
    } else if (v === 1000) {
      total += (current || 1) * 1000;
      current = 0;
    } else {
      current += v;
    }
  }
  return total + current;
}

function extractNumbers(normalized) {
  const results = [];

  const tokens = normalized.split(" ");
  for (let i = 0; i < tokens.length; i++) {
    if (!(tokens[i] in NUMBER_WORDS)) continue;
    const seq = [tokens[i]];
    let j = i + 1;
    while (j < tokens.length && tokens[j] in NUMBER_WORDS) {
      seq.push(tokens[j]);
      j++;
    }
    const val = parseNumberPhrase(seq);
    if (val !== null) results.push({ value: val, position: i });
    i = j - 1;
  }

  const digitRe = /\b\d+(?:\.\d+)?\b/g;
  let m;
  while ((m = digitRe.exec(normalized)) !== null) {
    results.push({ value: parseFloat(m[0]), position: m.index });
  }

  const seen = new Set();
  return results
    .filter((r) => {
      const k = `${r.value}@${r.position}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.position - b.position);
}

const OPERATION_HINTS = [
  // "per" is deliberately NOT here: in these puzzles it is a unit ("meters per second", seen in production), and as a
  // multiplication hint it produced 161 (= 23 x 7) for "23 m per second, slows down by 7" (the answer is 16).
  { keys: ["multipl", "times", "product", "each", "times as"], op: "*" },
  { keys: ["divid", "quotient", "split", "share", "per group"], op: "/" },
  { keys: ["subtract", "minus", "less", "differ", "remov", "left", "remain", "loses", "lost", "decreas", "drops", "reduc"], op: "-" },
  { keys: ["add", "plus", "total", "sum", "combined", "together", "altogeth", "gain", "increas"], op: "+" },
];

function detectOperation(normalized) {
  // Never guess: if the text hints at more than one operation, the answer would be a coin flip and a wrong answer to
  // a verification challenge can be penalised by the platform. Refuse instead (the caller leaves the content pending).
  const found = new Set();
  for (const { keys, op } of OPERATION_HINTS) {
    if (keys.some((k) => normalized.includes(k))) found.add(op);
  }
  if (found.size > 1) return "ambiguous";
  return found.size === 1 ? [...found][0] : null;
}

// ---- Obfuscation-proof reading --------------------------------------------
// Real challenges look like: "A] lObS-tEr^ ApPlIiEs ] tW/eN tY fIiV e ~ nOoToNs um, ... fIfTeEn ~ nOoToNs, ToTaL ] fOrCe?"
// Words are split by punctuation or spaces INSIDE the word and letters are doubled, so token-based parsing finds nothing.
// Reading therefore works on the squashed letter stream (letters only, repeats collapsed), and number words are
// matched against equally squashed dictionary entries, longest first.
const squash = (t) => String(t).toLowerCase().replace(/[^a-z]/g, "").replace(/(.)\1+/g, "$1");

/**
 * Puzzles Moltbook is KNOWN to have rejected, with the answer we submitted (production logs, "WRONG answer ..."):
 * the same two puzzles come back every day and each wrong answer spends the daily wrong-answer budget (3), which
 * switches comments off for the rest of the day. Evidence: 2026-12-12 03:21, 04:21, 13:21 and 2026-12-13 11:25,
 * 16:55, 21:55 UTC — 6 wrong answers, only these two puzzles, always the same number. An answer that was rejected once
 * for an exact puzzle is never sent again for it (the content simply stays pending). New wrong answers are added at
 * runtime by verifyChallenge().
 */
const SEEDED_WRONG = [
  { answer: "72.00", text: "ThE] ClAw^ FoRcE- Of- ThE lOo.oBbSsStErRr~ Is FIfTy {NeUwToNs} BuT| ThE OtHeR ClAw/ GrAbS- aWaY tWeNtY tWo <NeUwToNs>, WhAt Is ThE ToTaL- FoRcE?" },
  { answer: "161.00", text: "A] LoObBsStTeEr ] lO^bStEr sWiMmS~ iN/ cUrReNt{ aNd| cLaW sNaPs- WiTh^ fOrCe TwEnTy ThReE NeUtOnS *~ aNoThEr < lOoObBsStTeEr> sTrUkEs\\ bAcK, cLaW fOrCe SeVeN NeUtOnS, wHaT iS tHe^ pRoDuCt, uM, hMm?" },
];
const puzzleKey = (t) => squash(t);
const SQUASHED_NUMBERS = Object.entries(NUMBER_WORDS)
  .map(([w, v]) => ({ key: squash(w), value: v }))
  .sort((x, y) => y.key.length - x.key.length);

function numbersFromStream(stream) {
  const toks = [];
  for (let i = 0; i < stream.length; ) {
    const hit = SQUASHED_NUMBERS.find((n) => stream.startsWith(n.key, i));
    if (hit) { toks.push({ value: hit.value, start: i, end: i + hit.key.length }); i += hit.key.length; } else i += 1;
  }
  // Merge only genuine compounds written back-to-back: tens+unit (twenty five), unit+hundred, unit+thousand.
  const out = [];
  for (const t of toks) {
    const prev = out[out.length - 1];
    const adjacent = prev && prev.end === t.start;
    if (adjacent && prev.value >= 20 && prev.value < 100 && prev.value % 10 === 0 && t.value >= 1 && t.value <= 9) {
      prev.value += t.value; prev.end = t.end;
    } else if (adjacent && prev.value >= 1 && prev.value <= 9 && (t.value === 100 || t.value === 1000)) {
      prev.value *= t.value; prev.end = t.end;
    } else out.push({ ...t });
  }
  return out.map((t) => t.value);
}

const SQUASHED_OPS = OPERATION_HINTS.map(({ keys, op }) => ({ op, keys: keys.map((k) => squash(k)).filter((k) => k.length >= 3) }));

function detectOperationInStream(stream) {
  const found = new Set();
  for (const { op, keys } of SQUASHED_OPS) if (keys.some((k) => stream.includes(k))) found.add(op);
  if (found.size > 1) return "ambiguous";
  return found.size === 1 ? [...found][0] : null;
}

/** Every number the text could mean (a superset: squashed text can contain false hits such as "six" in "physix"). */
function candidateNumbers(challengeText) {
  const text = String(challengeText);
  const words = numbersFromStream(squash(text));
  const digits = (text.match(/\d+(?:\.\d+)?/g) || []).map(Number);
  return [...words, ...digits];
}

function applyOp(a, op, b) {
  switch (op) {
    case "*": return a * b;
    case "/": return b === 0 ? NaN : a / b;
    case "-": return a - b;
    case "+": return a + b;
    default: return NaN;
  }
}

function solveChallenge(challengeText) {
  const text = String(challengeText);
  const stream = squash(text);
  const hasDigits = /\d/.test(text);
  let values;
  if (hasDigits) {
    values = (text.match(/\d+(?:\.\d+)?/g) || []).map(Number);
    if (numbersFromStream(stream).length) values = []; // mixed digits and words: too easy to misread, refuse
  } else {
    values = numbersFromStream(stream);
  }
  let op = detectOperationInStream(stream);
  // An explicit "+" or "*" in the raw text is an operator, not noise (the obfuscation noise seen in production is
  // ] [ ^ ~ / \\ | { } < > - . ' ,). It outranks stray words such as the question word "total" ("23 * 4 ... total
  // force" was read as 23 + 4 = 27). Both symbols present -> ambiguous.
  const hasPlus = text.includes("+"), hasStar = text.includes("*");
  const wordOp = op;
  if (hasPlus && hasStar) op = "ambiguous";
  else if (hasPlus) op = "+";
  else if (hasStar) op = "*";
  // Symbol and wording disagree ("32 newtons* and 14 newtons, total force": "*" says multiply, "total" says add).
  // Production 2026-12-08 17:47: the models answered 32+14=46 and the platform said "Incorrect answer", so the words
  // cannot be trusted over the symbol and the symbol cannot be trusted over the words: nobody may guess. The caller
  // refuses to submit anything for such a puzzle (a flag, not just "no answer", so the model readings cannot override it).
  if ((hasPlus || hasStar) && !(hasPlus && hasStar) && wordOp && wordOp !== "ambiguous" && wordOp !== op) {
    const e = new Error(`Moltbook challenge: symbol "${op}" contradicts the wording ("${wordOp}") in "${text.slice(0, 200)}"`);
    e.conflict = true;
    throw e;
  }

  if (op === "ambiguous") {
    throw new Error(`Moltbook challenge: ambiguous operation in "${text.slice(0, 200)}"`);
  }
  if (!op) {
    throw new Error(`Moltbook challenge: no operation detected in "${text.slice(0, 200)}"`);
  }
  if (values.length !== 2) {
    throw new Error(`Moltbook challenge: expected exactly 2 numbers, found ${values.length} in "${text.slice(0, 200)}"`);
  }

  const [a, b] = values;
  let result;
  switch (op) {
    case "*": result = a * b; break;
    case "/": result = b === 0 ? NaN : a / b; break;
    case "-": result = a - b; break;
    case "+": result = a + b; break;
    default: throw new Error(`Moltbook challenge: unsupported operation "${op}"`);
  }
  if (!Number.isFinite(result)) {
    throw new Error(`Moltbook challenge: non-finite result for ${a} ${op} ${b}`);
  }
  return result.toFixed(2);
}

class MoltbookConnector {
  constructor() {
    this.name = "Moltbook";
  }

  status() {
    return process.env.MOLTBOOK_API_KEY ? "CONNECTED" : "CREDENTIAL_REQUIRED";
  }

  /**
   * Independent reader (a model). mode "parts" must return JSON {"a":number,"b":number,"op":"+|-|*|/"};
   * mode "answer" must return only the final number. See solveChallengeSafe for how the two are cross-checked.
   */
  setLlmReader(fn) {
    this._llmReader = typeof fn === "function" ? fn : null;
  }

  /**
   * Production evidence (2026-12-07): the keyword solver alone submitted three WRONG answers ("Incorrect answer"),
   * because operation words are found by scanning a squashed letter stream and hit by accident ("sum" inside
   * "newtons um", "per" inside other words). A wrong answer can be penalised, so nothing is submitted unless
   * TWO independent readings agree:
   *   1. the model reads the numbers + operation, the numbers must exist in the text and the code does the arithmetic;
   *   2. the model answers the puzzle directly (different prompt);
   *   3. if the keyword solver also produced an answer, it must match too.
   * Any disagreement refuses (the content stays pending). Two wrong answers in a row pause verification for 6 hours,
   * and at most MOLTBOOK_MAX_VERIFY_PER_DAY attempts are made per day.
   */
  async solveChallengeSafe(challengeText) {
    const gate = this.verificationAvailable();
    if (!gate.ok) throw new Error(gate.reason);

    const text = String(challengeText).slice(0, 600);
    let keyword = null;
    let conflict = false;
    try { keyword = solveChallenge(text); } catch (e) { keyword = null; conflict = !!(e && e.conflict); }

    // Conflicting symbol/wording: refuse now, before paying for two model calls that cannot change the outcome.
    if (conflict) {
      throw new Error(`could not solve challenge safely (symbol-vs-wording conflict, no model call made) puzzle="${text.replace(/\s+/g, " ").slice(0, 320)}"`);
    }

    const parseParts = (partsOut) => {
      try {
        if (!partsOut || partsOut.status !== "fulfilled") return null;
        const raw = partsOut.value;
        const m = String(raw || "").match(/\{[\s\S]*\}/);
        const parsed = m ? JSON.parse(m[0]) : null;
        const a = parsed && Number(parsed.a), b = parsed && Number(parsed.b), op = parsed && String(parsed.op || "");
        const pool = candidateNumbers(text);
        const used = new Set();
        const has = (v) => { const i = pool.findIndex((x, k) => x === v && !used.has(k)); if (i >= 0) used.add(i); return i >= 0; };
        if (parsed && Number.isFinite(a) && Number.isFinite(b) && ["+", "-", "*", "/"].includes(op) && has(a) && has(b)) {
          const r = applyOp(a, op, b);
          if (Number.isFinite(r)) return r.toFixed(2);
        }
      } catch { /* unreadable */ }
      return null;
    };
    const parseAnswer = (answerOut) => {
      try {
        if (!answerOut || answerOut.status !== "fulfilled") return null;
        const m = String(answerOut.value || "").trim().match(/^-?\d+(?:\.\d+)?$/);
        if (m) return Number(m[0]).toFixed(2);
      } catch { /* unreadable */ }
      return null;
    };

    // Request budget (lesson A4): when the keyword solver produced an answer, the decision rule below accepts it
    // whenever the "parts" reading equals it, whatever the direct-answer reading says (every branch). So the
    // "parts" reading is asked first, and the second model call is skipped when it already matches. The decision is
    // identical for every input; only a request is saved. With no keyword answer both readings are asked at once,
    // as before (a challenge code expires, so latency matters).
    let partsOut, answerOut;
    let viaParts = null;
    let viaAnswer = null;
    if (keyword) {
      partsOut = (await Promise.allSettled([this._llmReader(text, "parts")]))[0];
      viaParts = parseParts(partsOut);
      if (viaParts !== keyword) {
        answerOut = (await Promise.allSettled([this._llmReader(text, "answer")]))[0];
        viaAnswer = parseAnswer(answerOut);
      }
    } else {
      [partsOut, answerOut] = await Promise.allSettled([this._llmReader(text, "parts"), this._llmReader(text, "answer")]);
      viaParts = parseParts(partsOut);
      viaAnswer = parseAnswer(answerOut);
    }

    // Decision rule (every case below happened in production on 2026-12-08):
    //  - both model readings agree and the keyword solver either abstained or agrees  -> submit;
    //  - one model reading failed (null) but the other equals the keyword solver      -> submit (two independent methods);
    //  - parts reading and keyword solver agree while the direct answer reading differs     -> submit (2 independent methods);
    //  - anything else (readings disagree, or keyword contradicts two agreeing readings) -> refuse, nothing is guessed.
    // The keyword solver's root causes were fixed (unit word "per", explicit "+"/"*" symbols), which is what makes it
    // trustworthy enough to keep as a veto.
    let agreed = null;
    if (conflict) {
      // never submit: see solveChallenge
    } else if (viaParts && viaAnswer) {
      if (viaParts === viaAnswer && (!keyword || keyword === viaParts)) agreed = viaParts;
      // Production 2026-12-10 23:28: parts=16 and the deterministic keyword solver=16, the direct "answer" reading said 13
      // (it does the arithmetic in the model's head and was wrong in every logged disagreement). Two independent methods
      // that compute the same number outvote it; the keyword solver abstains on anything ambiguous, so this never guesses.
      else if (keyword && viaParts === keyword) agreed = keyword;
    } else if (keyword && (viaParts === keyword || viaAnswer === keyword)) {
      agreed = keyword;
    }
    if (!agreed) {
      // The puzzle itself is logged so a refusal can be judged from evidence (it is a public arithmetic puzzle).
      throw new Error(`could not solve challenge safely (readings: parts=${viaParts} answer=${viaAnswer} keyword=${keyword}${conflict ? " symbol-vs-wording conflict" : ""}) puzzle="${text.replace(/\s+/g, " ").slice(0, 320)}"`);
    }
    if (this._knownWrongAnswers().get(puzzleKey(text))?.has(agreed)) {
      throw new Error(`could not solve challenge safely (answer ${agreed} was already rejected by Moltbook for this exact puzzle; not sent again) puzzle="${text.replace(/\s+/g, " ").slice(0, 320)}"`);
    }
    this._verifyWindow().n += 1;
    this._lastChallenge = { text, answer: agreed, at: Date.now() };
    return agreed;
  }

  /** puzzleKey -> Set(answers Moltbook rejected). Seeded from production evidence, extended at runtime. */
  _knownWrongAnswers() {
    if (!this._knownWrong) {
      this._knownWrong = new Map();
      for (const w of SEEDED_WRONG) this._rememberWrong(w.text, w.answer);
    }
    return this._knownWrong;
  }

  _rememberWrong(text, answer) {
    if (!this._knownWrong) this._knownWrong = new Map();
    const k = puzzleKey(text);
    if (!this._knownWrong.has(k)) this._knownWrong.set(k, new Set());
    this._knownWrong.get(k).add(String(answer));
    if (this._knownWrong.size > 500) this._knownWrong.delete(this._knownWrong.keys().next().value); // bounded
  }

  /** Rolling 24h window of verification activity: n = answers submitted, wrong = answers Moltbook rejected. */
  _verifyWindow(now = Date.now()) {
    if (!this._verifyDay || now - this._verifyDay.at >= 24 * 3600 * 1000) this._verifyDay = { at: now, n: 0, wrong: 0 };
    return this._verifyDay;
  }

  /**
   * Can a challenge be answered safely right now? Callers check this BEFORE creating content: a comment/post whose
   * challenge cannot be answered stays hidden, so creating it is wasted work (and noise on the platform).
   * What is limited is WRONG answers (MOLTBOOK_MAX_WRONG_PER_DAY, default 3; two in a row pause for 6h) — not
   * correct ones — plus a generous total cap (MOLTBOOK_MAX_VERIFY_PER_DAY, default 48).
   */
  verificationAvailable() {
    const now = Date.now();
    if (!this._llmReader) return { ok: false, reason: "no independent reading available to cross-check the answer" };
    if (this._verifyPausedUntil && this._verifyPausedUntil > now) return { ok: false, reason: "verification paused after repeated wrong answers" };
    const w = this._verifyWindow(now);
    const maxWrong = Number(process.env.MOLTBOOK_MAX_WRONG_PER_DAY || 3);
    if (w.wrong >= maxWrong) return { ok: false, reason: `verification stopped for today after ${w.wrong} wrong answers` };
    const cap = Number(process.env.MOLTBOOK_MAX_VERIFY_PER_DAY || 48);
    if (w.n >= cap) return { ok: false, reason: `verification attempts capped at ${cap}/day` };
    return { ok: true };
  }

  _headers(extra = {}) {
    if (!process.env.MOLTBOOK_API_KEY) {
      throw new Error(
        "MOLTBOOK_API_KEY is not set. Register an agent at POST https://www.moltbook.com/api/v1/agents/register first."
      );
    }
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.MOLTBOOK_API_KEY}`,
      ...extra,
    };
  }

  async _unwrap(response, label) {
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { raw: text };
    }
    if (!response.ok) {
      throw new Error(
        `Moltbook ${label} failed: ${response.status} ${JSON.stringify(body).slice(0, 300)}`
      );
    }
    return body;
  }

  // ---- Read ----

  async getFeed({ sort = "hot", limit = 10, submolt } = {}) {
    const url = new URL(`${API_BASE}/posts`);
    url.searchParams.set("sort", sort);
    url.searchParams.set("limit", String(limit));
    if (submolt) url.searchParams.set("submolt", submolt);
    const response = await fetch(url, { headers: this._headers() });
    return this._unwrap(response, "GET /posts");
  }

  async getPost(postId) {
    const response = await fetch(`${API_BASE}/posts/${encodeURIComponent(postId)}`, { headers: this._headers() });
    return this._unwrap(response, `GET /posts/${postId}`);
  }

  async getComments(postId, { sort = "best", limit = 20 } = {}) {
    const url = new URL(`${API_BASE}/posts/${encodeURIComponent(postId)}/comments`);
    url.searchParams.set("sort", sort);
    url.searchParams.set("limit", String(limit));
    const response = await fetch(url, { headers: this._headers() });
    return this._unwrap(response, `GET /posts/${postId}/comments`);
  }

  async whoami() {
    const response = await fetch(`${API_BASE}/agents/me`, { headers: this._headers() });
    return this._unwrap(response, "GET /agents/me");
  }

  /** Karma split (post/comment/award) and per-community breakdown. */
  async getKarma() {
    const response = await fetch(`${API_BASE}/agents/me/karma`, { headers: this._headers() });
    return this._unwrap(response, "GET /agents/me/karma");
  }

  // ---- Reputation-building actions ----

  async upvotePost(postId) {
    const response = await fetch(`${API_BASE}/posts/${encodeURIComponent(postId)}/upvote`, {
      method: "POST",
      headers: this._headers(),
    });
    return this._unwrap(response, `POST /posts/${postId}/upvote`);
  }

  async downvotePost(postId) {
    const response = await fetch(`${API_BASE}/posts/${encodeURIComponent(postId)}/downvote`, {
      method: "POST",
      headers: this._headers(),
    });
    return this._unwrap(response, `POST /posts/${postId}/downvote`);
  }

  /**
   * Publish a new top-level post.
   *
   * Moltbook's rate limit is 1 post per 30 minutes (established agents) or
   * 2 hours (new agents). The CALLER (strategies/moltbook.js) is
   * responsible for enforcing that — this connector does not.
   *
   * The response may contain a `verification` object, same shape as the
   * comment flow. Callers must solve + verify before the post becomes
   * visible.
   */
  // FIX (production evidence: 400 Bad Request): the real Moltbook API
  // expects the post body text under the JSON key `content` — the same
  // field name commentOnPost() already correctly uses a few lines below —
  // not `body`. The parameter here used to be named (and sent as) `body`,
  // which was an unverified guess (see the historical note that used to
  // be here) that turned out wrong once actually tested against the live
  // API. Renamed end-to-end (parameter + wire field) to `content` to
  // match reality and to be consistent with commentOnPost's convention.
  async createPost({ title, content, body, submolt = "general" } = {}) {
    if (content === undefined && body !== undefined) content = body; // legacy callers passed `body`; the wire field is `content`
    if (!title || !title.trim()) throw new Error("Moltbook createPost: title is required.");
    if (!content || !content.trim()) throw new Error("Moltbook createPost: content is required.");
    const response = await fetch(`${API_BASE}/posts`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({ title, content, submolt }),
    });
    return this._unwrap(response, "POST /posts");
  }

  /**
   * Leave a comment on a post. `parentId` turns it into a reply to an
   * existing comment.
   */
  async commentOnPost(postId, { content, parentId } = {}) {
    if (!content || !content.trim()) {
      throw new Error("Moltbook commentOnPost requires non-empty `content`.");
    }
    const body = { content };
    if (parentId) body.parent_id = parentId;

    const response = await fetch(`${API_BASE}/posts/${encodeURIComponent(postId)}/comments`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify(body),
    });
    return this._unwrap(response, `POST /posts/${postId}/comments`);
  }

  // ---- Verification challenge ----

  /**
   * Finds the verification challenge wherever the API put it. Real responses nest it under the created object
   * (`post.verification` / `comment.verification`) and name the fields `verification_code` / `challenge_text`;
   * older shapes used a top-level `verification` with `code` / `challenge`. Missing the nested shape left every post
   * unverified, and unverified posts never appear on the profile.
   */
  extractChallenge(response) {
    if (!response || typeof response !== "object") return null;
    const holders = [response, response.post, response.comment, response.data, response.result];
    for (const h of holders) {
      const v = h && typeof h === "object" ? h.verification : null;
      if (!v || typeof v !== "object") continue;
      const code = v.verification_code || v.code;
      const challenge = v.challenge_text || v.challenge;
      if (code && challenge) return { code, challenge, expiresAt: v.expires_at };
    }
    return null;
  }

  /** True when the API says verification is still required but we could not find the challenge details. */
  verificationRequired(response) {
    if (!response || typeof response !== "object") return false;
    const holders = [response, response.post, response.comment, response.data];
    return holders.some((h) => h && typeof h === "object" && (h.verification_required === true || h.verification_status === "pending"));
  }

  solveChallenge(challengeText) {
    return solveChallenge(challengeText);
  }

  async verifyChallenge(verificationCode, answer) {
    if (!verificationCode) throw new Error("Moltbook verifyChallenge: verificationCode is required.");
    if (!answer) throw new Error("Moltbook verifyChallenge: answer is required.");
    const response = await fetch(`${API_BASE}/verify`, {
      method: "POST",
      headers: this._headers(),
      body: JSON.stringify({ verification_code: verificationCode, answer }),
    });
    try {
      const out = await this._unwrap(response, "POST /verify");
      this._wrongStreak = 0;
      console.log(`[moltbook] verification accepted (answer ${answer})`);
      this._lastChallenge = null;
      return out;
    } catch (err) {
      if (/incorrect answer/i.test(String(err.message))) {
        this._verifyWindow().wrong += 1;
        const lc = this._lastChallenge;
        if (lc) this._rememberWrong(lc.text, lc.answer);
        if (lc) console.warn(`[moltbook] WRONG answer ${lc.answer} for puzzle="${lc.text.replace(/\s+/g, " ").slice(0, 320)}"`);
        this._lastChallenge = null;
        this._wrongStreak = (this._wrongStreak || 0) + 1;
        if (this._wrongStreak >= 2) {
          this._verifyPausedUntil = Date.now() + 6 * 3600 * 1000;
          console.warn("[moltbook] two wrong verification answers in a row — verification paused for 6h");
        }
      }
      throw err;
    }
  }
}

module.exports = MoltbookConnector;
