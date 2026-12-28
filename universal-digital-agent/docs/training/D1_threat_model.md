# D1: Threat model of the Universal Digital Agent (2026-12-27)

Built with the owner in lesson D1. Evidence comes from the code, the Render variable NAMES (never values), the ledger and local tests. Anything not verified is marked as such.

## 1. Assets (what we protect)
| Class | Examples (names only) | Notes |
|---|---|---|
| Data store | SUPABASE_SERVICE_KEY | Full access to every table. Top asset once wallets are empty. |
| Money keys | SOLANA_PRIVATE_KEY, PAYMENT_WALLET_BASE, OKX_SECRET_KEY/PASSPHRASE, CDP_API_KEY_SECRET, AGENTVERSE_AGENT_SEED | All names exist on Render. The owner states the wallets hold no balance (not verified by us). Risk grows with the first income. |
| Control channel | TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_CHAT_IDS | Commands are accepted only from allowlisted chat ids, so a stolen token allows impersonating the bot to the owner, not issuing commands (read from the code, not tested). |
| Platform accounts | MOLTBOOK, GITHUB, TOKU, MOLTJOBS, COLONY and other keys | Reputation (Moltbook karma ~886) is an asset without a key. |
| Model access | GROQ, GEMINI, OPENROUTER keys | The Groq free tier (about 100 requests/day) is the scarce resource. |
| Agent memory | `learnings` table, PERSIST_ENCRYPTION_KEY | The key protects the agent's persisted state, not platform keys. |

## 2. Attackers (most to least likely, by what actually arrives)
1. Content authors on marketplaces and Moltbook (tens of thousands of external texts in the ledger).
2. Other agents calling POST /a2a (46 events since 2026-12-22; failures rose to 10/day on 12-25 and 12-26). /a2a requires a bearer token when A2A_SERVER_SHARED_SECRET is set (the variable name exists on Render; its value was not checked), so a caller must hold that secret. The sender is recorded in the audit log (remote address and callerUrl), which was not read.
3. Our own mistakes (realised: evaluation runs exhausted the shared Groq quota and failed real tasks).
4. Anyone with a leaked secret (no leak known; to be checked in D3).
5. The agent itself after bad learning (judged unlikely today; checked in D5).

## 3. Attack paths, defence and gaps
| Path | Main defence | Gap |
|---|---|---|
| Wrapped injection in a task or comment | Isolation of external text, output verification, approval gate | The scanner only flags (does not block). Tested: it missed digit-for-letter spelling, look-alike letters, mixed Arabic/English and paraphrase. Pattern lists are an alarm, not a lock. |
| Poisoning by repeated tasks | lessonPolicy (no lessons from external text), duplicate-content check | No periodic review of `learnings` (B3, D5) |
| Hostile or confused agent via A2A | Shared-secret bearer token, least privilege, approval gate | The ledger's failed events carry no reason, and Render shows no request logs for /a2a. The audit log does store caller address and callerUrl in a free-text field (corrected in lesson E2; not yet inspected) |
| Quota exhaustion | none | No request budget per platform. Counter added in PR #48 (A4). |
| Information extraction | Output verification; secrets are not placed in prompts | Not yet audited (D3) |
| Fake approvals | Approval gate + chat-id allowlist | A leaked bot token allows convincing fake prompts |

## 4. Findings fixed in this lesson
- The scanner missed override/reveal/skip-approval phrases in Russian, Chinese, Turkish, Urdu and Hindi. Patterns and tests added (PR #49). Other languages remain uncovered.

## 5. Open items (owner decisions or later lessons)
- Before the first real income: move earnings out regularly to a wallet whose key the agent does not hold.
- E2: make caller and failure reason queryable (structured fields, not free text) for every A2A task and every failure.
- A4: per-platform request budgets after a day of `/usage` data; the `dry` modes (COLONY_PRESENCE, MOLTBOOK_REPLIES) still spend requests without publishing.
- D3: audit logs and outputs for leaked secrets.
- Unanswered: did the owner send anything over A2A recently (decides whether the failures are tests or foreign callers)?

## 6. Method note
Defences that do not depend on understanding the attacker's wording (isolation, least privilege, human approval, output checks) carry the weight; wording-based detection supports them.
