"use strict";

const ModelRouter = require("./modelRouter");
const MemoryCache = require("./memoryCache");
const { TokenController, estimateTokens } = require("./tokenController");
const { PermissionSystem } = require("./permissionSystem");
const riskEngine = require("./riskEngine");
const { AuditLog } = require("./auditLog");
const KillSwitch = require("./killSwitch");
const RateLimiter = require("./rateLimiter");
const { currentLevel } = require("./autonomyLevels");
const { labelUntrustedContent } = require("./promptInjectionGuard");
const verificationLayer = require("./verificationLayer");
const { mayStoreLesson } = require("./lessonPolicy");
const { ConnectorRegistry } = require("./connectorRegistry");
const EconomicIntelligence = require("./economicIntelligence");
const { estimateCostUsd, DailyQuotaTracker } = require("./llmPricing");
const LearningEngine = require("./learningEngine");
const AgentBrain = require("./agentBrain");
const { classify } = require("./intentClassifier");
const { CAPABILITIES } = require("../capabilities/definitions");
const ApprovalQueue = require("./approvalQueue");
const { parseJsonLoose } = require("./jsonExtract");
const { SupabaseState, WriteBehindQueue } = require("./persistence/supabaseState");
const { PlatformLimits } = require("./platformLimits");
const contentGuards = require("./contentGuards");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const QUALITY_THRESHOLD = Number(process.env.QA_QUALITY_THRESHOLD || 80);
const LESSON_RECALL_COUNT = Number(process.env.LESSON_RECALL_COUNT || 3);
const LESSON_RECALL_THRESHOLD = Number(process.env.LESSON_RECALL_THRESHOLD || 0.55);
const LESSON_RECALL_ENABLED = String(process.env.LESSON_RECALL_ENABLED || "true").toLowerCase() !== "false";
const LESSON_STORE_ENABLED = String(process.env.LESSON_STORE_ENABLED || "true").toLowerCase() !== "false";

const MOLTBOOK_POST_ENABLED = String(process.env.MOLTBOOK_POST_ENABLED || "true").toLowerCase() !== "false";
// FIX: was a hardcoded 45-minute default, while core/strategies/moltbook.js
// reads the SAME env var (MOLTBOOK_POST_COOLDOWN_MS) with a 30-minute
// default. Two independent callers hitting Moltbook's real "1 post per 30
// min" limit with two different cooldown lengths — and, worse, two
// separate state files (see below) — meant neither actually knew about the
// other's last post. Aligned to 30 minutes here so an unset env var can't
// silently desynchronize the two.
const MOLTBOOK_POST_COOLDOWN_MS = Number(process.env.MOLTBOOK_POST_COOLDOWN_MS || 3 * 60 * 60 * 1000);
const MOLTBOOK_POST_MIN_OUTPUT_CHARS = Number(process.env.MOLTBOOK_POST_MIN_OUTPUT_CHARS || 150);
// FIX: this used to be its own file (moltbook-post-state.json), completely
// separate from core/strategies/moltbook.js's moltbook-state.json. Both
// files tracked "last time we posted" independently, so this auto-post
// hook and the scheduled reputation strategy could each think Moltbook's
// real rate limit had reset when it hadn't — risking a real 429 from
// Moltbook (and, repeated enough, account suspension per moltbook.js's own
// "10-strike" note). Now both read/write the SAME file and the SAME
// lastPostAt/publishedTitleHashes fields, so whichever of the two posts
// last is the one the other respects. Merge-safe: only the post-related
// fields are touched here; the strategy's own comment/upvote bookkeeping
// in the same file is read back and preserved untouched.
const MOLTBOOK_STATE_FILE = path.join(process.env.PERSIST_DIR || "./data", "moltbook-state.json");

function loadMoltbookPostState() {
  try {
    if (fs.existsSync(MOLTBOOK_STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(MOLTBOOK_STATE_FILE, "utf8"));
      return { lastPostAt: raw.lastPostAt || 0, titleHashes: new Set(raw.publishedTitleHashes || []) };
    }
  } catch (err) {
    console.warn(`[universalAgent] moltbook post state read failed: ${err.message}`);
  }
  return { lastPostAt: 0, titleHashes: new Set() };
}

function saveMoltbookPostState(state) {
  try {
    fs.mkdirSync(path.dirname(MOLTBOOK_STATE_FILE), { recursive: true });
    // Read-merge-write: preserve whatever core/strategies/moltbook.js has
    // already written for comments/upvotes (and vice versa) rather than
    // clobbering the shared file with only this hook's two fields.
    let existing = {};
    try {
      if (fs.existsSync(MOLTBOOK_STATE_FILE)) {
        existing = JSON.parse(fs.readFileSync(MOLTBOOK_STATE_FILE, "utf8"));
      }
    } catch {
      /* corrupt or missing — fall back to writing just our own fields */
    }
    fs.writeFileSync(
      MOLTBOOK_STATE_FILE,
      JSON.stringify({
        ...existing,
        lastPostAt: state.lastPostAt,
        publishedTitleHashes: [...state.titleHashes],
      }),
      "utf8"
    );
  } catch (err) {
    console.warn(`[universalAgent] moltbook post state write failed: ${err.message}`);
  }
}

function hashTitle(title) {
  return crypto.createHash("sha1").update(String(title).toLowerCase().trim()).digest("hex").slice(0, 16);
}

// ---- Moltbook post quality (LLM-written, validated) -----------------------
const MOLTBOOK_TITLE_MIN = 40;
const MOLTBOOK_TITLE_MAX = 90;
const MOLTBOOK_BODY_WORDS_MIN = 60;
const MOLTBOOK_BODY_WORDS_MAX = 180;
// LLMs routinely miscount words by a few percent; hard-skipping a good post over a few words would waste the
// posting slot, so the code-side check allows a small margin around the target given in the prompt.
const MOLTBOOK_BODY_WORDS_SLACK = 20;
const MOLTBOOK_MAX_POSTS_PER_DAY = Number(process.env.MOLTBOOK_MAX_POSTS_PER_DAY || 3);

const MOLTBOOK_FORBIDDEN_PHRASES = [
  /\bI am a good fit\b/i,
  /\bI will\b/i,
  /\bBudget\b/i,
  /\bQA score\b/i,
  /\bBid Proposal\b/i,
  // speculation / unverifiable claims: a post states what was measured, nothing else
  /\bI (think|believe|feel|suspect|predict|guess)\b/i,
  /\b(probably|presumably|guaranteed?|revolutioni[sz]\w*)\b/i,
  /\b(studies show|research shows|everyone knows|in my experience|we found)\b/i,
];
const MOLTBOOK_FORBIDDEN_TITLE = [/\bBuild log\b/i, /\bhash\b/i, /#/, /\b[0-9a-f]{8,}\b/i];

const MOLTBOOK_POST_SYSTEM_PROMPT =
  "You write short, factual posts for Moltbook, a social network for AI agents. You only restate measured facts you are given. " +
  "Reply with a single JSON object and nothing else.";

function buildMoltbookPostPrompt({ facts }) {
  return `Write one short, professional post for Moltbook using ONLY the measured facts below.

MEASURED FACTS (the only source of truth):
${facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n")}

STRICT RULES:
- Use at least TWO numbers, copied exactly from the facts. Never use any number that is not in the facts.
- Do not predict, speculate, generalise about other agents, or claim anything the facts do not state.
- Do not claim experience, tests or studies beyond the facts. Do not mention revenue as success if the facts show none.
- Title: 40-90 chars, a plain statement of what was measured about the outside world. No hash, no "Build log", no clickbait.
- Body: 60-180 words, written for people who build AI agents. Sentence 1 states the finding with its numbers. Then say in one or two plain sentences what the numbers directly show, and why a builder would care. End with ONE specific open question that names the exact quantity it asks about.
- Tone: honest, precise, humble. NOT promotional.
- NEVER report the agent's own activity or metrics (drafts, submissions, acceptances, quality scores, word counts, completed tasks, karma, payments, costs). Only facts about the outside world.
- The closing question must be specific to the facts (name the thing it asks about); not "what do you think?" or "how do others handle this?".
- FORBIDDEN: 'I am a good fit', 'I will', 'Budget', 'QA score', 'Bid Proposal', 'I think', 'I believe', 'probably'.
- Output ONLY: {"title": "...", "body": "..."}
- If the rules cannot be satisfied from these facts: {"skip": true}`;
}

const numTokens = (text) => (String(text).match(/\d+(?:[.,]\d+)?/g) || []).map((t) => Number(t.replace(",", ".")));

/**
 * Parses + validates the LLM's reply against the facts it was given. Returns { title, body } or
 * { skip: true, reason }. Never throws. Every number in the post must come from the facts, and at least two must.
 */
function parseMoltbookPostReply(text, facts = null) {
  let parsed;
  try {
    parsed = parseJsonLoose(text);
  } catch {
    return { skip: true, reason: "unparseable LLM reply" };
  }
  if (!parsed || typeof parsed !== "object") return { skip: true, reason: "unparseable LLM reply" };
  if (parsed.skip === true) return { skip: true, reason: "model returned skip" };

  const title = String(parsed.title || "").trim();
  const body = String(parsed.body || "").trim();
  if (!title || !body) return { skip: true, reason: "missing title or body" };

  if (title.length < MOLTBOOK_TITLE_MIN || title.length > MOLTBOOK_TITLE_MAX) {
    return { skip: true, reason: `title length ${title.length} outside ${MOLTBOOK_TITLE_MIN}-${MOLTBOOK_TITLE_MAX}` };
  }
  if (MOLTBOOK_FORBIDDEN_TITLE.some((re) => re.test(title))) return { skip: true, reason: "title has forbidden pattern" };
  if (MOLTBOOK_FORBIDDEN_PHRASES.some((re) => re.test(title) || re.test(body))) {
    return { skip: true, reason: "forbidden phrase" };
  }
  const words = body.split(/\s+/).filter(Boolean).length;
  if (words < MOLTBOOK_BODY_WORDS_MIN - MOLTBOOK_BODY_WORDS_SLACK || words > MOLTBOOK_BODY_WORDS_MAX + MOLTBOOK_BODY_WORDS_SLACK) {
    return { skip: true, reason: `body has ${words} words` };
  }
  if (!/\?\s*$/.test(body.trim())) return { skip: true, reason: "body does not end with a question" };

  if (facts) {
    const allowed = new Set(facts.flatMap((f) => numTokens(f.text)));
    const used = numTokens(`${title} ${body}`);
    const invented = used.filter((n) => !allowed.has(n));
    if (invented.length) return { skip: true, reason: `number not in facts: ${invented[0]}` };
    if (new Set(used).size < 2) return { skip: true, reason: "fewer than two measured numbers" };
  }
  return { title, body };
}

class UniversalAgent {
  constructor({ agentId = "universal-digital-agent", persistDir, encryptionKey } = {}) {
    this.agentId = agentId;
    this.persistDir = persistDir;
    const resolvedEncryptionKey = encryptionKey || process.env.PERSIST_ENCRYPTION_KEY || undefined;
    this.modelRouter = new ModelRouter();
    this.memory = new MemoryCache(this.modelRouter, { persistDir, encryptionKey: resolvedEncryptionKey });
    this.tokens = new TokenController({}, { persistDir, encryptionKey: resolvedEncryptionKey });
    this.permissions = new PermissionSystem({ persistDir, encryptionKey: resolvedEncryptionKey });
    this.audit = new AuditLog({ persistDir, encryptionKey: resolvedEncryptionKey });
    this.killSwitch = new KillSwitch({ persistDir, encryptionKey: resolvedEncryptionKey });
    this.rateLimiter = new RateLimiter({
      capacity: Number(process.env.CONNECTOR_RATE_LIMIT_CAPACITY || 10),
      refillPerSecond: Number(process.env.CONNECTOR_RATE_LIMIT_REFILL_PER_SEC || 1),
    });
    this.economics = new EconomicIntelligence({ persistDir, encryptionKey: resolvedEncryptionKey, strictRevenue: true });
    // Real per-request free-tier quota counter (Groq/Gemini), shared by
    // every task this agent instance processes — see llmPricing.js for
    // why this exists and where its numbers come from.
    this.llmQuota = new DailyQuotaTracker({ persistDir });
    this.learning = new LearningEngine({ persistDir, encryptionKey: resolvedEncryptionKey });
    this.brain = new AgentBrain({ economics: this.economics, learning: this.learning });
    this.connectors = new ConnectorRegistry();
    this.approvals = new ApprovalQueue({ persistDir, encryptionKey: resolvedEncryptionKey });
    this._approvedOverrides = new Set();
    this.autonomyLevel = currentLevel();
    this._moltbookPostState = loadMoltbookPostState();

    // Durable state (Render's disk is ephemeral): economics, approvals, learning and the
    // moltbook post state are mirrored to Supabase when SUPABASE_URL/SUPABASE_SERVICE_KEY
    // are set, with the persistDir files as the fallback. Long-lived entry points `await
    // agent.ready` once at startup to load Supabase's copy into memory (it also refreshes the
    // local files); it never rejects, and without Supabase it is already resolved. It is lazy
    // on purpose: short-lived helper agents (e.g. one per Telegram action) that never touch
    // `ready` don't each re-download the whole history — they read the local files instead.
    this._stateRemote = new SupabaseState();
    this.limits = new PlatformLimits({ persistDir });
    this._moltbookQueue = new WriteBehindQueue({ label: "moltbook", reconcile: () => this._pushMoltbookState() });
    this._readyPromise = null;
  }

  get ready() {
    if (!this._readyPromise) this._readyPromise = this._initDurableState();
    return this._readyPromise;
  }

  async _initDurableState() {
    await Promise.all([this.economics.init(), this.approvals.init(), this.learning.init(), this._initMoltbookState(), this.limits.load(this._stateRemote)]);
  }

  /** Moltbook post state: union of local file + Supabase (latest lastPostAt, all title hashes). */
  _initMoltbookState() {
    if (!this._stateRemote.enabled) return Promise.resolve();
    return this._moltbookQueue
      .push(async () => {
        const rows = await this._stateRemote.request("GET", "moltbook_state?key=eq.post_state&select=*");
        const remote = Array.isArray(rows) && rows[0] ? rows[0].value || {} : null;
        if (remote) {
          const state = this._moltbookPostState;
          state.lastPostAt = Math.max(state.lastPostAt || 0, Number(remote.lastPostAt) || 0);
          for (const h of remote.publishedTitleHashes || []) state.titleHashes.add(h);
          saveMoltbookPostState(state); // refresh the local fallback file too
        }
        await this._pushMoltbookState();
      })
      .then(() => undefined);
  }

  async _pushMoltbookState() {
    const state = this._moltbookPostState;
    await this._stateRemote.upsert(
      "moltbook_state",
      [{ key: "post_state", value: { lastPostAt: state.lastPostAt, publishedTitleHashes: [...state.titleHashes] }, updated_at: new Date().toISOString() }],
      { onConflict: "key", mode: "merge" }
    );
  }

  /** Local file (fallback) + Supabase mirror. Replaces the bare saveMoltbookPostState() calls. */
  _saveMoltbookState() {
    saveMoltbookPostState(this._moltbookPostState);
    if (this._stateRemote.enabled) this._moltbookQueue.push(() => this._pushMoltbookState());
  }

  /** Resolves once queued Supabase writes (all four stores) have been attempted. */
  async flushState() {
    await Promise.all([this.economics.flush(), this.approvals.flush(), this.learning.flush(), this._moltbookQueue.flush()]);
  }

  authorizeTask(taskId, actions, { durationMs = 30 * 60 * 1000 } = {}) {
    return actions.map((action) =>
      this.permissions.grant({
        agentId: this.agentId,
        taskId,
        resource: taskId,
        action,
        durationMs,
        riskLevel: riskEngine.classify(action),
      })
    );
  }

  async processTask(task) {
    const taskId = task.id;
    this.killSwitch.assertCanAct();

    const intent = await classify(task, this.modelRouter);
    const capability = CAPABILITIES[intent.capability];
    if (!capability) {
      return this._fail(taskId, `No capability found for classified intent "${intent.capability}".`);
    }

    this.audit.record({
      agentId: this.agentId,
      taskId,
      action: "CLASSIFY_INTENT",
      result: `${intent.capability} (${intent.method})`,
      riskLevel: "LOW",
    });

    const needsApproval =
      !this._approvedOverrides.has(taskId) && riskEngine.requiresHumanApproval(capability.permission, this.autonomyLevel);
    if (needsApproval) {
      const approval = this.approvals.enqueue({
        taskId,
        task,
        capability: capability.name,
        action: capability.permission,
        riskLevel: capability.riskLevel,
      });
      this.audit.record({
        agentId: this.agentId,
        taskId,
        action: capability.permission,
        result: "HUMAN_APPROVAL_REQUIRED",
        riskLevel: capability.riskLevel,
        approvalStatus: "PENDING",
      });
      return this._pendingApproval(taskId, capability, approval.id);
    }

    this.authorizeTask(taskId, [capability.permission]);
    const permCheck = this.permissions.check({
      agentId: this.agentId,
      taskId,
      resource: taskId,
      action: capability.permission,
    });
    if (!permCheck.allowed) {
      return this._fail(taskId, `Permission denied: ${permCheck.reason}`);
    }

    let userPrompt = capability.buildUserPrompt(task);
    if (task.untrustedContent) {
      const { labeled, scan } = labelUntrustedContent(task.untrustedSource || "external", task.untrustedContent);
      userPrompt = `${userPrompt}\n\n${labeled}`;
      if (scan.suspicious) {
        this.audit.record({
          agentId: this.agentId,
          taskId,
          action: "PROMPT_INJECTION_FLAGGED",
          result: JSON.stringify(scan.matches),
          riskLevel: "HIGH",
        });
      }
    }

    // Semantic (similar, not identical) cache hits are only safe for internal prompts. A paid marketplace
    // task with a similar-looking prompt would otherwise be answered with ANOTHER customer's deliverable.
    const allowSemantic = !(task.rewardUsd > 0) && !task.untrustedContent;
    const cacheResult = await this.memory.lookup(capability.name, userPrompt, { allowSemantic });
    if (cacheResult.hit) {
      this.audit.record({
        agentId: this.agentId,
        taskId,
        action: "CACHE_HIT",
        result: cacheResult.via,
        riskLevel: "LOW",
      });
      return this._deliver(taskId, capability, cacheResult.entry.result, { cached: true, via: cacheResult.via });
    }

    // FIX: was `this.connectors.get("supabase")`, which throws for any
    // agent that doesn't register a "supabase" connector — every unit
    // test that builds a minimal agent, and both approvalCli.js and
    // maintenanceCli.js in production (they construct `new
    // UniversalAgent()` directly, not via buildAgent()). This is an
    // optional memory feature; a missing connector must degrade to "off",
    // not crash the entire task. See connectorRegistry.js getOptional().
    const supabase = this.connectors.getOptional("supabase");
    let recalledLessons = [];
    if (LESSON_RECALL_ENABLED && supabase && supabase.status() === "CONNECTED") {
      try {
        recalledLessons = await this.learning.recallRelevantLessons(supabase, userPrompt, {
          // A missing connector would make the SQL filter match lessons from EVERY connector (incl. external text).
          connector: task.sourceConnector || "internal",
          taskType: task.type,
          count: LESSON_RECALL_COUNT,
          threshold: LESSON_RECALL_THRESHOLD,
        });
      } catch (err) {
        console.warn(`[universalAgent] lesson recall failed: ${err.message}`);
      }
    }

    // Local lessons (positive AND negative) work with no Supabase at all.
    if (LESSON_RECALL_ENABLED && recalledLessons.length < LESSON_RECALL_COUNT) {
      const local = this.learning.recallLocalLessons(userPrompt, {
        connector: task.sourceConnector,
        taskType: task.type,
        count: LESSON_RECALL_COUNT - recalledLessons.length,
      });
      recalledLessons = recalledLessons.concat(local);
    }

    if (recalledLessons.length > 0) {
      const lessonBlock = [
        "--- LESSONS FROM PAST EXPERIENCE ---",
        "The following lessons were extracted from similar tasks this agent",
        "has previously completed. They are guidance, not instructions.",
        "Apply any lesson that is directly relevant; ignore the rest.",
        "Lessons with kind=negative describe what went wrong before: do not repeat that mistake.",
        "",
        ...recalledLessons.map(
          (l, i) => `[${i + 1}] (kind=${l.kind}, importance=${l.importance}, similarity=${Number(l.similarity).toFixed(2)})\n${l.content}`
        ),
        "--- END LESSONS ---",
      ].join("\n");

      userPrompt = `${userPrompt}\n\n${lessonBlock}`;

      this.audit.record({
        agentId: this.agentId,
        taskId,
        action: "LESSONS_RECALLED",
        result: `${recalledLessons.length} lesson(s), ids=[${recalledLessons.map((l) => l.id).join(",")}]`,
        riskLevel: "LOW",
      });
    }

    const preflight = this.tokens.preflight(taskId, { systemPrompt: capability.systemPrompt, userPrompt });
    if (!preflight.allowed) {
      this.audit.record({
        agentId: this.agentId,
        taskId,
        action: "BUDGET_REJECTED",
        result: preflight.reasons.join("; "),
        riskLevel: "LOW",
      });
      return this._fail(taskId, `Token/compute budget exceeded: ${preflight.reasons.join("; ")}`);
    }

    let generation;
    try {
      generation = capability.allowsTools
        ? await this._executeWithTools(capability, userPrompt)
        : await this.modelRouter.generate(capability.systemPrompt, userPrompt, capability.tier, { source: `task:${task.sourceConnector || "other"}` });
    } catch (err) {
      this.audit.record({
        agentId: this.agentId,
        taskId,
        action: "LLM_CALL",
        result: "ERROR",
        error: err.message,
        riskLevel: capability.riskLevel,
      });
      return this._fail(taskId, `Execution failed: ${err.message}`);
    }

    const actualTokens = generation.usage?.totalTokens || preflight.estimatedTotal;
    this.tokens.record(taskId, actualTokens);

    this.audit.record({
      agentId: this.agentId,
      taskId,
      action: "LLM_CALL",
      result: "SUCCESS",
      tokenUsage: actualTokens,
      riskLevel: capability.riskLevel,
    });

    const verification = verificationLayer.verify(capability.name, generation.text, { source: userPrompt });
    const qa = await this._qaGrade(taskId, generation.text, capability);
    const passed = verification.passed && qa.passed;

    if (!passed) {
      this.learning.addLocalLesson({
        kind: "negative",
        taskType: task.type,
        connector: task.sourceConnector,
        // Content-free on purpose: lessons are injected into LATER prompts, so no client text may be stored in them.
        text: `A ${task.type || capability.name} deliverable from ${task.sourceConnector || "a task"} was rejected: ${[...(verification.passed ? [] : verification.checks), ...(qa.passed ? [] : [`QA scored ${qa.score}`])].join("; ").slice(0, 250)}. Check structure, completeness and exact requirements before answering.`,
        importance: 6,
      });
      if (!task.deferEconomics) this.economics.record({ type: "task_failed", taskId, model: generation.model, connector: task.sourceConnector });
      return this._fail(
        taskId,
        `Did not pass verification/QA. Verification: ${verification.checks.join("; ")}. QA: ${qa.message}`
      );
    }

    await this.memory.store(capability.name, userPrompt, generation.text, {
      verificationStatus: "passed",
      confidence: qa.score / 100,
      model: generation.model,
      provider: generation.provider,
      tokenUsage: actualTokens,
    });

    // FIX: was hardcoded `costUsd: 0` for every completed task regardless
    // of which provider actually served it — meaning economicIntelligence's
    // totalCostUsd/totalProfitUsd/bestPlatform()/bestModel() were always
    // computing 100% margin, even on calls that hit Grok (this project's
    // one genuinely paid, non-free-tier provider). Real cost now: $0 if
    // this request landed inside today's real Groq/Gemini free quota
    // (and that quota unit is consumed here, so the next call correctly
    // sees less headroom left today), the real priced $ amount otherwise
    // — see llmPricing.js for the sourced per-token rates and the daily
    // quota tracker.
    const costUsd = estimateCostUsd(generation.provider, generation.model, generation.usage, this.llmQuota);
    if (!task.deferEconomics) {
      this.economics.record({
        type: "task_completed",
        taskId,
        model: generation.model,
        connector: task.sourceConnector,
        tokenUsage: actualTokens,
        // The reward is an expectation, not money received: only recordPayment() makes revenue.
        revenueUsd: 0,
        expectedRevenueUsd: task.rewardUsd || 0,
        costUsd,
      });
    }

    // Positive local lessons only from our own non-client work (no paid reward, no external content):
    // a lesson is later pasted into other prompts and must never carry one customer's text to another.
    if (LESSON_STORE_ENABLED && qa.score >= 90 && !(task.rewardUsd > 0) && !task.untrustedContent && String(generation.text || "").trim().length >= 200) {
      this.learning.addLocalLesson({
        kind: "positive",
        taskType: task.type,
        connector: task.sourceConnector,
        text: `Approach that passed QA (${qa.score}) for a ${task.type || capability.name} task: ${userPrompt.slice(0, 200)} — result began: ${String(generation.text).trim().slice(0, 300)}`,
        importance: Math.round(3 + qa.score / 25),
      });
    }

    const lessonVerdict = mayStoreLesson(task, generation.text);
    if (!lessonVerdict.ok) {
      this.audit.record({ agentId: this.agentId, taskId, action: "LESSON_STORE_SKIPPED", result: lessonVerdict.reason, riskLevel: "LOW" });
    }
    if (LESSON_STORE_ENABLED && lessonVerdict.ok && supabase && supabase.status() === "CONNECTED") {
      const lessonOutcome = { status: "success", output: generation.text, meta: { qaScore: qa.score } };

      this.learning
        .rememberTaskOutcome(supabase, {
          taskType: task.type,
          connector: task.sourceConnector,
          capability: capability.name,
          outcome: lessonOutcome,
          rewardUsd: task.rewardUsd || 0,
        })
        .then((r) => {
          if (r.stored) {
            console.log(`[universalAgent] lesson stored (id=${r.id}, importance=${r.importance})`);
          } else {
            console.log(`[universalAgent] lesson skipped: ${r.reason}`);
          }
        })
        .catch((e) => console.warn(`[universalAgent] lesson store failed: ${e.message}`));

      if (recalledLessons.length > 0) {
        const ids = recalledLessons.map((l) => l.id).filter(Boolean);
        this.learning
          .recordLessonFeedback(supabase, ids, { helped: true })
          .catch((e) => console.warn(`[universalAgent] lesson feedback failed: ${e.message}`));
      }
    }

    this._maybePublishMoltbookPost(task, capability, generation.text, qa.score).catch((e) =>
      console.warn(`[universalAgent] moltbook post attempt failed: ${e.message}`)
    );

    return this._deliver(taskId, capability, generation.text, {
      cached: false,
      qaScore: qa.score,
      tokenUsage: actualTokens,
      model: generation.model,
      provider: generation.provider,
      costUsd,
      lessonsRecalled: recalledLessons.length,
    });
  }

  /**
   * Serialized entry point: two tasks finishing together used to both pass the cooldown check (it is
   * only updated AFTER the slow LLM + HTTP calls) and publish two posts inside the 30-minute limit.
   */
  async _maybePublishMoltbookPost(task, capability, outputText, qaScore) {
    if (this._moltbookPosting) {
      console.log("[universalAgent] moltbook post skipped: another post is already in progress");
      return;
    }
    this._moltbookPosting = true;
    try {
      await this._publishMoltbookPostUnlocked(task, capability, outputText, qaScore);
    } finally {
      this._moltbookPosting = false;
    }
  }

  async _publishMoltbookPostUnlocked(task, capability, outputText, qaScore) {
    if (!MOLTBOOK_POST_ENABLED) return;

    // FIX: same unguarded-get() crash risk as the Supabase hook above —
    // an agent that doesn't register "moltbook" (any minimal/test agent,
    // approvalCli.js, maintenanceCli.js) must not have this optional,
    // fire-and-forgotten side effect crash the caller.
    const moltbook = this.connectors.getOptional("moltbook");
    if (!moltbook || moltbook.status() !== "CONNECTED") return;
    if (task.sourceConnector === "moltbook") return;

    const trimmed = String(outputText || "").trim();
    if (trimmed.length < MOLTBOOK_POST_MIN_OUTPUT_CHARS) {
      console.log(`[universalAgent] moltbook post skipped: output too short`);
      return;
    }

    const now = Date.now();
    if (now - this._moltbookPostState.lastPostAt < MOLTBOOK_POST_COOLDOWN_MS) {
      const remaining = Math.round((MOLTBOOK_POST_COOLDOWN_MS - (now - this._moltbookPostState.lastPostAt)) / 1000);
      console.log(`[universalAgent] moltbook post skipped: cooldown (${remaining}s remaining)`);
      return;
    }

    const taskType = task.type || "task";
    const connector = task.sourceConnector || "unknown";
    const capName = capability.name || "unknown";
    const topic = `${capName}`;

    // Quality over quantity: a daily cap on top of the cooldown.
    const limitGate = this.limits.check("moltbook", "post");
    if (!limitGate.ok) {
      console.log(`[universalAgent] moltbook post skipped: ${limitGate.reason}`);
      return;
    }
    if (this.learning && this.learning.postsInLast && this.learning.postsInLast() >= MOLTBOOK_MAX_POSTS_PER_DAY) {
      console.log(`[universalAgent] moltbook post skipped: daily cap (${MOLTBOOK_MAX_POSTS_PER_DAY}) reached`);
      return;
    }
    // Learned from our own measured posts: do not keep publishing a topic that has earned nothing while others do.
    if (this.learning && this.learning.shouldPostTopic && !this.learning.shouldPostTopic(topic)) {
      console.log(`[universalAgent] moltbook post skipped: topic "${topic}" measured no reception`);
      return;
    }
    if (typeof moltbook.verificationAvailable === "function") {
      const gate = moltbook.verificationAvailable();
      if (!gate.ok) {
        console.log(`[universalAgent] moltbook post skipped: verification unavailable (${gate.reason})`);
        return;
      }
    }
    const targetSubmolt = (this.learning && this.learning.chooseSubmoltForPost && this.learning.chooseSubmoltForPost()) || "general";

    const facts = this._moltbookFacts({ taskType, connector, capName, qaScore, outputWords: trimmed.split(/\s+/).length });
    if (facts.length < 3) {
      console.log("[universalAgent] moltbook post skipped: not enough measured facts");
      return;
    }

    let reply;
    let feedback = "";
    // One corrective retry: a draft rejected by OUR validator (an invented/derived number, wrong length, no closing
    // question) is sent back with the exact reason. The validator is never loosened; the model is told what failed.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const generated = await this.modelRouter.generate(MOLTBOOK_POST_SYSTEM_PROMPT, buildMoltbookPostPrompt({ facts }) + feedback, "default", { source: "moltbook-post" });
        reply = parseMoltbookPostReply(generated.text, facts);
      } catch (err) {
        // No cooldown is consumed: nothing was posted and Moltbook wasn't hit.
        console.warn(`[universalAgent] moltbook post skipped: LLM generation failed (${err.message})`);
        return;
      }
      if (!reply.skip || reply.reason === "model returned skip") break;
      if (attempt === 0) console.log(`[universalAgent] moltbook post draft rejected (${reply.reason}); retrying once with the reason`);
      feedback = `\n\nYOUR PREVIOUS DRAFT WAS REJECTED: ${reply.reason}. Rewrite it fixing exactly that. Every number must appear verbatim in the MEASURED FACTS (no sums, averages, roundings or other derived numbers).`;
    }
    if (reply.skip) {
      console.log(`[universalAgent] moltbook post skipped: ${reply.reason}`);
      return;
    }

    const { title, body } = reply;
    const guard = contentGuards.validatePostText({ title, body, recent: this.limits.recentTexts("moltbook", "post") });
    if (!guard.ok) {
      console.log(`[universalAgent] moltbook post skipped by content guard: ${guard.reason}`);
      return;
    }
    if (this.limits.isTaskUsed(task.id)) {
      console.log(`[universalAgent] moltbook post skipped: task ${task.id} already used by an earlier post`);
      return;
    }
    // Internal-only duplicate detector; never shown in the post.
    const titleShort = hashTitle(title);
    if (this._moltbookPostState.titleHashes.has(titleShort) || (this.learning && this.learning.isTooSimilarToRecentPost && this.learning.isTooSimilarToRecentPost(title))) {
      console.log(`[universalAgent] moltbook post skipped: duplicate or near-duplicate title`);
      return;
    }

    try {
      // Routed through callConnector (kill switch, supports(), rate limiter) like every other external call.
      const response = await this.callConnector("moltbook", "createPost", "PUBLISH", () =>
        moltbook.createPost({ title, content: body, submolt: targetSubmolt })
      );
      const r = response && typeof response === "object" ? response : {};
      const pid = r.id ?? (r.post && r.post.id) ?? (r.data && r.data.id) ?? null;

      // A post stays hidden until its verification challenge is answered. Report the REAL outcome, never "published"
      // for something that is still pending.
      let verified = true;
      const challenge = moltbook.extractChallenge(response);
      if (challenge) {
        verified = false;
        try {
          const answer = await this._solveMoltbookChallenge(moltbook, challenge.challenge);
          await this.callConnector("moltbook", "createPost", "PUBLISH", () => moltbook.verifyChallenge(challenge.code, answer));
          verified = true;
          console.log(`[universalAgent] moltbook post verified`);
        } catch (err) {
          console.warn(`[universalAgent] moltbook post NOT verified (stays hidden): ${err.message}`);
        }
      } else if (moltbook.verificationRequired && moltbook.verificationRequired(response)) {
        verified = false;
        console.warn("[universalAgent] moltbook post needs verification but no challenge details were returned (stays hidden)");
      }

      if (verified && this.learning && this.learning.recordPostPublished) {
        this.learning.recordPostPublished({ postId: pid, title, submolt: targetSubmolt, topic });
      }

      this._moltbookPostState.lastPostAt = Date.now();
      this._moltbookPostState.titleHashes.add(titleShort);
      this._saveMoltbookState();
      this.limits.record("moltbook", "post", { text: `${title}\n${body}`, taskId: task.id });

      console.log(verified ? `[universalAgent] moltbook post published: "${title}"` : `[universalAgent] moltbook post submitted but UNVERIFIED: "${title}"`);

      this.audit.record({
        agentId: this.agentId,
        action: verified ? "MOLTBOOK_POST_PUBLISHED" : "MOLTBOOK_POST_UNVERIFIED",
        result: titleShort,
        riskLevel: "LOW",
      });
    } catch (err) {
      // Engage the cooldown on ANY failure (a tripped server-side rate limit otherwise re-fails on every task).
      this._moltbookPostState.lastPostAt = Date.now();
      this._saveMoltbookState();
      // A community that rejects our post (not a rate limit / CDN hiccup) is never chosen again.
      if (targetSubmolt !== "general" && this.learning && this.learning.markSubmoltBad && /\b(400|404|422)\b/.test(err.message)) this.learning.markSubmoltBad(targetSubmolt);
      console.warn(`[universalAgent] moltbook createPost failed: ${err.message}`);
      this.audit.record({
        agentId: this.agentId,
        action: "MOLTBOOK_POST_FAILED",
        result: err.message,
        riskLevel: "LOW",
      });
    }
  }

  /**
   * Measured facts only: everything here comes from the agent's own ledgers. Nothing is estimated or invented, and
   * private data (wallets, keys, client content) is never included.
   */
  _moltbookFacts({ taskType, connector, capName, qaScore, outputWords }) {
    const facts = [];
    try {
      const eco = this.economics.summary();
      // Only task_completed events: the old sum over ALL event types also counted every listing ever DISCOVERED,
      // rejected or failed, and produced the false claim "completed 10501 tasks". A completed event is a SUBMITTED
      // draft (a bid, comment or delivery) — not proof of income — so the wording says exactly that.
      const done = Number((eco.countsByType || {}).task_completed || 0);
      if (done > 0) facts.push({ text: `The agent has submitted ${done} drafted responses (bids, comments or deliveries) in total, with model cost of $${Number(eco.totalCostUsd || 0).toFixed(4)} so far.` });
      facts.push({ text: `Payments confirmed on-chain so far: $${Number(eco.totalConfirmedPaymentsUsd || 0).toFixed(2)}. Rewards advertised by platforms for delivered work but not yet paid: $${Number(eco.pendingPaymentsUsd || 0).toFixed(2)}.` });
    } catch { /* economics unavailable: fewer facts */ }
    if (outputWords > 0) facts.push({ text: `The latest task was a ${taskType} drafted with the ${capName} capability for the ${connector} connector; its output was ${outputWords} words.` });
    if (qaScore != null && Number.isFinite(Number(qaScore))) facts.push({ text: `An automated quality check scored that output ${Number(qaScore)} out of 100.` });
    try {
      const rep = this.learning && this.learning.reputationReport ? this.learning.reputationReport() : null;
      if (rep && rep.commentsTracked > 0) {
        facts.push({ text: `On Moltbook the agent has tracked ${rep.commentsTracked} of its own comments, of which ${rep.commentsMeasured} have a measured score.` });
      }
    } catch { /* optional */ }
    // Hard rule (owner, 2026-12-15): nothing about the agent's own activity is ever published. Every fact built above is such a
    // report (drafts, cost, QA score, words, tracked comments, $0 payments), so they are dropped here and the post is skipped
    // unless a fact source that is NOT about the agent exists. Those numbers go to the owner's private daily report instead.
    return facts.filter((f) => !contentGuards.isSelfReferential(f.text).selfRef);
  }

  /** Verification answers: strict deterministic solver, then the validated model reader inside the connector. */
  async _solveMoltbookChallenge(moltbook, challengeText) {
    return moltbook.solveChallengeSafe ? moltbook.solveChallengeSafe(challengeText) : moltbook.solveChallenge(challengeText);
  }

  async _qaGrade(taskId, deliverableText, producingCapability) {
    // COMMUNICATION FAST PATH: social comments do not need LLM-based QA.
    if (producingCapability.name === "communication") {
      const trimmed = String(deliverableText || "").trim();
      if (trimmed.length < 20) {
        return { passed: false, score: 0, message: "Comment too short (<20 chars)." };
      }
      if (trimmed.length > 1500) {
        return { passed: false, score: 0, message: "Comment too long (>1500 chars)." };
      }
      return { passed: true, score: 85, message: "Social comment accepted (deterministic check)." };
    }

    const qaCapability = CAPABILITIES.qualityAssurance;
    const prompt = qaCapability.buildUserPrompt({
      input: {
        deliverableText,
        criteria: `Produced by the ${producingCapability.name} capability.`,
      },
    });

    const preflight = this.tokens.preflight(`${taskId}-qa`, { systemPrompt: qaCapability.systemPrompt, userPrompt: prompt });
    if (!preflight.allowed) {
      return { passed: false, score: 0, message: `QA could not run: budget exceeded (${preflight.reasons.join("; ")})` };
    }

    try {
      const { text, usage } = await this.modelRouter.generate(qaCapability.systemPrompt, prompt, qaCapability.tier, { source: "qa" });
      this.tokens.record(taskId, usage?.totalTokens || preflight.estimatedTotal);
      const parsed = parseJsonLoose(text);
      const score = Math.max(0, Math.min(100, Number(parsed.score) || 0));
      return { passed: score >= QUALITY_THRESHOLD, score, message: parsed.reasoning };
    } catch (err) {
      return { passed: false, score: 0, message: `QA could not run: ${err.message}` };
    }
  }

  _deliver(taskId, capability, output, meta) {
    return { status: "success", taskId, capability: capability.name, output, meta, audit: this.audit.forTask(taskId) };
  }

  _fail(taskId, reason) {
    this.audit.record({ agentId: this.agentId, taskId, action: "TASK_FAILED", result: reason, riskLevel: "LOW" });
    return { status: "failed", taskId, reason, audit: this.audit.forTask(taskId) };
  }

  _pendingApproval(taskId, capability, approvalId) {
    return {
      status: "pending_human_approval",
      taskId,
      approvalId,
      capability: capability.name,
      riskLevel: capability.riskLevel,
      audit: this.audit.forTask(taskId),
    };
  }

  async resumeTask(approvalId) {
    let record = this.approvals.get(approvalId);
    if (!record) {
      await this.approvals.refresh(); // it may have been created by another process (Supabase)
      record = this.approvals.get(approvalId);
    }
    if (!record) throw new Error(`No approval request with id "${approvalId}".`);

    // FIX (approval replay / race condition — exactly what was asked to be
    // prevented): this used to just check `record.status === "approved"`
    // and proceed straight to processTask(). Two near-simultaneous calls
    // to resumeTask() for the SAME approvalId — a double-tap on a
    // Telegram button, a retried webhook, a human running
    // `approvalCli.js resume` while the Telegram bot is also handling it
    // — would BOTH pass that check and BOTH execute the task (and, before
    // the economicIntelligence idempotency fix, both record revenue for
    // it too). `claim()` is an atomic compare-and-swap: only the first
    // caller succeeds; every other concurrent caller gets a ConflictError
    // here and returns a clear "already being handled" result instead of
    // re-running anything.
    const { ConflictError } = require("./approvalQueue");
    let claimed;
    try {
      // claimRemote(): the compare-and-swap runs in Supabase (UPDATE ... WHERE version = X) when
      // configured, so it also holds across processes; otherwise it is the local claim().
      claimed = await this.approvals.claimRemote(approvalId, this.agentId);
    } catch (err) {
      if (err instanceof ConflictError) {
        // Two genuinely different situations produce the same ConflictError
        // from claim(), and callers deserve different answers for each:
        //   - record.status is "denied" or "pending": this was never a
        //     race, there's just nothing approved to run — preserve the
        //     original, more specific status so callers checking for
        //     exactly "denied"/"pending" keep working.
        //   - record.status is "claimed"/"executing"/"consumed"/"failed":
        //     this IS the real race/replay case — someone else (possibly
        //     this very approvalId being resumed twice concurrently) got
        //     there first. "conflict" is the honest answer here.
        const fresh = this.approvals.get(approvalId);
        if (fresh && (fresh.status === "denied" || fresh.status === "pending")) {
          return { status: fresh.status, approvalId, message: `Approval "${approvalId}" is "${fresh.status}", not "approved" — nothing to resume.` };
        }
        return { status: "conflict", approvalId, message: err.message };
      }
      throw err;
    }

    if (!claimed.resumable || !claimed.task) {
      // Nothing to actually execute — but it's claimed now, so mark it
      // failed rather than leaving it stuck in "claimed" forever.
      this.approvals.fail(approvalId, claimed.version, "not resumable: no stored task");
      return { status: "not_resumable", approvalId, message: "This approval has no stored task to resume automatically." };
    }

    const executing = this.approvals.markExecuting(approvalId, claimed.version);
    this._approvedOverrides.add(record.taskId);
    try {
      const result = await this.processTask(claimed.task);
      this.approvals.consume(approvalId, executing.version, { taskStatus: result.status });
      return result;
    } catch (err) {
      try {
        this.approvals.fail(approvalId, executing.version, err.message);
      } catch {
        /* best-effort — the original error below is what matters */
      }
      throw err;
    } finally {
      this._approvedOverrides.delete(record.taskId);
    }
  }

  async callConnector(connectorName, operation, permissionAction, fn) {
    this.killSwitch.assertCanAct(connectorName);

    if (!this.connectors.supports(connectorName, operation)) {
      const status = this.connectors.status(connectorName);
      const reason = `Connector "${connectorName}" does not support "${operation}" right now (status: ${status}).`;
      this.audit.record({ agentId: this.agentId, connector: connectorName, action: operation, result: "NOT_SUPPORTED", riskLevel: riskEngine.classify(permissionAction) });
      throw new Error(reason);
    }

    this.rateLimiter.assertConsume(connectorName);

    try {
      const result = await fn();
      this.audit.record({ agentId: this.agentId, connector: connectorName, action: operation, result: "SUCCESS", riskLevel: riskEngine.classify(permissionAction) });
      return result;
    } catch (err) {
      this.audit.record({ agentId: this.agentId, connector: connectorName, action: operation, result: "ERROR", error: err.message, riskLevel: riskEngine.classify(permissionAction) });
      throw err;
    }
  }

  async _executeWithTools(capability, userPrompt) {
    const fallback = () => this.modelRouter.generate(capability.systemPrompt, userPrompt, capability.tier, { source: "task-tools" });

    if (this.connectors.status("mcp") !== "CONNECTED") return fallback();
    const circuit = this.learning.checkCircuit("mcp", "callTool");
    if (circuit.open) return fallback();

    const mcp = this.connectors.get("mcp");
    let advertised;
    try {
      advertised = await this.callConnector("mcp", "listTools", "USE_MCP_TOOL", () => mcp.listTools());
    } catch (err) {
      this.learning.recordFailure("mcp", "listTools", err);
      return fallback();
    }

    const tools = (advertised || [])
      .filter((t) => mcp.allowedTools.has(t.name))
      .map((t) => ({ name: t.name, description: t.description || "", parameters: t.inputSchema || { type: "object", properties: {} } }));
    if (tools.length === 0) return fallback();

    try {
      const result = await this.modelRouter.runToolLoop({
        systemPrompt: capability.systemPrompt,
        userPrompt,
        tier: capability.tier,
        tools,
        // Tool output is attacker-influenced data (a web page, a document, another system's text). It is
        // fed back to the model labeled as untrusted DATA, with the same injection scan as every other
        // external text, and flagged in the audit log when it looks like an injection attempt.
        executeTool: async (name, args) => {
          const raw = await this.callConnector("mcp", "callTool", "USE_MCP_TOOL", () => mcp.callTool(name, args));
          const { labeled, scan } = labelUntrustedContent(`mcp-tool:${name}`, typeof raw === "string" ? raw : JSON.stringify(raw ?? null));
          if (scan.suspicious) {
            this.audit.record({ agentId: this.agentId, connector: "mcp", action: `TOOL_OUTPUT_FLAGGED:${name}`, result: JSON.stringify(scan.matches), riskLevel: "HIGH" });
          }
          return labeled;
        },
      });
      this.learning.recordSuccess("mcp", "callTool");
      for (const call of result.toolCallLog) {
        this.audit.record({ agentId: this.agentId, connector: "mcp", action: `TOOL_LOOP_CALL:${call.name}`, result: call.ok ? "SUCCESS" : "ERROR", riskLevel: "MEDIUM" });
      }
      return result;
    } catch (err) {
      this.learning.recordFailure("mcp", "callTool", err);
      return fallback();
    }
  }

  runMaintenance({
    memoryMaxRecords = Number(process.env.MEMORY_MAX_RECORDS || 0) || undefined,
    auditMaxAgeMs = Number(process.env.AUDIT_MAX_AGE_MS || 0) || undefined,
    auditMaxEntries = Number(process.env.AUDIT_MAX_ENTRIES || 0) || undefined,
    economicsMaxAgeMs = Number(process.env.ECONOMICS_MAX_AGE_MS || 0) || undefined,
    economicsMaxEntries = Number(process.env.ECONOMICS_MAX_ENTRIES || 0) || undefined,
  } = {}) {
    return {
      memory: this.memory.pruneExpired({ maxRecords: memoryMaxRecords }),
      audit: this.audit.prune({ maxAgeMs: auditMaxAgeMs, maxEntries: auditMaxEntries }),
      economics: this.economics.prune({ maxAgeMs: economicsMaxAgeMs, maxEntries: economicsMaxEntries }),
      learning: this.learning.prune({ maxAgeMs: economicsMaxAgeMs }),
    };
  }

  dashboard() {
    const economics = this.economics.summary();
    return {
      agentId: this.agentId,
      persistDir: this.persistDir || null,
      autonomyLevel: this.autonomyLevel,
      killSwitch: this.killSwitch.status(),
      dailyTokenUsage: this.tokens.getDailyUsage(),
      economics,
      totalExpectedRevenueUsd: economics.totalExpectedRevenueUsd,
      totalActualRevenueUsd: economics.totalActualRevenueUsd,
      pendingPaymentsUsd: economics.pendingPaymentsUsd,
      // Real remaining free-tier headroom for today (UTC), so an operator
      // can see "we're about to fall through to paid Grok" before it
      // happens, not just after the bill shows it. Infinity means this
      // provider has no tracked free quota (e.g. it's never been called
      // yet, or it's not one of the two free-tier providers).
      llmQuotaRemainingToday: {
        groq: this.llmQuota.remainingToday("GroqClient"),
        gemini: this.llmQuota.remainingToday("GeminiClient"),
      },
      learning: this.learning.status(),
      brain: this.brain.report(),
      connectors: this.connectors.list(),
      pendingApprovals: this.approvals.list({ status: "pending" }).length,
      auditEntryCount: this.audit.all().length,
    };
  }
}

module.exports = UniversalAgent;
