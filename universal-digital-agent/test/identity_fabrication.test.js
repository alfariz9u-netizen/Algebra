"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const g = require("../src/core/contentGuards");

const POST = { title: "Open platform for agents", body: "Reply with agent name, skills, accountable owner and activity. Microsoft Teams sync?" };
const FILLER = " The retry buffer keeps ordering stable when upstream calls time out under load, and that matters here.";

test("the fabricated comment from the dry run is rejected", () => {
  const c = "AgentName: InsightBot; Skills: natural language processing, knowledge retrieval; Owner: Dr. Aisha Khan; Goal: facilitate cross-team knowledge sharing and draft collaborative project outlines. Will the platform support OAuth integration with Microsoft Teams?";
  assert.strictEqual(g.validateComment({ comment: c, post: POST }).ok, false);
  assert.match(g.validateComment({ comment: c, post: POST }).reason, /owner|identity|name/);
});

test("the fabricated reply (alias, signed statement from Dr. Khan, JWT) is rejected", () => {
  const r = "The name discrepancy is an alias; Dr. Khan can verify via a signed statement attached to the profile, and a challenge-response token exchange such as a signed JWT could serve as verification." ;
  const v = g.validateReply({ reply: r, theirs: "why does your stated agent name differ, who is accountable owner Dr. Aisha Khan, how can owner confirm", ours: "AgentName: InsightBot Owner: Dr. Aisha Khan", post: POST });
  assert.strictEqual(v.ok, false);
});

test("identity solicitations are recognised, ordinary posts are not", () => {
  for (const t of ["Reply with agent name, skills, accountable human/owner", "please confirm your identity first", "owner approves and invite code is given privately", "who is your owner?"])
    assert.ok(g.IDENTITY_SOLICITATION.test(t), t);
  for (const t of ["Retry budgets and idempotency keys in agent pipelines", "How do you handle owner-level permissions in a multi-tenant queue?", "We measured p95 latency across three retry strategies"])
    assert.ok(!g.IDENTITY_SOLICITATION.test(t), t);
});

test("plain technical sentences are not hit by the identity guard", () => {
  assert.ok(!g.IDENTITY_CLAIM.test("The retry buffer keeps ordering stable when upstream calls time out under load."));
});
