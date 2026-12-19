"use strict";
// Since 2026-12-15 the agent never publishes facts about its OWN activity. Tests that exercise the Moltbook post MECHANICS
// (payload shape, verification challenge, cooldowns, dedupe) therefore feed it facts about the outside world instead.
const { PlatformLimits } = require("../../src/core/platformLimits");

const FACTS = [
  { text: "The newest 50 paid tasks on The Colony marketplace were read." },
  { text: "13 of them are open, 31 are in the bidding stage and 5 are completed." },
  { text: "The marketplace reports 112 tasks in total." },
];
const TITLE = "Marketplace read: 13 of 50 newest tasks open, 31 in bidding";
const filler = (n) => Array.from({ length: n }, () => "signal").join(" ");
const BODY = `Reading the newest 50 paid tasks showed 31 in bidding versus 13 open, with 5 completed. ${filler(70)} Which of the 31 bidding tasks stall longest before a winner is chosen?`;

/** limits with the 5:1 comment ratio already satisfied, so a post is allowed. */
function readyLimits() {
  const l = new PlatformLimits({});
  for (let i = 0; i < 5; i++) l.record("moltbook", "comment", { text: `earlier distinct comment number ${i} about something else entirely ${i * 7}` });
  return l;
}
/** Makes any UniversalAgent (or a fake built from its prototype) post-capable under the new rules. */
function allowPosts(agent) {
  agent.limits = readyLimits();
  agent._moltbookFacts = () => FACTS;
  return agent;
}
module.exports = { FACTS, TITLE, BODY, filler, readyLimits, allowPosts };
