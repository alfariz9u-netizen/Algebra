# Applied AI program: lesson list (approved by the owner 2026-12-26)

Rules (owner): every lesson is hands-on on a real project; explained simply and step by step; do not move on from a lesson until it is understood.
Default project: the Universal Digital Agent (UDA). Extra practice projects (unpublished): PatchGuard (sec-agent-core) and SchemaFlow (schema-flow-agent).

Status: DONE / ACTIVE / PAUSED / TODO.

## A. Foundations
- A1 Model behaviour and tokens. Deliverable: token-use report per task from the ledger. TODO
- A2 Prompt engineering. Deliverable: rewrite one capability prompt and test it on saved cases. TODO
- A3 Structured output (JSON). Deliverable: one capability with a validated schema. TODO
- A4 Quotas and provider cost. Deliverable: token budget per platform. TODO

## B. Agent engineering
- B1 Agent loop and state. Deliverable: trace one task from discovery to delivery. TODO
- B2 Tools and permissions. Deliverable: one new tool behind an approval gate. TODO
- B3 Memory and learning. Deliverable: quality review of the `learnings` table. TODO
- B4 Multi-agent coordination. Deliverable: SchemaFlow and PatchGuard cooperating over A2A. TODO

## C. Evaluation and reliability
- C1 Golden eval set. Deliverable: 30 cases from the ledger. TODO
- C2 Automatic vs deterministic judging. Deliverable: comparison on the C1 cases. TODO
- C3 Hallucination measurement. PAUSED (see C3_hallucination_progress.md)
- C4 Regression gate before deploy. Deliverable: a check that blocks a merge when quality drops. TODO

## D. Agent security
- D1 Threat model. Deliverable: written threat model of the agent. TODO (skipped earlier by choice)
- D2 Document-borne prompt injection. DONE
- D3 Data and secret leakage. Deliverable: audit of logs and outputs. TODO
- D4 Excessive agency. Deliverable: attempt to bypass the approval flow. TODO
- D5 Poisoning and supply chain. Deliverable: audit of stored lessons and dependencies. TODO

## E. Governance and explainability
- E1 Autonomy levels. Deliverable: tested permissions table. TODO
- E2 Audit and accountability. Deliverable: a log that answers "who decided and why". TODO
- E3 Risk assessment (SDAIA framework). Deliverable: assessment document for PatchGuard. TODO
- E4 Explaining decisions. Deliverable: an explanation for every accept/reject. TODO

## F. Data, decisions, human-AI interaction
- F1 Reading the economic ledger. ACTIVE (listingId merged in #46; waiting for new data)
- F2 Decisions on a money criterion. Deliverable: platform ranking. TODO
- F3 Probability calibration. Deliverable: expected vs actual success rate. TODO
- F4 Human-agent interface. Deliverable: better approval messages in Telegram. TODO

## G. Small projects
Multimodal, edge AI, robotics, quantum (theory only). One small deliverable each, defined when reached.
