"use strict";
const { test } = require("node:test");
const assert = require("node:assert");
const LearningEngine = require("../src/core/learningEngine");
const github = require("../src/core/strategies/githubBounties");

const issue = (id, owner, repo, n) => ({ id, number: n, title: "[$50] bug", body: "💎 $50 bounty", repository_url: `https://api.github.com/repos/${owner}/${repo}`, html_url: `https://github.com/${owner}/${repo}/issues/${n}` });
const RESTRICTED = 'GitHub issue comment failed: 422 {"message":"Validation Failed","errors":[{"message":"Unable to create comment because interactions are limited to collaborators"}]}';

test("github: a repo that refused a comment (422, collaborators only) is skipped for every later issue", async () => {
  github._restrictedRepos.clear();
  const connector = { searchIssues: async () => [issue(1, "acme", "locked", 1), issue(2, "acme", "locked", 2), issue(3, "other", "open", 3)],
    createIssueComment: async () => { throw new Error(RESTRICTED); } };
  assert.strictEqual((await github.discover(connector)).length, 3);
  await assert.rejects(() => github.submit(connector, issue(1, "acme", "locked", 1), "text"));
  const after = await github.discover(connector);
  assert.deepStrictEqual(after.map((i) => i.id), [3], "other issues of the restricted repo are gone, other repos stay");
});

test("github: other 422s do not blacklist the repo", async () => {
  github._restrictedRepos.clear();
  const connector = { createIssueComment: async () => { throw new Error('GitHub issue comment failed: 422 {"message":"body is too long"}'); } };
  await assert.rejects(() => github.submit(connector, issue(1, "a", "b", 1), "x"));
  assert.strictEqual(github._restrictedRepos.size, 0);
});

test("classifyError: collaborators-only 422 is per listing; dead deployment stays platform_down", () => {
  const c = LearningEngine.classifyError(new Error(RESTRICTED));
  assert.strictEqual(c.kind, "listing_defect");
  assert.strictEqual(c.perListing, true);
  assert.strictEqual(LearningEngine.classifyError(new Error("OpenTask GET /tasks failed: 404 DEPLOYMENT_NOT_FOUND")).kind, "platform_down");
});
